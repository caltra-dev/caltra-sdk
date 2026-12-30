import { ExportedMessageRepository, type ThreadMessage, type ThreadMessageLike, type ToolCallMessagePart } from "@assistant-ui/react";
import type { CaltraSessionMessage, CaltraToolCall, CaltraTurnActivityDetails } from "@caltra/client";
import { AssistantAttachmentReferences } from "./attachment_references.js";

type TranscriptPart = Exclude<NonNullable<ThreadMessageLike["content"]>, string>[number];
type TranscriptOptions = { questionParts?: boolean; vaultPasswordParts?: boolean; compactionParts?: boolean; turnActivity?: boolean };

export type CountedToolMessage = {
  messageId: string;
  count: number;
  status: CaltraSessionMessage["status"];
  /** Neighboring calls already known from events or a summary page. */
  toolCalls?: readonly CaltraToolCall[];
};

export interface TurnActivityStep {
  messageId: string;
  reasoning: boolean;
  reasoningParts?: CaltraTurnActivityDetails["reasoning"];
  commentary: string;
  tools?: CountedToolMessage;
}

export interface TurnActivity {
  id: string;
  startedAt: string | null;
  completedAt: string | null;
  steps: TurnActivityStep[];
  live?: true;
}

type ProjectedGroup = {
  source: readonly CaltraSessionMessage[];
  activitySource?: readonly CaltraSessionMessage[];
  running: boolean;
  activityLive: boolean;
  message: ThreadMessageLike;
};

/** Projects execution steps into UI messages without changing the canonical transcript.
 * A user-delimited response stays one message from its first empty step through
 * thinking, tools and answer text. The native top anchor therefore never loses
 * its user/assistant pair between execution steps. Source resource IDs survive.
 */
export class MessageProjection {
  private readonly responseIds = new Map<string, string>();
  private groups = new Map<string, ProjectedGroup>();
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
      if (previous?.role === "assistant" && message.role === "assistant" &&
        !(this.options.turnActivity && previous.turn_activity && message.turn_activity &&
          previous.turn_activity.id !== message.turn_activity.id)) {
        group!.push(message);
      } else {
        groups.push([message]);
      }
    }
    // Steering can insert a user message between two execution steps. Assign a
    // turn's activity to its final assistant group without moving either answer.
    const turns = new Map<string, { owner: number; source: CaltraSessionMessage[] }>();
    if (this.options.turnActivity) {
      groups.forEach((group, index) => {
        for (const message of group) {
          if (message.role !== "assistant" || !message.turn_activity) continue;
          const id = message.turn_activity.id;
          const turn = turns.get(id);
          if (turn) {
            turn.owner = index;
            turn.source.push(message);
          } else {
            turns.set(id, { owner: index, source: [message] });
          }
        }
      });
    }
    const latestActivity = isRunning && this.options.turnActivity
      ? messages.findLast(message => message.role === "assistant" && message.turn_activity)?.turn_activity
      : undefined;
    const activeTurnId = latestActivity && !latestActivity.completed_at ? latestActivity.id : undefined;
    const retained = new Map<string, ProjectedGroup>();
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
      const turnId = group.find(message => message.turn_activity)?.turn_activity?.id;
      const turn = turnId ? turns.get(turnId) : undefined;
      const activityLive = !!turn && turnId === activeTurnId;
      // Live steps stay in place around steering messages. Once the turn ends,
      // its single disclosure belongs to the final assistant group.
      const activitySource = activityLive ? group.filter(message => message.turn_activity?.id === turnId)
        : turn?.owner === index ? turn.source : undefined;
      const cached = this.groups.get(id);
      const message = cached?.running === running && cached.activityLive === activityLive && cached.source.length === group.length
        && group.every((source, position) => source === cached.source[position])
        && cached.activitySource?.length === activitySource?.length
        && (!activitySource || activitySource.every((source, position) => source === cached.activitySource?.[position]))
        ? cached.message : { ...MessageProjection.message(group, running, this.options, activitySource, activityLive), id };
      retained.set(id, { source: group, activitySource, running, activityLive, message });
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
        ...(this.options.turnActivity ? { metadata: { custom: { caltraWorking: true } } } : {}),
      };
      retained.set(id, { source: [], running: true, activityLive: false, message });
      result.push(message);
    }
    for (const parent of this.responseIds.keys()) if (!userKeys.has(parent)) this.responseIds.delete(parent);
    this.groups = retained;
    return result;
  }

  private static message(
    group: readonly CaltraSessionMessage[], isRunning: boolean, options: TranscriptOptions,
    activitySource: readonly CaltraSessionMessage[] | undefined, activityLive: boolean,
  ): ThreadMessageLike {
    const first = group[0]!;
    const last = group.at(-1)!;
    const reasoningMessages = group.flatMap(message => message.reasoning && !(options.turnActivity && message.turn_activity)
      ? [{ messageId: message.id, status: message.reasoning.status }] : []);
    const reasoning = reasoningMessages.length ? {
      status: reasoningMessages.some(message => message.status === "streaming") ? "streaming" : "completed",
    } : undefined;
    const isQuestionOnly = options.questionParts && group.some(message => message.has_question_tool || message.tool_calls?.some(tool => tool.name === "ask_user_questions"))
      && group.every(message => !message.text && !message.turn_activity?.commentary && !message.reasoning && !message.tool_call_count
        && !message.compaction_status && !message.attachments?.length && !message.parts?.length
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
      content: MessageProjection.content(group, isRunning, options, activitySource, activityLive),
      // Local pending IDs are replaced after publication; don't resolve originals before that acknowledgement.
      metadata: { custom: { ...(first.role === "user" ? { caltraAttachmentsPending: first.id.startsWith("pending-") } : {}),
        ...(isQuestionOnly && !isRunning && last.status === "completed" ? { caltraQuestionOnly: true } : {}),
        caltraReasoning: reasoning, caltraReasoningMessages: reasoningMessages,
        ...(activityLive && activitySource ? {
          caltraWorking: isRunning,
          caltraWorkingReasoningId: activitySource.findLast(message => message.reasoning)?.id,
        } : {}) } },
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

  private static content(
    group: readonly CaltraSessionMessage[], isRunning: boolean, { questionParts, vaultPasswordParts, compactionParts, turnActivity }: TranscriptOptions,
    activitySource: readonly CaltraSessionMessage[] | undefined, activityLive: boolean,
  ): TranscriptPart[] {
    const last = group.at(-1)!;
    const revision = isRunning ? `${last.id}:${last.status}` : "settled";
    const parts: TranscriptPart[] = [];
    const attachments = group[0]?.role === "assistant" ? new AssistantAttachmentReferences(group) : undefined;
    if (activitySource) {
      const activity = MessageProjection.activity(activitySource, activityLive, questionParts);
      if (activity) parts.push({ type: "data", id: activity.id, name: "caltra-turn-activity", data: activity });
    }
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
      const text = attachments?.text(message) ?? message.text;
      const answers = questionParts && message.role === "user"
        ? message.parts?.flatMap(part => part.type === "question_answers" ? part.answers : []) : undefined;
      if (compactionParts && message.compaction_status) {
        flushTools();
        parts.push({ type: "data", id: message.id, name: "caltra-compaction", data: { status: message.compaction_status } });
      } else if (answers?.length) {
        flushTools();
        parts.push({ type: "data", name: "caltra-question-answers", data: { answers } });
      } else if (text || (!turnActivity && message.turn_activity?.commentary)) {
        flushTools();
        if (!turnActivity && message.turn_activity?.commentary) {
          parts.push({ type: "text", text: message.turn_activity.commentary });
        }
        if (text) parts.push({ type: "text", text });
      }
      if (!turnActivity || !message.turn_activity) {
        const tools = MessageProjection.tools(message, questionParts);
        if (tools) toolGroup.push(tools);
      }
      if (vaultPasswordParts && message.role === "assistant") {
        for (const part of message.parts ?? []) {
          if (part.type !== "vault_password_request") continue;
          flushTools();
          parts.push({ type: "data", id: part.request_id, name: "caltra-vault-password-request", data: { requestId: part.request_id } });
        }
      }
      if (attachments && message.attachments?.length) {
        flushTools();
        // Keep private attachment references in the answer, even when its tool steps are grouped as activity.
        for (const attachment of attachments.take(message.attachments)) {
          parts.push({ type: "data", id: attachment.id, name: "caltra-assistant-attachment", data: attachment });
        }
      }
    }
    flushTools();
    return parts;
  }

  private static activity(source: readonly CaltraSessionMessage[], live: boolean, questionParts?: boolean): TurnActivity | undefined {
    const id = source[0]?.turn_activity?.id;
    if (!id) return undefined;
    const steps = source.flatMap(message => {
      const details = message.turn_activity?.details;
      const reasoning = details ? details.reasoning.length > 0 : message.reasoning !== undefined;
      const commentary = message.turn_activity?.commentary ?? "";
      const tools = MessageProjection.tools(message, questionParts, details?.tools, true);
      return reasoning || commentary || tools ? [{ messageId: message.id, reasoning, commentary, tools,
        ...(details ? { reasoningParts: details.reasoning } : {}) }] : [];
    });
    const startedAt = source.find(message => message.turn_activity?.started_at)?.turn_activity?.started_at ?? null;
    const completedAt = source.findLast(message => message.turn_activity?.completed_at)?.turn_activity?.completed_at ?? null;
    return steps.length || (startedAt && completedAt)
      ? { id, startedAt, completedAt, steps, ...(live ? { live: true } : {}) }
      : undefined;
  }

  private static tools(message: CaltraSessionMessage, questionParts?: boolean, resolved?: readonly CaltraToolCall[], activity = false): CountedToolMessage | undefined {
    const tools = (resolved ?? message.tool_calls ?? []).filter(tool => !(questionParts && tool.name === "ask_user_questions"));
    // A count after a model step only describes cardinality. Keep any calls
    // learned from tool.started available to the disclosure across that read.
    const pendingCount = resolved ? 0 : message.tool_call_count ?? 0;
    const count = Math.max(pendingCount, tools.length);
    return count ? { messageId: message.id, count, status: message.status,
      ...(!pendingCount || (activity && tools.length) ? { toolCalls: tools } : {}) } : undefined;
  }
}
