// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { CaltraSessionRuntime, type CaltraSessionEvent, type CaltraSessionMessage,
  type CaltraToolSummaryEvent, type CaltraToolDetailEvent } from "@caltra/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CaltraChat } from "../src/ui/chat.js";

beforeAll(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollTo = vi.fn();
});
afterEach(cleanup);

function eventChannel<Event = CaltraSessionEvent>() {
  const queue: Event[] = [];
  let signal = Promise.withResolvers<void>();
  let closed = false;
  return {
    push(event: Event) { queue.push(event); signal.resolve(); },
    async *[Symbol.asyncIterator]() {
      while (!closed) {
        const event = queue.shift();
        if (event) yield event;
        else {
          await signal.promise;
          signal = Promise.withResolvers<void>();
        }
      }
    },
    close: vi.fn(async () => { closed = true; signal.resolve(); }),
  };
}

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
  const events = eventChannel();
  const reasoningEvents = eventChannel();
  const client = {
    openSessionEvents: vi.fn(async () => events),
    openSessionReasoningEvents: vi.fn(async () => reasoningEvents),
    getSessionReasoning: vi.fn(async () => ({
      message_id: "analysis-step", stream_id: "stream", sequence: 1, status: running ? "streaming" : "completed",
      parts: running ? [] : reasoning.map(part => ({ ...part, status: "completed" })),
    })),
    listSessionMessages: vi.fn(async () => ({
      data: running ? [user] : [user, step(), finalAnswer()], next_cursor: null,
    })),
    getSessionById: vi.fn(async () => ({ id: "activity-session", is_running: running })),
    listSessionToolSummaries: vi.fn(async () => ({ data: [{ message_id: "analysis-step", tool_calls: [tool] }] })),
    getSessionToolDetails: vi.fn(async () => ({ ...tool, arguments: { operation: "divide" }, result: "132" })),
  };
  const runtime = new CaltraSessionRuntime(client as never, "activity-session", { toolHistory: "count" });
  return { client, runtime, user, finalAnswer, events, reasoningEvents, complete: () => {
    running = false;
    events.push({ event: "session.updated", id: "settled", data: { session_id: "activity-session" } });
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
        .toHaveBeenCalledExactlyOnceWith("activity-session", "analysis-step", "call", expect.any(AbortSignal), { includeImages: true }));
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

  it("keeps live tools visible when reasoning is hidden without requesting a reasoning resource", async () => {
    const { client, runtime, events } = fixture(true);
    await runtime.start();
    try {
      render(<CaltraChat runtime={runtime} reasoningDisplay="hidden" />);
      const data = { message_id: "analysis-step", session_id: "activity-session", turn_id: "turn" };
      await act(async () => {
        events.push({ event: "message.started", id: "step", data: { ...data, turn_activity: true } });
        events.push({ event: "reasoning.updated", id: "reasoning", data: { ...data, status: "streaming" } });
        events.push({ event: "tool.started", id: "tool", data: { ...data, tool_call_id: "call", tool_name: "demo.calculate" } });
      });
      expect(await screen.findByRole("button", { name: /Running tool.*demo.calculate/ })).toBeTruthy();
      expect(screen.getByText("Thinking")).toBeTruthy();
      expect(client.openSessionReasoningEvents).not.toHaveBeenCalled();
      expect(client.getSessionReasoning).not.toHaveBeenCalled();
    } finally { await runtime.stop(); }
  });

  it("releases hidden and collapsed tool streams independently on a shared runtime", async () => {
    const { client, runtime, events } = fixture(true);
    const summaries = eventChannel<CaltraToolSummaryEvent>();
    const details = eventChannel<CaltraToolDetailEvent>();
    const resumedSummaries = eventChannel<CaltraToolSummaryEvent>();
    const resumedDetails = eventChannel<CaltraToolDetailEvent>();
    const openSessionToolSummaryEvents = vi.fn().mockResolvedValueOnce(summaries).mockResolvedValueOnce(resumedSummaries);
    const openSessionToolDetailEvents = vi.fn().mockResolvedValueOnce(details).mockResolvedValueOnce(resumedDetails);
    Object.assign(client, { openSessionToolSummaryEvents, openSessionToolDetailEvents });
    await runtime.start();
    try {
      const chat = render(<CaltraChat runtime={runtime} reasoningDisplay="hidden" />);
      const data = { session_id: "activity-session", turn_id: "turn", message_id: "analysis-step" };
      await act(async () => {
        events.push({ event: "message.started", id: "step", data: { ...data, turn_activity: true } });
        for (const id of ["one", "two"]) events.push({ event: "tool.started", id,
          data: { ...data, tool_call_id: id, tool_name: "demo." + id } });
      });
      const first = await screen.findByRole("button", { name: /demo\.one/ });
      expect(openSessionToolSummaryEvents).toHaveBeenCalledExactlyOnceWith(data.session_id, data.turn_id,
        expect.objectContaining({ signal: expect.any(AbortSignal) }));
      expect(openSessionToolDetailEvents).not.toHaveBeenCalled();
      fireEvent.click(first);
      expect(openSessionToolDetailEvents).toHaveBeenCalledExactlyOnceWith(data.session_id, data.message_id, "one",
        expect.objectContaining({ signal: expect.any(AbortSignal) }));
      await act(async () => details.push({ id: "arguments", event: "tool.details", data: {
        session_id: data.session_id, message_id: data.message_id,
        tool_call: { id: "one", name: "demo.one", status: "running", arguments: { path: "initial-folder" } },
      } }));
      expect(await screen.findByText(/initial-folder/)).toBeTruthy();
      await act(async () => chat.rerender(<CaltraChat runtime={runtime} hidden reasoningDisplay="hidden" />));
      expect(summaries.close).toHaveBeenCalledOnce();
      expect(details.close).toHaveBeenCalledOnce();
      expect(events.close).not.toHaveBeenCalled();
      chat.rerender(<CaltraChat runtime={runtime} reasoningDisplay="hidden" />);
      expect(screen.getByRole("button", { name: /demo\.one/ })).toBe(first);
      expect(first.getAttribute("aria-expanded")).toBe("true");
      expect(await screen.findByText(/initial-folder/)).toBeTruthy();
      expect(openSessionToolSummaryEvents).toHaveBeenCalledTimes(2);
      expect(openSessionToolDetailEvents).toHaveBeenCalledTimes(2);
      // Detail settlement can precede the summary snapshot. The trigger must
      // retain its terminal status even when it loses the detail subscription.
      await act(async () => resumedDetails.push({ id: "final", event: "tool.details", data: {
        session_id: data.session_id, message_id: data.message_id,
        tool_call: { id: "one", name: "demo.one", status: "completed", arguments: { path: "initial-folder" }, result: "opened" },
      } }));
      expect(await screen.findByText("opened")).toBeTruthy();
      await act(async () => fireEvent.click(first));
      expect(screen.getByRole("button", { name: "Used tool: demo.one" })).toBe(first);
      expect(resumedDetails.close).toHaveBeenCalledOnce();
      expect(resumedSummaries.close).not.toHaveBeenCalled();
      await act(async () => chat.unmount());
      expect(resumedSummaries.close).toHaveBeenCalledOnce();
      expect(events.close).not.toHaveBeenCalled();
      expect(client.getSessionToolDetails).not.toHaveBeenCalled();
    } finally { await runtime.stop(); }
  });

  it("streams activity beside the native marker and collapses it once the answer is complete", async () => {
    const { client, runtime, events, reasoningEvents, complete } = fixture(true);
    await runtime.start();
    try {
      render(<CaltraChat runtime={runtime} />);
      await screen.findByText("Thinking");
      const data = { message_id: "analysis-step", session_id: "activity-session", turn_id: "turn" };
      await act(async () => {
        events.push({ event: "message.started", id: "step", data: { ...data, turn_activity: true } });
        events.push({ event: "reasoning.updated", id: "reasoning", data: { ...data, status: "streaming" } });
      });
      await vi.waitFor(() => expect(client.getSessionReasoning).toHaveBeenCalledTimes(1));
      await act(async () => {
        reasoningEvents.push({ event: "reasoning.delta", id: "reasoning-body", data: { ...data,
          stream_id: "stream", sequence: 2, position: 0, kind: "content_delta",
          delta: "**Counting the patterns**\n\nCompare the independent totals.",
        } });
        reasoningEvents.push({ event: "reasoning.delta", id: "reasoning-title", data: { ...data,
          stream_id: "stream", sequence: 3, position: 1, kind: "content_delta", delta: "**Verifying the gap count**",
        } });
      });
      const liveTitle = await screen.findByText("Verifying the gap count");
      const marker = screen.getByLabelText("Assistant is working");
      expect(marker.textContent).toBe("●");
      expect(marker.nextElementSibling).toBe(liveTitle);
      expect(screen.getAllByText("Compare the independent totals.")).toHaveLength(1);
      await act(async () => {
        events.push({ event: "message.delta", id: "commentary", data: { ...data, phase: "commentary", delta: "I’ll verify the count with a tool." } });
        events.push({ event: "tool.started", id: "tool", data: { ...data, tool_call_id: "call", tool_name: "demo.calculate" } });
      });
      expect(await screen.findByText("I’ll verify the count with a tool.")).toBeTruthy();
      expect(await screen.findByRole("button", { name: /Running tool.*demo.calculate/ })).toBeTruthy();
      expect(screen.queryByText("The result is 132.")).toBeNull();
      expect(screen.queryByRole("button", { name: "Worked for 7s" })).toBeNull();
      expect(client.openSessionReasoningEvents).toHaveBeenCalledTimes(1);
      expect(client.listSessionToolSummaries).not.toHaveBeenCalled();

      await act(async () => complete());
      const disclosure = await screen.findByRole("button", { name: "Worked for 7s" });
      expect(disclosure.getAttribute("aria-expanded")).toBe("false");
      expect(screen.queryByLabelText("Assistant is working")).toBeNull();
      expect(screen.queryByText("Verifying the gap count")).toBeNull();
      expect(screen.queryByText("Compare the independent totals.")).toBeNull();
      expect(screen.queryByText("I’ll verify the count with a tool.")).toBeNull();
      expect(screen.queryByRole("button", { name: /tool.*demo.calculate/ })).toBeNull();
      expect(screen.getByText("The result is 132.")).toBeTruthy();

      const reasoningReads = client.getSessionReasoning.mock.calls.length;
      fireEvent.click(disclosure);
      const activity = disclosure.closest(".caltra-turn-activity") as HTMLElement;
      expect(within(activity).getByText("Counting the patterns").tagName).toBe("STRONG");
      expect(within(activity).getByText("Compare the independent totals.")).toBeTruthy();
      expect(within(activity).queryByText("Verifying the gap count")).toBeNull();
      expect(within(activity).getAllByRole("button", { name: "Used tool: demo.calculate" })).toHaveLength(1);
      expect(client.openSessionReasoningEvents).toHaveBeenCalledTimes(1);
      expect(client.getSessionReasoning).toHaveBeenCalledTimes(reasoningReads);
      expect(client.listSessionToolSummaries).not.toHaveBeenCalled();
    } finally { await runtime.stop(); }
  });
});
