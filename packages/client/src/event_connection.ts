import { LivePhotoCommandSchema } from "./live_photo_capture.js";
import { createParser, type EventSourceMessage } from "eventsource-parser";
import { z } from "zod";
import type { CaltraSessionEvent } from "./types.js";

const EventDataSchema = z.object({
  message_id: z.string().uuid(),
  session_id: z.string().uuid(),
  turn_id: z.string().uuid(),
}).strict();

const StartedDataSchema = EventDataSchema.extend({ turn_activity: z.literal(true).optional() }).strict();
const DeltaDataSchema = EventDataSchema.extend({ delta: z.string(), phase: z.literal("commentary").optional() }).strict();
const SessionUpdatedDataSchema = z.object({ session_id: z.string().uuid() }).strict();

/** Converts one authenticated fetch response into validated Caltra lifecycle events. */
export class CaltraSessionEventConnection implements AsyncIterable<CaltraSessionEvent> {
  /** The API can serve an initial chat snapshot on this stream's server version. */
  readonly supportsBootstrap: boolean;
  readonly supportsPhotoCommands: boolean;
  private readonly events: CaltraSessionEvent[] = [];
  private readonly waiters: Array<{
    reject: (reason: unknown) => void;
    resolve: (value: IteratorResult<CaltraSessionEvent>) => void;
  }> = [];
  private error: unknown;
  private finished = false;
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private silenceTimer?: ReturnType<typeof setTimeout>;

  constructor(response: Response) {
    if (!response.body) throw new Error("Caltra's event response does not contain a body.");
    this.supportsPhotoCommands = response.headers.get("x-caltra-live-photo-commands") === "1";
    this.supportsBootstrap = response.headers.get("x-caltra-session-bootstrap") === "1";
    this.reader = response.body.getReader();
    void this.read();
  }

  [Symbol.asyncIterator](): AsyncIterator<CaltraSessionEvent> {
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

  private async next(): Promise<IteratorResult<CaltraSessionEvent>> {
    const event = this.events.shift();
    if (event) return { done: false, value: event };
    if (this.error) throw this.error;
    if (this.finished) return { done: true, value: undefined };
    return await new Promise<IteratorResult<CaltraSessionEvent>>((resolve, reject) => {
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

  private parse(message: EventSourceMessage): CaltraSessionEvent {
    const event = message.event;
    const value: unknown = JSON.parse(message.data);
    if (event === "session.live.photo.requested") {
      const data = LivePhotoCommandSchema.parse(value);
      if (message.id !== `photo:${data.photo_capture.id}`) throw new Error("Invalid Live photo event ID.");
      return { event, id: message.id, data };
    }
    if(event==='session.live.updated') return {event,id:message.id??'',data:z.object({session_id:z.string().uuid(),connection_id:z.string().uuid(),state_revision:z.number().int().nonnegative()}).strict().parse(value)};
    if (event === "reasoning.updated") {
      return { data: EventDataSchema.extend({ status: z.enum(["streaming", "completed"]) }).strict().parse(value), event, id: message.id ?? "" };
    }
    if (event === "reasoning.delta") {
      return { data: EventDataSchema.extend({ stream_id: z.string().uuid(), sequence: z.number().int().nonnegative(), position: z.number().int().nonnegative(),
        kind: z.enum(["part_started", "content_delta", "part_completed"]), delta: z.string().nullable() }).strict().parse(value), event, id: message.id ?? "" };
    }
    if (event === "message.delta") {
      return { data: DeltaDataSchema.parse(value), event, id: message.id ?? "" };
    }
    if (event === "message.started") {
      return { data: StartedDataSchema.parse(value), event, id: message.id ?? "" };
    }
    if (event === "message.completed") {
      return { data: EventDataSchema.parse(value), event, id: message.id ?? "" };
    }
    if (event === "tool.started") {
      return { data: EventDataSchema.extend({ tool_call_id: z.string().min(1), tool_name: z.string().min(1) }).parse(value), event, id: message.id ?? "" };
    }
    if (event === "session.updated") {
      return { data: SessionUpdatedDataSchema.parse(value), event, id: message.id ?? "" };
    }
    throw new Error(`Unsupported Caltra session event: ${event ?? "unnamed"}`);
  }

  private push(event: CaltraSessionEvent): void {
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
