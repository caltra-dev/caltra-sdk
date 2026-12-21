// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { CaltraSessionRuntime, type CaltraSessionEvent, type CaltraSessionMessage } from "@caltra/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CaltraChat } from "../src/ui/chat.js";

beforeAll(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollTo = vi.fn();
});
afterEach(cleanup);

function fixture(initiallyRunning = false, includeDetails = true) {
  const startedAt = "2026-12-20T01:00:00.000Z";
  const completedAt = "2026-12-20T01:00:07.800Z";
  let running = initiallyRunning;
  const activity = () => ({ id: "turn", started_at: startedAt, completed_at: running ? null : completedAt, commentary: "" });
  const user: CaltraSessionMessage = {
    id: "request", role: "user", status: "completed", created_at: startedAt, text: "Verify the count.",
  };
  const tool = { id: "call", name: "demo.calculate", status: "completed" as const };
  const reasoning = [
    { position: 0, text: "**Counting the patterns**\n\nCompare the independent totals." },
    { position: 1, text: "**Verifying the gap count**" },
  ];
  const step = (): CaltraSessionMessage => ({
    id: "analysis-step", role: "assistant", status: running ? "streaming" : "completed", created_at: startedAt, text: "",
    turn_activity: { ...activity(), commentary: "I’ll verify the count with a tool.",
      ...(!running && includeDetails ? { details: { reasoning, tools: [tool] } } : {}) },
    reasoning: { status: running ? "streaming" : "completed" },
    ...(!running ? { tool_call_count: 1 } : {}),
  });
  const finalAnswer = (): CaltraSessionMessage => ({
    id: "answer-step", role: "assistant", status: "completed", created_at: completedAt,
    text: "The result is 132.", turn_activity: activity(),
  });
  const updated = Promise.withResolvers<CaltraSessionEvent | null>();
  const closed = Promise.withResolvers<void>();
  const reasoningClosed = Promise.withResolvers<void>();
  const client = {
    openSessionEvents: vi.fn(async () => ({
      async *[Symbol.asyncIterator]() {
        const event = await updated.promise;
        if (event) yield event;
        await closed.promise;
      },
      async close() { updated.resolve(null); closed.resolve(); },
    })),
    openSessionReasoningEvents: vi.fn(async () => ({
      async *[Symbol.asyncIterator]() { await reasoningClosed.promise; },
      async close() { reasoningClosed.resolve(); },
    })),
    getSessionReasoning: vi.fn(async () => ({
      message_id: "analysis-step", stream_id: "stream", sequence: 1, status: running ? "streaming" : "completed",
      parts: reasoning.map(part => ({ ...part, status: running && part.position === 1 ? "streaming" : "completed" })),
    })),
    listSessionMessages: vi.fn(async () => ({
      data: [user, step(), ...(!running ? [finalAnswer()] : [])], next_cursor: null,
    })),
    getSessionById: vi.fn(async () => ({ id: "activity-session", is_running: running })),
    listSessionToolSummaries: vi.fn(async () => ({ data: [{ message_id: "analysis-step", tool_calls: [tool] }] })),
    getSessionToolDetails: vi.fn(async () => ({ ...tool, arguments: { operation: "divide" }, result: "132" })),
  };
  const runtime = new CaltraSessionRuntime(client as never, "activity-session", { toolHistory: "count" });
  return { client, runtime, user, finalAnswer, complete: () => {
    running = false;
    updated.resolve({ event: "session.updated", id: "settled", data: { session_id: "activity-session" } });
  } };
}

describe("turn activity", () => {
  it.each([
    { scenario: "timestamps alone", reasoning: [], hidden: false },
    { scenario: "a temporary status heading", reasoning: [{ position: 0, text: "**Thinking**" }], hidden: false },
    { scenario: "hidden reasoning", reasoning: [{ position: 0, text: "Checking the count." }], hidden: true },
  ])("shows the answer without a duration for $scenario", async ({ reasoning, hidden }) => {
    const { client, runtime, user, finalAnswer } = fixture();
    const answer = finalAnswer();
    answer.turn_activity!.details = { reasoning, tools: [] };
    client.listSessionMessages.mockResolvedValue({ data: [user, answer], next_cursor: null });
    await runtime.start();
    try {
      render(<CaltraChat runtime={runtime} reasoningDisplay={hidden ? "hidden" : "auto"} />);
      expect(await screen.findByText(answer.text)).toBeTruthy();
      expect(screen.queryByText(/Worked for/)).toBeNull();
      expect(client.getSessionReasoning).not.toHaveBeenCalled();
      expect(client.listSessionToolSummaries).not.toHaveBeenCalled();
    } finally { await runtime.stop(); }
  });

  it("opens and reopens settled activity immediately from the transcript", async () => {
    const { client, runtime } = fixture();
    await runtime.start();
    try {
      render(<CaltraChat runtime={runtime} />);
      const answer = await screen.findByText("The result is 132.");
      const disclosures = screen.getAllByRole("button", { name: "Worked for 7s" });
      expect(disclosures).toHaveLength(1);
      const disclosure = disclosures[0]!;
      expect(disclosure.getAttribute("aria-expanded")).toBe("false");
      expect(disclosure.compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(screen.queryByText("Counting the patterns")).toBeNull();
      expect(screen.queryByText("I’ll verify the count with a tool.")).toBeNull();
      expect(screen.queryByRole("button", { name: "Used tool: demo.calculate" })).toBeNull();
      expect(client.getSessionReasoning).not.toHaveBeenCalled();
      expect(client.listSessionToolSummaries).not.toHaveBeenCalled();

      fireEvent.click(disclosure);
      const summaryHeading = screen.getByText("Counting the patterns");
      expect(summaryHeading.tagName).toBe("STRONG");
      expect(screen.getByText("Compare the independent totals.")).toBeTruthy();
      expect(screen.queryByText("Verifying the gap count")).toBeNull();
      expect(screen.getByText("I’ll verify the count with a tool.")).toBeTruthy();
      const tool = screen.getByRole("button", { name: "Used tool: demo.calculate" });
      expect(client.getSessionToolDetails).not.toHaveBeenCalled();
      fireEvent.click(tool);
      await vi.waitFor(() => expect(client.getSessionToolDetails)
        .toHaveBeenCalledExactlyOnceWith("activity-session", "analysis-step", "call"));
      expect(await screen.findByText("132", { exact: true })).toBeTruthy();
      expect(screen.getByText("The result is 132.")).toBeTruthy();

      fireEvent.click(disclosure);
      expect(screen.queryByText("132", { exact: true })).toBeNull();
      fireEvent.click(disclosure);
      expect(screen.getByText("Compare the independent totals.")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Used tool: demo.calculate" }));
      expect(screen.getByText("132", { exact: true })).toBeTruthy();
      expect(screen.queryByRole("status")).toBeNull();
      expect(client.getSessionToolDetails).toHaveBeenCalledTimes(1);
      expect(client.getSessionReasoning).not.toHaveBeenCalled();
      expect(client.listSessionToolSummaries).not.toHaveBeenCalled();
    } finally { await runtime.stop(); }
  });

  it("can still open activity served by an older API without embedded details", async () => {
    const { client, runtime } = fixture(false, false);
    await runtime.start();
    try {
      render(<CaltraChat runtime={runtime} />);
      fireEvent.click(await screen.findByRole("button", { name: "Worked for 7s" }));
      expect(await screen.findByText("Compare the independent totals.")).toBeTruthy();
      expect(await screen.findByRole("button", { name: "Used tool: demo.calculate" })).toBeTruthy();
      expect(client.getSessionReasoning).toHaveBeenCalledTimes(1);
      expect(client.listSessionToolSummaries).toHaveBeenCalledTimes(1);
    } finally { await runtime.stop(); }
  });

  it("shows a temporary live summary next to the native marker and takes it out of the transcript on completion", async () => {
    const { client, runtime, complete } = fixture(true);
    await runtime.start();
    try {
      render(<CaltraChat runtime={runtime} />);
      const liveTitle = await screen.findByText("Verifying the gap count");
      const marker = screen.getByLabelText("Assistant is working");
      expect(marker.textContent).toBe("●");
      expect(marker.nextElementSibling).toBe(liveTitle);
      expect(screen.queryByText("Compare the independent totals.")).toBeNull();
      expect(screen.queryByText("I’ll verify the count with a tool.")).toBeNull();
      expect(screen.queryByRole("button", { name: "Worked for 7s" })).toBeNull();
      expect(client.openSessionReasoningEvents).toHaveBeenCalledTimes(1);

      await act(async () => complete());
      const disclosure = await screen.findByRole("button", { name: "Worked for 7s" });
      expect(screen.queryByLabelText("Assistant is working")).toBeNull();
      expect(screen.queryByText("Verifying the gap count")).toBeNull();
      expect(screen.getByText("The result is 132.")).toBeTruthy();

      const reasoningReads = client.getSessionReasoning.mock.calls.length;
      fireEvent.click(disclosure);
      const activity = disclosure.closest(".caltra-turn-activity") as HTMLElement;
      expect(within(activity).getByText("Counting the patterns").tagName).toBe("STRONG");
      expect(within(activity).getByText("Compare the independent totals.")).toBeTruthy();
      expect(within(activity).queryByText("Verifying the gap count")).toBeNull();
      expect(client.openSessionReasoningEvents).toHaveBeenCalledTimes(1);
      expect(client.getSessionReasoning).toHaveBeenCalledTimes(reasoningReads);
      expect(client.listSessionToolSummaries).not.toHaveBeenCalled();
    } finally { await runtime.stop(); }
  });
});
