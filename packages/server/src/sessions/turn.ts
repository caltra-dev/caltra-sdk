import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";

export interface CaltraWaitOptions {
  /** Deadline for the wait, including in-flight reads. Defaults to 120 seconds. */
  timeoutMs?: number;
  /** Delay between status reads. Defaults to 1 second. */
  pollIntervalMs?: number;
  /** Stops local waiting without cancelling the remote turn. */
  signal?: AbortSignal;
}

export interface CaltraTurnResult {
  id: string;
  sessionId: string;
  status: "completed";
  /** Visible text of the last completed assistant message, or null when absent. */
  text: string | null;
}

const TurnSchema = z.object({
  session_id: z.uuid(),
  turn_id: z.uuid(),
  status: z.enum(["queued", "running", "completed", "failed", "cancelled"]),
  text: z.string().nullable(),
});

export interface CaltraTurnSnapshot {
  id: string;
  sessionId: string;
  status: z.infer<typeof TurnSchema>["status"];
  text: string | null;
}

/** A terminal execution failure, distinct from a network error or a local timeout. */
export class CaltraTurnError extends Error {
  constructor(readonly sessionId: string, readonly turnId: string, readonly status: "failed" | "cancelled") {
    super(`Caltra turn ${turnId} ${status}.`);
    this.name = "CaltraTurnError";
  }
}

/** Fetches just the requested turn, even when later turns have changed the transcript. */
export class CaltraSessionTurns {
  constructor(
    private readonly sessionId: string,
    private readonly read: (id: string, signal?: AbortSignal) => Promise<unknown>,
  ) {}

  async get(id: string) {
    const snapshot = await this.snapshot(id);
    // A caller can persist a handle for hours. Only a terminal result is safe to reuse.
    const terminal = snapshot.status === "queued" || snapshot.status === "running" ? undefined : snapshot;
    return { ...snapshot, wait: (options?: CaltraWaitOptions) => this.poll(id, options, terminal) };
  }

  private async snapshot(id: string, signal?: AbortSignal): Promise<CaltraTurnSnapshot> {
    const turn = TurnSchema.parse(await this.read(id, signal));
    if (turn.turn_id !== id || turn.session_id !== this.sessionId) {
      throw new Error("Caltra returned a different session or turn.");
    }
    return { id, sessionId: this.sessionId, status: turn.status, text: turn.text };
  }

  /** Start the deadline before submitting so invalid options fail before any side effects. */
  wait(target: string | ((signal: AbortSignal) => Promise<string>), options?: CaltraWaitOptions) {
    return this.poll(target, options);
  }

  private async poll(
    target: string | ((signal: AbortSignal) => Promise<string>),
    options: CaltraWaitOptions = {},
    snapshot?: CaltraTurnSnapshot,
  ): Promise<CaltraTurnResult> {
    const { timeoutMs = 120_000, pollIntervalMs = 1_000 } = options;
    // Node clamps oversized timer delays to 1 ms, which could create a tight polling loop.
    for (const value of [timeoutMs, pollIntervalMs]) {
      if (!Number.isInteger(value) || value < 1 || value > 2_147_483_647) {
        throw new RangeError("timeoutMs and pollIntervalMs must be positive 32-bit integers.");
      }
    }
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    try {
      signal.throwIfAborted();
      const id = typeof target === "string" ? target : await target(signal);
      let turn = snapshot ?? await this.snapshot(id, signal);
      while (turn.status === "queued" || turn.status === "running") {
        await delay(pollIntervalMs, undefined, { signal });
        turn = await this.snapshot(id, signal);
      }
      if (turn.status === "failed" || turn.status === "cancelled") {
        throw new CaltraTurnError(this.sessionId, id, turn.status);
      }
      return { id, sessionId: this.sessionId, status: "completed", text: turn.text };
    } catch (error) {
      // Normalize timer and fetch aborts to the caller's reason or the deadline's TimeoutError.
      signal.throwIfAborted();
      throw error;
    }
  }
}
