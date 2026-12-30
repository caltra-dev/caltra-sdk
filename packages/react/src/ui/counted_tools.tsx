"use client";

import type { CountedToolMessage } from "@caltra/assistant-ui";
import type { CaltraSessionRuntime, CaltraToolCall } from "@caltra/client";
import { useContext, useMemo, useState, useSyncExternalStore } from "react";
import { DetailsLoading } from "./details_loading.js";
import type { CaltraChatLabels } from "./labels.js";
import { LazyTool, toolStatus, ToolResourcesVisible } from "./lazy_tool.js";
import { ToolGroupContent, ToolGroupRoot, ToolGroupTrigger } from "./upstream/components/assistant-ui/elements/tool-group.aui.js";

const inactive = () => () => {};
const noSummaries = new Map<string, CaltraToolCall[]>();
const emptySnapshot = () => null;

/** Opens the existing tool group using only a count until the user expands it. */
export function CountedTools({ messages, session, labels }: {
  messages: readonly CountedToolMessage[];
  session: CaltraSessionRuntime;
  labels: CaltraChatLabels;
}) {
  const [open, setOpen] = useState(false);
  const { summaries, failed, loading, retry } = useCountedToolSummaries(messages, "", session, open, false);
  const count = messages.reduce((sum, message) => sum + message.count, 0);

  return <ToolGroupRoot variant="ghost" open={open} onOpenChange={setOpen}>
    <ToolGroupTrigger count={count} active={messages.some(message => message.status === "streaming"
      || message.toolCalls?.some(call => call.status === "running"))} />
    <ToolGroupContent>
      {loading && <DetailsLoading label={labels.toolDetailsLoading} />}
      {failed && <div role="alert">{labels.toolDetailsFailed} <button type="button" onClick={retry}>{labels.retry}</button></div>}
      {open && <CountedToolRows messages={messages} summaries={summaries} session={session} labels={labels} />}
    </ToolGroupContent>
  </ToolGroupRoot>;
}

/** One subscription per visible turn, shared across all of its tool steps. */
export function useCountedToolSummaries(
  messages: readonly CountedToolMessage[], turnId: string, session: CaltraSessionRuntime, open: boolean, live: boolean,
) {
  const visible = useContext(ToolResourcesVisible);
  const resource = useMemo(() => open && messages.length ? session.toolSummaries(turnId, messages, live) : null,
    [open, session, turnId, messages, live]);
  const snapshot = resource?.getSnapshot ?? emptySnapshot;
  const state = useSyncExternalStore(visible && resource ? resource.subscribe : inactive, snapshot, snapshot);
  return { summaries: state?.summaries ?? noSummaries, failed: !!state?.error, loading: state?.loading, retry: resource?.retry };
}

/** The native tool details stay independently expandable within turn activity. */
export function CountedToolRows({ messages, summaries, session, labels }: {
  messages: readonly CountedToolMessage[];
  summaries: ReadonlyMap<string, readonly CaltraToolCall[]>;
  session: CaltraSessionRuntime;
  labels: CaltraChatLabels;
}) {
  return <>{messages.flatMap(({ messageId, toolCalls }) => {
    const known = new Map(summaries.get(messageId)
      ?.filter(call => call.name !== "ask_user_questions").map(call => [call.id, call]) ?? []);
    for (const call of toolCalls ?? []) {
      const summary = known.get(call.id);
      if (!summary || summary.status === "running" || call.status !== "running") known.set(call.id, call);
    }
    return [...known.values()].map(call => <LazyTool
      key={JSON.stringify([messageId, call.id])}
      session={session} messageId={messageId} toolCallId={call.id} toolName={call.name}
      lifecycle={call.status} labels={labels} status={toolStatus(call.status)}
    />);
  })}</>;
}
