"use client";

import type { CaltraSessionQuestion, CaltraSessionQuestionAnswer, CaltraSessionQuestionBatch } from "@caltra/client";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useId, useRef, useState, type FormEvent } from "react";
import { Button } from "./upstream/components/ui/button.js";

export const questionLabels = {
  en: { waiting: "Needs your input", answered: "Answers recorded", previous: "Previous question", nextQuestion: "Next question",
    other: "Other", skipped: "Skipped", dismissed: "Dismissed", answeredInChat: "Answered in chat", skip: "Skip",
    next: "Next", submit: "Submit", failed: "Could not submit answers. Try again.", loadFailed: "Could not load questions.",
    retry: "Try again", answer: "Your answer", progress: (step: number, total: number) => `${step} of ${total}` },
  it: { waiting: "Informazioni necessarie", answered: "Risposte registrate", previous: "Domanda precedente", nextQuestion: "Domanda successiva",
    other: "Altro", skipped: "Saltata", dismissed: "Chiusa", answeredInChat: "Risposta in chat", skip: "Salta",
    next: "Avanti", submit: "Invia", failed: "Impossibile inviare le risposte. Riprova.", loadFailed: "Impossibile caricare le domande.",
    retry: "Riprova", answer: "La tua risposta", progress: (step: number, total: number) => `${step} di ${total}` },
} as const;

export interface SessionQuestionCardProps {
  batch: CaltraSessionQuestionBatch;
  locale?: "en" | "it";
  onSubmit?: (answers: CaltraSessionQuestionAnswer[]) => Promise<void>;
}

type Draft = { selected: string[]; other: boolean; text: string; skipped: boolean };
const empty: Draft = { selected: [], other: false, text: "", skipped: false };

function outcome(question: CaltraSessionQuestion, draft?: Draft): CaltraSessionQuestionAnswer | undefined {
  if (!draft) return undefined;
  if (draft.skipped) return { question_id: question.id, disposition: "skipped" };
  const text = (question.answer_type === "text" || draft.other) ? draft.text.trim() : "";
  const count = draft.selected.length + Number(Boolean(text));
  if ((draft.other && !text) || count < question.min_selections || count > question.max_selections) return undefined;
  return { question_id: question.id, disposition: "answered", answer: { option_ids: draft.selected, ...(text ? { text } : {}) } };
}

function RecordedAnswer({ question, labels }: { question: CaltraSessionQuestion; labels: typeof questionLabels.en | typeof questionLabels.it }) {
  if (question.disposition === "skipped") return <p className="text-muted-foreground">{labels.skipped}</p>;
  if (question.disposition === "dismissed") return <p className="text-muted-foreground">{labels.dismissed}{question.dismissal_reason && ` · ${question.dismissal_reason}`}</p>;
  const selected = question.options.filter(option => question.answer_option_ids?.includes(option.id));
  return <div className="space-y-1 wrap-anywhere">
    {selected.length > 0 && <p>{selected.map(option => option.label).join(", ")}</p>}
    {question.answer_text && <p className="whitespace-pre-wrap">{question.answer_text}</p>}
    {question.answer_source_message_id && <p className="text-xs text-muted-foreground">{labels.answeredInChat}</p>}
  </div>;
}

/** A full-width, controlled session question batch without a runtime dependency. */
export function SessionQuestionCard({ batch, locale = "en", onSubmit }: SessionQuestionCardProps) {
  const labels = questionLabels[locale];
  const titleId = useId();
  const title = useRef<HTMLHeadingElement>(null);
  const [index, setIndex] = useState(0);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const [error, setError] = useState(false);
  const question = batch.questions[index]!;
  const draft = drafts[question.id] ?? empty;
  const pending = batch.questions.filter(item => !item.disposition);
  const answers = pending.map(item => outcome(item, drafts[item.id]));
  const complete = answers.every(item => item !== undefined);
  const current = question.disposition || outcome(question, drafts[question.id]);
  const editable = Boolean(batch.can_answer && onSubmit) && !busy;
  const editableStep = editable && !question.disposition;
  const last = index === batch.questions.length - 1;

  function move(index: number) {
    setIndex(index);
    title.current?.focus();
  }

  function setDraft(changes: Partial<Draft>) {
    setDrafts(state => ({ ...state, [question.id]: { ...draft, skipped: false, ...changes } }));
    setError(false);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!onSubmit || !editable || submitting.current) return;
    if (!last) {
      if (current) move(index + 1);
      return;
    }
    if (!complete) return;
    submitting.current = true;
    setBusy(true);
    setError(false);
    try { await onSubmit(answers.filter(item => item !== undefined)); }
    catch { setError(true); }
    finally { submitting.current = false; setBusy(false); }
  }

  if (batch.submitted_at) return <section aria-label={labels.answered} className="my-3 w-full min-w-0 rounded-xl border border-border bg-background px-4 py-3 text-sm">
    <h3 className="font-medium">{labels.answered}</h3>
    <dl className="mt-2 space-y-3">{batch.questions.map(item => <div key={item.id}>
      <dt className="font-medium wrap-anywhere">{item.prompt}</dt><dd><RecordedAnswer question={item} labels={labels} /></dd>
    </div>)}</dl>
  </section>;

  const single = question.answer_type === "single_choice";
  const count = draft.selected.length + Number(draft.other);
  return <section aria-label={labels.waiting} className="my-3 w-full min-w-0 text-sm" data-slot="caltra-session-questions">
    <p className="mb-2 font-medium text-foreground">{labels.waiting}</p>
    <form onSubmit={event => void submit(event)} className="w-full min-w-0 overflow-hidden rounded-xl border border-border bg-background" aria-busy={busy}>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/50 px-4 py-2">
        <h3 id={titleId} ref={title} tabIndex={-1} className="min-w-0 flex-1 font-medium wrap-anywhere">{question.prompt}</h3>
        {batch.questions.length > 1 && <div className="flex shrink-0 items-center gap-1 text-muted-foreground">
          <Button type="button" variant="ghost" size="icon" className="size-11" aria-label={labels.previous}
            disabled={index === 0 || busy} onClick={() => move(index - 1)}><ChevronLeft /></Button>
          <span aria-live="polite">{labels.progress(index + 1, batch.questions.length)}</span>
          <Button type="button" variant="ghost" size="icon" className="size-11" aria-label={labels.nextQuestion}
            disabled={last || busy} onClick={() => move(index + 1)}><ChevronRight /></Button>
        </div>}
      </div>
      {question.description && <p className="px-4 pt-3 text-muted-foreground wrap-anywhere">{question.description}</p>}
      {question.disposition ? <div className="px-4 py-3"><RecordedAnswer question={question} labels={labels} /></div>
        : <fieldset aria-labelledby={titleId} disabled={!editableStep} className="min-w-0 divide-y divide-border">
          {question.options.map(option => <label key={option.id} className="flex min-h-11 items-start gap-3 px-4 py-3">
            <input className="mt-1 size-4 shrink-0 accent-primary" type={single ? "radio" : "checkbox"} name={titleId}
              value={option.id} checked={!draft.skipped && draft.selected.includes(option.id)}
              disabled={!single && count >= question.max_selections && !draft.selected.includes(option.id)}
              onChange={event => setDraft({ selected: single ? [option.id]
                : event.target.checked ? [...draft.selected, option.id] : draft.selected.filter(id => id !== option.id),
              ...(single ? { other: false } : {}) })} />
            <span className="min-w-0 wrap-anywhere"><span className="block font-medium">{option.label}</span>
              {option.description && <span className="mt-1 block text-muted-foreground">{option.description}</span>}</span>
          </label>)}
          {question.allow_other && <label className="flex min-h-11 items-center gap-3 px-4 py-3">
            <input className="size-4 shrink-0 accent-primary" type={single ? "radio" : "checkbox"} name={titleId}
              checked={draft.other && !draft.skipped} disabled={!single && count >= question.max_selections && !draft.other}
              onChange={event => setDraft({ other: event.target.checked, ...(single ? { selected: [] } : {}) })} />
            {labels.other}</label>}
          {(question.answer_type === "text" || draft.other) && <div className="p-4">
            <textarea aria-label={labels.answer} className="min-h-24 w-full rounded-md border border-border bg-background p-2"
              value={draft.text} onChange={event => setDraft({ text: event.target.value })} maxLength={4000} />
          </div>}
          {draft.skipped && <p className="px-4 py-2 text-muted-foreground">{labels.skipped}</p>}
        </fieldset>}
      {batch.can_answer && onSubmit && <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border p-3">
        {error && <p role="alert" className="mr-auto text-destructive">{labels.failed}</p>}
        {editableStep && <Button className="min-h-11" type="button" variant="secondary" onClick={() => {
          setDraft({ ...empty, skipped: true });
          if (!last) move(index + 1);
        }}>{labels.skip}</Button>}
        <Button className="min-h-11" type="submit" disabled={!editable || (last ? !complete : !current)}>
          {last ? labels.submit : labels.next}
        </Button>
      </div>}
    </form>
  </section>;
}
