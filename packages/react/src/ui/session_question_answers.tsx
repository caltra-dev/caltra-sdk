"use client";

import type { CaltraQuestionAnswersPart } from "@caltra/client";
import { questionLabels } from "./session_question_card.js";

export interface SessionQuestionAnswersProps {
  answers: CaltraQuestionAnswersPart["answers"];
  locale?: "en" | "it";
}

/** Renders the submitted outcomes at the user's message position in the transcript. */
export function SessionQuestionAnswers({ answers, locale = "en" }: SessionQuestionAnswersProps) {
  const labels = questionLabels[locale];
  return <ul aria-label={labels.answered} data-slot="caltra-question-answers" className="w-full min-w-0 list-none divide-y divide-border rounded-xl border border-border bg-background text-sm">
    {answers.map(answer => <li key={answer.question_id} className="space-y-1 px-4 py-3 wrap-anywhere">
      {answer.disposition === "skipped" && <p className="text-muted-foreground">{labels.skipped}</p>}
      {answer.disposition === "dismissed" && <p className="text-muted-foreground">{labels.dismissed}</p>}
      {answer.selected_labels.length > 0 && <p>{answer.selected_labels.join(", ")}</p>}
      {answer.text && <p className="whitespace-pre-wrap">{answer.text}</p>}
    </li>)}
  </ul>;
}
