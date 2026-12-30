import { LivePhotoCommandSchema } from "./live_photo_capture.js";
import { EventConnection } from "./stream.js";
import type { EventSourceMessage } from "eventsource-parser";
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
export class CaltraSessionEventConnection extends EventConnection<CaltraSessionEvent> {
  /** The API can serve an initial chat snapshot on this stream's server version. */
  readonly supportsBootstrap: boolean;
  readonly supportsPhotoCommands: boolean;
  readonly supportsToolStreams: boolean;

  constructor(response: Response) {
    super(response);
    this.supportsToolStreams = response.headers.get("x-caltra-tool-streams") === "1";
    this.supportsPhotoCommands = response.headers.get("x-caltra-live-photo-commands") === "1";
    this.supportsBootstrap = response.headers.get("x-caltra-session-bootstrap") === "1";
  }

  protected parse(message: EventSourceMessage): CaltraSessionEvent {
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

}
