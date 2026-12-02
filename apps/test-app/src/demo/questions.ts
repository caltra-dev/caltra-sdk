import type { CaltraSessionQuestionBatch } from "@caltra/client";

export const demoQuestionSessionId = "70000000-0000-4000-8000-000000000009";
export const demoQuestionMessageId = "70000000-0000-4000-8000-000000000010";
const empty = { description: null, min_selections: 1, max_selections: 1, allow_other: false,
  disposition: null, answer_option_ids: null, answer_text: null, answer_source_message_id: null, answered_at: null, dismissal_reason: null } as const;

export class DemoQuestions {
  readonly batch: CaltraSessionQuestionBatch = {
    id: "70000000-0000-4000-8000-000000000011", tool_call_id: "demo-questions", submitted_at: null, can_answer: true,
    questions: [
      { ...empty, id: "70000000-0000-4000-8000-000000000012", prompt: "Where is the external siren?",
        description: "The installation report lists the siren without its location.", answer_type: "single_choice", allow_other: true,
        options: [{ id: "north", label: "North entrance", description: "Beside the pedestrian gate." },
          { id: "south", label: "South entrance", description: "Beside the driveway." }] },
      { ...empty, id: "70000000-0000-4000-8000-000000000013", prompt: "Which systems are in scope?",
        answer_type: "multiple_choice", max_selections: 2,
        options: [{ id: "gate", label: "Gate", description: null }, { id: "alarm", label: "Alarm", description: null }] },
      { ...empty, id: "70000000-0000-4000-8000-000000000014", prompt: "What did the technician observe?",
        answer_type: "text", options: [] },
    ],
  };

  submit(input: unknown) {
    if (this.batch.submitted_at) return this.batch;
    if (!Array.isArray(input) || input.length !== this.batch.questions.length) throw new Error("Every step needs an outcome.");
    const outcomes = this.batch.questions.map(question => {
      const item = input.find(answer => answer.question_id === question.id);
      if (!item || !["answered", "skipped"].includes(item.disposition)) throw new Error("Every step needs an outcome.");
      return item;
    });
    for (const [index, question] of this.batch.questions.entries()) {
      const item = outcomes[index];
      question.disposition = item.disposition;
      if (item.disposition === "answered") {
        question.answer_option_ids = item.answer.option_ids;
        question.answer_text = item.answer.text ?? null;
        question.answered_at = new Date().toISOString();
      }
    }
    this.batch.submitted_at = new Date().toISOString();
    this.batch.can_answer = false;
    return this.batch;
  }
}
