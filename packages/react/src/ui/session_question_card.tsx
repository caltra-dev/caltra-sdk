"use client";

import type { CaltraSessionQuestion, CaltraSessionQuestionAnswer } from "@caltra/client";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useId, useRef, useState, type FormEvent } from "react";
import { Button } from "./upstream/components/ui/button.js";

export const questionLabels = {
  en: { waiting: "Needs your input", answered: "Answers recorded", previous: "Previous question", nextQuestion: "Next question",
    other: "Other", skipped: "Skipped", dismissed: "Dismissed", skip: "Skip",
    next: "Next", submit: "Submit", failed: "Could not submit answers. Try again.", loadFailed: "Could not load questions.",
    retry: "Try again", answer: "Your answer", progress: (step: number, total: number) => `${step} of ${total}` },
  it: { waiting: "Informazioni necessarie", answered: "Risposte registrate", previous: "Domanda precedente", nextQuestion: "Domanda successiva",
    other: "Altro", skipped: "Saltata", dismissed: "Chiusa", skip: "Salta",
    next: "Avanti", submit: "Invia", failed: "Impossibile inviare le risposte. Riprova.", loadFailed: "Impossibile caricare le domande.",
    retry: "Riprova", answer: "La tua risposta", progress: (step: number, total: number) => `${step} di ${total}` },
} as const;

export interface SessionQuestionCardProps {
  questions: readonly CaltraSessionQuestion[];
  canAnswer: boolean;
  canSubmit?: boolean;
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

/** Steps through the open question list while retaining drafts by question ID. */
export function SessionQuestionCard({ questions, canAnswer, canSubmit = true, locale = "en", onSubmit }: SessionQuestionCardProps) {
  const labels = questionLabels[locale];
  const titleId = useId();
  const title = useRef<HTMLHeadingElement>(null);
  const [activeId, setActiveId] = useState(questions[0]?.id);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const [error, setError] = useState(false);
  const index = Math.max(0, questions.findIndex(question => question.id === activeId));
  const question = questions[index];
  if (!question) return null;
  const questionId = question.id;
  const draft = drafts[questionId] ?? empty;
  const answers = questions.map(item => outcome(item, drafts[item.id]));
  const complete = answers.every(item => item !== undefined);
  const current = answers[index];
  const editable = Boolean(canAnswer && onSubmit) && !busy;
  const last = index === questions.length - 1;

  function move(index: number) {
    setActiveId(questions[index]?.id);
    title.current?.focus();
  }

  function setDraft(changes: Partial<Draft>) {
    setDrafts(state => ({ ...state, [questionId]: { ...draft, skipped: false, ...changes } }));
    setError(false);
  }

  function skip() {
    setDraft({ ...empty, skipped: true });
    // Include this click before React renders the draft, even when navigating out of order.
    const next = [...answers];
    next[index] = { question_id: questionId, disposition: "skipped" };
    if (next.every(answer => answer?.disposition === "skipped")) {
      void send(next);
    } else if (!last) {
      move(index + 1);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!last) {
      if (editable && current) move(index + 1);
      return;
    }
    if (complete) void send(answers);
  }

  async function send(outcomes: CaltraSessionQuestionAnswer[]) {
    if (!onSubmit || !editable || !canSubmit || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError(false);
    try { await onSubmit(outcomes); }
    catch { setError(true); }
    finally { submitting.current = false; setBusy(false); }
  }

  const single = question.answer_type === "single_choice";
  const count = draft.selected.length + Number(draft.other);
  return <section aria-label={labels.waiting} className="w-full min-w-0 text-sm">
    <form onSubmit={submit} className="w-full min-w-0 overflow-hidden rounded-xl border border-border bg-background" aria-busy={busy}>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/50 px-4 py-2">
        <h3 id={titleId} ref={title} tabIndex={-1} className="max-h-24 min-w-0 flex-1 overflow-y-auto font-medium wrap-anywhere">{question.prompt}</h3>
        {questions.length > 1 && <div className="flex shrink-0 items-center gap-1 text-muted-foreground">
          <Button type="button" variant="ghost" size="icon" className="size-11" aria-label={labels.previous}
            disabled={index === 0 || busy} onClick={() => move(index - 1)}><ChevronLeft /></Button>
          <span aria-live="polite">{labels.progress(index + 1, questions.length)}</span>
          <Button type="button" variant="ghost" size="icon" className="size-11" aria-label={labels.nextQuestion}
            disabled={last || busy} onClick={() => move(index + 1)}><ChevronRight /></Button>
        </div>}
      </div>
      <div className="max-h-[min(30dvh,16rem)] overflow-y-auto" key={question.id}>
        {question.description && <p className="px-4 pt-3 text-muted-foreground wrap-anywhere">{question.description}</p>}
        <fieldset aria-labelledby={titleId} disabled={!editable} className="min-w-0 divide-y divide-border">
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
        </fieldset>
      </div>
      {canAnswer && onSubmit && <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border p-3">
        {error && <p role="alert" className="mr-auto text-destructive">{labels.failed}</p>}
        {editable && <Button className="min-h-11" type="button" variant="secondary" onClick={skip}>{labels.skip}</Button>}
        <Button className="min-h-11" type="submit" disabled={!editable || (last ? !complete || !canSubmit : !current)}>
          {last ? labels.submit : labels.next}
        </Button>
      </div>}
    </form>
  </section>;
}
