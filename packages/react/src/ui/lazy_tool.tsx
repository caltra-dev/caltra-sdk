"use client";

import type { ToolCallMessagePartProps } from "@assistant-ui/react";
import type { CaltraSessionRuntime, CaltraToolCall } from "@caltra/client";
import { useEffect, useState } from "react";
import { ToolFallback } from "./upstream/components/assistant-ui/elements/tool-fallback.aui.js";
import type { CaltraChatLabels } from "./labels.js";
import { ToolResult } from "./tool_result.js";
import { DetailsLoading } from "./details_loading.js";

type LazyToolProps = Pick<ToolCallMessagePartProps, "toolName" | "toolCallId" | "status"> & {
  session: CaltraSessionRuntime; messageId: string; lifecycle?: CaltraToolCall["status"]; labels: CaltraChatLabels;
};

/** Adds read-on-expand behavior using upstream parts without changing assistant-ui's implementation. */
export function LazyTool(props: LazyToolProps) {
  const [open, setOpen] = useState(false);
  return <ToolFallback.Root open={open} onOpenChange={setOpen}>
    <ToolFallback.Trigger toolName={props.toolName} status={props.status} />
    <ToolFallback.Content>
      {open && <ToolDetails key={JSON.stringify([props.messageId, props.toolCallId, props.lifecycle])} {...props} />}
    </ToolFallback.Content>
  </ToolFallback.Root>;
}

function ToolDetails({ session, messageId, toolCallId, lifecycle, status, labels }: LazyToolProps) {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{ details?: CaltraToolCall; error?: boolean }>({});
  const cached = session.getCachedToolDetails(messageId, toolCallId, lifecycle);
  useEffect(() => {
    if (cached) return;
    let active = true;
    setState({});
    void session.getToolDetails(messageId, toolCallId, lifecycle).then(
      details => { if (active) setState({ details }); },
      () => { if (active) setState({ error: true }); },
    );
    return () => { active = false; };
  }, [cached, session, messageId, toolCallId, lifecycle, attempt]);

  const details = cached ?? state.details;
  return <>
    <ToolFallback.Error status={status} />
    {details ? <>
      <ToolFallback.Args argsText={JSON.stringify(details.arguments)} />
      <ToolResult result={details.result} />
    </> : state.error
      ? <div role="alert">{labels.toolDetailsFailed} <button type="button" onClick={() => setAttempt(value => value + 1)}>{labels.retry}</button></div>
      : <DetailsLoading label={labels.toolDetailsLoading} />}
  </>;
}
