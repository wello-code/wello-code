import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { INTERRUPT_MS, RunInput, SHELL_GRACE_MS, type RunControls } from "./run-input";

const init = { type: "system", subtype: "init" } as unknown as SDKMessage;
const result = { type: "result", subtype: "success" } as unknown as SDKMessage;
const tasks = (...list: Array<[id: string, type: string, ambient?: boolean]>): SDKMessage =>
  ({
    type: "system",
    subtype: "background_tasks_changed",
    tasks: list.map(([task_id, task_type, ambient]) => ({ task_id, task_type, ambient })),
  }) as unknown as SDKMessage;

function setup(
  stopTask: (id: string) => Promise<void> = () => Promise.resolve(),
  interrupt: () => Promise<unknown> = () => Promise.resolve(),
) {
  const controls = {
    stopTask: vi.fn(stopTask),
    interrupt: vi.fn(interrupt),
    close: vi.fn(),
  } satisfies RunControls;
  const input = new RunInput("привет");
  const feed = (...msgs: SDKMessage[]): void => msgs.forEach((m) => input.observe(m, controls));
  let open = true;
  const reading = (async () => {
    const seen = [];
    for await (const m of input.messages()) seen.push(m);
    open = false;
    return seen;
  })();
  const isOpen = async (): Promise<boolean> => {
    await vi.advanceTimersByTimeAsync(0);
    return open;
  };
  return { controls, input, feed, isOpen, reading };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("RunInput", () => {
  it("sends the prompt once and ends an ordinary turn with its answer, without a wait", async () => {
    const t = setup();
    t.feed(init);
    expect(await t.isOpen()).toBe(true);
    t.feed(result);
    expect(await t.isOpen()).toBe(false);
    const seen = await t.reading;
    expect(seen).toHaveLength(1);
    expect(seen[0]!.message.content).toEqual([{ type: "text", text: "привет" }]);
  });

  it("stops a command left behind after the grace period and ends the turn", async () => {
    const t = setup();
    t.feed(init, tasks(["a", "local_bash"]), result);
    await vi.advanceTimersByTimeAsync(SHELL_GRACE_MS - 1);
    expect(t.controls.stopTask).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(t.controls.stopTask.mock.calls).toEqual([["a"]]);
    expect(t.input.wasStopped("a")).toBe(true);
    expect(t.input.wasStopped("b")).toBe(false);
    t.feed(tasks());
    expect(await t.isOpen()).toBe(false);
    expect(t.controls.close).not.toHaveBeenCalled();
  });

  it("never stops anything while the model is answering a wake-up", async () => {
    const t = setup();
    t.feed(init, tasks(["a", "local_bash"], ["b", "local_bash"]), result);
    await vi.advanceTimersByTimeAsync(1_000);
    t.feed(tasks(["b", "local_bash"]), init);
    await vi.advanceTimersByTimeAsync(SHELL_GRACE_MS * 10);
    expect(t.controls.stopTask).not.toHaveBeenCalled();
    t.feed(result);
    await vi.advanceTimersByTimeAsync(SHELL_GRACE_MS);
    expect(t.controls.stopTask.mock.calls).toEqual([["b"]]);
  });

  it.each(["local_agent", "local_workflow", "in_process_teammate"])(
    "waits for %s however long it takes, the shells beside it included",
    async (type) => {
      const t = setup();
      t.feed(init, tasks(["w", type], ["a", "local_bash"]), result);
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(t.controls.stopTask).not.toHaveBeenCalled();
      expect(await t.isOpen()).toBe(true);
    },
  );

  it("leaves room for the turn that reports the last finished task", async () => {
    const t = setup();
    t.feed(init, tasks(["w", "local_agent"]), result, tasks());
    expect(await t.isOpen()).toBe(true);
    t.feed(init);
    await vi.advanceTimersByTimeAsync(SHELL_GRACE_MS * 3);
    expect(await t.isOpen()).toBe(true);
    t.feed(result);
    expect(await t.isOpen()).toBe(false);
  });

  it("ends when the last task finishes and no turn follows", async () => {
    const t = setup();
    t.feed(init, tasks(["w", "local_agent"]), result, tasks());
    await vi.advanceTimersByTimeAsync(SHELL_GRACE_MS);
    expect(await t.isOpen()).toBe(false);
  });

  it("does not wait for ambient tasks", async () => {
    const t = setup();
    t.feed(init, tasks(["x", "local_bash", true]), result);
    expect(await t.isOpen()).toBe(false);
  });

  it("closes the engine when it refuses or ignores the stop", async () => {
    const refused = setup(() => Promise.reject(new Error("no")));
    refused.feed(init, tasks(["a", "local_bash"]), result);
    await vi.advanceTimersByTimeAsync(SHELL_GRACE_MS);
    expect(refused.controls.close).toHaveBeenCalledOnce();
    refused.input.dispose();

    const ignored = setup();
    ignored.feed(init, tasks(["a", "local_bash"]), result);
    await vi.advanceTimersByTimeAsync(SHELL_GRACE_MS * 2);
    expect(ignored.controls.close).toHaveBeenCalledOnce();
  });

  it("closes the engine when a late turn leaves a shell after the input has ended", async () => {
    const t = setup();
    t.feed(init, result);
    expect(await t.isOpen()).toBe(false);
    t.feed(init, tasks(["a", "local_bash"]), result);
    await vi.advanceTimersByTimeAsync(SHELL_GRACE_MS);
    expect(t.controls.close).toHaveBeenCalledOnce();
    expect(t.controls.stopTask).not.toHaveBeenCalled();
  });

  it("does nothing after the turn is over", async () => {
    const t = setup();
    t.feed(init, tasks(["a", "local_bash"]), result);
    t.input.dispose();
    await vi.advanceTimersByTimeAsync(SHELL_GRACE_MS * 4);
    expect(t.controls.stopTask).not.toHaveBeenCalled();
    expect(t.controls.close).not.toHaveBeenCalled();
    expect(await t.isOpen()).toBe(false);
  });

  it("interrupts the engine on «Стоп», with or without background work", async () => {
    const busy = setup();
    busy.feed(init, tasks(["a", "local_bash"], ["w", "local_agent"]));
    await busy.input.interrupt(busy.controls);
    expect(busy.controls.interrupt).toHaveBeenCalledOnce();

    const plain = setup();
    plain.feed(init);
    await plain.input.interrupt(plain.controls);
    expect(plain.controls.interrupt).toHaveBeenCalledOnce();
  });

  it("never holds «Стоп»: not for a silent engine, a failing one or a closed input", async () => {
    const silent = setup(undefined, () => new Promise(() => undefined));
    silent.feed(init);
    let done = false;
    void silent.input.interrupt(silent.controls).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(INTERRUPT_MS - 1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(true);

    const failing = setup(undefined, () => Promise.reject(new Error("no")));
    failing.feed(init);
    await expect(failing.input.interrupt(failing.controls)).resolves.toBeUndefined();

    const closed = setup();
    closed.feed(init, result);
    await closed.input.interrupt(closed.controls);
    expect(closed.controls.interrupt).not.toHaveBeenCalled();
  });
});
