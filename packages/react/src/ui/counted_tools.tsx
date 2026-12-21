"use client";

import type { CountedToolMessage } from "@caltra/assistant-ui";
import type { CaltraSessionRuntime, CaltraToolCall } from "@caltra/client";
import { useEffect, useState } from "react";
import { DetailsLoading } from "./details_loading.js";
import type { CaltraChatLabels } from "./labels.js";
import { LazyTool } from "./lazy_tool.js";
import { ToolGroupContent, ToolGroupRoot, ToolGroupTrigger } from "./upstream/components/assistant-ui/elements/tool-group.aui.js";

/** Opens the existing tool group using only a count until the user expands it. */
export function CountedTools({ messages, revision, session, labels }: {
  messages: readonly CountedToolMessage[];
  revision: string;
  session: CaltraSessionRuntime;
  labels: CaltraChatLabels;
}) {
  const [open, setOpen] = useState(false);
  const { summaries, failed, loading, retry } = useCountedToolSummaries(messages, revision, session, open);
  const count = messages.reduce((sum, message) => sum + message.count, 0);

  return <ToolGroupRoot variant="ghost" open={open} onOpenChange={setOpen}>
    <ToolGroupTrigger count={count} active={messages.some(message => message.status === "streaming"
      || message.toolCalls?.some(call => call.status === "running"))} />
    <ToolGroupContent>
      {loading && <DetailsLoading label={labels.toolDetailsLoading} />}
      {failed && <div role="alert">{labels.toolDetailsFailed} <button type="button" onClick={retry}>{labels.retry}</button></div>}
      <CountedToolRows messages={messages} summaries={summaries} session={session} labels={labels} />
    </ToolGroupContent>
  </ToolGroupRoot>;
}

/** Batch the missing tool summaries when the surrounding activity is opened. */
export function useCountedToolSummaries(
  messages: readonly CountedToolMessage[], revision: string, session: CaltraSessionRuntime, open: boolean,
) {
  const [attempt, setAttempt] = useState(0);
  const [summaries, setSummaries] = useState(new Map<string, CaltraToolCall[]>());
  const [failed, setFailed] = useState(false);
  // Named calls can render immediately. Fetch only the missing summaries and
  // refetch while open if a counted step or the active response changes.
  const counted = messages.filter(message => (message.toolCalls?.length ?? 0) < message.count);
  const selection = JSON.stringify(counted.map(({ messageId, count, status }) => ({ messageId, count, status })));
  useEffect(() => {
    if (!open) return;
    const selected = JSON.parse(selection) as Pick<CountedToolMessage, "messageId">[];
    if (!selected.length) return;
    const controller = new AbortController();
    setFailed(false);
    void session.listToolSummaries(selected.map(message => message.messageId), controller.signal).then(groups => {
      if (controller.signal.aborted) return;
      const byMessage = new Map(groups.map(group => [group.message_id, group.tool_calls]));
      setSummaries(new Map(selected.map(({ messageId }) => [messageId, (byMessage.get(messageId) ?? [])
        .filter(call => call.name !== "ask_user_questions")])));
    }, () => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [open, selection, revision, session, attempt]);

  return { summaries, failed, loading: !failed && counted.some(({ messageId }) => !summaries.has(messageId)),
    retry: () => setAttempt(value => value + 1) };
}

/** The native tool details stay independently expandable within turn activity. */
export function CountedToolRows({ messages, summaries, session, labels }: {
  messages: readonly CountedToolMessage[];
  summaries: ReadonlyMap<string, CaltraToolCall[]>;
  session: CaltraSessionRuntime;
  labels: CaltraChatLabels;
}) {
  return <>{messages.flatMap(({ messageId, count, toolCalls }) => {
    const known = new Map((count > (toolCalls?.length ?? 0) ? summaries.get(messageId) : undefined)
      ?.map(call => [call.id, call]) ?? []);
    for (const call of toolCalls ?? []) {
      const summary = known.get(call.id);
      if (!summary || summary.status === "running" || call.status !== "running") known.set(call.id, call);
    }
    return [...known.values()].map(call => <LazyTool
        key={JSON.stringify([messageId, call.id])}
        session={session} messageId={messageId} toolCallId={call.id} toolName={call.name}
        lifecycle={call.status} labels={labels}
        status={call.status === "running" ? { type: "running" }
          : call.status === "failed" ? { type: "incomplete", reason: "error" }
            : call.status === "cancelled" ? { type: "incomplete", reason: "cancelled" } : { type: "complete" }}
      />);
  })}</>;
}
