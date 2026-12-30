import { createParser, type EventSourceMessage } from "eventsource-parser";

/** Shared authenticated SSE framing, cancellation and heartbeat timeout. */
export abstract class EventConnection<Event> implements AsyncIterable<Event> {
  protected abstract parse(message: EventSourceMessage): Event;
  private readonly events: Event[] = [];
  private readonly waiters: Array<{
    reject: (reason: unknown) => void;
    resolve: (value: IteratorResult<Event>) => void;
  }> = [];
  private error: unknown;
  private finished = false;
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private silenceTimer?: ReturnType<typeof setTimeout>;

  constructor(response: Response) {
    if (!response.body) throw new Error("Caltra's event response does not contain a body.");
    this.reader = response.body.getReader();
    void this.read();
  }

  [Symbol.asyncIterator](): AsyncIterator<Event> {
    return {
      next: async () => await this.next(),
      return: async () => {
        await this.close();
        return { done: true, value: undefined };
      },
    };
  }

  async close(): Promise<void> {
    if (this.finished) return;
    this.finished = true;
    clearTimeout(this.silenceTimer);
    this.resolveWaiters();
    await this.reader.cancel();
  }

  private resetDeadline(): void {
    // Three missed 15-second heartbeats. SSE comments count before parsing.
    clearTimeout(this.silenceTimer);
    this.silenceTimer = setTimeout(() => {
      this.fail(new Error("Caltra event stream timed out after 45 seconds without data."));
    }, 45_000);
    if (typeof this.silenceTimer === "object") this.silenceTimer.unref?.();
  }

  private fail(error: unknown): void {
    if (this.finished) return;
    this.finished = true;
    this.error = error;
    clearTimeout(this.silenceTimer);
    this.rejectWaiters(error);
    // Let the runtime reconnect even if cancelling the stalled transport hangs.
    void this.reader.cancel().catch(() => undefined);
  }

  private async next(): Promise<IteratorResult<Event>> {
    const event = this.events.shift();
    if (event) return { done: false, value: event };
    if (this.error) throw this.error;
    if (this.finished) return { done: true, value: undefined };
    return await new Promise<IteratorResult<Event>>((resolve, reject) => {
      this.waiters.push({ reject, resolve });
    });
  }

  private async read(): Promise<void> {
    const decoder = new TextDecoder();
    const parser = createParser({
      onEvent: (message) => this.push(this.parse(message)),
    });
    try {
      this.resetDeadline();
      while (!this.finished) {
        const result = await this.reader.read();
        if (this.finished) return;
        if (result.done) break;
        if (!result.value.byteLength) continue;
        this.resetDeadline();
        parser.feed(decoder.decode(result.value, { stream: true }));
      }
      parser.feed(decoder.decode());
      this.finished = true;
      clearTimeout(this.silenceTimer);
      this.resolveWaiters();
    } catch (error) {
      this.fail(error);
    }
  }

  private push(event: Event): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter.resolve({ done: false, value: event });
    else this.events.push(event);
  }

  private resolveWaiters(): void {
    for (const waiter of this.waiters.splice(0)) waiter.resolve({ done: true, value: undefined });
  }

  private rejectWaiters(error: unknown): void {
    for (const waiter of this.waiters.splice(0)) waiter.reject(error);
  }
}
