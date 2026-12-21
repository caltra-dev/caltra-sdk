"use client";

import type { CaltraSessionQuestion, CaltraSessionQuestionAnswer } from "@caltra/client";
import { ArrowRight, Check, ChevronLeft, ChevronRight } from "lucide-react";
import { useId, useRef, useState, type KeyboardEvent } from "react";
import { Button } from "./upstream/components/ui/button.js";

export const questionLabels = {
  en: { waiting: "Needs your input", answered: "Answers recorded", previous: "Previous question", nextQuestion: "Next question",
    other: "Other", skipped: "Skipped", dismissed: "Dismissed", skip: "Skip",
    next: "Next", done: "Done", clear: "Clear", confirmed: "Answered", failed: "Could not submit answers. Try again.", loadFailed: "Could not load questions.",
    retry: "Try again", answer: "Your answer", progress: (step: number, total: number) => `${step} of ${total}` },
  it: { waiting: "Informazioni necessarie", answered: "Risposte registrate", previous: "Domanda precedente", nextQuestion: "Domanda successiva",
    other: "Altro", skipped: "Saltata", dismissed: "Chiusa", skip: "Salta",
    next: "Avanti", done: "Fine", clear: "Cancella", confirmed: "Risposta data", failed: "Impossibile inviare le risposte. Riprova.", loadFailed: "Impossibile caricare le domande.",
    retry: "Riprova", answer: "La tua risposta", progress: (step: number, total: number) => `${step} di ${total}` },
} as const;

export interface SessionQuestionCardProps {
  questions: readonly CaltraSessionQuestion[];
  canAnswer: boolean;
  canSubmit?: boolean;
  locale?: "en" | "it";
  onSubmit?: (answers: CaltraSessionQuestionAnswer[]) => Promise<void>;
}

type Draft = { selected: string[]; other: boolean; text: string; confirmed?: CaltraSessionQuestionAnswer };
const empty: Draft = { selected: [], other: false, text: "" };

/** Keep edits local until the user confirms them. Navigation alone never commits an answer. */
export function SessionQuestionCard({ questions, canAnswer, canSubmit = true, locale = "en", onSubmit }: SessionQuestionCardProps) {
  const labels = questionLabels[locale];
  const titleId = useId();
  const title = useRef<HTMLHeadingElement>(null);
  const browsingOptions = useRef(false);
  const [activeId, setActiveId] = useState(questions[0]?.id);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const [error, setError] = useState(false);
  const index = Math.max(0, questions.findIndex(item => item.id === activeId));
  const question = questions[index];
  if (!question) return null;
  const questionId = question.id;
  const draft = drafts[questionId] ?? empty;
  const single = question.answer_type === "single_choice";
  const limit = question.max_selections;
  const count = draft.selected.length + Number(draft.other);
  const text = draft.text.trim();
  const hasInput = count > 0 || Boolean(text);
  const selections = draft.selected.length + Number(Boolean(text));
  const valid = hasInput && (!draft.other || Boolean(text))
    && selections >= question.min_selections && selections <= limit;
  const editable = Boolean(canAnswer && onSubmit) && !busy;

  // Arrows can bypass a draft. Wrap back to it before treating this step as the last one.
  const answers = questions.map(item => drafts[item.id]?.confirmed);
  const following = answers.findIndex((answer, i) => i > index && !answer);
  const pending = following >= 0 ? following : answers.findIndex((answer, i) => i < index && !answer);
  const final = pending < 0;
  const disabled = !editable || (final && !canSubmit);

  function move(position: number) {
    setActiveId(questions[position]?.id);
    title.current?.focus();
  }

  function edit(changes: Partial<Draft>) {
    setDrafts(state => ({ ...state, [questionId]: { ...draft, ...changes, confirmed: undefined } }));
    setError(false);
  }

  function selectOption(id: string, checked: boolean) {
    const selected = single ? [id] : checked ? [...draft.selected, id] : draft.selected.filter(value => value !== id);
    const next = { ...(single ? empty : draft), selected };
    // A completed choice needs no separate confirmation. Other still needs its text,
    // and arrow keys must let keyboard users browse the radio group before committing.
    if (checked && !next.other && !disabled && !browsingOptions.current && (single || selected.length === limit)) {
      void confirm(next);
    } else {
      edit(next);
    }
  }

  async function confirm(next = draft) {
    if (disabled || submitting.current || !onSubmit || (next === draft && hasInput && !valid)) return;
    const value = next.text.trim();
    const confirmed: CaltraSessionQuestionAnswer = next.selected.length || value
      ? { question_id: questionId, disposition: "answered", answer: { option_ids: next.selected, ...(value ? { text: value } : {}) } }
      : { question_id: questionId, disposition: "skipped" };
    setDrafts(state => ({ ...state, [questionId]: { ...next, confirmed } }));
    setError(false);
    if (!final) {
      move(pending);
      return;
    }
    // Include this action synchronously, without an effect that could resend on refresh.
    const outcomes = [...answers];
    outcomes[index] = confirmed;
    if (!outcomes.every(answer => answer !== undefined)) return;
    submitting.current = true;
    setBusy(true);
    try { await onSubmit(outcomes); }
    catch { setError(true); }
    finally { submitting.current = false; setBusy(false); }
  }

  function handleKey(event: KeyboardEvent<HTMLFieldSetElement>) {
    browsingOptions.current = single && event.key.startsWith("Arrow");
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    if (!event.repeat && valid) void confirm();
  }

  return <section aria-label={labels.waiting} aria-busy={busy}
    className="w-full min-w-0 rounded-2xl border border-foreground/10 bg-background px-3 pt-3 pb-1.5 text-sm">
    <h3 id={titleId} ref={title} tabIndex={-1} className="max-h-24 overflow-y-auto px-1 font-medium leading-snug wrap-anywhere outline-none">
      {question.prompt}
    </h3>
    <div className="mt-1 max-h-[min(30dvh,16rem)] overflow-y-auto" key={question.id}>
      {question.description && <p className="px-1 pb-1 text-muted-foreground wrap-anywhere">{question.description}</p>}
      <fieldset aria-labelledby={titleId} disabled={!editable} className="min-w-0" onKeyDown={handleKey}
        onKeyUp={() => { browsingOptions.current = false; }} onPointerDown={() => { browsingOptions.current = false; }}>
        {question.options.map(option => <label key={option.id}
          className="flex min-h-9 cursor-pointer items-center gap-2.5 rounded-lg px-1 py-1 hover:bg-muted/60 has-checked:bg-muted pointer-coarse:min-h-11">
          <input className="size-4 shrink-0 accent-primary" type={single ? "radio" : "checkbox"} name={titleId}
            value={option.id} checked={draft.selected.includes(option.id)}
            disabled={!single && count >= limit && !draft.selected.includes(option.id)}
            onChange={event => selectOption(option.id, event.target.checked)} />
          <span className="min-w-0 wrap-anywhere"><span className="font-medium">{option.label}</span>
            {option.description && <span className="ml-2 text-muted-foreground"> {option.description}</span>}</span>
        </label>)}
        {question.allow_other && <label className="flex min-h-9 cursor-pointer items-center gap-2.5 rounded-lg px-1 hover:bg-muted/60 pointer-coarse:min-h-11">
          <input className="size-4 shrink-0 accent-primary" type={single ? "radio" : "checkbox"} name={titleId}
            checked={draft.other} disabled={!single && count >= limit && !draft.other}
            onChange={event => edit({ other: event.target.checked, text: "", ...(single ? { selected: [] } : {}) })} />
          {labels.other}</label>}
        {(question.answer_type === "text" || draft.other) && <textarea aria-label={labels.answer} placeholder={labels.answer}
          rows={1} enterKeyHint={final ? "done" : "next"}
          className="mt-1 block field-sizing-content max-h-28 min-h-10 w-full resize-none rounded-lg bg-muted/60 px-3 py-2 text-base leading-6 outline-none placeholder:text-muted-foreground focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset sm:text-sm"
          value={draft.text} onChange={event => edit({ text: event.target.value })} maxLength={4000} />}
      </fieldset>
    </div>
    {error && <p role="alert" className="px-1 pt-1 text-destructive">{labels.failed}</p>}
    <div className="mt-1 flex flex-wrap items-center gap-1">
      {questions.length > 1 && <div className="-ml-1 flex items-center text-xs text-muted-foreground tabular-nums">
        <Button type="button" variant="ghost" size="icon" className="size-9 pointer-coarse:size-11" aria-label={labels.previous}
          disabled={index === 0 || busy} onClick={() => move(index - 1)}><ChevronLeft /></Button>
        <span aria-live="polite">{labels.progress(index + 1, questions.length)}</span>
        <Button type="button" variant="ghost" size="icon" className="size-9 pointer-coarse:size-11" aria-label={labels.nextQuestion}
          disabled={index === questions.length - 1 || busy} onClick={() => move(index + 1)}><ChevronRight /></Button>
      </div>}
      {draft.confirmed && !busy && !error && <span className="text-xs text-muted-foreground">
        {draft.confirmed.disposition === "skipped" ? labels.skipped : labels.confirmed}
      </span>}
      {canAnswer && onSubmit && <div className="ml-auto flex items-center gap-1">
        {single && hasInput && <Button type="button" variant="ghost" disabled={!editable} className="text-muted-foreground pointer-coarse:h-11"
          onClick={() => edit(empty)}>{labels.clear}</Button>}
        <Button type="button" variant={hasInput || error ? "default" : "secondary"} className="min-w-24 rounded-full transition-none pointer-coarse:h-11"
          disabled={disabled || (hasInput && !valid)} onClick={() => void confirm()}>
          {error ? labels.retry : !hasInput ? labels.skip : final ? labels.done : labels.next}
          {hasInput && !error && (final ? <Check /> : <ArrowRight />)}
        </Button>
      </div>}
    </div>
  </section>;
}
