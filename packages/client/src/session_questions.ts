import { z } from "zod";

const option = z.object({ id: z.string(), label: z.string(), description: z.string().nullable() });
const answer = z.object({
  answer_option_ids: z.array(z.string()).nullable(),
  answer_text: z.string().nullable(),
  answer_source_message_id: z.uuid().nullable(),
  answered_at: z.string().nullable(),
});

const question = answer.extend({
  id: z.uuid(),
  prompt: z.string(),
  description: z.string().nullable(),
  answer_type: z.enum(["single_choice", "multiple_choice", "text"]),
  min_selections: z.number().int(),
  max_selections: z.number().int(),
  allow_other: z.boolean(),
  options: z.array(option),
  disposition: z.enum(["answered", "skipped", "dismissed"]).nullable(),
  dismissal_reason: z.string().nullable(),
});

export const SessionQuestionBatchSchema = z.object({
  id: z.uuid(),
  tool_call_id: z.string(),
  submitted_at: z.string().nullable(),
  submission_message_id: z.uuid().nullable().optional(),
  can_answer: z.boolean(),
  questions: z.array(question).min(1).max(5),
});

export const OpenSessionQuestionsSchema = z.object({
  can_answer: z.boolean(),
  batches: z.array(z.object({ id: z.uuid(), questions: z.array(question).min(1).max(5) })),
});

export const QuestionAnswersPartSchema = z.object({
  type: z.literal("question_answers"),
  batch_id: z.uuid(),
  answers: z.array(z.object({
    question_id: z.uuid(),
    prompt: z.string(),
    disposition: z.enum(["answered", "skipped", "dismissed"]),
    selected_labels: z.array(z.string()),
    text: z.string().nullable(),
  })).min(1).max(5),
});

export const SessionQuestionHistorySchema = z.object({
  items: z.array(answer.extend({
    id: z.uuid(), batch_id: z.uuid(), prompt: z.string(), options: z.array(option.pick({ id: true, label: true })),
  })),
  next_cursor: z.string().nullable(),
});

export type CaltraSessionQuestion = z.infer<typeof question>;
export type CaltraSessionQuestionBatch = z.infer<typeof SessionQuestionBatchSchema>;
export type CaltraSessionQuestionHistory = z.infer<typeof SessionQuestionHistorySchema>;
export type CaltraQuestionAnswersPart = z.infer<typeof QuestionAnswersPartSchema>;
export type CaltraOpenSessionQuestions = z.infer<typeof OpenSessionQuestionsSchema>;
export type CaltraSessionQuestionAnswer = { question_id: string } & (
  | { disposition: "skipped" }
  | { disposition: "answered"; answer: { option_ids: string[]; text?: string } }
);
