import { ExportedMessageRepository, type ThreadMessage, type ThreadMessageLike, type ToolCallMessagePart } from "@assistant-ui/react";
import type { CaltraSessionMessage, CaltraToolCall } from "@caltra/client";

type TranscriptPart = Exclude<NonNullable<ThreadMessageLike["content"]>, string>[number];
type TranscriptOptions = { questionParts?: boolean; compactionParts?: boolean };

export type CountedToolMessage = {
  messageId: string;
  count: number;
  status: CaltraSessionMessage["status"];
  /** Neighboring calls already known from events or a summary page. */
  toolCalls?: readonly CaltraToolCall[];
};

/** Projects execution steps into UI messages without changing the canonical transcript.
 * A user-delimited response stays one message from its first empty step through
 * thinking, tools and answer text. The native top anchor therefore never loses
 * its user/assistant pair between execution steps. Source resource IDs survive.
 */
export class MessageProjection {
  private readonly responseIds = new Map<string, string>();
  private groups = new Map<string, { source: readonly CaltraSessionMessage[]; running: boolean; message: ThreadMessageLike }>();
  private readonly converted = new WeakMap<ThreadMessageLike, ThreadMessage>();

  constructor(private readonly getMessageKey: (id: string) => string = id => id, private readonly options: TranscriptOptions = {}) {}

  static project(messages: readonly CaltraSessionMessage[], isRunning = false): ThreadMessageLike[] {
    return new MessageProjection().project(messages, isRunning);
  }

  /** Reuse native messages for untouched history while keeping an authoritative
   * repository, so removed optimistic inputs cannot become phantom branches.
   */
  repository(messages: readonly CaltraSessionMessage[], isRunning: boolean): ExportedMessageRepository {
    const projected = this.project(messages, isRunning);
    return { messages: projected.map((message, index) => {
      let converted = this.converted.get(message);
      if (!converted) {
        converted = ExportedMessageRepository.fromArray([message]).messages[0]!.message;
        this.converted.set(message, converted);
      }
      return { message: converted, parentId: index > 0 ? projected[index - 1]!.id! : null };
    }) };
  }

  project(messages: readonly CaltraSessionMessage[], isRunning = false): ThreadMessageLike[] {
    const groups: CaltraSessionMessage[][] = [];
    for (const message of messages) {
      const group = groups.at(-1);
      const previous = group?.at(-1);
      if (previous?.role === "assistant" && message.role === "assistant") {
        group!.push(message);
      } else {
        groups.push([message]);
      }
    }
    const retained = new Map<string, { source: readonly CaltraSessionMessage[]; running: boolean; message: ThreadMessageLike }>();
    const userKeys = new Set<string>();
    const result = groups.map((group, index) => {
      const first = group[0]!;
      const previous = groups[index - 1]?.[0];
      let id = this.getMessageKey(first.id);
      if (first.role === "user") userKeys.add(id);
      if (first.role === "assistant" && previous?.role === "user") {
        const parent = this.getMessageKey(previous.id);
        id = this.responseIds.get(parent) ?? id;
        this.responseIds.set(parent, id);
      }
      const running = isRunning && index === groups.length - 1;
      const cached = this.groups.get(id);
      const message = cached?.running === running && cached.source.length === group.length
        && group.every((source, position) => source === cached.source[position])
        ? cached.message : { ...MessageProjection.message(group, running, this.options), id };
      retained.set(id, { source: group, running, message });
      return message;
    });
    const last = messages.at(-1);
    if (isRunning && last?.role === "user") {
      const parent = this.getMessageKey(last.id);
      const id = this.responseIds.get(parent) ?? `caltra-response:${parent}`;
      this.responseIds.set(parent, id);
      // Supply the upcoming response ourselves so the native pending indicator
      // and its root keep their identity when the first server step arrives.
      const message = this.groups.get(id)?.message ?? {
        id, role: "assistant" as const, content: [], createdAt: new Date(last.created_at),
        status: { type: "running" as const },
      };
      retained.set(id, { source: [], running: true, message });
      result.push(message);
    }
    for (const parent of this.responseIds.keys()) if (!userKeys.has(parent)) this.responseIds.delete(parent);
    this.groups = retained;
    return result;
  }

  private static message(group: readonly CaltraSessionMessage[], isRunning: boolean, options: TranscriptOptions): ThreadMessageLike {
    const first = group[0]!;
    const last = group.at(-1)!;
    const reasoningMessages = group.flatMap(message => message.reasoning
      ? [{ messageId: message.id, status: message.reasoning.status }] : []);
    const reasoning = reasoningMessages.length ? {
      status: reasoningMessages.some(message => message.status === "streaming") ? "streaming" : "completed",
    } : undefined;
    const isQuestionOnly = options.questionParts && group.some(message => message.has_question_tool || message.tool_calls?.some(tool => tool.name === "ask_user_questions"))
      && group.every(message => !message.text && !message.reasoning && !message.tool_call_count
        && !message.compaction_status
        && !message.tool_calls?.some(tool => tool.name !== "ask_user_questions"));
    return {
      // Keep the ID stable while later tool steps stream into this group.
      id: first.id,
      createdAt: new Date(first.created_at),
      role: first.role,
      ...(first.role === "user" && first.attachments?.length ? { attachments: first.attachments.map(attachment => ({
        id: attachment.id, name: attachment.name, contentType: attachment.media_type,
        type: attachment.media_type.startsWith("image/") ? "image" as const : "file" as const,
        status: { type: "complete" as const }, content: [],
      })) } : {}),
      content: MessageProjection.content(group, isRunning, options),
      // Local pending IDs are replaced after publication; don't resolve originals before that acknowledgement.
      metadata: { custom: { ...(first.role === "user" ? { caltraAttachmentsPending: first.id.startsWith("pending-") } : {}),
        ...(isQuestionOnly && !isRunning && last.status === "completed" ? { caltraQuestionOnly: true } : {}),
        caltraReasoning: reasoning, caltraReasoningMessages: reasoningMessages } },
      ...(first.role === "assistant" ? {
        // A completed model step is not the end of the response turn. Keep native
        // pending UI stable in tool/model gaps, while retaining terminal failures.
        status: last.status === "cancelled" || last.status === "failed"
          ? { type: "incomplete" as const, reason: last.status === "cancelled" ? "cancelled" as const : "error" as const }
          : isRunning || last.status === "streaming"
            ? { type: "running" as const }
            : { type: "complete" as const, reason: "stop" as const },
      } : {}),
    };
  }

  private static content(group: readonly CaltraSessionMessage[], isRunning: boolean, { questionParts, compactionParts }: TranscriptOptions): TranscriptPart[] {
    const last = group.at(-1)!;
    const revision = isRunning ? `${last.id}:${last.status}` : "settled";
    const parts: TranscriptPart[] = [];
    let toolGroup: CountedToolMessage[] = [];
    const flushTools = () => {
      if (!toolGroup.length) return;
      // A loaded count and a neighboring live tool are one disclosure. Keep
      // ordinary tool parts when every call is already known to the adapter.
      if (toolGroup.some(message => !message.toolCalls)) {
        parts.push({ type: "data", name: "caltra-tool-count", data: { messages: toolGroup, revision } });
      } else {
        for (const { messageId, toolCalls } of toolGroup) {
          parts.push(...(toolCalls ?? []).map(tool => ({
            type: "tool-call" as const, toolCallId: tool.id, toolName: tool.name,
            args: (tool.arguments ?? {}) as ToolCallMessagePart["args"],
            argsText: tool.arguments === undefined ? "" : JSON.stringify(tool.arguments),
            ...(tool.status === "running" ? {} : { result: tool.result ?? null }),
            isError: tool.status === "failed" || tool.status === "cancelled",
            artifact: { caltraToolStatus: tool.status, caltraToolDetailsLoaded: tool.arguments !== undefined, caltraMessageId: messageId },
          })));
        }
      }
      toolGroup = [];
    };
    for (const message of group) {
      if (compactionParts && message.compaction_status) {
        flushTools();
        parts.push({ type: "data", id: message.id, name: "caltra-compaction", data: { status: message.compaction_status } });
      } else if (questionParts && message.role === "user" && message.parts?.length) {
        flushTools();
        parts.push({ type: "data", name: "caltra-question-answers", data: { answers: message.parts.flatMap(part => part.answers) } });
      } else if (message.text) {
        flushTools();
        parts.push({ type: "text", text: message.text });
      }
      const tools = (message.tool_calls ?? []).filter(tool => !(questionParts && tool.name === "ask_user_questions"));
      const count = Math.max(message.tool_call_count ?? 0, tools.length);
      if (count) toolGroup.push({ messageId: message.id, count, status: message.status,
        ...(message.tool_call_count ? {} : { toolCalls: tools }) });
    }
    flushTools();
    return parts;
  }
}
