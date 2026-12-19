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
  const [attempt, setAttempt] = useState(0);
  const [summaries, setSummaries] = useState(new Map<string, CaltraToolCall[]>());
  const [failed, setFailed] = useState(false);
  // Named calls can render immediately. Fetch only the missing summaries and
  // refetch while open if a counted step or the active response changes.
  const counted = messages.filter(message => !message.toolCalls);
  const selection = JSON.stringify(counted);
  const count = messages.reduce((sum, message) => sum + message.count, 0);
  useEffect(() => {
    if (!open) return;
    const selected = JSON.parse(selection) as CountedToolMessage[];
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

  return <ToolGroupRoot variant="ghost" open={open} onOpenChange={setOpen}>
    <ToolGroupTrigger count={count} active={messages.some(message => message.status === "streaming"
      || message.toolCalls?.some(call => call.status === "running"))} />
    <ToolGroupContent>
      {counted.some(({ messageId }) => !summaries.has(messageId)) && !failed && <DetailsLoading label={labels.toolDetailsLoading} />}
      {failed && <div role="alert">{labels.toolDetailsFailed} <button type="button" onClick={() => setAttempt(value => value + 1)}>{labels.retry}</button></div>}
      {messages.flatMap(({ messageId, toolCalls }) => (toolCalls ?? summaries.get(messageId) ?? []).map(call => <LazyTool
        key={JSON.stringify([messageId, call.id])}
        session={session} messageId={messageId} toolCallId={call.id} toolName={call.name}
        lifecycle={call.status} labels={labels}
        status={call.status === "running" ? { type: "running" }
          : call.status === "failed" ? { type: "incomplete", reason: "error" }
            : call.status === "cancelled" ? { type: "incomplete", reason: "cancelled" } : { type: "complete" }}
      />))}
    </ToolGroupContent>
  </ToolGroupRoot>;
}
