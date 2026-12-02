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
  return <dl aria-label={labels.answered} data-slot="caltra-question-answers" className="w-full min-w-0 divide-y divide-border rounded-xl border border-border bg-background text-sm">
    {answers.map(answer => <div key={answer.question_id} className="space-y-1 px-4 py-3 wrap-anywhere">
      <dt className="font-medium text-foreground">{answer.prompt}</dt>
      <dd className="space-y-1 text-muted-foreground">
        {answer.disposition === "skipped" && <p>{labels.skipped}</p>}
        {answer.disposition === "dismissed" && <p>{labels.dismissed}</p>}
        {answer.selected_labels.length > 0 && <p>{answer.selected_labels.join(", ")}</p>}
        {answer.text && <p className="whitespace-pre-wrap">{answer.text}</p>}
      </dd>
    </div>)}
  </dl>;
}
