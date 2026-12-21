"use client";

import { CaltraApiError, type CaltraOpenSessionQuestions, type CaltraSessionRuntime } from "@caltra/client";
import { useEffect, useRef, useState, useSyncExternalStore, type ComponentType } from "react";
import { SessionQuestionCard, questionLabels, type SessionQuestionCardProps } from "./session_question_card.js";

/** Keeps open questions and their drafts above the composer across transcript updates. */
export function SessionQuestionPanel({ session, locale = "en", Question = SessionQuestionCard }: {
  session: CaltraSessionRuntime;
  locale?: SessionQuestionCardProps["locale"];
  Question?: ComponentType<SessionQuestionCardProps>;
}) {
  const { connection, historyLoaded, isRunning, messages } = useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot);
  const latest = messages.at(-1);
  const [open, setOpen] = useState<CaltraOpenSessionQuestions>();
  const [reload, setReload] = useState(0);
  const [failed, setFailed] = useState(false);
  const request = useRef<AbortController | null>(null);
  const ready = connection === "connected" && historyLoaded && !isRunning;

  useEffect(() => {
    if (!ready) return;
    const controller = new AbortController();
    request.current = controller;
    void session.listOpenQuestions(controller.signal).then(value => {
      if (controller.signal.aborted) return;
      setOpen(value);
      setFailed(false);
    }).catch(error => {
      if (controller.signal.aborted) return;
      if (error instanceof CaltraApiError && [401, 403, 404].includes(error.status)) setOpen(undefined);
      // Older API deployments have no open-questions route.
      setFailed(!(error instanceof CaltraApiError && error.status === 404));
    });
    return () => controller.abort();
  }, [session, ready, latest?.id, latest?.status, reload]);

  const labels = questionLabels[locale];
  const questions = open?.batches.flatMap(batch => batch.questions.filter(question => question.disposition === null)) ?? [];
  if (!questions.length && !failed) return null;
  return <div className="min-w-0 -mb-2.5" data-slot="caltra-session-questions">
    {failed && <p className="text-sm" role="alert">{labels.loadFailed} <button type="button" className="underline" onClick={() => setReload(value => value + 1)}>{labels.retry}</button></p>}
    {!!questions.length && open && <Question questions={questions} locale={locale} canAnswer={open.can_answer} canSubmit={ready && !failed} onSubmit={async answers => {
      const batchIds = open.batches.map(batch => batch.id);
      try {
        await session.submitOpenQuestions(batchIds, answers);
        request.current?.abort();
        setOpen(current => current && { ...current, batches: current.batches.filter(batch => !batchIds.includes(batch.id)) });
      } finally {
        setReload(value => value + 1);
      }
    }} />}
  </div>;
}
