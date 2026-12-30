import type { EventSourceMessage } from "eventsource-parser";
import { z } from "zod";
import { EventConnection } from "./stream.js";

export const ToolSchema = z.object({
  id: z.string(), name: z.string(), arguments: z.record(z.string(), z.unknown()).optional(),
  status: z.enum(["running", "completed", "failed", "cancelled"]), result: z.unknown().optional(),
}).strict();

const SummarySchema = ToolSchema.pick({ id: true, name: true, status: true });

/** A replacement snapshot is valid only on the resource URL that requested it. */
export class ToolEvents<Name extends string, Data> extends EventConnection<{ event: Name; id: string; data: Data }> {
  private constructor(response: Response, private readonly name: Name, private readonly schema: z.ZodType<Data>) {
    super(response);
  }

  static summaries(response: Response, sessionId: string, turnId: string) {
    return new ToolEvents(response, "tool.summaries", z.object({
      session_id: z.literal(sessionId), turn_id: z.literal(turnId), terminal: z.boolean(),
      data: z.array(z.object({ message_id: z.uuid(), tool_calls: z.array(SummarySchema) }).strict()),
    }).strict());
  }

  static details(response: Response, sessionId: string, messageId: string, toolId: string) {
    return new ToolEvents(response, "tool.details", z.object({
      session_id: z.literal(sessionId), message_id: z.literal(messageId),
      tool_call: ToolSchema.required({ arguments: true }).extend({ id: z.literal(toolId) }),
    }).strict());
  }

  protected parse(message: EventSourceMessage) {
    if (message.event !== this.name) throw new Error("Unexpected Caltra tool event.");
    return { event: this.name, id: message.id ?? "", data: this.schema.parse(JSON.parse(message.data)) };
  }
}

export type CaltraToolSummaryEvent = AsyncIterableEvent<ReturnType<typeof ToolEvents.summaries>>;
export type CaltraToolDetailEvent = AsyncIterableEvent<ReturnType<typeof ToolEvents.details>>;
type AsyncIterableEvent<T> = T extends AsyncIterable<infer Event> ? Event : never;
export type CaltraToolConnection<Event> = AsyncIterable<Event> & { close(): Promise<void> };
