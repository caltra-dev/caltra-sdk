// @vitest-environment jsdom
import type { CaltraSessionQuestion } from "@caltra/client";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { SessionQuestionCard } from "../src/ui/session_question_card.js";

afterEach(cleanup);

const first: CaltraSessionQuestion = {
  id: "first", prompt: "Where?", answer_type: "text", options: [], description: null,
  min_selections: 1, max_selections: 1, allow_other: false, disposition: null,
  answer_option_ids: null, answer_text: null, answer_source_message_id: null,
  answered_at: null, dismissal_reason: null,
};
const second = { ...first, id: "second", prompt: "When?" };
const firstSkip = { question_id: first.id, disposition: "skipped" };
const secondSkip = { question_id: second.id, disposition: "skipped" };

it("sends a single skip immediately, discards draft text and prevents duplicate submission", async () => {
  const pending = Promise.withResolvers<void>();
  const onSubmit = vi.fn(() => pending.promise);
  render(<SessionQuestionCard questions={[first]} locale="it" canAnswer onSubmit={onSubmit} />);
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "discard me" } });
  fireEvent.click(screen.getByRole("button", { name: "Salta" }));
  expect(onSubmit).toHaveBeenCalledExactlyOnceWith([firstSkip]);
  expect(screen.queryByRole("button", { name: "Salta" })).toBeNull();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Invia" }).disabled).toBe(true);
  await act(async () => pending.resolve());
});

it("sends all skips in question order when the last unskipped question is revisited", async () => {
  const onSubmit = vi.fn(async () => {});
  render(<SessionQuestionCard questions={[first, second]} canAnswer onSubmit={onSubmit} />);
  fireEvent.click(screen.getByRole("button", { name: "Next question" }));
  fireEvent.click(screen.getByRole("button", { name: "Skip" }));
  expect(onSubmit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Previous question" }));
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Skip" })));
  expect(onSubmit).toHaveBeenCalledExactlyOnceWith([firstSkip, secondSkip]);
});

it("waits for explicit submission when any answer is present", async () => {
  const onSubmit = vi.fn(async () => {});
  render(<SessionQuestionCard questions={[first, second]} canAnswer onSubmit={onSubmit} />);
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Entrance" } });
  fireEvent.click(screen.getByRole("button", { name: "Next" }));
  fireEvent.click(screen.getByRole("button", { name: "Skip" }));
  expect(onSubmit).not.toHaveBeenCalled();
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Submit" })));
  expect(onSubmit).toHaveBeenCalledWith([
    { question_id: first.id, disposition: "answered", answer: { option_ids: [], text: "Entrance" } },
    secondSkip,
  ]);
});

it("respects submission availability and keeps the skips available to retry after failure", async () => {
  const onSubmit = vi.fn(async () => {}).mockRejectedValueOnce(new Error("offline"));
  const props = { questions: [first, second], canAnswer: true, onSubmit };
  const view = render(<SessionQuestionCard {...props} canSubmit={false} />);
  fireEvent.click(screen.getByRole("button", { name: "Skip" }));
  fireEvent.click(screen.getByRole("button", { name: "Skip" }));
  expect(onSubmit).not.toHaveBeenCalled();
  view.rerender(<SessionQuestionCard {...props} />);
  fireEvent.click(screen.getByRole("button", { name: "Skip" }));
  await screen.findByRole("alert");
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Submit" })));
  expect(onSubmit).toHaveBeenCalledTimes(2);
  expect(onSubmit).toHaveBeenNthCalledWith(1, [firstSkip, secondSkip]);
  expect(onSubmit).toHaveBeenNthCalledWith(2, [firstSkip, secondSkip]);
  expect(screen.queryByRole("alert")).toBeNull();
});
