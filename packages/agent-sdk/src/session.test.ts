import { describe, expect, it } from "vitest";
import { parseAgentEvent } from "@wello-code/contracts";
import {
  BACKGROUND_SYSTEM_APPEND,
  baseSystemAppend,
  classifyFailure,
  composeSystemAppend,
  contextFromRunTotal,
  contextTokensFromUsage,
  engineFingerprint,
  engineModelId,
  formatPreviewLook,
  engineReasonForUser,
  ENGINE_COMPAT_ENV,
  isSafeEngineTool,
  SdkAgentSession,
  planApprovalCard,
  projectMemoryAppend,
  githubSystemAppend,
  GIT_SYSTEM_APPEND,
  normalizeDirPrefix,
  pathInsideRoots,
  resolveEffort,
  runSettings,
  taskIdFromCreateResult,
  todosFromToolInput,
  webSearchDisallowedTools,
  workflowProgressAgents,
} from "./session";

describe("the internet switch (Настройки → Общее → Интернет)", () => {
  it("on: the prompt points at our search tool and only AskUserQuestion is denied", () => {
    expect(baseSystemAppend(true)).toContain("call `web_search`");
    expect(webSearchDisallowedTools(true)).toEqual(["AskUserQuestion"]);
  });

  it("off: the prompt says the internet is off and both engine web tools are denied", () => {
    const s = baseSystemAppend(false);
    expect(s).toContain("switched internet access off");
    expect(s).not.toContain("web_search");
    expect(webSearchDisallowedTools(false)).toEqual(["AskUserQuestion", "WebSearch", "WebFetch"]);
  });

  it("says that background commands stop with the answer, whatever the engine promises", () => {
    for (const web of [true, false]) expect(baseSystemAppend(web)).toContain(BACKGROUND_SYSTEM_APPEND);
    expect(BACKGROUND_SYSTEM_APPEND).toContain("does not outlive your answer");
  });

  it("the rest of our prompt is the same either way", () => {
    expect(baseSystemAppend(false)).toContain(GIT_SYSTEM_APPEND);
    expect(baseSystemAppend(true)).toContain(GIT_SYSTEM_APPEND);
  });
});

describe("githubSystemAppend (the anti-'gh auth login' steering)", () => {
  it("connected + bridged: git is authenticated, publish via github_create_repo", () => {
    const s = githubSystemAppend({ connected: true, login: "octocat" }, true);
    expect(s).toContain("ALREADY AUTHENTICATED");
    expect(s).toContain("github_create_repo");
    // The core promise: novices are never sent to the terminal or github.com/new.
    expect(s).toContain("gh auth login");
    expect(s).toMatch(/NEVER tell the user/);
  });

  it("connected but NOT bridged (untrusted folder): tools push app-side, git push is not claimed", () => {
    const s = githubSystemAppend({ connected: true, login: "octocat" }, false);
    expect(s).toContain("NOT authenticated");
    expect(s).not.toContain("ALREADY AUTHENTICATED");
    expect(s).toContain("github_create_repo");
    expect(s).toMatch(/NEVER tell the user/);
  });

  it("not connected: the model is pointed at github_connect first", () => {
    const s = githubSystemAppend({ connected: false });
    expect(s).toContain("NOT connected");
    expect(s).toContain("github_connect");
    expect(s).toContain("github_create_repo");
    expect(s).toMatch(/NEVER tell the user/);
  });

  it("missing status reads as not connected", () => {
    expect(githubSystemAppend(undefined)).toContain("NOT connected");
  });

  // The prompt cache keys on the system prompt: a line that can differ between
  // two turns of one conversation throws away the whole cached prefix. The
  // account name is fetched from github.com and may not be known on the first
  // turn, so it must not appear here.
  it("says the same thing whether or not the account name is known", () => {
    expect(githubSystemAppend({ connected: true, login: "octocat" }, true)).toBe(
      githubSystemAppend({ connected: true }, true),
    );
    expect(githubSystemAppend({ connected: true, login: "octocat" }, false)).toBe(
      githubSystemAppend({ connected: true }, false),
    );
  });
});

describe("planApprovalCard (leaving plan mode)", () => {
  it("«Полный доступ» is never asked — the one mode that promises no questions", () => {
    expect(planApprovalCard("bypass")).toBeNull();
  });

  it("the user's own «План» ends by their explicit approval", () => {
    const card = planApprovalCard("plan");
    expect(card?.reason).toContain("подготовил план");
    expect(card?.impact[0]).toContain("«План»");
  });

  it("a plan the MODEL entered by itself does not claim the user chose «План»", () => {
    // The engine's own EnterPlanMode can start planning in any mode; the card
    // must not tell the user a mode they never picked is ending.
    for (const mode of ["manual", "acceptEdits", "auto"] as const) {
      const card = planApprovalCard(mode);
      expect(card?.reason).toContain("сам");
      expect(card?.impact[0]).not.toContain("«План»");
    }
  });
});

describe("engineReasonForUser (a refusal, in words fit for a person)", () => {
  it("renames the engine to this app — the user has no other product here", () => {
    expect(engineReasonForUser("Denied because Claude Code is running in don't ask mode")).toBe(
      "Denied because Wello Code is running in don't ask mode",
    );
  });

  it("drops the long instruction the engine writes FOR THE MODEL", () => {
    const forTheModel =
      "Permission to use Read has been denied because the mode forbids it. IMPORTANT: You *may* " +
      "attempt to accomplish this action using other tools that might naturally be used to " +
      "accomplish this goal, e.g. using head instead of cat. But you *should not* work around it.";
    expect(engineReasonForUser(forTheModel)).toBeNull();
  });

  it("has nothing to say when the engine said nothing", () => {
    expect(engineReasonForUser(undefined)).toBeNull();
    expect(engineReasonForUser("   ")).toBeNull();
  });
});

describe("isSafeEngineTool", () => {
  it("entering plan mode narrows the agent — no card for it", () => {
    expect(isSafeEngineTool("EnterPlanMode")).toBe(true);
  });

  it("leaving plan mode is NOT bookkeeping (it has its own card)", () => {
    expect(isSafeEngineTool("ExitPlanMode")).toBe(false);
  });

  it("read-only lookups of newer engines need no card", () => {
    expect(isSafeEngineTool("ListAgents")).toBe(true);
    expect(isSafeEngineTool("McpTaskCheck")).toBe(true);
    expect(isSafeEngineTool("TaskCreate")).toBe(true);
  });

  it("real actions stay gated", () => {
    expect(isSafeEngineTool("Bash")).toBe(false);
    expect(isSafeEngineTool("Write")).toBe(false);
  });
});

describe("engine env (ENGINE_COMPAT_ENV)", () => {
  type EnvBuilder = { buildEnv(model: string): Record<string, string | undefined> };
  const build = (model: string) =>
    (new SdkAgentSession({ apiKey: "wlo_test", appVersion: "0.0.0" }) as unknown as EnvBuilder).buildEnv(model);

  it("keeps the request in the pre-0.3.3xx shape and turns the plan tools on", () => {
    const env = build("claude-opus-5");
    expect(env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS).toBe("1");
    expect(env.CLAUDE_CODE_ENABLE_TODO_TOOLS).toBe("1");
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe("wlo_test");
  });

  it("a value the user exported themselves wins", () => {
    const before = process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS;
    process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS = "0";
    try {
      expect(build("claude-opus-5").CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS).toBe("0");
    } finally {
      if (before === undefined) delete process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS;
      else process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS = before;
    }
  });

  it("lists only the two switches", () => {
    expect(Object.keys(ENGINE_COMPAT_ENV).sort()).toEqual([
      "CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS",
      "CLAUDE_CODE_ENABLE_TODO_TOOLS",
    ]);
  });
});

describe("engineModelId", () => {
  it("rides the [1m] variant for 1M-class catalog models", () => {
    expect(engineModelId("claude-sonnet-5")).toBe("claude-sonnet-5[1m]");
    expect(engineModelId("claude-opus-5")).toBe("claude-opus-5[1m]");
    expect(engineModelId("claude-opus-4-8")).toBe("claude-opus-4-8[1m]");
    expect(engineModelId("claude-fable-5")).toBe("claude-fable-5[1m]");
    expect(engineModelId("claude-opus-5.5-stable")).toBe("claude-opus-5.5-stable[1m]");
    expect(engineModelId("claude-sonnet-5.5-stable")).toBe("claude-sonnet-5.5-stable[1m]");
    expect(engineModelId("claude-haiku-5.5")).toBe("claude-haiku-5.5[1m]");
    expect(engineModelId("glm-5.3-flash")).toBe("glm-5.3-flash[1m]");
    expect(engineModelId("glm-5.3-flash-uncensored")).toBe("glm-5.3-flash-uncensored[1m]");
  });

  it("leaves 200K models and unknown ids untouched", () => {
    expect(engineModelId("claude-sonnet-4.6")).toBe("claude-sonnet-4.6");
    expect(engineModelId("some-future-model")).toBe("some-future-model");
  });

  it("sends the GPT family clean: it holds 400K, not 1M", () => {
    // The "[1m]" variant is an engine-internal name for ITS table of Anthropic
    // models. Handing it a GPT id would either be ignored or, worse, understood
    // as a 1M window the model does not have. Their window is set on our side
    // (renderer/models.ts), which is where the ring reads it.
    for (const id of ["gpt-5.6-terra", "gpt-5.6-sol", "gpt-5.6-luna"]) {
      expect(engineModelId(id)).toBe(id);
    }
  });
});

describe("runSettings (auto-compaction budget)", () => {
  it("defaults to a bounded budget instead of the model's whole window", () => {
    // Without this the 1M "[1m]" variant pushed auto-compaction to ~1M tokens,
    // i.e. effectively never — which is how a month's plan went on re-read context.
    const s = runSettings(undefined, false);
    expect(s.autoCompactEnabled).toBe(true);
    expect(s.autoCompactWindow).toBe(200_000);
  });

  it("honours the user's own budget", () => {
    expect(runSettings(400_000, false).autoCompactWindow).toBe(400_000);
  });

  it("raises a budget below the default to it: a smaller one compacts every step", () => {
    // The agent's own prompt and tools plus a fresh summary already fill most of
    // 100K, so such a budget compacted in a loop and the work went round in circles.
    expect(runSettings(100_000, false).autoCompactWindow).toBe(200_000);
    expect(runSettings(1, false).autoCompactWindow).toBe(200_000);
  });

  it("0 means NEVER compact — the full window is the point of a 1M model", () => {
    const s = runSettings(0, false);
    expect(s.autoCompactEnabled).toBe(false);
    // No budget is sent at all: an autoCompactWindow with compaction off would
    // be a contradiction for the engine to resolve.
    expect(s.autoCompactWindow).toBeUndefined();
  });

  it("keeps the Ультра flags alongside the compaction choice", () => {
    const s = runSettings(0, true);
    expect(s.ultracode).toBe(true);
    expect(s.enableWorkflows).toBe(true);
    expect(s.autoCompactEnabled).toBe(false);
  });

  it("keeps the git snapshot out of the system prompt in every mode", () => {
    // The engine's git rules carry a `git status` snapshot taken at process start;
    // one process per turn means a different prompt prefix after every edit.
    for (const s of [runSettings(undefined, false), runSettings(0, false), runSettings(undefined, true)]) {
      expect(s.includeGitInstructions).toBe(false);
    }
  });
});

describe("GIT_SYSTEM_APPEND (our git rules, stated once instead of the engine's)", () => {
  it("tells the model to read the state itself and keeps the safety rules", () => {
    expect(GIT_SYSTEM_APPEND).toContain("git status");
    expect(GIT_SYSTEM_APPEND).toContain("--no-verify");
    expect(GIT_SYSTEM_APPEND).toMatch(/force-push/);
    expect(GIT_SYSTEM_APPEND).toMatch(/Commit only when the user asks/);
    expect(GIT_SYSTEM_APPEND).toContain("reset --hard");
    expect(GIT_SYSTEM_APPEND).toContain("rebase -i");
  });

  it("has nothing in it that could differ between two turns", () => {
    // A date, a path or a branch name here would break the prompt cache again.
    expect(GIT_SYSTEM_APPEND).not.toMatch(/\d{4}-\d{2}-\d{2}|[A-Z]:\\|\/home\/|\$\{/);
  });
});

describe("composeSystemAppend (the «Ультра» /workflows correction)", () => {
  const base = "BASE GUIDANCE";

  it("adds the correction only in «Ультра»", () => {
    const off = composeSystemAppend({ base, ultra: false });
    expect(off).not.toContain("/workflows");
    expect(off).not.toContain("«Субагенты»");

    const on = composeSystemAppend({ base, ultra: true });
    // The one fact that differs from the CLI: no /workflows command, progress lives
    // in the Субагенты panel. Both must be present so the model stops the dead-end hint.
    expect(on).toContain("/workflows");
    expect(on).toContain("«Субагенты»");
    expect(on).toContain(base);
  });

  it("keeps the non-Ультра output byte-identical to base + project instructions", () => {
    const pi = { file: "AGENTS.md", content: "do the thing" };
    const plain = composeSystemAppend({ base, ultra: false });
    expect(plain).toBe(base);

    const withPi = composeSystemAppend({ base, ultra: false, projectInstructions: pi });
    expect(withPi).toBe(
      `${base}\n\nProject instructions from AGENTS.md (checked into this repository):\ndo the thing`,
    );
    // Project instructions stay LAST even when the Ультра note sits between them.
    const ultraPi = composeSystemAppend({ base, ultra: true, projectInstructions: pi });
    expect(ultraPi.indexOf("/workflows")).toBeLessThan(ultraPi.indexOf("do the thing"));
    expect(ultraPi.endsWith("do the thing")).toBe(true);
  });
});

describe("resolveEffort", () => {
  it("passes low/medium/high through as the native effort param (no thinking cap)", () => {
    expect(resolveEffort("low")).toEqual({ engineEffort: "low", ultra: false });
    expect(resolveEffort("medium")).toEqual({ engineEffort: "medium", ultra: false });
    expect(resolveEffort("high")).toEqual({ engineEffort: "high", ultra: false });
    expect(resolveEffort(undefined)).toEqual({ engineEffort: undefined, ultra: false });
  });

  it("bounds xhigh/max with a thinking budget instead of raw effort (skill-hang fix)", () => {
    // At raw xhigh/max effort a large skill in context sends Opus into a
    // non-terminating think — see resolveEffort. These levels drop `effort` and
    // ride a bounded `thinking` budget, so no `engineEffort` comes back.
    const xhigh = resolveEffort("xhigh");
    expect(xhigh.engineEffort).toBeUndefined();
    expect(xhigh.thinkingBudget).toBeGreaterThan(0);
    expect(xhigh.ultra).toBe(false);

    const max = resolveEffort("max");
    expect(max.engineEffort).toBeUndefined();
    expect(max.thinkingBudget).toBeGreaterThan(0);
    // max reasons at least as deep as xhigh, still finite.
    expect(max.thinkingBudget!).toBeGreaterThanOrEqual(xhigh.thinkingBudget!);
    expect(max.ultra).toBe(false);
  });

  it("runs «Ультра» on a bounded thinking budget plus the orchestration flag", () => {
    const ultra = resolveEffort("ultra");
    expect(ultra.engineEffort).toBeUndefined();
    expect(ultra.thinkingBudget).toBeGreaterThan(0);
    expect(ultra.ultra).toBe(true);
  });
});

describe("workflowProgressAgents", () => {
  // Trimmed from a live task_progress frame (probed 2026-07-14 via the gateway).
  const liveFrame = {
    type: "system",
    subtype: "task_progress",
    task_id: "wo4kq5peh",
    tool_use_id: "toolu_1",
    summary: 'Run two agents in parallel that each return "ping"',
    workflow_progress: [
      { type: "workflow_phase", index: 1, title: "Ping" },
      {
        type: "workflow_agent",
        index: 1,
        label: "ping-1",
        phaseIndex: 1,
        phaseTitle: "Ping",
        agentId: "a98bea",
        model: "claude-sonnet-5",
        state: "done",
        startedAt: 1784065834896,
        lastProgressAt: 1784065836955,
        promptPreview: 'Return the single word "ping" and nothing else.',
        resultPreview: "ping",
        tokens: 29915,
      },
      {
        type: "workflow_agent",
        index: 2,
        label: "ping-2",
        phaseIndex: 1,
        phaseTitle: "Ping",
        agentId: "a3446d",
        model: "claude-sonnet-5",
        state: "start",
        startedAt: 1784065834898,
      },
    ],
  };

  it("extracts the agent roster from a live frame (phases ride along per agent)", () => {
    expect(workflowProgressAgents(liveFrame)).toEqual([
      {
        id: "a98bea",
        label: "ping-1",
        phase: "Ping",
        model: "claude-sonnet-5",
        state: "done",
        promptPreview: 'Return the single word "ping" and nothing else.',
        resultPreview: "ping",
        tokens: 29915,
        startedAt: 1784065834896,
        updatedAt: 1784065836955,
      },
      {
        id: "a3446d",
        label: "ping-2",
        phase: "Ping",
        model: "claude-sonnet-5",
        state: "start",
        promptPreview: undefined,
        resultPreview: undefined,
        tokens: undefined,
        updatedAt: undefined,
        startedAt: 1784065834898,
      },
    ]);
  });

  it("returns null for plain background-task progress and junk", () => {
    expect(workflowProgressAgents({ type: "system", subtype: "task_progress" })).toBeNull();
    expect(workflowProgressAgents({ workflow_progress: [] })).toBeNull();
    expect(
      workflowProgressAgents({ workflow_progress: [{ type: "workflow_phase", title: "X" }] }),
    ).toBeNull();
    expect(workflowProgressAgents(null)).toBeNull();
    expect(workflowProgressAgents("progress")).toBeNull();
  });

  it("falls back to the index when an agent has no id", () => {
    const agents = workflowProgressAgents({
      workflow_progress: [{ type: "workflow_agent", index: 3, state: "start" }],
    });
    expect(agents?.[0]?.id).toBe("3");
  });
});

describe("workflow.progress event contract", () => {
  const envelope = {
    id: "e1",
    schemaVersion: 1 as const,
    type: "workflow.progress",
    timestamp: new Date(0).toISOString(),
    correlationId: "c1",
    taskId: "t1",
    runId: "r1",
  };

  it("accepts a roster snapshot with optional fields absent", () => {
    const event = parseAgentEvent({
      ...envelope,
      data: {
        toolUseId: "toolu_1",
        agents: [{ id: "a1", state: "start" }],
      },
    });
    expect(event.type).toBe("workflow.progress");
  });

  it("rejects an agent without a state", () => {
    expect(() =>
      parseAgentEvent({
        ...envelope,
        data: { toolUseId: "toolu_1", agents: [{ id: "a1" }] },
      }),
    ).toThrow();
  });
});

describe("contextTokensFromUsage", () => {
  it("reads the shape the engine reports for ONE api call", () => {
    // Feed it a single call's usage. The run total that the result frame carries
    // is a different animal — see contextFromRunTotal.
    expect(
      contextTokensFromUsage({
        input_tokens: 3774,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 26112,
        output_tokens: 6,
        server_tool_use: { web_search_requests: 0 },
        service_tier: "standard",
        cache_creation: { ephemeral_5m_input_tokens: 0 },
      }),
    ).toBe(29892);
    // All zeros is «nothing reported», not «an empty context».
    expect(contextTokensFromUsage({ input_tokens: 0, output_tokens: 0 })).toBeNull();
  });

  it("sums fresh input, cache reads/writes and the answer", () => {
    expect(
      contextTokensFromUsage({
        input_tokens: 1200,
        cache_creation_input_tokens: 3000,
        cache_read_input_tokens: 60000,
        output_tokens: 800,
      }),
    ).toBe(65000);
  });

  it("tolerates partial usage objects", () => {
    expect(contextTokensFromUsage({ input_tokens: 500 })).toBe(500);
    expect(contextTokensFromUsage({ input_tokens: 500, cache_read_input_tokens: null })).toBe(500);
  });

  it("returns null when there is nothing to report", () => {
    expect(contextTokensFromUsage(undefined)).toBeNull();
    expect(contextTokensFromUsage(null)).toBeNull();
    expect(contextTokensFromUsage("usage")).toBeNull();
    expect(contextTokensFromUsage({})).toBeNull();
    expect(contextTokensFromUsage({ input_tokens: 0, output_tokens: 0 })).toBeNull();
    expect(contextTokensFromUsage({ input_tokens: -5 })).toBeNull();
  });
});

describe("contextFromRunTotal (the result frame is a run TOTAL, not a context)", () => {
  it("adds nothing when the stream already reported per-call usage", () => {
    // An agentic turn: seven API calls over a 57K conversation. Their contexts
    // sum to ~390K, and showing that sum told the user their dialogue had grown
    // to 390K and cost 39× a short chat. It had not grown at all.
    const perCallContexts = [54999, 55287, 55561, 55928, 56277, 56602, 56869];
    const runTotal = perCallContexts.reduce((a, b) => a + b, 0);
    expect(runTotal).toBe(391523);
    expect(contextFromRunTotal(runTotal, 7, 56869)).toBeNull();
  });

  it("averages the total when no call reported usage", () => {
    expect(contextFromRunTotal(391523, 7, null)).toBe(55932);
    // A single-call turn: the total IS the context, which is why the earlier
    // probe saw no problem.
    expect(contextFromRunTotal(29892, 1, null)).toBe(29892);
  });

  it("never divides by zero and never invents a number", () => {
    expect(contextFromRunTotal(50000, 0, null)).toBe(50000);
    expect(contextFromRunTotal(null, 7, null)).toBeNull();
    expect(contextFromRunTotal(0, 7, null)).toBeNull();
  });

  it("stays under the nudge threshold for a conversation that has not grown", () => {
    // The regression in one line: a 57K dialogue must not trip the warn (120K)
    // or urge (300K) thresholds of the renderer's context-cost module.
    const shown = contextFromRunTotal(391523, 7, 56869) ?? 56869;
    expect(shown).toBeLessThan(120_000);
  });
});

describe("pathInsideRoots (auto-allowed read folders)", () => {
  const roots = [normalizeDirPrefix("C:\\Users\\Admin\\AppData\\Roaming\\wello-code\\pastes")];

  it("accepts files inside the root, whatever the case/slashes", () => {
    expect(pathInsideRoots("C:\\Users\\Admin\\AppData\\Roaming\\wello-code\\pastes\\a.png", roots)).toBe(true);
    expect(pathInsideRoots("c:/users/admin/appdata/roaming/WELLO-CODE/pastes/b.jpg", roots)).toBe(true);
  });

  it("rejects siblings and prefix-lookalike folders", () => {
    expect(pathInsideRoots("C:/Users/Admin/AppData/Roaming/wello-code/pastes-evil/x.png", roots)).toBe(false);
    expect(pathInsideRoots("C:/Users/Admin/secrets.txt", roots)).toBe(false);
  });

  it("never fast-paths dot/dot-dot segments (unresolved escape)", () => {
    expect(
      pathInsideRoots("C:/Users/Admin/AppData/Roaming/wello-code/pastes/../../../.ssh/id_rsa", roots),
    ).toBe(false);
    expect(pathInsideRoots("C:/Users/Admin/AppData/Roaming/wello-code/pastes/./a.png", roots)).toBe(false);
  });
});

describe("run.context event contract", () => {
  const envelope = {
    id: "e1",
    schemaVersion: 1 as const,
    type: "run.context",
    timestamp: new Date(0).toISOString(),
    correlationId: "c1",
    taskId: "t1",
    runId: "r1",
  };

  it("accepts either field alone (used tokens now, window later with the result)", () => {
    expect(parseAgentEvent({ ...envelope, data: { usedTokens: 65000 } }).type).toBe("run.context");
    expect(parseAgentEvent({ ...envelope, data: { windowTokens: 200000 } }).type).toBe("run.context");
    expect(parseAgentEvent({ ...envelope, data: {} }).type).toBe("run.context");
  });

  it("rejects non-numeric payloads", () => {
    expect(() => parseAgentEvent({ ...envelope, data: { usedTokens: "many" } })).toThrow();
  });
});

describe("todosFromToolInput (the plan widget feed)", () => {
  it("keeps well-formed items, trims and caps them", () => {
    const items = todosFromToolInput({
      todos: [
        { content: "  Read the repo  ", status: "completed" },
        { content: "Fix the bug", status: "in_progress" },
        { content: "Ship it", status: "pending" },
      ],
    });
    expect(items).toEqual([
      { text: "Read the repo", status: "completed" },
      { text: "Fix the bug", status: "in_progress" },
      { text: "Ship it", status: "pending" },
    ]);
  });

  it("falls back to activeForm, drops garbage, defaults odd statuses to pending", () => {
    const items = todosFromToolInput({
      todos: [
        { activeForm: "Running tests", status: "weird" },
        { content: "" },
        "junk",
        null,
      ],
    });
    expect(items).toEqual([{ text: "Running tests", status: "pending" }]);
  });

  it("returns null without a todos array (no plan frame emitted)", () => {
    expect(todosFromToolInput({})).toBeNull();
    expect(todosFromToolInput({ todos: "all of them" })).toBeNull();
  });

  it("an EMPTY todos array is a valid (cleared) plan, not null", () => {
    expect(todosFromToolInput({ todos: [] })).toEqual([]);
  });
});

describe("taskIdFromCreateResult (TaskCreate → plan item id)", () => {
  it("parses the id out of the engine's confirmation", () => {
    expect(taskIdFromCreateResult("Task #7 created successfully: Fix the bug")).toBe("7");
    expect(taskIdFromCreateResult("Task 12 created")).toBe("12");
  });

  it("returns null when no id is present", () => {
    expect(taskIdFromCreateResult("created ok")).toBeNull();
    expect(taskIdFromCreateResult("")).toBeNull();
  });
});

describe("engineFingerprint (what a warmed engine may be reused for)", () => {
  const conn = { apiKey: "wlo_live_key", appVersion: "0.1.11" };
  const base = {
    taskId: "t1",
    runId: "r1",
    workspaceId: "t1",
    workspacePath: "C:/proj",
    mode: "manual" as const,
    prompt: "первый вопрос",
    model: "claude-sonnet-5",
    effort: "high" as const,
  };

  it("ignores what a turn brings with it — that is the whole point", () => {
    // The engine is spawned before the message exists; a warmed one must serve
    // whatever the user ends up typing.
    const other = { ...base, prompt: "совсем другой вопрос", runId: "r2", taskId: "t2" };
    expect(engineFingerprint(other, conn)).toBe(engineFingerprint(base, conn));
  });

  it("changes with anything the engine bakes in at spawn", () => {
    const fp = engineFingerprint(base, conn);
    expect(engineFingerprint({ ...base, model: "claude-opus-5" }, conn)).not.toBe(fp);
    expect(engineFingerprint({ ...base, mode: "auto" }, conn)).not.toBe(fp);
    expect(engineFingerprint({ ...base, effort: "low" }, conn)).not.toBe(fp);
    expect(engineFingerprint({ ...base, workspacePath: "C:/other" }, conn)).not.toBe(fp);
    expect(engineFingerprint({ ...base, trusted: true }, conn)).not.toBe(fp);
    expect(engineFingerprint({ ...base, skills: ["design"] }, conn)).not.toBe(fp);
    expect(engineFingerprint({ ...base, resumeSessionId: "s1" }, conn)).not.toBe(fp);
    // The search tool and the prompt are baked at spawn.
    expect(engineFingerprint({ ...base, webSearch: false }, conn)).not.toBe(fp);
    expect(engineFingerprint({ ...base, webSearch: true }, conn)).toBe(fp);
    // A fork loads a different history — never reuse an engine across one.
    expect(engineFingerprint({ ...base, resumeAtMessageUuid: "u1" }, conn)).not.toBe(fp);
    expect(engineFingerprint(base, { ...conn, apiKey: "wlo_live_other" })).not.toBe(fp);
    // Credentials are baked into the engine's environment at spawn: a warmed
    // process still carries the old one, so a rotated one must not reuse it.
    expect(engineFingerprint({ ...base, gitEnv: { GIT_CONFIG_VALUE_0: "t1" } }, conn)).not.toBe(
      engineFingerprint({ ...base, gitEnv: { GIT_CONFIG_VALUE_0: "t2" } }, conn),
    );
  });

  it("does not care about the ORDER of skills", () => {
    const a = { ...base, skills: ["one", "two"] };
    const b = { ...base, skills: ["two", "one"] };
    expect(engineFingerprint(a, conn)).toBe(engineFingerprint(b, conn));
  });

  it("ignores grants entirely — the permission callback reads them live", () => {
    // A grant made while a warmed engine already existed must not cost the
    // user the warm start: canUseTool resolves grants through the live turn,
    // so the fingerprint has no business varying on them.
    expect(engineFingerprint({ ...base, workspaceGrants: ["write"] }, conn)).toBe(
      engineFingerprint(base, conn),
    );
    expect(engineFingerprint({ ...base, taskGrants: ["command"] }, conn)).toBe(
      engineFingerprint(base, conn),
    );
  });

  it("never carries the key itself", () => {
    expect(engineFingerprint(base, conn)).not.toContain("wlo_live");
  });
});

describe("projectMemoryAppend (the memory block of the system prompt)", () => {
  it("without notes: only the contract, no notes section", () => {
    const s = projectMemoryAppend(undefined);
    expect(s).toContain("project_memory");
    expect(s).toContain("REPLACES");
    expect(s).not.toContain("current project notes");
  });

  it("with notes: the contract plus the verbatim notes", () => {
    const s = projectMemoryAppend("Мы используем pnpm.");
    expect(s).toContain("current project notes");
    expect(s).toContain("Мы используем pnpm.");
  });

  it("blank notes count as none", () => {
    expect(projectMemoryAppend("   ")).not.toContain("current project notes");
  });
});

describe("formatPreviewLook (the preview_look tool result)", () => {
  it("a successful capture points the model at the image and carries the console", () => {
    const { text, isError } = formatPreviewLook({
      ok: true,
      imagePath: "C:/ud/pastes/preview-1.png",
      pageUrl: "http://127.0.0.1:5173/",
      console: ["[error] Uncaught TypeError: boom"],
    });
    expect(isError).toBe(false);
    expect(text).toContain("C:/ud/pastes/preview-1.png");
    expect(text).toContain("Read");
    expect(text).toContain("http://127.0.0.1:5173/");
    expect(text).toContain("Uncaught TypeError: boom");
  });

  it("every model is told to Read the screenshot — the bridge carries it now", () => {
    // The GPT family used to be told NOT to: their bridge refused an image inside
    // a tool result and the turn died with «400 … tool-result-image». The gateway
    // now carries such an image into the next user message, so one instruction
    // serves every model again.
    const { text } = formatPreviewLook({
      ok: true,
      imagePath: "C:/ud/pastes/preview-1.png",
      pageUrl: "http://127.0.0.1:5173/",
      console: ["[error] boom"],
    });
    expect(text).toContain("Call Read on that exact path");
    expect(text).not.toContain("do NOT call Read");
    expect(text).toContain("boom");
  });

  it("a closed pane instructs the model to involve the user, not to guess", () => {
    const { text, isError } = formatPreviewLook({ ok: false, reason: "closed" });
    expect(isError).toBe(false);
    expect(text).toContain("not open");
    expect(text).toContain("Do not guess");
  });

  it("a failed SAVE is reported as an app problem, not as a closed pane", () => {
    // Caught live: a fresh profile had no pastes folder, the write failed, and
    // the model told the user «превью не открыто» while it was open.
    const { text, isError } = formatPreviewLook({ ok: false, reason: "write_failed" });
    expect(isError).toBe(true);
    expect(text).toContain("could not be saved");
    expect(text).not.toContain("not open");
  });

  it("an empty console says so instead of an empty section", () => {
    const { text } = formatPreviewLook({ ok: true, imagePath: "p.png", console: [] });
    expect(text).toContain("no warnings or errors");
  });

  it("a missing callback reads as unavailable (isError)", () => {
    expect(formatPreviewLook(null).isError).toBe(true);
  });
});

describe("classifyFailure (RU error card + retryability)", () => {
  it("subscription cap before the generic 402 branch", () => {
    const f = classifyFailure("HTTP 402: subscription_cap reached");
    expect(f.code).toBe("subscription_limit");
    expect(f.retryable).toBe(false);
  });

  it("names an upstream 5xx as a passing service hiccup, retryable", () => {
    // The engine surfaces these as e.g. «API Error: 503 Upstream error. This is
    // a server-side issue…» — the card must say «попробуйте ещё раз», not the
    // anonymous «произошла ошибка» (which reads as a bug in the app).
    for (const raw of [
      "API Error: 503 Upstream error. This is a server-side issue",
      "error_during_execution — API Error: 529 overloaded_error",
      "502 Bad Gateway",
    ]) {
      const f = classifyFailure(raw);
      expect(f.code).toBe("upstream_error");
      expect(f.retryable).toBe(true);
    }
  });

  it("keeps balance exhaustion non-retryable (402 wins over any 5xx words)", () => {
    const f = classifyFailure("402 payment required: prepaid balance too low");
    expect(f.code).toBe("insufficient_balance");
    expect(f.retryable).toBe(false);
  });

  it("still falls back to the generic runtime error", () => {
    const f = classifyFailure("error_during_execution");
    expect(f.code).toBe("runtime_error");
    expect(f.retryable).toBe(true);
  });
});
