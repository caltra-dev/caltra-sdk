"use client";

import { Collapsible } from "@base-ui/react/collapsible";
import { useCaltraReasoning, type TurnActivity } from "@caltra/assistant-ui";
import type { CaltraSessionRuntime, CaltraTurnActivityDetails } from "@caltra/client";
import { ChevronRightIcon } from "lucide-react";
import { useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { CountedToolRows, useCountedToolSummaries } from "./counted_tools.js";
import { DetailsLoading } from "./details_loading.js";
import type { CaltraChatLabels } from "./labels.js";
import type { CaltraReasoningDisplay } from "./reasoning.js";
import type { ThreadLocale } from "./upstream/lib/thread-i18n.js";

type ActivityProps = {
  activity: TurnActivity;
  session: CaltraSessionRuntime;
  labels: CaltraChatLabels;
  locale?: ThreadLocale;
  reasoningDisplay: CaltraReasoningDisplay;
};

/** A completed turn has one quiet disclosure for the work preceding its answer. */
export function TurnActivityView({ activity, session, labels, locale, reasoningDisplay }: ActivityProps) {
  const [selected, setSelected] = useState<boolean | null>(null);
  const showReasoning = reasoningDisplay !== "hidden";
  // Older transcripts only signal availability until the user opens the summary.
  const steps = activity.steps.filter(step => step.commentary.trim() || step.tools
    || (showReasoning && (step.reasoningParts?.some(isSummary) ?? step.reasoning)));
  if (!steps.length) return null;

  const open = selected ?? (reasoningDisplay === "expanded" && steps.some(step => step.reasoning));
  const duration = elapsed(activity.startedAt, activity.completedAt);
  const label = locale === "it"
    ? duration === null ? "Attività" : `Ha lavorato per ${duration}`
    : duration === null ? "Turn activity" : `Worked for ${duration}`;

  return <Collapsible.Root open={open} onOpenChange={setSelected} className="caltra-turn-activity mb-3">
    <Collapsible.Trigger className="inline-flex min-h-8 max-w-full items-center gap-1.5 rounded px-1 text-start text-sm text-muted-foreground hover:text-foreground focus-visible:text-foreground focus-visible:underline focus-visible:underline-offset-4 focus-visible:outline-none">
      {label}
      <ChevronRightIcon size={14} aria-hidden="true" className={`shrink-0 transition-transform motion-reduce:transition-none ${open ? "rotate-90" : ""}`} />
    </Collapsible.Trigger>
    <Collapsible.Panel keepMounted={selected !== null} className="mt-1 mb-2 space-y-3 border-s border-border ps-3 text-sm text-muted-foreground">
      {(open || selected !== null) && <TurnActivityContent activity={{ ...activity, steps }} session={session} labels={labels}
        open={open} showReasoning={showReasoning} />}
    </Collapsible.Panel>
  </Collapsible.Root>;
}

/** Prepare rows on demand and retain legacy tool summaries between opens. */
function TurnActivityContent({ activity, session, labels, open, showReasoning }: Pick<ActivityProps, "activity" | "session" | "labels"> & {
  open: boolean;
  showReasoning: boolean;
}) {
  const steps = open ? activity.steps : [];
  const tools = steps.flatMap(step => step.tools ? [step.tools] : []);
  const summaries = useCountedToolSummaries(tools, activity.id, session, open);

  return <>
    {steps.map(step => <div key={step.messageId} className="space-y-2">
      {showReasoning && step.reasoning && (step.reasoningParts
        ? <TurnReasoningParts parts={step.reasoningParts} label={labels.thought} />
        : <TurnReasoning session={session} messageId={step.messageId} labels={labels} />)}
      {step.commentary && <ActivityMarkdown text={step.commentary} />}
      {step.tools && <CountedToolRows messages={[step.tools]} summaries={summaries.summaries} session={session} labels={labels} />}
    </div>)}
    {summaries.loading && <DetailsLoading label={labels.toolDetailsLoading} />}
    {open && summaries.failed && <div role="alert">{labels.toolDetailsFailed} <button type="button" onClick={summaries.retry}>{labels.retry}</button></div>}
  </>;
}

function elapsed(startedAt: string | null, completedAt: string | null): string | null {
  if (!startedAt || !completedAt) return null;
  const seconds = Math.floor((Date.parse(completedAt) - Date.parse(startedAt)) / 1000);
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  return [hours ? `${hours}h` : "", minutes ? `${minutes}m` : "", `${seconds % 60}s`].filter(Boolean).join(" ");
}

function TurnReasoning({ session, messageId, labels }: {
  session: CaltraSessionRuntime;
  messageId: string;
  labels: CaltraChatLabels;
}) {
  const reasoning = useCaltraReasoning(session, messageId, true);
  return <>
    {reasoning.loading && !reasoning.parts.length && <DetailsLoading label={labels.reasoningLoading} />}
    {reasoning.error && <div role="alert">{labels.reasoningFailed} <button type="button" onClick={() => void reasoning.retry()}>{labels.retry}</button></div>}
    <TurnReasoningParts parts={reasoning.parts} label={labels.thought} />
  </>;
}

function TurnReasoningParts({ parts, label }: { parts: CaltraTurnActivityDetails["reasoning"]; label?: string }) {
  const summaries = parts.filter(isSummary);
  if (!summaries.length) return null;
  return <section aria-label={label} className="space-y-1">
    {summaries.map(part => <ActivityMarkdown key={part.position} text={part.text} />)}
  </section>;
}

const standaloneStatusHeading = /^(?:#{1,6}[ \t]+[^\r\n]{1,90}|\*\*[^*\r\n]{1,90}\*\*|__[^_\r\n]{1,90}__)$/;

// A short formatted title is only a live status when it has no summary body.
function isSummary(part: CaltraTurnActivityDetails["reasoning"][number]) {
  const text = part.text.trim();
  return text.length > 0 && !standaloneStatusHeading.test(text);
}

function ActivityMarkdown({ text }: { text: string }) {
  return <div className="caltra-activity-markdown wrap-break-word">
    <ReactMarkdown remarkPlugins={[remarkGfm]}>{text}</ReactMarkdown>
  </div>;
}

/** Reads the latest summary just while the native working indicator is showing. */
export function LiveThinkingDescription({ session, messageId, fallback }: {
  session: CaltraSessionRuntime;
  messageId: string;
  fallback: string;
}) {
  const { parts } = useCaltraReasoning(session, messageId, true);
  const text = parts.findLast(part => part.text.trim())?.text.trim().split("\n", 1)[0] ?? "";
  const heading = text.replace(/^#{1,6}\s+/, "").replace(/[*_`]/g, "").trim();
  return <>{heading.length > 90 ? `${heading.slice(0, 89).trimEnd()}…` : heading || fallback}</>;
}
