import { createHash, randomUUID } from "node:crypto";
import { createSdkMcpServer, query, startup, tool } from "@anthropic-ai/claude-agent-sdk";
import type {
  CanUseTool,
  EffortLevel,
  Options,
  PermissionMode,
  Query,
  SDKMessage,
  Settings,
  WarmQuery,
} from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import {
  DEFAULT_CODE_MODEL,
  MODELS_1M_CONTEXT,
  parseAgentEvent,
  type AgentEvent,
  type PermissionDecision,
  type PermissionRequest,
  type PermissionScope,
  type Question,
  type QuestionAnswer,
  type QuestionRequest,
  type TaskMode,
  type ToolCall,
} from "@wello-code/contracts";
import {
  classifyTool,
  classifyToolFailure,
  describeImpact,
  editPreview,
  summarizeTool,
  toToolIntent,
} from "./tool-map";
import { RunInput } from "./run-input";
import { formatWebSearchHits, gatewayWebSearch } from "./web-search";

const WELLO_BASE_URL = "https://api.wello.dev";

/**
 * The gateway's /code API base (phase 2): same Anthropic passthrough as the
 * dev-API, but billed SUBSCRIPTION-FIRST (plan windows, then PAYG overflow).
 * The engine appends /v1/messages itself, so the base just gains the prefix.
 */
function codeApiBase(baseUrl: string | undefined): string {
  return `${baseUrl ?? WELLO_BASE_URL}/code`;
}

/** Our in-process MCP server + the fully-qualified name the model calls. */
const ASK_SERVER = "wello";
const ASK_TOOL = "ask_user";
export const ASK_TOOL_FQN = `mcp__${ASK_SERVER}__${ASK_TOOL}`;

/**
 * Our web-search tool (same in-process server). The engine's own WebSearch is a
 * server-side Anthropic tool that the Wello /code passthrough cannot serve
 * (probed live 2026-07-18: every call returns "400 Upstream error"), so it is
 * disallowed and replaced by this gateway-backed search. WebFetch (a local
 * fetcher inside the engine binary) works and stays available.
 */
const WEB_SEARCH_TOOL = "web_search";
export const WEB_SEARCH_TOOL_FQN = `mcp__${ASK_SERVER}__${WEB_SEARCH_TOOL}`;

/**
 * The preview-pane eye (same in-process server): captures what the app's
 * built-in browser preview currently shows — a screenshot the model can Read
 * plus the page's console tail — so the agent verifies its own UI work instead
 * of asking the user to look.
 */
const PREVIEW_LOOK_TOOL = "preview_look";
export const PREVIEW_LOOK_TOOL_FQN = `mcp__${ASK_SERVER}__${PREVIEW_LOOK_TOOL}`;

/**
 * Project memory (same in-process server): the agent's own cross-session notes
 * about THIS project, kept app-side (never written into the user's repo) and
 * injected into the system prompt of every turn in the folder.
 */
const PROJECT_MEMORY_TOOL = "project_memory";
export const PROJECT_MEMORY_TOOL_FQN = `mcp__${ASK_SERVER}__${PROJECT_MEMORY_TOOL}`;
/** Keep in sync with the runtime's storage cap (workspace-prefs). */
export const PROJECT_MEMORY_MAX_CHARS = 8000;

/**
 * The app's GitHub bridge as agent tools (same in-process server): connect via
 * the one-click chat card, and create-repo-and-publish through the stored
 * token. They exist so the model NEVER sends a novice to `gh auth login` or
 * github.com/new — the app owns the whole flow.
 */
const GITHUB_CONNECT_TOOL = "github_connect";
export const GITHUB_CONNECT_TOOL_FQN = `mcp__${ASK_SERVER}__${GITHUB_CONNECT_TOOL}`;
const GITHUB_CREATE_REPO_TOOL = "github_create_repo";
export const GITHUB_CREATE_REPO_TOOL_FQN = `mcp__${ASK_SERVER}__${GITHUB_CREATE_REPO_TOOL}`;

/**
 * Engine bookkeeping tools that touch nothing on the machine (planning/todo
 * state) — never worth a permission card. NOT ExitPlanMode: leaving plan mode is
 * a real decision the user should approve. Two generations of names: the old
 * TodoWrite/TodoRead pair and the current Task* registry (probed live
 * 2026-07-18 — engine models reach for TaskCreate/TaskUpdate; the registry is
 * switched on by ENGINE_COMPAT_ENV since engine 0.3.347).
 */
const SAFE_ENGINE_TOOLS = new Set([
  "TodoWrite",
  "TodoRead",
  "TaskCreate",
  "TaskUpdate",
  "TaskList",
  "TaskGet",
  // Read-only lookups added in engine 0.3.3xx: the list of running subagents
  // and the status of a background MCP task.
  "ListAgents",
  "McpTaskCheck",
  // Entering plan mode only NARROWS what the agent may do (the engine blocks
  // edits and mutating commands while planning) — a card there asked the user
  // to approve a restriction, under the meaningless title «Выполнение команды».
  // Leaving it (ExitPlanMode) is the decision that matters, and it has its own.
  "EnterPlanMode",
]);

/** A tool that changes nothing on the machine and never deserves a card. */
export function isSafeEngineTool(name: string): boolean {
  return SAFE_ENGINE_TOOLS.has(name);
}

/**
 * The engine's own explanation of a refusal, made fit to show a person — or
 * `null` when it is not.
 *
 * Two things are wrong with it as-is. It names ITSELF («…because Claude Code is
 * running in don't ask mode»), while the only product the user has is this app.
 * And most of it is written FOR THE MODEL — a paragraph of instructions about
 * trying other tools — which is noise in a timeline. So: rename the engine to
 * this app, and keep only a short, human-sized sentence.
 */
export function engineReasonForUser(text: string | undefined): string | null {
  const clean = (text ?? "").replace(/claude code/gi, "Wello Code").trim();
  return clean && clean.length <= 160 ? clean : null;
}

/**
 * The plan-approval card for a run in `mode` — or `null` when leaving plan mode
 * must NOT be asked about.
 *
 * Two facts drive this, both probed live on the engine (2026-08-07):
 * 1. `bypassPermissions` skips the permission callback for every other tool, so
 *    a card here is the single question a «Полный доступ» user can still get —
 *    exactly what that mode promises never to do (reported 2026-08-07).
 * 2. The model can enter plan mode BY ITSELF (`EnterPlanMode`), so a plan can
 *    end in a run where the user never picked «План». The wording has to match
 *    whose decision it was.
 */
export function planApprovalCard(mode: TaskMode): { reason: string; impact: string[] } | null {
  if (mode === "bypass") return null;
  const userChosePlan = mode === "plan";
  return {
    reason: userChosePlan
      ? "Агент подготовил план и просит разрешение перейти к выполнению."
      : "Агент спланировал задачу сам и просит разрешение перейти к выполнению.",
    impact: [
      userChosePlan
        ? "Режим «План» для этой задачи завершится."
        : "Планирование завершится, дальше действует выбранный вами режим разрешений.",
      "Агент начнёт выполнять план: изменять файлы и запускать команды по обычным правилам разрешений.",
    ],
  };
}

/** Plain-language "why" shown on the permission card, per capability (RU UI). */
const PERMISSION_REASON: Record<string, string> = {
  read: "Агент хочет прочитать файлы проекта.",
  write: "Агент хочет изменить файлы в проекте.",
  command: "Агент хочет выполнить команду на вашем компьютере.",
  git: "Агент хочет выполнить операцию Git.",
  network: "Агент хочет обратиться в интернет.",
  external_url: "Агент хочет открыть внешнюю ссылку.",
  delete: "Агент хочет удалить файлы.",
};

/**
 * Turn a raw engine/gateway error into a friendly Russian message plus a code the
 * UI can branch on. Balance exhaustion is NOT retryable — retrying just fails again
 * (the user must top up), so the UI hides "retry" and offers a top-up link instead.
 */
export function classifyFailure(raw: string): { code: string; message: string; retryable: boolean } {
  const s = raw.toLowerCase();
  // Monthly subscription cap exhausted (the /code API bills the plan first) — checked
  // BEFORE the generic 402 branch, which would otherwise swallow it as "top up".
  // The cap resets when the subscription renews, so the copy says so.
  if (/subscription_cap|subscription limit/.test(s)) {
    return {
      code: "subscription_limit",
      message:
        "Месячный лимит подписки исчерпан. Он сбросится при продлении подписки, либо " +
        "включите оплату сверх лимита (PAYG) в настройках Wello.",
      retryable: false,
    };
  }
  if (/402|payment required|prepaid balance|balance too low|insufficient|недостаточно средств/.test(s)) {
    return {
      code: "insufficient_balance",
      message: "На балансе Wello закончились средства. Пополните счёт, чтобы продолжить.",
      retryable: false,
    };
  }
  // Server-side hiccups (5xx / overload): these genuinely pass with a retry, so
  // say that instead of the anonymous «произошла ошибка» (which reads as a bug
  // in the app and sends people hunting through logs).
  if (/\b(500|502|503|504|529)\b|upstream error|overloaded|service unavailable|bad gateway|internal server error/.test(s)) {
    return {
      code: "upstream_error",
      message:
        "Сбой на стороне сервиса — обычно проходит за минуту-другую. Попробуйте ещё раз.",
      retryable: true,
    };
  }
  if (/fetch failed|enotfound|econnrefused|econnreset|etimedout|und_err|getaddrinfo|socket hang|network error|dns/.test(s)) {
    return {
      code: "offline",
      message: "Нет связи с Wello. Проверьте интернет-соединение и повторите.",
      retryable: true,
    };
  }
  return {
    code: "runtime_error",
    message: "Во время работы произошла ошибка. Попробуйте ещё раз.",
    retryable: true,
  };
}

/**
 * Steers the model to our interactive question tool. The built-in AskUserQuestion
 * is disabled because it silently no-ops in a headless subprocess (no TTY), which
 * makes the agent guess instead of asking.
 */
const ASK_SYSTEM_APPEND = [
  "When you need information only the user can provide — missing requirements, a real",
  `choice between valid options, or ambiguous scope — call the \`${ASK_TOOL}\` tool with`,
  "one to three short questions (2–4 options each) INSTEAD of guessing or assuming",
  "defaults. Ask early, before doing significant work. Write the questions and options",
  "in the same language the user is writing in. Set multiSelect:true on any question",
  "where several options could apply at once (areas to touch, features to include);",
  "keep it single-choice only for a genuine one-of decision. Skip the tool for trivial",
  "decisions you can safely make yourself.",
  // Without this line models reach for the engine's own AskUserQuestion, find it
  // absent, and report to the user that asking is «запрещено настройками» —
  // seen live, with the model then giving up on the task (reported 2026-08-07).
  `The engine's built-in AskUserQuestion tool is intentionally absent in this app;`,
  `\`${ASK_TOOL}\` replaces it and always works. Never tell the user that asking or`,
  "confirming is unavailable — ask with this tool instead.",
].join(" ");

/**
 * Teaches the model WHEN to delegate to subagents (the Agent tool) — the preset
 * doesn't cover it, and un-steered models either never delegate or delegate
 * everything. Subagents are pinned to the user's chosen model (see buildEnv).
 *
 * ⚠️ A specialist-team experiment (per-role cheap models via Options.agents) was
 * REVERTED after live trials: with prompt-tuned roles it cost about the same as
 * this simple shape, while adding coordination overhead and failure modes (DIY
 * preprocessing, bureaucratic one-page agents). The engine's own delegation with
 * same-model subagents is already well-tuned. Re-visit ONLY with a genuinely
 * cheap model in the catalog AND a fixed skill recipe.
 */
const SUBAGENT_SYSTEM_APPEND = [
  "Subagents (the Agent tool) run on the same model as you — delegating never trades",
  "away quality. Delegate when it genuinely helps: (1) broad exploration — understanding",
  "an unfamiliar codebase, finding usages across many files, sweeping searches where you",
  "only need the conclusion, not the file dumps; (2) several independent subtasks —",
  "spawn one agent per subtask in a single turn so they run in parallel; (3) research or",
  "verification passes whose intermediate output would flood your context — the subagent",
  "reads everything and returns only its findings. Do the work yourself when it is a",
  "single-file read or edit, a small sequential change, or you already know exactly",
  "where to look — a subagent there only adds latency. Never delegate the final",
  "user-facing answer, and do not override a subagent's model.",
].join(" ");

/**
 * Points the model at our search tool (the built-in WebSearch is disallowed —
 * see WEB_SEARCH_TOOL). Without this note models raised on the Claude Code
 * preset keep reaching for WebSearch and conclude the web is unavailable.
 */
const WEB_SEARCH_SYSTEM_APPEND = [
  "The built-in WebSearch tool is BROKEN in this environment (its backend upstream-errors",
  `on every call) — never call WebSearch. For any web lookup call \`${WEB_SEARCH_TOOL}\``,
  "instead: it is this environment's working, sanctioned search (not a workaround).",
  "Follow up with WebFetch to read a specific page from the results in full.",
].join(" ");

/**
 * Said INSTEAD of WEB_SEARCH_SYSTEM_APPEND when the user switched internet access
 * off (Настройки → Общее → Интернет). The search tool is then not registered and
 * WebSearch/WebFetch are denied, so without this the model would only find out by
 * failing; told up front, it works from the project and says what it cannot check.
 */
export const WEB_OFF_SYSTEM_APPEND = [
  "The user has switched internet access off in this app's settings: there is no web",
  "search and no page fetching in this session, so do not try to search the web or",
  "fetch URLs. Work from the project files and what you already know. If a task truly",
  "needs the internet, say so in one sentence and mention that it can be switched back",
  "on in Настройки → Общее → Интернет.",
].join(" ");

/**
 * Teaches the model this app's GitHub story — the #1 novice trap seen live was
 * the model sending users to `gh auth login` / github.com/new while the app has
 * its own Device Flow auth and repo tools. The wording depends on whether
 * GitHub is connected at run start AND whether the credential bridge actually
 * rides this run's env (`pushAuthed`) — untrusted folders never get the token,
 * so there git must go through the tools, which push app-side.
 */
/**
 * ⚠️ Every word here is part of the system prompt, and the system prompt is the
 * first thing the prompt cache keys on. A line that can differ between two turns
 * of the SAME conversation invalidates the whole cached prefix — tens of
 * thousands of tokens re-uploaded and re-processed while the user waits.
 *
 * That is why the account name is NOT in here: it is fetched from github.com and
 * may simply not be known yet on the first turn of a session. Connectedness is a
 * local fact and cannot flap; the login was decoration.
 */
export function githubSystemAppend(
  github?: { connected: boolean; login?: string },
  pushAuthed = false,
): string {
  const common = [
    `NEVER tell the user to run \`gh auth login\`, install the gh CLI, create tokens/SSH keys,`,
    "or create a repository by hand on github.com — this app has its own built-in GitHub",
    "integration and those instructions only strand non-technical users. The gh CLI may be",
    "missing or unauthenticated here; do not rely on it.",
  ].join(" ");
  if (github?.connected && pushAuthed) {
    return [
      "GitHub is CONNECTED in this app.",
      "git push/pull/fetch to github.com are ALREADY AUTHENTICATED (the app injects a",
      "scoped credential helper with the user's token) — just run git normally. To publish",
      `a project that has no GitHub repository yet, call \`${GITHUB_CREATE_REPO_TOOL}\`: it`,
      "creates the repo under the user's account, attaches it as `origin` and pushes the",
      "current branch in one step (commit first if there is nothing committed).",
      common,
    ].join(" ");
  }
  if (github?.connected) {
    return [
      "GitHub is CONNECTED in this app, but",
      "plain `git push` is NOT authenticated in this restricted folder. Publish and push",
      `through \`${GITHUB_CREATE_REPO_TOOL}\` instead — it creates the repo, attaches`,
      "`origin` and pushes THROUGH THE APP, so it works here.",
      common,
    ].join(" ");
  }
  return [
    "GitHub is NOT connected in this app yet. When the task needs GitHub (publish/push/",
    `pull requests), FIRST call \`${GITHUB_CONNECT_TOOL}\`: the user gets a one-click connect`,
    "card right in the chat and the tool waits for the outcome — that is the ONLY correct",
    `way to get GitHub access here. After it succeeds, use \`${GITHUB_CREATE_REPO_TOOL}\` to`,
    "create-and-publish the repository (it pushes through the app and works immediately).",
    "Plain `git push` becomes authenticated from the NEXT user message onward — inside the",
    "same turn rely on the tool's built-in push instead of running `git push` yourself.",
    common,
  ].join(" ");
}

/**
 * Teaches the model to LOOK at its own work. Without this, models edit UI code
 * and ask the user «проверьте, как выглядит» — while the app has a live preview
 * pane one tool call away.
 */
const PREVIEW_SYSTEM_APPEND = [
  "The app has a built-in browser preview pane («Превью») the user may keep open",
  `next to the chat. Call \`${PREVIEW_LOOK_TOOL}\` to capture what it shows RIGHT NOW:`,
  "it captures a screenshot and returns the page URL plus recent browser-console",
  "warnings and errors. Follow the tool's own instructions about the screenshot —",
  "it tells you whether to Read the image file or to work from the console alone.",
  "After editing UI code, verify the result this way instead of asking the user to",
  "look; also use it to diagnose «страница не работает» reports. If it says the",
  "pane is closed, ask the user to open the «Превью» panel, then call it again.",
].join(" ");

/**
 * The engine tells the model «you will be notified when it completes» about every
 * background command, and the model ends its answer to wait for that. The app stops
 * such commands instead (see run-input.ts), so the prompt has to say how to wait.
 */
export const BACKGROUND_SYSTEM_APPEND = [
  "A background shell command does not outlive your answer: a few seconds after you",
  "finish, the app stops it, and no completion notice will come. When you need the",
  "result of a command (tests, a build, a deploy), run it in the foreground with a",
  "long enough `timeout`. If it takes longer than the maximum timeout, start it in the",
  "background with its output in a file and wait in the foreground, in a few long steps",
  "rather than many short ones: every step re-reads the whole conversation and spends",
  "the user's allowance. Never start `sleep` in the background as an alarm clock. A",
  "server started in the background works only while you are working; to keep one",
  "running, ask the user to start the project's dev server in the «Превью» panel.",
].join(" ");

/**
 * Our own git rules, replacing the engine's. The engine's come with a snapshot of
 * `git status` and recent commits in the system prompt, taken when the engine
 * process starts — and this app starts one per turn. After any edit the snapshot
 * differs, the prompt prefix differs, and the whole conversation is re-uploaded
 * and re-processed on the next turn instead of being read from the prompt cache
 * (measured: an unchanged prefix is read back after a 4-minute pause; a changed
 * `Status:` line re-writes everything). The two are one switch in the engine
 * (includeGitInstructions, see runSettings), so the rules that matter are stated
 * here, in a block that never changes.
 */
export const GIT_SYSTEM_APPEND = [
  "The repository's current state is not included in this prompt: when it matters,",
  "run `git status`, `git diff` or `git log` yourself. Commit only when the user asks.",
  "Before a commit, review `git status` and `git diff`, stage the files you changed by",
  "name (never sweep in unrelated files or secrets such as .env), and write a short",
  "message in the repository's own style that says why the change was made. Never",
  "change git config, never skip hooks (--no-verify), and never force-push or rewrite",
  "history that was already pushed unless the user explicitly asks; if a hook fails,",
  "fix the cause and make a new commit instead of amending. Push only when asked.",
  "Never throw away uncommitted work (`reset --hard`, `checkout -- .`, `restore .`,",
  "`clean -f`, `branch -D`) unless the user asked for exactly that. There is no",
  "terminal to answer prompts: never use interactive flags such as `rebase -i` or",
  "`add -i`, and pass the commit message on the command line.",
].join(" ");

/**
 * The engine tools a run denies. AskUserQuestion always (it no-ops headlessly and
 * ours replaces it); WebSearch and WebFetch too once the user switched the internet off.
 */
export function webSearchDisallowedTools(webSearch: boolean): string[] {
  return webSearch ? ["AskUserQuestion"] : ["AskUserQuestion", "WebSearch", "WebFetch"];
}

/** Our standing additions to the engine's prompt; the web part follows the user's switch. */
export function baseSystemAppend(webSearch: boolean): string {
  const web = webSearch ? WEB_SEARCH_SYSTEM_APPEND : WEB_OFF_SYSTEM_APPEND;
  return `${ASK_SYSTEM_APPEND}\n\n${SUBAGENT_SYSTEM_APPEND}\n\n${web}\n\n${PREVIEW_SYSTEM_APPEND}\n\n${BACKGROUND_SYSTEM_APPEND}\n\n${GIT_SYSTEM_APPEND}`;
}

/**
 * Added ONLY in «Ультра». The engine's native ultracode directive is written for
 * the Claude Code CLI, where `/workflows` shows a running workflow — so the model
 * ends a turn telling the user to «смотреть прогресс через /workflows». That
 * command does not exist in this desktop app, and users reported chasing it
 * (2026-10). This note corrects the one fact that differs: where progress lives.
 */
const ULTRA_SYSTEM_APPEND = [
  "You are running inside the Wello Code desktop app, not a terminal or CLI, and it",
  "has no `/workflows` command. Never tell the user to run `/workflows` (or any other",
  "slash command) to watch a Workflow or see its progress — it does not exist here and",
  "only sends them chasing a dead end.",
  "A Workflow you launch, and any background subagents, report their live progress in",
  "the app's «Субагенты» panel, and the user gets a notification when a background run",
  "finishes. If the user asks how to follow along, point them to the «Субагенты» panel.",
].join(" ");

/**
 * Assembles the system-prompt append: the always-on guidance and this run's git /
 * memory block (passed in as `base`), then the «Ультра» correction when that mode
 * is on, then the repo's own instructions last. Kept pure so the «Ультра» note is
 * covered by a test; the non-Ультра result is byte-identical to the old inline form.
 */
export function composeSystemAppend(parts: {
  base: string;
  ultra: boolean;
  projectInstructions?: { file: string; content: string } | null;
}): string {
  const blocks = [parts.base];
  if (parts.ultra) blocks.push(ULTRA_SYSTEM_APPEND);
  if (parts.projectInstructions) {
    blocks.push(
      `Project instructions from ${parts.projectInstructions.file} ` +
        `(checked into this repository):\n${parts.projectInstructions.content}`,
    );
  }
  return blocks.join("\n\n");
}

/**
 * The project-memory block of the system prompt: the current notes (when any)
 * plus the update contract. Whole-text replace keeps the notes self-compacting;
 * the guidance keeps them NOTES (decisions, conventions, gotchas), not logs.
 */
export function projectMemoryAppend(memory: string | undefined): string {
  const contract = [
    `Project memory: you can keep short cross-session notes about THIS project via the`,
    `\`${PROJECT_MEMORY_TOOL}\` tool (it REPLACES the whole note text, ${PROJECT_MEMORY_MAX_CHARS}`,
    "chars max, stored by the app — never written into the repo). Save durable facts a",
    "future session would need: key decisions and their why, project conventions, build/",
    "run gotchas, the user's standing preferences. Do NOT log session narration or",
    "anything already obvious from the code. Update existing notes instead of piling on;",
    "drop what became stale. When the user says «запомни …», store it here.",
  ].join(" ");
  if (!memory || !memory.trim()) return contract;
  return `${contract}\n\nYour current project notes (kept from earlier sessions):\n${memory.trim()}`;
}

/** The outcome shape of the runtime's preview capture (see AgentRunCallbacks). */
export type PreviewLookOutcome =
  | { ok: true; imagePath: string; pageUrl?: string; console: string[] }
  | { ok: false; reason: string };

/** The plain-text tool result the model reads back from preview_look. */
export function formatPreviewLook(outcome: PreviewLookOutcome | null): {
  text: string;
  isError: boolean;
} {
  if (!outcome) {
    return { text: "The preview capture is unavailable in this build.", isError: true };
  }
  if (!outcome.ok) {
    // A failed SAVE is an app problem, not a closed pane — saying «откройте
    // превью» there would send the user chasing a door that is already open.
    if (outcome.reason === "write_failed") {
      return {
        text:
          "The preview was captured but the screenshot could not be saved (disk or " +
          "permissions). Tell the user plainly; do not guess what the page looks like.",
        isError: true,
      };
    }
    return {
      text:
        "The preview pane is not open (or has no page loaded). Ask the user to open " +
        "the «Превью» panel in the app and load the page there, then call " +
        `${PREVIEW_LOOK_TOOL} again. Do not guess what the page looks like.`,
      isError: false,
    };
  }
  const tail = outcome.console.slice(-30);
  // Every model we serve can open the screenshot now. The GPT family used to be
  // told NOT to (their bridge refused an image inside a tool result and the turn
  // died with a raw 400); the gateway carries such an image into the next user
  // message instead, so the instruction is the same for everyone again.
  const imageLine = [
    `Screenshot of the preview pane saved to: ${outcome.imagePath}`,
    "Call Read on that exact path to SEE the page (it is an image).",
  ];
  return {
    text: [
      ...imageLine,
      ...(outcome.pageUrl ? [`Page URL: ${outcome.pageUrl}`] : []),
      "Recent browser console (oldest first):",
      tail.length > 0 ? tail.join("\n") : "(no warnings or errors captured)",
    ].join("\n"),
    isError: false,
  };
}

/**
 * The «Ультра» mode is the engine's NATIVE ultracode mechanism, switched on via
 * the flag-settings layer (probed live 2026-07-14 through the Wello gateway):
 * the engine injects its own standing directive («Ultracode is on: … use the
 * Workflow tool on every substantive task») and the Workflow orchestration tool
 * scripts agent()/parallel()/pipeline() fleets. Enabling orchestration needs no
 * prompt directive from us; ULTRA_SYSTEM_APPEND (added only in this mode) is a
 * small CORRECTIVE note, not an enabler — it stops the model pointing users at a
 * `/workflows` command the desktop app lacks (that lives in the CLI).
 * `enableWorkflows` is set explicitly because its default is plan-gated.
 */
const ULTRA_SETTINGS: Settings = { ultracode: true, enableWorkflows: true };

/**
 * Auto-compaction budget, in tokens.
 *
 * The engine compacts when the conversation approaches the model's window. We
 * hand 1M-class models the "[1m]" variant (see MODELS_1M) so their gauge is
 * honest — but that also moved auto-compaction to ~1M tokens, i.e. effectively
 * never. The cost of that is real: in a long session the re-read context grows
 * until it dominates the spend, climbing by an order of magnitude per turn while
 * the number of turns stays flat.
 *
 * So the DEFAULT is 200K — the window the engine's compaction is tuned for.
 * It is only a default: the caller passes the user's own budget, and 0 turns
 * auto-compaction off entirely, which hands back the model's full 1M window for
 * the people who actually need it (a large codebase, a long document). The 1M
 * context itself is untouched either way — this is when to summarise, not how
 * much the model can hold.
 *
 * The default is also the FLOOR. The agent's own instructions and tool
 * definitions take roughly 40K of every conversation, and the summary plus the
 * files re-read after a compaction add another 25K or so, while the engine
 * compacts well before the budget itself (it keeps room for the reply: about
 * 67K on a 100K budget). That left a few thousand tokens of headroom: the conversation was
 * compacted every couple of steps, the agent kept losing what it had just done
 * and redoing it, and the plan went on the repeats. So a smaller budget than
 * the default is raised to it rather than honoured.
 */
const DEFAULT_AUTO_COMPACT_WINDOW_TOKENS = 200_000;

/**
 * Engine settings for one run: the compaction budget plus the mode's own flags.
 * `includeGitInstructions: false` keeps the system prompt identical from turn to
 * turn — see GIT_SYSTEM_APPEND for why and for the rules we state instead.
 */
export function runSettings(autoCompactWindow: number | undefined, ultra: boolean): Settings {
  const asked = autoCompactWindow ?? DEFAULT_AUTO_COMPACT_WINDOW_TOKENS;
  const budget = asked > 0 ? Math.max(asked, DEFAULT_AUTO_COMPACT_WINDOW_TOKENS) : asked;
  const compaction: Settings =
    budget > 0
      ? { autoCompactEnabled: true, autoCompactWindow: budget }
      : { autoCompactEnabled: false };
  const base: Settings = { ...compaction, includeGitInstructions: false };
  return ultra ? { ...base, ...ULTRA_SETTINGS } : base;
}

/** The UI's effort scale: the engine's five levels plus our «Ультра» position. */
export type WelloEffort = EffortLevel | "ultra";

/**
 * Catalog models the engine window-tables treat as 200K by default, while the
 * Wello upstream actually serves their native 1M window (probed live 2026-07-14:
 * a 480K-token prompt went through end-to-end). Passing the engine's "[1m]"
 * model variant makes its context gauge and auto-compaction use the real window;
 * the suffix is engine-internal — API requests still carry the clean model id.
 */
const MODELS_1M = new Set(MODELS_1M_CONTEXT);

/** The id handed to the engine: 1M-class models ride the "[1m]" variant. */
export function engineModelId(model: string): string {
  return MODELS_1M.has(model) ? `${model}[1m]` : model;
}

/**
 * Explicit thinking-token budgets for the top effort positions. On xhigh/max (and
 * the xhigh-based «Ультра») the engine's raw `effort` param drives Opus into a
 * NON-TERMINATING thinking phase whenever a large skill lands in context — the
 * default design skill is ~1.2k lines, and the model reasons over it without ever
 * stopping. The Wello upstream never streams thinking, so the UI just sat on
 * «Думает…» for 10+ minutes (reported 2026-07-24; reproduced live: max/xhigh
 * spiral, high and below terminate on their own in ~1 min). `effort` guides adaptive
 * thinking depth and OVERRIDES `maxThinkingTokens`, so the only way to bound these
 * levels is to drop `effort` and hand the engine an explicit `thinking` budget — a
 * hard ceiling the model must stop at, so the turn always terminates. The budgets
 * stay generous (deep reasoning is the whole point of the top of the scale) but
 * finite. low/medium/high reason and stop by themselves, so they keep the native
 * `effort` param untouched — the common path (high is the default) is unchanged.
 */
const TOP_THINKING_BUDGET: Partial<Record<WelloEffort, number>> = {
  xhigh: 32_000,
  max: 48_000,
  ultra: 48_000,
};

/**
 * UI effort → what the engine gets. low/medium/high pass through as the native
 * `effort` param (fast, well-tuned, and self-terminating). xhigh/max/«Ультра» run
 * on a bounded `thinking` budget INSTEAD of `effort` — see TOP_THINKING_BUDGET for
 * why: raw high-tier effort overthinks skill-heavy turns forever. «Ультра» also
 * flips the native ultracode orchestration flag on (its budget matches max).
 */
export function resolveEffort(effort?: WelloEffort): {
  engineEffort?: EffortLevel;
  thinkingBudget?: number;
  ultra: boolean;
} {
  if (effort === "ultra") return { thinkingBudget: TOP_THINKING_BUDGET.ultra, ultra: true };
  const budget = effort ? TOP_THINKING_BUDGET[effort] : undefined;
  if (budget) return { thinkingBudget: budget, ultra: false };
  return { engineEffort: effort, ultra: false };
}

/** One workflow agent as carried by our workflow.progress event. */
export interface WorkflowAgentProgress {
  id: string;
  label?: string;
  phase?: string;
  model?: string;
  state: string;
  promptPreview?: string;
  resultPreview?: string;
  tokens?: number;
  startedAt?: number;
  updatedAt?: number;
}

/**
 * Extract the workflow roster from a raw engine `task_progress` frame. The frame
 * carries a FULL `workflow_progress` snapshot (phases + agents) on every tick;
 * we forward only the agents — phase titles ride along on each agent. Returns
 * null for non-workflow progress (e.g. a plain background Agent task).
 */
export function workflowProgressAgents(raw: unknown): WorkflowAgentProgress[] | null {
  if (!raw || typeof raw !== "object") return null;
  const entries = (raw as { workflow_progress?: unknown }).workflow_progress;
  if (!Array.isArray(entries)) return null;
  const agents: WorkflowAgentProgress[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    if (e.type !== "workflow_agent") continue;
    const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
    const num = (v: unknown): number | undefined =>
      typeof v === "number" && Number.isFinite(v) ? v : undefined;
    agents.push({
      id: str(e.agentId) ?? String(num(e.index) ?? agents.length),
      label: str(e.label),
      phase: str(e.phaseTitle),
      model: str(e.model),
      state: str(e.state) ?? "start",
      promptPreview: str(e.promptPreview),
      resultPreview: str(e.resultPreview),
      tokens: num(e.tokens),
      startedAt: num(e.startedAt),
      updatedAt: num(e.lastProgressAt),
    });
  }
  return agents.length > 0 ? agents : null;
}

/** Credential + endpoint for the Wello gateway (the SDK's model backend). */
export interface WelloConnection {
  apiKey: string;
  baseUrl?: string;
  /** This build's version, so the gateway can tell our app from any other client
   *  pointed at the same endpoint (and see who is still on an old build). */
  appVersion?: string;
}

/** The turn a prepared engine is currently serving (see `build`). */
interface LiveTurn {
  req: SdkRunRequest;
  callbacks: AgentRunCallbacks;
  correlationId: string;
}

/** An engine ready to take a turn — possibly already spawned (`warm`). */
export interface PreparedEngine {
  /** What this engine was built for; a turn may only use a matching one. */
  fingerprint: string;
  options: Options;
  live: LiveTurn;
  abort: AbortController;
  emit: (type: string, data: unknown) => void;
  warm: WarmQuery | null;
}

/**
 * Everything baked into the engine at spawn time. Two turns with the same
 * fingerprint can share a prepared engine; anything else — a different model,
 * folder, mode, skill set, connector, key — must start its own.
 *
 * The prompt, the run id and the callbacks are deliberately NOT in here: those
 * are the parts a prepared engine takes on when the turn arrives.
 */
/** A short digest that stands in for a secret without carrying it. */
function secretDigest(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

export function engineFingerprint(req: SdkRunRequest, conn: WelloConnection): string {
  const shape = {
    workspacePath: req.workspacePath,
    model: req.model,
    effort: req.effort,
    mode: req.mode,
    trusted: req.trusted,
    // Grants (task and workspace) are deliberately NOT part of the shape: the
    // permission callback reads them through the live turn (see canUseTool), so
    // a warmed engine honors a grant made after it was spawned — invalidating
    // it here would only cost the user the warm start.
    skills: [...(req.skills ?? [])].sort(),
    plugins: [...(req.pluginPaths ?? [])].sort(),
    dirs: [...(req.additionalDirectories ?? [])].sort(),
    mcp: req.mcpServers ?? null,
    autoCompactWindow: req.autoCompactWindow ?? null,
    // The tool set and the prompt are baked at spawn: a warmed engine with search
    // must not serve a turn the user just switched it off for.
    webSearch: req.webSearch !== false,
    github: req.github ?? null,
    instructions: req.projectInstructions ?? null,
    // Memory rides the system prompt, and the prompt is baked at spawn — a
    // warmed engine with different notes would answer from a stale prompt.
    memory: req.projectMemory ?? null,
    resume: req.resumeSessionId ?? null,
    // A fork loads a different history — never reuse an engine across one.
    resumeAt: req.resumeAtMessageUuid ?? null,
    baseUrl: conn.baseUrl ?? null,
    // Credentials are baked into the engine's environment at spawn, so a rotated
    // one has to mean a different engine — a warmed process still carries the old
    // one. Hashed, never the values themselves.
    key: secretDigest(conn.apiKey),
    gitEnv: req.gitEnv ? secretDigest(JSON.stringify(req.gitEnv)) : null,
  };
  return createHash("sha256").update(JSON.stringify(shape)).digest("hex");
}

export interface SdkRunRequest {
  taskId: string;
  runId: string;
  workspaceId: string;
  /** Canonical absolute path of the opened workspace — the agent's cwd. */
  workspacePath: string;
  mode: TaskMode;
  prompt: string;
  /** Wello catalog model id (e.g. "claude-opus-5"). Defaults to DEFAULT_CODE_MODEL. */
  model?: string;
  /** Reasoning effort: low → max, plus "ultra" (= xhigh + subagent orchestration). */
  effort?: WelloEffort;
  /** Resume this engine session (follow-up turn in the same task). */
  resumeSessionId?: string;
  /**
   * "Edit this turn": resume only up to this engine message uuid and FORK into a
   * fresh session id (the original stays intact). Requires resumeSessionId.
   */
  resumeAtMessageUuid?: string;
  /** User-configured MCP servers (stdio command or remote url), by name. */
  mcpServers?: Record<
    string,
    { command: string; args?: string[] } | { type: "sse" | "http"; url: string }
  >;
  /**
   * Context size (tokens) at which the engine auto-compacts the conversation.
   * 0 = never (the model's full window is used). Absent = the default budget —
   * see DEFAULT_AUTO_COMPACT_WINDOW_TOKENS for why there is one at all.
   */
  autoCompactWindow?: number;
  /**
   * Whether the agent may use the internet (Настройки → Общее → Интернет). false =
   * no web_search tool, WebSearch and WebFetch denied, and the prompt says so.
   * Absent = on.
   */
  webSearch?: boolean;
  /** Local plugin/skill directories to load into the engine. */
  pluginPaths?: string[];
  /**
   * Explicit skill allow-list for `Options.skills` (bundled + user-plugin skills).
   * Always set by the runtime (may be empty) so skills from the host machine's
   * `~/.claude` are never auto-enabled into a run. Undefined = no filter.
   */
  skills?: string[];
  /**
   * Directories outside the project the engine may work in: the app-owned
   * folder with pasted screenshots, plus any folder the user attached to the
   * project («Папки проекта»). Reaching them still goes through the normal
   * permission cards — see `appOwnedDirectories` for the ones that do not.
   */
  additionalDirectories?: string[];
  /**
   * The subset of the above that belongs to the APP, not the user (the pastes
   * folder). Reads there are auto-allowed: opening a screenshot the user just
   * pasted is not a decision worth a card. Attached project folders are NOT in
   * here — they are the user's own files and must not become quieter than the
   * project itself.
   */
  appOwnedDirectories?: string[];
  /**
   * Whether the user trusts this workspace. Trusted folders load PROJECT-level
   * settings (CLAUDE.md, .claude/settings, project commands/skills/hooks) and
   * honor persisted workspace grants; untrusted ones run fully isolated
   * (`settingSources: []`) and never offer «Разрешить для проекта».
   */
  trusted?: boolean;
  /** Capabilities previously granted with «Разрешить для проекта» (trusted only). */
  workspaceGrants?: string[];
  /**
   * Capabilities granted with «Разрешить для задачи» on EARLIER turns of this
   * task. The card promises «до конца этой задачи», and a task spans many
   * turns — without this the grant silently died with the turn's engine and
   * every follow-up re-asked.
   */
  taskGrants?: string[];
  /**
   * Project instructions the runtime injects itself (AGENTS.md — the engine only
   * loads CLAUDE.md natively). Trusted workspaces only; appended to the system
   * prompt as data from the repo.
   */
  projectInstructions?: { file: string; content: string };
  /**
   * The agent's own cross-session notes about this project (app-side storage,
   * trusted workspaces only). Injected into the system prompt; updated by the
   * model through the project_memory tool.
   */
  projectMemory?: string;
  /**
   * GitHub connection status at run start — picks the system-prompt wording
   * (connected: "git push just works"; not: "call github_connect first").
   */
  github?: { connected: boolean; login?: string };
  /**
   * Extra env for the engine subprocess: the app's git credential bridge, so
   * every `git push/pull/fetch` the agent runs against github.com authenticates
   * with the user's stored token (set only when GitHub is connected).
   */
  gitEnv?: Record<string, string>;
}

/** What the github_create_repo tool reports back to the model (runtime-mapped). */
export interface GithubPublishOutcome {
  ok: boolean;
  url?: string;
  fullName?: string;
  pushed?: boolean;
  error?: string;
  nameTaken?: boolean;
}

export interface AgentRunCallbacks {
  /** Every mapped, schema-valid AgentEvent for the timeline/audit. */
  onEvent(event: AgentEvent): void;
  /** Await the user's decision for a pending tool permission. */
  requestPermission(request: PermissionRequest): Promise<PermissionDecision>;
  /** Await the user's answer to a model-initiated clarifying question. */
  requestQuestion(request: QuestionRequest): Promise<QuestionAnswer>;
  /** The user granted a capability for the whole workspace — persist it. */
  onWorkspaceGrant?(capability: string): void;
  /** The user granted a capability «для задачи» — keep it for the task's later turns. */
  onTaskGrant?(capability: string): void;
  /**
   * github_connect: a connect card was shown (the runtime emitted the event);
   * resolves once the user finished/declined the Device Flow — or the run ends.
   */
  requestGithubConnect?(request: { id: string; runId: string }): Promise<{
    connected: boolean;
    login?: string;
  }>;
  /** github_create_repo: create → attach origin → push, via the app's token. */
  createGithubRepo?(input: {
    name: string;
    private: boolean;
    description?: string;
  }): Promise<GithubPublishOutcome>;
  /** preview_look: snapshot the app's preview pane for the model (png path +
   *  page url + console tail); { ok:false } when the pane is closed. */
  capturePreview?(): Promise<PreviewLookOutcome>;
  /** project_memory: persist the agent's project notes (trusted folders only). */
  saveProjectMemory?(content: string): Promise<{ ok: boolean; reason?: string }>;
  /** Optional stderr sink from the Claude Code subprocess (debugging). */
  onLog?(line: string): void;
}

/** Loose views over SDK message content (typed defensively to avoid deep SDK types). */
interface TextBlock {
  type: "text";
  text: string;
}
interface ToolUseBlock {
  type: "tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
}
interface ToolResultBlock {
  type: "tool_result";
  tool_use_id: string;
  is_error?: boolean;
  content?: string | Array<{ type: string; text?: string }>;
}

/** Flatten a tool_result's content to plain text (for failure classification). */
export function toolResultErrorText(block: {
  content?: string | Array<{ type: string; text?: string }>;
}): string {
  const c = block.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((p) => p.text ?? "").join(" ");
  return "";
}
type ContentBlock = TextBlock | ToolUseBlock | ToolResultBlock | { type: string };

interface StreamEventLike {
  type: string;
  delta?: { type?: string; text?: string };
}

/**
 * Per-run mapping state. Background subagents AND workflows get an immediate
 * "launched" ack as their tool_result (the engine runs the Agent/Workflow tools
 * async by default) — the real settle arrives later as a system
 * `task_notification`. The map correlates its task_id back to the launching
 * tool_use id; `result` holds the terminal frame so the run completes once,
 * after the stream closes (a stream with background tasks carries one result
 * frame per notification mini-turn, not just one).
 */
interface RunMapState {
  asyncTasks: Map<string, string>;
  result: { ok: true; summary: string } | { ok: false; code: string } | null;
  /**
   * The run's live plan, rebuilt from the engine's task registry (TaskCreate /
   * TaskUpdate — TaskCreate's id only arrives in its tool_result, so creates
   * park in `pendingCreates` until it lands). Order = creation order.
   */
  plan: {
    order: string[];
    byId: Map<string, { text: string; status: "pending" | "in_progress" | "completed" }>;
    pendingCreates: Map<string, string>;
  };
  /**
   * What the context gauge is allowed to believe. `lastPerCall` is the size of
   * the conversation as of the most recent API call — the only honest figure,
   * since the result frame reports the run's TOTAL (see the `result` case).
   * `apiCalls` counts the calls that produced that total, subagents included.
   */
  context: { lastPerCall: number | null; apiCalls: number };
  /** Whether WE stopped this background command when the turn ended. */
  wasStopped: (taskId: string | undefined) => boolean;
}

/** The engine's tool_result for TaskCreate names the new id: "Task #7 created…". */
export function taskIdFromCreateResult(text: string): string | null {
  const m = /Task\s+#?(\d+)\b/i.exec(text);
  return m ? m[1]! : null;
}

/** Current plan snapshot for a plan.updated event (creation order). */
function planItems(plan: RunMapState["plan"]): Array<{ text: string; status: "pending" | "in_progress" | "completed" }> {
  return plan.order
    .map((id) => plan.byId.get(id))
    .filter((x): x is { text: string; status: "pending" | "in_progress" | "completed" } => Boolean(x));
}

/**
 * The full todo list from a TodoWrite tool input (the engine sends the WHOLE
 * list on every call). Defensive: malformed entries are dropped; null when the
 * input carries no usable list at all.
 */
export function todosFromToolInput(
  input: Record<string, unknown>,
): Array<{ text: string; status: "pending" | "in_progress" | "completed" }> | null {
  const raw = input.todos;
  if (!Array.isArray(raw)) return null;
  const items: Array<{ text: string; status: "pending" | "in_progress" | "completed" }> = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    const text =
      typeof e.content === "string" && e.content.trim()
        ? e.content.trim()
        : typeof e.activeForm === "string" && e.activeForm.trim()
          ? e.activeForm.trim()
          : "";
    if (!text) continue;
    const status =
      e.status === "in_progress" || e.status === "completed" ? e.status : ("pending" as const);
    items.push({ text: text.slice(0, 300), status });
  }
  return items;
}

/**
 * Tokens occupying the context window after ONE API call: fresh input + cache
 * reads/writes + the answer itself. Null when the message carries no usage.
 *
 * Feed it a single call's usage. Feeding it a run total (the `result` frame)
 * returns the sum of every call's context, which is a much larger number that
 * means nothing — the caller there guards against exactly that.
 */
export function contextTokensFromUsage(usage: unknown): number | null {
  if (!usage || typeof usage !== "object") return null;
  const u = usage as Record<string, unknown>;
  const n = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
  const total =
    n(u.input_tokens) +
    n(u.cache_creation_input_tokens) +
    n(u.cache_read_input_tokens) +
    n(u.output_tokens);
  return total > 0 ? total : null;
}

/**
 * What the context gauge may take from a run's `result` frame.
 *
 * ⚠️ That frame's `usage` is the run's TOTAL — every API call the turn made,
 * summed; it is what `total_cost_usd` is computed from. It is NOT the size of
 * the context, and showing it as one multiplies the gauge by the number of
 * steps: an agentic turn of seven calls over a 57K conversation reports ~390K,
 * and the «сожмите контекст» banner then accuses a dialogue that has not grown
 * at all. It looks per-turn in a plain chat only because a plain chat's turn is
 * a single call, which is how it passed review in the first place.
 *
 * So: when the stream gave us per-call usage, that is the truth and this returns
 * null (nothing to add). The total is used only when no call reported usage at
 * all — some engines fill usage on the final frame of a turn and leave the
 * assistant frames at zero (2026-08-07: the gauge never appeared on the GPT
 * family) — and then the total divided by the calls that produced it is an
 * average context rather than a sum of contexts. It errs LOW, the safe direction
 * for a nudge: better late than accusing a short conversation.
 */
export function contextFromRunTotal(
  total: number | null,
  apiCalls: number,
  lastPerCall: number | null,
): number | null {
  if (lastPerCall != null) return null;
  if (total == null || total <= 0) return null;
  return Math.round(total / Math.max(1, apiCalls));
}

/**
 * Engine switches the app sets for every run, unless the user exported their own.
 *
 * - `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS`: newer engines add request fields
 *   that only mean something under a beta header (thinking `display: "updates"`,
 *   deferred tool loading behind ToolSearch, structured output for titles). The
 *   gateway does not forward beta headers, so those fields would reach a model
 *   endpoint that never agreed to them. With the switch the request keeps the
 *   shape engine 0.3.207 sent for months: adaptive thinking, every tool loaded
 *   up front, the same three betas. Checked on the stand 2026-12-15 against
 *   engine 0.3.347.
 * - `CLAUDE_CODE_ENABLE_TODO_TOOLS`: from 0.3.3xx the engine no longer offers
 *   TaskCreate/TaskUpdate/TaskList/TaskGet by default. The plan widget is built
 *   from them, and without them the agent loses its checklist. Same schemas as
 *   in 0.3.207.
 */
export const ENGINE_COMPAT_ENV: Readonly<Record<string, string>> = {
  CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1",
  CLAUDE_CODE_ENABLE_TODO_TOOLS: "1",
};

/**
 * Points the Claude Agent SDK at the Wello gateway and translates its message
 * stream into our typed AgentEvents. The SDK spawns the bundled `claude` binary;
 * all model traffic is routed to Wello via ANTHROPIC_BASE_URL + ANTHROPIC_AUTH_TOKEN
 * (the subprocess env REPLACES process.env, so we spread it and override the auth).
 */
export class SdkAgentSession {
  private readonly conn: WelloConnection;

  constructor(conn: WelloConnection) {
    this.conn = conn;
  }

  private buildEnv(model: string, gitEnv?: Record<string, string>): Record<string, string | undefined> {
    // The engine writes its own User-Agent, so on the gateway a run of ours is
    // indistinguishable from anyone pointing the upstream CLI at the same base
    // URL. This header is how the app names itself; the version tells which
    // build a request came from. `x-wello-client` is the gateway's own contract.
    const label = `wello-code/${this.conn.appVersion ?? "dev"}`;
    const ownHeader = `x-wello-client: ${label}`;
    const existingHeaders = process.env.ANTHROPIC_CUSTOM_HEADERS?.trim();
    return {
      // Engine switches first, so a value the user exported themselves wins.
      ...ENGINE_COMPAT_ENV,
      ...process.env,
      // The GitHub credential bridge (github.com-scoped helper + token) — every
      // git the agent spawns pushes/pulls as the connected account. The token is
      // the user's own and stays out of argv/config values (env only).
      ...(gitEnv ?? {}),
      ANTHROPIC_BASE_URL: codeApiBase(this.conn.baseUrl),
      ANTHROPIC_AUTH_TOKEN: this.conn.apiKey,
      // Force the Bearer scheme (gateway key), never the first-party x-api-key path.
      ANTHROPIC_API_KEY: undefined,
      // Every subagent (built-in Explore/Plan/general-purpose or custom) runs on the
      // model the user picked — built-ins inherit anyway, this closes the gaps
      // (per-invocation overrides, engine defaults on unknown gateway model ids).
      CLAUDE_CODE_SUBAGENT_MODEL: model,
      CLAUDE_AGENT_SDK_CLIENT_APP: label,
      // Keep any header the user configured themselves; ours is appended.
      ANTHROPIC_CUSTOM_HEADERS: existingHeaders ? `${existingHeaders}\n${ownHeader}` : ownHeader,
    };
  }

  /**
   * Everything a turn needs except the message itself: the engine's options, its
   * abort controller, and the in-process tools. Built separately from the turn so
   * it can be built EARLY — see `prepare` and `PreparedEngine`.
   *
   * `live` is what makes that possible: the tool handlers and the event emitter
   * read the current turn's request and callbacks through it instead of closing
   * over one turn's values. Everything else the options bake in (model, folder,
   * mode, skills, connectors) is part of the fingerprint, so a prepared engine is
   * only ever used for a turn it actually matches.
   */
  private build(req: SdkRunRequest, callbacks: AgentRunCallbacks): PreparedEngine {
    const live: LiveTurn = { req, callbacks, correlationId: randomUUID() };
    // Settings → Общее → Интернет. Part of the fingerprint, so fixed for this engine.
    const webSearch = req.webSearch !== false;
    const emit = (type: string, data: unknown): void => {
      live.callbacks.onEvent(
        parseAgentEvent({
          id: randomUUID(),
          schemaVersion: 1,
          type,
          timestamp: new Date().toISOString(),
          correlationId: live.correlationId,
          taskId: live.req.taskId,
          runId: live.req.runId,
          data,
        }),
      );
    };

    const allowedReadRoots = (req.appOwnedDirectories ?? []).map(normalizeDirPrefix);
    // Capabilities granted DURING this run («Разрешить для задачи/проекта») —
    // honored for the rest of the run so a coding session doesn't re-prompt on
    // every edit/command.
    const grantedCaps = new Set<string>();
    // Grants from EARLIER turns are read through the LIVE request, not baked in
    // at build time: a pre-warmed engine was assembled before the latest grant
    // existed, and must still honor it when the turn actually arrives.
    const grantedBefore = (capability: string): boolean =>
      (live.req.taskGrants ?? []).includes(capability) ||
      (live.req.workspaceGrants ?? []).includes(capability);
    const canUseTool: CanUseTool = async (toolName, input) => {
      // Our own question tool is not a privileged action — it just asks the user.
      // Never gate it behind a permission card.
      if (toolName === ASK_TOOL_FQN) return { behavior: "allow", updatedInput: input };
      // The connect tool only SHOWS a card — the user decides there; no extra gate.
      if (toolName === GITHUB_CONNECT_TOOL_FQN) return { behavior: "allow", updatedInput: input };
      // Looking at the app's own preview pane reads nothing of the user's — the
      // pane is already on their screen. Never worth a card.
      if (toolName === PREVIEW_LOOK_TOOL_FQN) return { behavior: "allow", updatedInput: input };
      // Project notes live in APP storage (never the user's repo), only in
      // folders the user explicitly trusted, and show as a visible timeline
      // step — a permission card would be pure friction.
      if (toolName === PROJECT_MEMORY_TOOL_FQN) return { behavior: "allow", updatedInput: input };
      // Plan approval. The ONLY door out of plan mode is this tool (probed live:
      // the engine hard-blocks edits and mutating bash while planning, and
      // consults this callback for ExitPlanMode). It must never be answered by a
      // prior «command» grant — that combination silently ended plan mode and
      // the model went on editing files while the UI still said «План». The
      // card is explicit, and approving it grants nothing else.
      if (toolName === "ExitPlanMode") {
        const card = planApprovalCard(live.req.mode);
        // «Полный доступ»: no card exists for that mode — see planApprovalCard.
        if (!card) return { behavior: "allow", updatedInput: input };
        const permReq: PermissionRequest = {
          id: randomUUID(),
          runId: live.req.runId,
          intentId: randomUUID(),
          capability: "plan",
          risk: "medium",
          reason: card.reason,
          impact: card.impact,
          scope: { workspaceId: live.req.workspaceId },
          allowedDecisions: ["allow_once", "deny"],
        };
        emit("permission.requested", permReq);
        const decision = await live.callbacks.requestPermission(permReq);
        if (decision === "deny") {
          return {
            behavior: "deny",
            message:
              "The user rejected the plan and chose to stay in plan mode. " +
              "Ask what should change, or revise the plan.",
          };
        }
        return { behavior: "allow", updatedInput: input };
      }
      // Creating a repo in the user's GitHub account is a real outward action —
      // its own permission card spells out exactly what will be created.
      if (toolName === GITHUB_CREATE_REPO_TOOL_FQN) {
        const repoName = typeof input.name === "string" ? input.name : "?";
        const isPrivate = input.private !== false;
        const permReq: PermissionRequest = {
          id: randomUUID(),
          runId: live.req.runId,
          intentId: randomUUID(),
          capability: "network",
          risk: "high",
          reason: "Агент хочет создать репозиторий в вашем GitHub.",
          impact: [
            `Создаст ${isPrivate ? "приватный" : "ПУБЛИЧНЫЙ"} репозиторий «${repoName}» в вашем аккаунте GitHub.`,
            "Привяжет его к проекту (origin) и отправит туда текущий код.",
          ],
          scope: { workspaceId: req.workspaceId, host: "github.com" },
          allowedDecisions: ["allow_once", "deny"],
        };
        emit("permission.requested", permReq);
        const decision = await live.callbacks.requestPermission(permReq);
        if (decision === "deny") return { behavior: "deny", message: "The user denied this action." };
        return { behavior: "allow", updatedInput: input };
      }
      // Pure planning/bookkeeping tools change nothing on the machine.
      if (SAFE_ENGINE_TOOLS.has(toolName)) return { behavior: "allow", updatedInput: input };
      const { capability, risk } = classifyTool(toolName);
      // Reading inside an app-owned whitelisted folder (pasted screenshots) never
      // needs a card: the engine's own additionalDirectories check can miss when
      // path forms differ (e.g. Windows 8.3 short names), so we decide here too.
      if (capability === "read" && allowedReadRoots.length > 0) {
        const target = typeof input.file_path === "string" ? input.file_path : undefined;
        if (target && pathInsideRoots(target, allowedReadRoots)) {
          return { behavior: "allow", updatedInput: input };
        }
      }
      // A prior "allow for this task/workspace" on this capability skips the card.
      if (grantedCaps.has(capability) || grantedBefore(capability)) {
        return { behavior: "allow", updatedInput: input };
      }
      // File edits carry a before/after excerpt — approving a write must never
      // be blind (the card used to say only «Изменит файл X»).
      const preview = capability === "write" ? editPreview(toolName, input) : undefined;
      const permReq: PermissionRequest = {
        id: randomUUID(),
        runId: live.req.runId,
        intentId: randomUUID(),
        capability,
        risk,
        reason: PERMISSION_REASON[capability] ?? "Агент запрашивает разрешение на действие.",
        impact: describeImpact(toolName, input),
        ...(preview ? { preview } : {}),
        scope: buildScope(req.workspaceId, req.workspacePath, input),
        // Critical actions never get persistent grants; the workspace-wide grant
        // is offered only in folders the user explicitly trusts.
        allowedDecisions:
          risk === "critical"
            ? ["allow_once", "deny"]
            : req.trusted
              ? ["allow_once", "allow_for_task", "allow_for_workspace", "deny"]
              : ["allow_once", "allow_for_task", "deny"],
      };
      emit("permission.requested", permReq);
      const decision = await live.callbacks.requestPermission(permReq);
      if (decision === "deny") return { behavior: "deny", message: "The user denied this action." };
      // Remember a task/workspace grant so matching later calls don't re-prompt.
      if (decision === "allow_for_task" || decision === "allow_for_workspace") {
        grantedCaps.add(capability);
      }
      // A task grant persists for the task's LATER turns too — the card says
      // «до конца этой задачи», and a task is a whole conversation.
      if (decision === "allow_for_task") live.callbacks.onTaskGrant?.(capability);
      // A workspace grant also persists for the folder's future runs.
      if (decision === "allow_for_workspace") live.callbacks.onWorkspaceGrant?.(capability);
      return { behavior: "allow", updatedInput: input };
    };

    // The engine's own abort. A turn wires its Stop signal to this one (see
    // `run`), which is why it is created here and not per turn.
    const abort = new AbortController();

    // In-process tool the model calls to ask the user a real question. Its handler
    // surfaces the question to the UI and blocks on the answer, which becomes the
    // tool result the model reads.
    const askServer = createSdkMcpServer({
      name: ASK_SERVER,
      version: "1.0.0",
      tools: [
        tool(
          ASK_TOOL,
          "Ask the user one or more clarifying questions with predefined options when you " +
            "need information only they can provide. Returns their selected answers.",
          {
            questions: z
              .array(
                z.object({
                  header: z.string().describe("Short 1–2 word topic label for the question."),
                  question: z.string().describe("The full question, in the user's language."),
                  multiSelect: z
                    .boolean()
                    .optional()
                    .describe(
                      "Set TRUE whenever the user could reasonably pick MORE THAN ONE option " +
                        "(e.g. which areas/features/causes apply, what to include). Only leave " +
                        "false/omitted for a genuinely single-choice question (one direction, " +
                        "yes/no, pick the single best). When in doubt and several answers could " +
                        "co-apply, prefer true.",
                    ),
                  options: z
                    .array(
                      z.object({
                        label: z.string(),
                        description: z.string().optional(),
                      }),
                    )
                    .min(2)
                    .max(4)
                    .describe("2–4 mutually distinct choices."),
                }),
              )
              .min(1)
              .max(3),
          },
          async (args) => {
            const request: QuestionRequest = {
              id: randomUUID(),
              runId: live.req.runId,
              questions: (args.questions as Question[]).map((q) => ({
                header: q.header,
                question: q.question,
                multiSelect: q.multiSelect ?? false,
                options: q.options,
              })),
            };
            emit("question.requested", request);
            const answer = await live.callbacks.requestQuestion(request);
            return { content: [{ type: "text", text: formatAnswer(request, answer) }] };
          },
        ),
        // Not registered at all when the user switched the internet off: a tool
        // that answers "disabled" still invites the model to keep trying it.
        ...(webSearch
          ? [
              tool(
                WEB_SEARCH_TOOL,
                "Search the web for current information. Returns titles, URLs and snippets; " +
                  "use WebFetch afterwards to read a specific page in full.",
                {
                  query: z.string().min(1).max(400).describe("The search query."),
                },
                async (args) => {
                  const outcome = await gatewayWebSearch(
                    codeApiBase(this.conn.baseUrl),
                    this.conn.apiKey,
                    String(args.query),
                  );
                  if (!outcome.ok) {
                    return { content: [{ type: "text", text: outcome.error }], isError: true };
                  }
                  return {
                    content: [
                      { type: "text", text: formatWebSearchHits(String(args.query), outcome.hits) },
                    ],
                  };
                },
              ),
            ]
          : []),
        tool(
          PREVIEW_LOOK_TOOL,
          "Capture what the app's built-in browser preview pane currently shows: saves a " +
            "screenshot to a readable file path (Read it to SEE the page) and returns the " +
            "page URL plus recent browser-console warnings/errors. Use it to verify your own " +
            "UI changes and to diagnose runtime errors on the page.",
          {},
          async () => {
            const outcome = live.callbacks.capturePreview
              ? await live.callbacks.capturePreview()
              : null;
            const { text, isError } = formatPreviewLook(outcome);
            return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
          },
        ),
        tool(
          PROJECT_MEMORY_TOOL,
          "Replace your cross-session notes about THIS project (stored by the app, shown to " +
            "you at the start of every session here). Write the COMPLETE new note text — it " +
            "replaces what you had. Keep it short and durable: decisions, conventions, " +
            "gotchas, user preferences.",
          {
            content: z
              .string()
              .max(PROJECT_MEMORY_MAX_CHARS)
              .describe(
                "The full new note text (empty string clears the notes). " +
                  `Hard cap ${PROJECT_MEMORY_MAX_CHARS} characters — tighten, don't truncate.`,
              ),
          },
          async (args) => {
            if (!live.callbacks.saveProjectMemory) {
              return {
                content: [{ type: "text", text: "Project memory is unavailable in this build." }],
                isError: true,
              };
            }
            const res = await live.callbacks.saveProjectMemory(String(args.content ?? ""));
            if (!res.ok) {
              const text =
                res.reason === "untrusted"
                  ? "Project memory is disabled in restricted (untrusted) folders."
                  : res.reason === "too_long"
                    ? `The notes exceed ${PROJECT_MEMORY_MAX_CHARS} characters — write a tighter version.`
                    : "Failed to save the project notes.";
              return { content: [{ type: "text", text }], isError: true };
            }
            return {
              content: [
                {
                  type: "text",
                  text:
                    "Project notes saved. They will be in your context from the NEXT turn on " +
                    "(this turn still carries the previous version).",
                },
              ],
            };
          },
        ),
        tool(
          GITHUB_CONNECT_TOOL,
          "Connect the user's GitHub account to this app: shows a one-click connect card in " +
            "the chat and waits for the user to finish (or decline). Call this when a task " +
            "needs GitHub and it is not connected — never send the user to gh auth login.",
          {},
          async () => {
            if (!live.callbacks.requestGithubConnect) {
              return {
                content: [{ type: "text", text: "GitHub integration is unavailable in this build." }],
                isError: true,
              };
            }
            const result = await live.callbacks.requestGithubConnect({ id: randomUUID(), runId: live.req.runId });
            if (!result.connected) {
              return {
                content: [
                  {
                    type: "text",
                    text:
                      "The user declined to connect GitHub (or closed the card). Do not retry " +
                      "immediately — continue without GitHub or ask how they want to proceed.",
                  },
                ],
              };
            }
            return {
              content: [
                {
                  type: "text",
                  text:
                    `GitHub is now connected as "${result.login ?? "?"}". Use ` +
                    `${GITHUB_CREATE_REPO_TOOL} to create-and-publish a repository (it pushes ` +
                    "through the app and works right away). Plain `git push` becomes " +
                    "authenticated from the NEXT user message — within this turn rely on the " +
                    "tool's built-in push instead of running git push yourself.",
                },
              ],
            };
          },
        ),
        tool(
          GITHUB_CREATE_REPO_TOOL,
          "Create a GitHub repository under the connected user's account, attach it as " +
            "`origin` and push the current branch — the standard way to publish this project " +
            "to GitHub. Commit local changes first; requires GitHub connected (github_connect).",
          {
            name: z
              .string()
              .min(1)
              .max(100)
              .describe("Repository name (ASCII letters/digits/._- ; GitHub dash-normalizes the rest)."),
            private: z
              .boolean()
              .optional()
              .describe("Private repository (DEFAULT true). Only pass false when the user explicitly asked for a public repo."),
            description: z.string().max(300).optional().describe("Short repository description."),
          },
          async (args) => {
            if (!live.callbacks.createGithubRepo) {
              return {
                content: [{ type: "text", text: "GitHub integration is unavailable in this build." }],
                isError: true,
              };
            }
            const res = await live.callbacks.createGithubRepo({
              name: String(args.name),
              private: args.private !== false,
              ...(args.description ? { description: String(args.description) } : {}),
            });
            if (!res.ok) {
              const hint = res.nameTaken
                ? " Pick a different repository name and call the tool again."
                : "";
              return {
                content: [{ type: "text", text: `Failed: ${res.error ?? "unknown error"}.${hint}` }],
                isError: true,
              };
            }
            const pushNote = res.pushed
              ? "The current branch is pushed — the code is on GitHub."
              : "The repository is created and attached as `origin`, but nothing is pushed yet" +
                (res.error ? ` (${res.error})` : "") +
                " — commit, then push with `git push -u origin HEAD`.";
            return {
              content: [
                {
                  type: "text",
                  text: `Repository ${res.fullName ?? ""} created: ${res.url ?? ""}. ${pushNote}`,
                },
              ],
            };
          },
        ),
      ],
    });

    const permissionMode = sdkPermissionMode(req.mode);
    const model = engineModelId(req.model ?? DEFAULT_CODE_MODEL);
    const { engineEffort, thinkingBudget, ultra } = resolveEffort(req.effort);
    // Self-injected project instructions (AGENTS.md): the engine only loads
    // CLAUDE.md natively, so the runtime reads AGENTS.md and appends it here.
    const baseAppend = `${baseSystemAppend(webSearch)}\n\n${githubSystemAppend(req.github, Boolean(req.gitEnv))}\n\n${projectMemoryAppend(req.projectMemory)}`;
    const systemAppend = composeSystemAppend({
      base: baseAppend,
      ultra,
      projectInstructions: req.projectInstructions,
    });
    const options: Options = {
      cwd: req.workspacePath,
      model,
      // Top of the scale rides a bounded `thinking` budget instead of raw
      // `effort` (which overthinks skill-heavy turns forever) — see resolveEffort.
      // Exactly one of these is set; they are mutually exclusive.
      ...(engineEffort ? { effort: engineEffort } : {}),
      ...(thinkingBudget
        ? { thinking: { type: "enabled" as const, budgetTokens: thinkingBudget } }
        : {}),
      env: this.buildEnv(model, req.gitEnv),
      abortController: abort,
      includePartialMessages: true,
      // Full subagent conversations (text with parent_tool_use_id) feed the
      // nested transcripts in the Subagents panel.
      forwardSubagentText: true,
      // Trusted workspaces get the full Claude Code experience: CLAUDE.md,
      // .claude/settings(.local).json, project commands/skills/hooks. Untrusted
      // ones stay isolated — repo-supplied settings are an RCE surface (hooks,
      // permission allow-lists), so nothing project-level loads before the user
      // trusts the folder. The 'user' source (host ~/.claude) is never loaded.
      settingSources: req.trusted ? ["project", "local"] : [],
      settings: runSettings(req.autoCompactWindow, ultra),
      systemPrompt: {
        type: "preset",
        preset: "claude_code",
        append: systemAppend,
      },
      permissionMode,
      ...(permissionMode === "bypassPermissions" ? { allowDangerouslySkipPermissions: true } : {}),
      ...(req.resumeSessionId ? { resume: req.resumeSessionId } : {}),
      // Edit-a-turn: load the conversation only up to the anchor message and
      // fork to a new session id — the pre-edit history stays untouched.
      ...(req.resumeSessionId && req.resumeAtMessageUuid
        ? { resumeSessionAt: req.resumeAtMessageUuid, forkSession: true }
        : {}),
      mcpServers: { ...(req.mcpServers ?? {}), [ASK_SERVER]: askServer },
      ...(req.pluginPaths && req.pluginPaths.length > 0
        ? { plugins: req.pluginPaths.map((path) => ({ type: "local" as const, path })) }
        : {}),
      // Explicit skill filter: only the listed skills load. Set even when empty so
      // the engine never auto-enables skills discovered under the host `~/.claude`.
      ...(req.skills ? { skills: req.skills } : {}),
      ...(req.additionalDirectories && req.additionalDirectories.length > 0
        ? { additionalDirectories: req.additionalDirectories }
        : {}),
      // The built-in question tool no-ops headlessly; ours replaces it.
      // WebSearch is NOT disallowed here on purpose: a deny rule reads to the
      // model as "web search is forbidden" and it refuses our web_search too
      // (seen live) — the system-append steers it away instead, and an
      // accidental WebSearch call just upstream-errors and self-corrects.
      // With the internet switched off that reading is exactly the point, so both
      // of the engine's web tools are denied outright.
      disallowedTools: webSearchDisallowedTools(webSearch),
      stderr: (data) => live.callbacks.onLog?.(data),
      canUseTool,
    };

    return { fingerprint: engineFingerprint(req, this.conn), options, live, abort, emit, warm: null };
  }

  /**
   * Spawn the engine NOW, without a message, so the next turn does not pay for it.
   *
   * Measured on this app (Windows, live gateway, 2026-08-02): between pressing
   * Send and the first byte leaving for the gateway there were 2.3–3.7 seconds,
   * on EVERY turn — the engine process starting and running its initialize
   * handshake. The user reads that as "долго думает"; nothing is even asked yet.
   *
   * The SDK's `startup()` does exactly that handshake ahead of time. The caller
   * warms while the user is typing, so the process is ready when they hit Send —
   * and closes it again when they don't (see the runtime's idle timer), because
   * an idle engine is a few hundred megabytes.
   */
  async prepare(req: SdkRunRequest, callbacks: AgentRunCallbacks): Promise<PreparedEngine> {
    const prepared = this.build(req, callbacks);
    prepared.warm = await startup({ options: prepared.options });
    return prepared;
  }

  /** The fingerprint a prepared engine must match to be usable for `req`. */
  fingerprintFor(req: SdkRunRequest): string {
    return engineFingerprint(req, this.conn);
  }

  /**
   * Run one turn. `prepared` is a warmed engine from {@link prepare} whose
   * fingerprint matches; without one the engine is built and started here, as
   * before. Either way the turn's own semantics — permission cards, cancellation,
   * event mapping — are identical.
   */
  async run(
    req: SdkRunRequest,
    callbacks: AgentRunCallbacks,
    signal: AbortSignal,
    prepared?: PreparedEngine,
  ): Promise<void> {
    const engine = prepared ?? this.build(req, callbacks);
    // A prepared engine was built for an earlier moment: this turn's request,
    // callbacks and correlation id become the ones its tools and events use.
    engine.live.req = req;
    engine.live.callbacks = callbacks;
    engine.live.correlationId = randomUUID();
    const { emit, abort, options } = engine;

    const input = new RunInput(req.prompt);
    let stream: Query | null = null;
    const onAbort = (): void => {
      if (!stream) {
        abort.abort();
        return;
      }
      void input.interrupt(stream).finally(() => abort.abort());
    };
    if (signal.aborted) abort.abort();
    else signal.addEventListener("abort", onAbort, { once: true });

    emit("run.status_changed", { from: "draft", to: req.mode === "plan" ? "planning" : "working" });

    let currentMessageId: string | null = null;
    const mapState: RunMapState = {
      asyncTasks: new Map(),
      result: null,
      plan: { order: [], byId: new Map(), pendingCreates: new Map() },
      context: { lastPerCall: null, apiCalls: 0 },
      wasStopped: (taskId) => input.wasStopped(taskId),
    };

    try {
      stream = engine.warm
        ? engine.warm.query(input.messages())
        : query({ prompt: input.messages(), options });
      for await (const msg of stream) {
        if (abort.signal.aborted) break;
        // Also while a cancelled turn is winding down: the engine answers the
        // interrupt through this stream, and `abort` follows right after.
        input.observe(msg, stream);
        if (signal.aborted) continue;
        currentMessageId = this.mapMessage(msg, emit, currentMessageId, req, mapState);
      }
      if (signal.aborted) {
        emit("run.status_changed", { from: "working", to: "cancelled", reason: "cancelled by user" });
      } else if (mapState.result && !mapState.result.ok) {
        emit("run.failed", classifyFailure(mapState.result.code ?? ""));
      } else {
        // Emitted only once the stream has fully drained: with background subagents
        // the engine sends a result frame per mini-turn, and completing on the first
        // one would freeze still-running agents into a premature "done".
        emit("run.completed", { summary: mapState.result?.summary ?? "Finished." });
      }
    } catch (err) {
      if (signal.aborted) {
        emit("run.status_changed", { from: "working", to: "cancelled", reason: "cancelled by user" });
      } else {
        emit("run.failed", classifyFailure(err instanceof Error ? err.message : String(err)));
      }
    } finally {
      input.dispose();
      signal.removeEventListener("abort", onAbort);
    }
  }

  /** Map one SDK message to zero or more AgentEvents. Returns the current message id. */
  private mapMessage(
    msg: SDKMessage,
    emit: (type: string, data: unknown) => void,
    currentMessageId: string | null,
    req: SdkRunRequest,
    mapState: RunMapState,
  ): string | null {
    switch (msg.type) {
      case "system": {
        // The init message carries the engine session id — the handle for resuming
        // this conversation on the next turn.
        const sys = msg as {
          subtype?: string;
          session_id?: string;
          tool_use_id?: string;
          task_id?: string;
          status?: string;
          summary?: string;
        };
        const taskToolId = (): string | undefined =>
          sys.tool_use_id ?? (sys.task_id ? mapState.asyncTasks.get(sys.task_id) : undefined);
        if (sys.subtype === "init" && sys.session_id) {
          emit("run.session_started", { sessionId: sys.session_id });
        } else if (sys.subtype === "api_retry") {
          // The engine hit a retryable API error and is backing off. Without
          // this frame the UI shows a plain «Думает…» through the WHOLE retry
          // loop — over a flaky upstream that is minutes of apparent hang.
          const r = msg as {
            attempt?: number;
            max_retries?: number;
            retry_delay_ms?: number;
            error_status?: number | null;
          };
          emit("run.retrying", {
            attempt: typeof r.attempt === "number" ? r.attempt : 0,
            maxRetries: typeof r.max_retries === "number" ? r.max_retries : 0,
            delayMs: typeof r.retry_delay_ms === "number" ? r.retry_delay_ms : 0,
            ...(typeof r.error_status === "number" ? { status: r.error_status } : {}),
          });
        } else if (sys.subtype === "permission_denied") {
          // The engine refused the call on its own — the «Авто» classifier, a
          // deny rule, or a non-asking mode — so our permission card never ran.
          // Nothing about that reached the user before: the step stopped and the
          // model wrote prose about being «blocked by a classifier», which reads
          // as the app breaking (reported 2026-08-07). Name it, and mark the
          // step denied so it does not sit as «выполняется» forever.
          const d = msg as {
            tool_name?: string;
            tool_use_id?: string;
            decision_reason_type?: string;
            decision_reason?: string;
            message?: string;
          };
          const toolName = d.tool_name ?? "";
          const reason = engineReasonForUser(d.decision_reason ?? d.message);
          emit("permission.auto_denied", {
            summary: toolName ? summarizeTool(toolName, {}) : "Действие агента",
            ...(d.decision_reason_type ? { source: d.decision_reason_type } : {}),
            ...(reason ? { reason } : {}),
          });
          if (d.tool_use_id) emit("tool.updated", { id: d.tool_use_id, status: "denied" });
        } else if (sys.subtype === "task_notification") {
          // The REAL settle of a background subagent or workflow (its tool_result
          // was only a launch ack — see case "user").
          const toolId = taskToolId();
          // A command we stopped at the end of the turn did not fail: its step
          // already says it was started, and stays as it is.
          if (toolId && !mapState.wasStopped(sys.task_id)) {
            emit("tool.updated", {
              id: toolId,
              status: sys.status === "completed" ? "succeeded" : "failed",
            });
          }
        } else if (sys.subtype === "task_progress") {
          // Workflow ticks carry the full agent roster — the live fleet view.
          const agents = workflowProgressAgents(msg);
          const toolId = taskToolId();
          if (agents && toolId) {
            emit("workflow.progress", {
              toolUseId: toolId,
              ...(sys.summary ? { summary: sys.summary } : {}),
              agents,
            });
          }
        }
        return currentMessageId;
      }
      case "stream_event": {
        // Subagent streams carry parent_tool_use_id — they must never leak into the
        // main answer; their content arrives via the complete assistant messages.
        if ((msg as { parent_tool_use_id?: string | null }).parent_tool_use_id) {
          return currentMessageId;
        }
        const evt = msg.event as unknown as StreamEventLike;
        if (evt.type === "message_start") return randomUUID();
        if (evt.type === "content_block_delta" && evt.delta?.type === "text_delta") {
          const id = currentMessageId ?? randomUUID();
          emit("message.delta", { messageId: id, text: evt.delta.text ?? "" });
          return id;
        }
        return currentMessageId;
      }
      case "assistant": {
        const parentToolUseId = (msg as { parent_tool_use_id?: string | null }).parent_tool_use_id;
        const content = msg.message.content as unknown as ContentBlock[];
        // One assistant message = one API call, subagents included. Counted here
        // only so the result frame's total can be read back as an average.
        mapState.context.apiCalls += 1;
        // A subagent's turn: feed its texts/tool calls into that agent's transcript.
        if (parentToolUseId) {
          for (const block of content) {
            if (block.type === "text") {
              const text = (block as TextBlock).text;
              if (text.trim()) {
                emit("subagent.message", { toolUseId: parentToolUseId, text, entry: "text" });
              }
            } else if (block.type === "tool_use") {
              const tu = block as ToolUseBlock;
              emit("subagent.message", {
                toolUseId: parentToolUseId,
                text: summarizeTool(tu.name, tu.input),
                entry: "tool",
              });
            }
          }
          return currentMessageId;
        }
        // Live context gauge: this CALL's usage is the size of the conversation
        // right now — its input legs are the whole prompt that was just sent.
        const usedTokens = contextTokensFromUsage((msg.message as { usage?: unknown }).usage);
        if (usedTokens != null) {
          mapState.context.lastPerCall = usedTokens;
          emit("run.context", { usedTokens });
        }
        const id = currentMessageId ?? randomUUID();
        const texts: string[] = [];
        for (const block of content) {
          if (block.type === "tool_use") {
            const tu = block as ToolUseBlock;
            // The question tool is surfaced by its own card, not as a timeline step.
            if (tu.name === ASK_TOOL_FQN) continue;
            // Same for github_connect — the chat renders its own connect card.
            if (tu.name === GITHUB_CONNECT_TOOL_FQN) continue;
            // The todo list feeds the plan widget instead of a raw tool step.
            // Old engines: TodoWrite carries the whole list at once.
            if (tu.name === "TodoWrite") {
              const items = todosFromToolInput(tu.input);
              if (items) emit("plan.updated", { items });
              continue;
            }
            if (tu.name === "TodoRead") continue; // pure bookkeeping — not a step
            // Current engines: a Task* registry. TaskCreate's id only arrives in
            // its tool_result (handled in case "user"); updates apply right away.
            if (tu.name === "TaskCreate") {
              const subject = typeof tu.input.subject === "string" ? tu.input.subject.trim() : "";
              if (subject) mapState.plan.pendingCreates.set(tu.id, subject.slice(0, 300));
              continue;
            }
            if (tu.name === "TaskUpdate") {
              const id = typeof tu.input.taskId === "string" ? tu.input.taskId : null;
              const entry = id ? mapState.plan.byId.get(id) : undefined;
              if (id && entry) {
                if (typeof tu.input.subject === "string" && tu.input.subject.trim()) {
                  entry.text = tu.input.subject.trim().slice(0, 300);
                }
                const status = tu.input.status;
                if (status === "deleted") {
                  mapState.plan.byId.delete(id);
                  mapState.plan.order = mapState.plan.order.filter((x) => x !== id);
                } else if (
                  status === "pending" ||
                  status === "in_progress" ||
                  status === "completed"
                ) {
                  entry.status = status;
                }
                emit("plan.updated", { items: planItems(mapState.plan) });
              }
              continue;
            }
            if (tu.name === "TaskList" || tu.name === "TaskGet") continue; // reads — not steps
            const { risk } = classifyTool(tu.name);
            const call: ToolCall = {
              id: tu.id,
              runId: req.runId,
              intent: toToolIntent(tu.name, tu.input, req.workspacePath),
              summary: summarizeTool(tu.name, tu.input),
              status: "running",
              risk,
              idempotencyKey: tu.id,
            };
            emit("tool.requested", call);
          } else if (block.type === "text") {
            texts.push((block as TextBlock).text);
          }
        }
        if (texts.length > 0) {
          const sdkUuid = (msg as { uuid?: string }).uuid;
          emit("message.completed", {
            messageId: id,
            summary: texts.join(""),
            // The engine's message uuid anchors "edit this turn" (resumeSessionAt).
            ...(typeof sdkUuid === "string" && sdkUuid ? { sdkUuid } : {}),
          });
        }
        return null;
      }
      case "user": {
        // A subagent's own tool results carry parent_tool_use_id — their internal
        // tool ids never belong to the main timeline.
        if ((msg as { parent_tool_use_id?: string | null }).parent_tool_use_id) {
          return currentMessageId;
        }
        // Background launch ack: the Agent/Workflow tool "succeeds" instantly while
        // the work continues — task_notification is the authoritative settle. Agent
        // acks carry `agentId`, workflow acks carry `taskId`; notifications may
        // reference either, so both keys map to the launching tool_use id.
        const launch = (msg as { tool_use_result?: { status?: string; agentId?: string; taskId?: string } })
          .tool_use_result;
        const isAsyncLaunch =
          launch?.status === "async_launched" || launch?.status === "remote_launched";
        const content = msg.message.content;
        if (Array.isArray(content)) {
          for (const raw of content as unknown as ContentBlock[]) {
            if (raw.type === "tool_result") {
              const tr = raw as ToolResultBlock;
              // A parked TaskCreate settles: its result names the new task id —
              // the plan gains the item (in creation order).
              const createdSubject = mapState.plan.pendingCreates.get(tr.tool_use_id);
              if (createdSubject !== undefined) {
                mapState.plan.pendingCreates.delete(tr.tool_use_id);
                const id = tr.is_error ? null : taskIdFromCreateResult(toolResultErrorText(tr));
                if (id && !mapState.plan.byId.has(id)) {
                  mapState.plan.byId.set(id, { text: createdSubject, status: "pending" });
                  mapState.plan.order.push(id);
                  emit("plan.updated", { items: planItems(mapState.plan) });
                }
                continue;
              }
              if (isAsyncLaunch && !tr.is_error) {
                if (launch?.agentId) mapState.asyncTasks.set(launch.agentId, tr.tool_use_id);
                if (launch?.taskId) mapState.asyncTasks.set(launch.taskId, tr.tool_use_id);
                continue;
              }
              const status = tr.is_error
                ? classifyToolFailure(toolResultErrorText(tr))
                : "succeeded";
              emit("tool.updated", { id: tr.tool_use_id, status });
            }
          }
        }
        return currentMessageId;
      }
      case "result": {
        // Recorded, not emitted: streams with background subagents contain a result
        // frame per mini-turn — run() emits the terminal event once, after the loop.
        if (msg.subtype === "success") {
          mapState.result = { ok: true, summary: msg.result || "Done." };
        } else {
          // Error frames carry the actual error texts in `errors` — without them
          // classifyFailure only sees the subtype ("error_during_execution") and
          // every upstream 503 collapsed into the generic «произошла ошибка».
          const rawErrors = (msg as { errors?: unknown }).errors;
          const texts = Array.isArray(rawErrors)
            ? rawErrors.filter((e): e is string => typeof e === "string")
            : [];
          mapState.result = { ok: false, code: [msg.subtype, ...texts].join(" — ") };
        }
        // The gauge's number after the turn. The result frame carries a RUN TOTAL,
        // not a context size — contextFromRunTotal is where that is spelled out.
        const fromTotal = contextFromRunTotal(
          contextTokensFromUsage((msg as { usage?: unknown }).usage),
          mapState.context.apiCalls,
          mapState.context.lastPerCall,
        );
        if (fromTotal != null) emit("run.context", { usedTokens: fromTotal });
        const modelUsage = (msg as { modelUsage?: Record<string, { contextWindow?: number }> })
          .modelUsage;
        const windowTokens = Object.values(modelUsage ?? {}).reduce(
          (max, m) =>
            typeof m?.contextWindow === "number" && m.contextWindow > max ? m.contextWindow : max,
          0,
        );
        if (windowTokens > 0) emit("run.context", { windowTokens });
        return currentMessageId;
      }
      default:
        return currentMessageId;
    }
  }
}

/** Our TaskMode → the engine's permission mode ("ask"/"build" are legacy aliases). */
function sdkPermissionMode(mode: TaskMode): PermissionMode {
  switch (mode) {
    case "plan":
      return "plan";
    case "acceptEdits":
      return "acceptEdits";
    case "auto":
      return "auto";
    case "bypass":
      return "bypassPermissions";
    default:
      return "default";
  }
}

/** Render the user's answer as the plain-text tool result the model reads back. */
function formatAnswer(request: QuestionRequest, answer: QuestionAnswer): string {
  if (answer.skipped) {
    return "The user skipped these questions. Proceed with sensible defaults and your best judgment.";
  }
  const lines = request.questions.map((q, i) => {
    const reply = answer.answers[i];
    const parts = [...(reply?.selected ?? [])];
    if (reply?.custom) parts.push(reply.custom);
    const value = parts.length > 0 ? parts.join(", ") : "(no answer)";
    return `${q.header}: ${value}`;
  });
  return `The user answered:\n${lines.join("\n")}`;
}

/** Case/separator-insensitive path form for prefix checks (Windows-friendly). */
export function normalizePath(p: string): string {
  return p.replace(/\\/g, "/").toLowerCase();
}

/** A directory as a normalized prefix that only matches whole path segments. */
export function normalizeDirPrefix(p: string): string {
  const n = normalizePath(p);
  return n.endsWith("/") ? n : `${n}/`;
}

/**
 * True when `target` lies inside one of the normalized root prefixes. We do not
 * resolve the filesystem, so any `.`/`..` segment (which could escape the root
 * after resolution) disqualifies the fast path — the permission card decides then.
 */
export function pathInsideRoots(target: string, roots: string[]): boolean {
  const n = normalizePath(target);
  if (n.split("/").some((seg) => seg === ".." || seg === ".")) return false;
  return roots.some((root) => n.startsWith(root));
}

function buildScope(workspaceId: string, cwd: string, input: Record<string, unknown>): PermissionScope {
  const scope: PermissionScope = { workspaceId };
  const filePath = typeof input.file_path === "string" ? input.file_path : undefined;
  const command = typeof input.command === "string" ? input.command : undefined;
  const url = typeof input.url === "string" ? input.url : undefined;
  if (filePath) scope.paths = [filePath];
  if (command) {
    scope.argv = [command];
    scope.cwd = cwd;
  }
  if (url) {
    try {
      scope.host = new URL(url).host;
    } catch {
      /* leave host unset */
    }
  }
  return scope;
}
