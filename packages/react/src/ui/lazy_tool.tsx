"use client";

import type { ToolCallMessagePartProps } from "@assistant-ui/react";
import type { CaltraSessionRuntime, CaltraToolCall } from "@caltra/client";
import { createContext, useContext, useMemo, useState, useSyncExternalStore } from "react";
import { ToolFallback } from "./upstream/components/assistant-ui/elements/tool-fallback.aui.js";
import type { CaltraChatLabels } from "./labels.js";
import { DetailsLoading } from "./details_loading.js";

// A hidden chat keeps disclosure state mounted but releases its resource leases.
export const ToolResourcesVisible = createContext(true);

const inactive = () => () => {};
const emptySnapshot = () => null;

type LazyToolProps = Pick<ToolCallMessagePartProps, "toolName" | "toolCallId" | "status"> & {
  session: CaltraSessionRuntime; messageId: string; lifecycle?: CaltraToolCall["status"]; labels: CaltraChatLabels;
};

/** Adds read-on-expand behavior using upstream parts without changing assistant-ui's implementation. */
export function LazyTool(props: LazyToolProps) {
  const [open, setOpen] = useState<boolean>();
  const visible = useContext(ToolResourcesVisible);
  const { session, messageId, toolCallId, lifecycle, labels } = props;
  // Keep the terminal snapshot available to the trigger after collapse.
  const inspected = open !== undefined;
  const resource = useMemo(() => inspected ? session.toolDetail(messageId, toolCallId, lifecycle) : null,
    [inspected, session, messageId, toolCallId, lifecycle]);
  const snapshot = resource?.getSnapshot ?? emptySnapshot;
  const state = useSyncExternalStore(visible && open && resource ? resource.subscribe : inactive, snapshot, snapshot);
  const details = state?.details;
  // The detail stream can deliver its final result before the enclosing summary.
  const status = details && details.status !== "running" ? toolStatus(details.status) : props.status;
  return <ToolFallback.Root open={!!open} onOpenChange={setOpen}>
    <ToolFallback.Trigger toolName={props.toolName} status={status} />
    <ToolFallback.Content>
      {open && visible && <>
        <ToolFallback.Error status={status} />
        {details && <>
          <ToolFallback.Args argsText={JSON.stringify(details.arguments)} />
          <ToolFallback.Result result={details.result} />
        </>}
        {state?.error && <div role="alert">{labels.toolDetailsFailed} <button type="button" onClick={resource?.retry}>{labels.retry}</button></div>}
        {!details && !state?.error && <DetailsLoading label={labels.toolDetailsLoading} />}
      </>}
    </ToolFallback.Content>
  </ToolFallback.Root>;
}

export function toolStatus(lifecycle: CaltraToolCall["status"]): ToolCallMessagePartProps["status"] {
  if (lifecycle === "running") return { type: "running" };
  if (lifecycle === "failed") return { type: "incomplete", reason: "error" };
  if (lifecycle === "cancelled") return { type: "incomplete", reason: "cancelled" };
  return { type: "complete" };
}
