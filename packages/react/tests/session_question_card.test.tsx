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
const third = { ...first, id: "third", prompt: "Who?" };
const choice: CaltraSessionQuestion = {
  ...first,
  answer_type: "multiple_choice",
  max_selections: 2,
  options: [
    { id: "entrance", label: "Entrance", description: null },
    { id: "balcony", label: "Balcony", description: null },
  ],
};
const firstSkip = { question_id: first.id, disposition: "skipped" };
const secondSkip = { question_id: second.id, disposition: "skipped" };

it("waits for Other text and lets it be cleared before skipping the only question", async () => {
  const onSubmit = vi.fn(async () => {});
  render(<SessionQuestionCard questions={[{ ...choice, answer_type: "single_choice", max_selections: 1, allow_other: true }]} canAnswer onSubmit={onSubmit} />);
  fireEvent.click(screen.getByRole("radio", { name: "Other" }));
  expect(screen.queryByRole("button", { name: "Skip" })).toBeNull();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Done" }).disabled).toBe(true);
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Garden" } });
  expect(onSubmit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Clear" }));
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Skip" })));
  expect(onSubmit).toHaveBeenCalledExactlyOnceWith([firstSkip]);
});

it("advances on a radio choice, accepts a revision and sends when the final checkbox reaches the limit", async () => {
  const onSubmit = vi.fn(async () => {});
  const radio = { ...choice, id: "radio", answer_type: "single_choice" as const, max_selections: 1 };
  render(<SessionQuestionCard questions={[radio, choice]} canAnswer onSubmit={onSubmit} />);
  fireEvent.click(screen.getByRole("radio", { name: "Entrance" }));
  expect(screen.getByRole("checkbox", { name: "Entrance" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Previous question" }));
  expect(screen.getByRole<HTMLInputElement>("radio", { name: "Entrance" }).checked).toBe(true);
  fireEvent.click(screen.getByRole("radio", { name: "Balcony" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "Entrance" }));
  expect(onSubmit).not.toHaveBeenCalled();
  await act(async () => fireEvent.click(screen.getByRole("checkbox", { name: "Balcony" })));
  expect(onSubmit).toHaveBeenCalledExactlyOnceWith([
    { question_id: radio.id, disposition: "answered", answer: { option_ids: ["balcony"] } },
    { question_id: choice.id, disposition: "answered", answer: { option_ids: ["entrance", "balcony"] } },
  ]);
});

it("sends a final radio choice without carrying over the Other draft", async () => {
  const onSubmit = vi.fn(async () => {});
  const radio = { ...choice, answer_type: "single_choice" as const, max_selections: 1, allow_other: true };
  render(<SessionQuestionCard questions={[radio]} canAnswer onSubmit={onSubmit} />);
  fireEvent.click(screen.getByRole("radio", { name: "Other" }));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Garden" } });
  await act(async () => fireEvent.click(screen.getByRole("radio", { name: "Entrance" })));
  expect(onSubmit).toHaveBeenCalledExactlyOnceWith([
    { question_id: radio.id, disposition: "answered", answer: { option_ids: ["entrance"] } },
  ]);
});

it("offers Salta for blank text and confirms answers with Avanti and Fine", async () => {
  const onSubmit = vi.fn(async () => {});
  render(<SessionQuestionCard questions={[first, second]} locale="it" canAnswer onSubmit={onSubmit} />);
  const textbox = screen.getByRole("textbox");
  fireEvent.change(textbox, { target: { value: "   " } });
  expect(screen.getByRole("button", { name: "Salta" })).toBeTruthy();
  fireEvent.change(textbox, { target: { value: "Ingresso" } });
  expect(screen.queryByRole("button", { name: "Salta" })).toBeNull();
  fireEvent.change(textbox, { target: { value: "" } });
  expect(screen.getByRole("button", { name: "Salta" })).toBeTruthy();
  fireEvent.change(textbox, { target: { value: "Ingresso" } });
  fireEvent.click(screen.getByRole("button", { name: "Avanti" }));
  expect(onSubmit).not.toHaveBeenCalled();
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Domani" } });
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Fine" })));
  expect(onSubmit).toHaveBeenCalledExactlyOnceWith([
    { question_id: first.id, disposition: "answered", answer: { option_ids: [], text: "Ingresso" } },
    { question_id: second.id, disposition: "answered", answer: { option_ids: [], text: "Domani" } },
  ]);
});

it("wraps to the next open question and submits all skips once in question order", async () => {
  const pending = Promise.withResolvers<void>();
  const onSubmit = vi.fn(() => pending.promise);
  render(<SessionQuestionCard questions={[first, second, third]} canAnswer onSubmit={onSubmit} />);
  fireEvent.click(screen.getByRole("button", { name: "Next question" }));
  fireEvent.click(screen.getByRole("button", { name: "Skip" }));
  expect(screen.getByRole("heading", { name: third.prompt })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Skip" }));
  expect(screen.getByRole("heading", { name: first.prompt })).toBeTruthy();
  expect(onSubmit).not.toHaveBeenCalled();
  const skip = screen.getByRole("button", { name: "Skip" });
  act(() => {
    fireEvent.click(skip);
    fireEvent.click(skip);
  });
  expect(onSubmit).toHaveBeenCalledExactlyOnceWith([
    firstSkip, secondSkip, { question_id: third.id, disposition: "skipped" },
  ]);
  await act(async () => pending.resolve());
});

it("confirms multiline text with Enter and submits the mixed batch on the final Skip", async () => {
  const onSubmit = vi.fn(async () => {});
  render(<SessionQuestionCard questions={[first, second]} canAnswer onSubmit={onSubmit} />);
  const textbox = screen.getByRole("textbox");
  fireEvent.change(textbox, { target: { value: "Entrance" } });
  expect(fireEvent.keyDown(textbox, { key: "Enter", shiftKey: true })).toBe(true);
  expect(screen.getByRole("heading", { name: first.prompt })).toBeTruthy();
  // jsdom does not apply the browser's default insertion for Shift+Enter.
  fireEvent.change(textbox, { target: { value: "Entrance\nSide door" } });
  fireEvent.keyDown(textbox, { key: "Enter" });
  expect(screen.getByRole("heading", { name: second.prompt })).toBeTruthy();
  expect(onSubmit).not.toHaveBeenCalled();
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Skip" })));
  expect(onSubmit).toHaveBeenCalledExactlyOnceWith([
    { question_id: first.id, disposition: "answered", answer: { option_ids: [], text: "Entrance\nSide door" } },
    secondSkip,
  ]);
});

it("confirms a selection with Enter and requires confirmation again after editing", async () => {
  const onSubmit = vi.fn(async () => {});
  render(<SessionQuestionCard questions={[choice, second]} canAnswer onSubmit={onSubmit} />);
  const entrance = screen.getByRole("checkbox", { name: "Entrance" });
  fireEvent.click(entrance);
  expect(screen.queryByRole("button", { name: "Skip" })).toBeNull();
  fireEvent.click(entrance);
  expect(screen.getByRole("button", { name: "Skip" })).toBeTruthy();
  fireEvent.click(entrance);
  fireEvent.keyDown(entrance, { key: "Enter" });
  expect(screen.getByRole("heading", { name: second.prompt })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Previous question" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "Entrance" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "Balcony" }));
  fireEvent.click(screen.getByRole("button", { name: "Next question" }));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Tomorrow" } });
  fireEvent.click(screen.getByRole("button", { name: "Next" }));
  expect(screen.getByRole("heading", { name: choice.prompt })).toBeTruthy();
  expect(onSubmit).not.toHaveBeenCalled();
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Done" })));
  expect(onSubmit).toHaveBeenCalledExactlyOnceWith([
    { question_id: choice.id, disposition: "answered", answer: { option_ids: ["balcony"] } },
    { question_id: second.id, disposition: "answered", answer: { option_ids: [], text: "Tomorrow" } },
  ]);
});

it("disables the final action when submission is unavailable and retries the same batch after failure", async () => {
  const onSubmit = vi.fn(async () => {}).mockRejectedValueOnce(new Error("offline"));
  const props = { questions: [first, second], canAnswer: true, onSubmit };
  const view = render(<SessionQuestionCard {...props} canSubmit={false} />);
  fireEvent.click(screen.getByRole("button", { name: "Skip" }));
  const finalSkip = screen.getByRole<HTMLButtonElement>("button", { name: "Skip" });
  expect(finalSkip.disabled).toBe(true);
  fireEvent.click(finalSkip);
  const textbox = screen.getByRole("textbox");
  fireEvent.change(textbox, { target: { value: "Tomorrow" } });
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Done" }).disabled).toBe(true);
  fireEvent.keyDown(textbox, { key: "Enter" });
  expect(onSubmit).not.toHaveBeenCalled();
  fireEvent.change(textbox, { target: { value: "" } });
  view.rerender(<SessionQuestionCard {...props} />);
  fireEvent.click(screen.getByRole("button", { name: "Skip" }));
  await screen.findByRole("alert");
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Try again" })));
  expect(onSubmit).toHaveBeenCalledTimes(2);
  expect(onSubmit).toHaveBeenNthCalledWith(1, [firstSkip, secondSkip]);
  expect(onSubmit).toHaveBeenNthCalledWith(2, [firstSkip, secondSkip]);
  expect(screen.queryByRole("alert")).toBeNull();
});
