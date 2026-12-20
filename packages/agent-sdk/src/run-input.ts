import type { SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";

/**
 * One turn's input, kept open until the turn is really over.
 *
 * The engine does not end a turn while a background shell is still running: it
 * waits for the command, then calls the model again to report it. A server left
 * in the background therefore kept the chat «working» forever, and every
 * forgotten `sleep` bought one more request with the whole conversation in it.
 *
 * Its only handle on a running command is `stopTask`, which travels over the
 * engine's input — and the SDK closes that input right after the answer when the
 * prompt is a plain string. So the prompt goes in as a stream that stays open,
 * and this class decides when the turn has nothing left to wait for:
 *
 *  - nothing is running: the input ends at once, as it always did;
 *  - an agent or a workflow is running: wait, its result is the point of the turn;
 *  - only shells are left: give them a moment, then stop them and end.
 */

/** How long a leftover shell may run on after the answer. A short command finishes. */
export const SHELL_GRACE_MS = 5_000;
/** «Стоп» must be instant: how long the engine may take to wind the turn down itself. */
export const INTERRUPT_MS = 1_000;

/** The parts of the SDK's `Query` this needs. */
export interface RunControls {
  stopTask(taskId: string): Promise<void>;
  interrupt(): Promise<unknown>;
  close(): void;
}

interface LiveTask {
  task_id: string;
  task_type: string;
  ambient?: boolean;
}

/** A command or a watcher, as opposed to work whose result the turn waits for. */
function isShell(task: LiveTask): boolean {
  return task.task_type === "local_bash" || task.task_type.startsWith("monitor");
}

export class RunInput {
  private live: LiveTask[] = [];
  /** A model turn is under way: from its `init` to its `result`. */
  private turnActive = true;
  private ended = false;
  private disposed = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly stopped = new Set<string>();
  private release: () => void = () => undefined;
  private readonly released = new Promise<void>((resolve) => {
    this.release = resolve;
  });

  constructor(private readonly text: string) {}

  /** The prompt for `query()`: one message, then an input that stays open. */
  async *messages(): AsyncGenerator<SDKUserMessage, void> {
    yield {
      type: "user",
      message: { role: "user", content: [{ type: "text", text: this.text }] },
      parent_tool_use_id: null,
    };
    await this.released;
  }

  /** Feed every engine message, in order. */
  observe(msg: SDKMessage, controls: RunControls): void {
    if (msg.type === "result") {
      this.turnActive = false;
      // The ordinary turn: no background work, no added wait.
      if (this.live.length === 0) this.end();
      this.settle(controls);
      return;
    }
    if (msg.type !== "system") return;
    if (msg.subtype === "init") {
      // Also sent when a finished task wakes the model. Its answer may take longer
      // than the grace period, and nothing may be stopped under a working turn.
      this.turnActive = true;
      this.clearTimer();
    } else if (msg.subtype === "background_tasks_changed") {
      this.live = msg.tasks.filter((task) => !task.ambient);
      // Emptied by our own stop: no model turn follows, so there is nothing to wait for.
      if (this.live.length === 0 && this.stopped.size > 0 && !this.turnActive) this.end();
      this.settle(controls);
    }
  }

  /** True for a command this class stopped: not a failure of the command. */
  wasStopped(taskId: string | undefined): boolean {
    return taskId !== undefined && this.stopped.has(taskId);
  }

  /**
   * «Стоп». Killing the engine alone leaves the commands it started running: a
   * server keeps its port, a build goes on writing files. Asked to interrupt, it
   * ends the turn, its commands and its agents by itself, in milliseconds; the
   * caller closes it afterwards. Never holds «Стоп» longer than {@link INTERRUPT_MS}.
   */
  async interrupt(controls: RunControls): Promise<void> {
    this.clearTimer();
    // With the input closed the request could not be delivered.
    if (this.ended) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      controls.interrupt().then(
        () => undefined,
        () => undefined,
      ),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, INTERRUPT_MS);
      }),
    ]);
    clearTimeout(timer);
  }

  /** The turn is over, however it ended. */
  dispose(): void {
    this.disposed = true;
    this.clearTimer();
    this.end();
  }

  private end(): void {
    this.ended = true;
    this.release();
  }

  /** Between turns: decide what is still worth waiting for. */
  private settle(controls: RunControls): void {
    this.clearTimer();
    if (this.disposed || this.turnActive || !this.live.every(isShell)) return;
    if (this.ended && this.live.length === 0) return;
    this.timer = setTimeout(() => this.finish(controls), SHELL_GRACE_MS);
  }

  private finish(controls: RunControls): void {
    this.timer = null;
    if (this.live.length === 0) {
      this.end();
      return;
    }
    // The input is already closed (a late turn started this shell), or the engine
    // did not act on the stop: closing the engine is the only way left to finish.
    if (this.ended || this.live.every((task) => this.stopped.has(task.task_id))) {
      controls.close();
      return;
    }
    this.timer = setTimeout(() => this.finish(controls), SHELL_GRACE_MS);
    this.stop(this.live, controls).catch(() => {
      if (!this.disposed) controls.close();
    });
  }

  private async stop(tasks: LiveTask[], controls: RunControls): Promise<void> {
    for (const task of tasks) this.stopped.add(task.task_id);
    await Promise.all(tasks.map((task) => controls.stopTask(task.task_id)));
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
