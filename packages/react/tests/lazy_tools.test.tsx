// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, cleanup } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { CaltraSessionRuntime } from "@caltra/client";
import { CaltraChat } from "../src/ui/chat.js";
beforeAll(() => { vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} }); Element.prototype.scrollTo = vi.fn(); });
afterEach(cleanup);

it("defaults to counts, loads group summaries on expansion, and loads details only for the selected call", async () => {
  const tool = { id: "call", name: "demo.echo", status: "completed" as const };
  const ask = { id: "ask", name: "ask_user_questions", status: "completed" as const };
  const liveTool = { id: "live", name: "demo.read", status: "running" as const };
  const created_at = "2026-10-24T00:00:00Z";
  const step = { role: "assistant", status: "completed", created_at, text: "" };
  let releaseSummaries!: (groups: { data: { message_id: string; tool_calls: (typeof tool)[] }[] }) => void;
  const client = {
    openSessionEvents: async () => ({ async *[Symbol.asyncIterator]() { await new Promise(() => undefined); }, close: async () => undefined }),
    listSessionMessages: vi.fn(async () => ({ data: [
      { ...step, id: "question-only", tool_call_count: 0, has_question_tool: true },
      { ...step, id: "user", role: "user", text: "Go ahead" },
      { ...step, id: "step", tool_call_count: 1, has_question_tool: true },
      { ...step, id: "live", tool_call_count: 0, tool_calls: [liveTool] },
      { ...step, id: "answer", text: "Answer" },
    ], next_cursor: null })),
    getSessionById: async () => ({ id: "counted", is_running: false }),
    listSessionToolSummaries: vi.fn(() => new Promise(resolve => { releaseSummaries = resolve; })),
    getSessionToolDetails: vi.fn(async (_sessionId: string, _messageId: string, toolId: string) => ({
      ...(toolId === "live" ? liveTool : tool),
      arguments: {},
      result: toolId === "live" ? "Live result" : "Deferred result",
    })),
  };
  const view = render(<CaltraChat client={client as never} sessionId="counted" />);
  await screen.findByText("Answer");
  expect(view.container.querySelectorAll('[data-role="assistant"]')).toHaveLength(1);
  expect(client.listSessionMessages).toHaveBeenCalledWith("counted", { limit: 20, tools: "count" });
  expect(client.listSessionToolSummaries).not.toHaveBeenCalled();
  expect(client.getSessionToolDetails).not.toHaveBeenCalled();
  expect(screen.queryByText(/demo.echo/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "2 tool calls" }));
  expect(screen.getByText("demo.read")).toBeTruthy();
  expect(client.listSessionToolSummaries).toHaveBeenCalledWith("counted", ["step"], expect.any(AbortSignal));
  expect(client.getSessionToolDetails).not.toHaveBeenCalled();
  await act(async () => releaseSummaries({ data: [{ message_id: "step", tool_calls: [tool, ask] }] }));
  expect(screen.queryByText("ask_user_questions")).toBeNull();
  const call = screen.getByRole("button", { name: "Used tool: demo.echo" });
  fireEvent.click(call);
  expect(await screen.findByText(/Deferred result/)).toBeTruthy();
  expect(client.getSessionToolDetails).toHaveBeenCalledExactlyOnceWith("counted", "step", "call", expect.any(AbortSignal), { includeImages: true });
  fireEvent.click(screen.getByRole("button", { name: /demo\.read/ }));
  expect(await screen.findByText(/Live result/)).toBeTruthy();
  expect(client.getSessionToolDetails).toHaveBeenLastCalledWith("counted", "live", "live", expect.any(AbortSignal), { includeImages: true });
});

it.each(["explicit summary", "custom renderer", "older transport"] as const)("keeps summary history for %s", async mode => {
  const tool = { id: "call", name: "demo.echo", status: "completed" };
  const client = {
    openSessionEvents: async () => ({ async *[Symbol.asyncIterator]() { await new Promise(() => undefined); }, close: async () => undefined }),
    listSessionMessages: vi.fn(async () => ({ data: [{ id: "step", role: "assistant", status: "completed",
      text: "Saved answer", tool_calls: [tool], created_at: "2026-10-24T00:00:00Z" }], next_cursor: null })),
    getSessionById: async () => ({ id: "session", is_running: false }),
    listSessionToolSummaries: mode === "older transport" ? undefined : vi.fn(),
    getSessionToolDetails: vi.fn(),
  };
  render(<CaltraChat client={client as never} sessionId="session"
    toolHistory={mode === "explicit summary" ? "summary" : undefined}
    components={mode === "custom renderer" ? { Tool: ({ toolName }) => <span>Custom: {toolName}</span> } : undefined} />);
  fireEvent.click(await screen.findByRole("button", { name: "1 tool call" }));
  expect(client.listSessionMessages).toHaveBeenCalledWith("session", { limit: 20 });
  if (client.listSessionToolSummaries) expect(client.listSessionToolSummaries).not.toHaveBeenCalled();
  if (mode === "custom renderer") expect(screen.getByText("Custom: demo.echo")).toBeTruthy();
  else expect(screen.getByRole("button", { name: "Used tool: demo.echo" })).toBeTruthy();
});

it("keeps terminal status collapsed, fetches only on expansion, caches and retries reads", async () => {
  const tool = { id: "call", name: "demo.echo", status: "completed" as const };
  const message = { id: "message", created_at: new Date().toISOString(), role: "assistant", status: "completed", text: "", tool_calls: [tool] };
  let finish!: (value: unknown) => void;
  const client = {
    openSessionEvents: vi.fn(async () => ({ async *[Symbol.asyncIterator]() { await new Promise(() => undefined); }, close: async () => undefined })),
    listSessionMessages: vi.fn(async () => ({ data: [message], next_cursor: null })),
    getSessionById: vi.fn(async () => ({ id: "session", is_running: false })),
    getSessionToolDetails: vi.fn().mockRejectedValueOnce(new Error("Temporary failure")).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })),
  };
  const runtime = new CaltraSessionRuntime(client as never, "session");
  await runtime.start();
  const view = render(<CaltraChat runtime={runtime} />);
  fireEvent.click(screen.getByRole("button", { name: "1 tool call" }));
  const trigger = screen.getByRole("button", { name: "Used tool: demo.echo" });
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(trigger.querySelector(".lucide-check")).toBeTruthy();
  expect(client.getSessionToolDetails).not.toHaveBeenCalled();
  fireEvent.click(trigger);
  await screen.findByText("Could not load tool details.");
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(client.getSessionToolDetails).toHaveBeenCalledTimes(2));
  expect(screen.getByRole("status", { name: "Loading tool details…" })).toBeTruthy();
  await act(async () => finish({ ...tool, arguments: { text: "secret args" }, result: { text: "loaded result" } }));
  expect(await screen.findByText(/loaded result/)).toBeTruthy();
  fireEvent.click(trigger); fireEvent.click(trigger);
  await waitFor(() => expect(screen.getByText(/loaded result/)).toBeTruthy());
  expect(client.getSessionToolDetails).toHaveBeenCalledTimes(2);
  view.unmount(); await runtime.stop();
});

it("deduplicates simultaneous opens and invalidates details when running becomes completed", async () => {
  let status: "running" | "completed" = "running";
  const client = {
    listSessionMessages: vi.fn(async () => ({ data: [{ id: "m", text: "", status: "completed", role: "assistant", created_at: new Date().toISOString(), tool_calls: [{ id: "c", name: "demo", status }] }], next_cursor: null })),
    getSessionToolDetails: vi.fn(async () => ({ id: "c", name: "demo", status, arguments: {}, ...(status === "completed" ? { result: "done" } : {}) })),
  };
  const runtime = new CaltraSessionRuntime(client as never, "session");
  await runtime.refresh();
  await Promise.all([runtime.getToolDetails("m", "c"), runtime.getToolDetails("m", "c")]);
  expect(client.getSessionToolDetails).toHaveBeenCalledTimes(1);
  status = "completed"; await runtime.refresh();
  expect((await runtime.getToolDetails("m", "c")).result).toBe("done");
  expect(client.getSessionToolDetails).toHaveBeenCalledTimes(2);
});

it("grows one native group across backend steps and loads details with their source message ID", async () => {
  const timestamp = "2026-10-24T00:00:00Z";
  const step = (number: number) => ({ id: `step-${number}`, role: "assistant", text: "", status: "completed",
    created_at: timestamp, tool_calls: [{ id: `call-${number}`, name: `demo.tool${number}`, status: "completed" }] });
  let messages = [step(1)];
  let running = true;
  const client = {
    openSessionEvents: async () => ({ async *[Symbol.asyncIterator]() { await new Promise(() => undefined); }, close: async () => undefined }),
    listSessionMessages: vi.fn(async () => ({ data: messages, next_cursor: null })),
    getSessionById: async () => ({ id: "grouped", is_running: running }),
    getSessionToolDetails: vi.fn(async () => ({ id: "call-2", name: "demo.tool2", status: "completed", arguments: {}, result: "Second result" })),
  };
  const runtime = new CaltraSessionRuntime(client as never, "grouped");
  await runtime.start();
  const view = render(<CaltraChat runtime={runtime} />);
  const group = screen.getByRole("button", { name: "1 tool call" });
  const assistant = view.container.querySelector('[data-slot="aui_assistant-message-root"]');
  messages = [step(1), step(2), step(3)];
  await act(async () => runtime.refresh());
  expect(screen.getByRole("button", { name: "3 tool calls" })).toBe(group);
  expect(view.container.querySelectorAll('[data-slot="tool-group-trigger"]')).toHaveLength(1);
  expect(view.container.querySelector('[data-slot="aui_assistant-message-root"]')).toBe(assistant);
  expect(client.getSessionToolDetails).not.toHaveBeenCalled();
  fireEvent.click(group);
  expect(client.getSessionToolDetails).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Used tool: demo.tool2" }));
  await screen.findByText(/Second result/);
  expect(client.getSessionToolDetails).toHaveBeenCalledExactlyOnceWith("grouped", "step-2", "call-2", expect.any(AbortSignal), { includeImages: true });
  running = false;
  await act(async () => runtime.refreshMetadata());
  expect(screen.getByRole("button", { name: "3 tool calls" })).toBe(group);
  view.unmount();
  await runtime.stop();
});

const pageImage = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

it.each(["summary", "live receipt", "image receipt", "legacy receipt", "inline"] as const)("shows mixed tool output on expansion for %s", async mode => {
  URL.createObjectURL = vi.fn(() => "blob:tool-page");
  URL.revokeObjectURL = vi.fn();
  const isRead = mode === "legacy receipt" || mode === "image receipt";
  const receipt = { content: [{ type: "text", text: "Page 1 of 3" }], structuredContent: { attachment_id: "manual", name: "Manual.pdf", ...(isRead ? {} : { page: 1, page_count: 3 }) } };
  const full = { ...receipt, content: [...receipt.content, { type: "image", mimeType: "image/png", data: pageImage }] };
  const summary = { id: "page", name: isRead ? "read_attachment" : "pdf_render", status: "completed" };
  const args = { attachment_id: "manual", ...(isRead ? {} : { page: 1 }) };
  const saved = mode === "legacy receipt" ? { attachment_id: "manual", name: "Manual.pdf" } : receipt;
  const call = mode === "summary" ? summary : { ...summary, arguments: args, result: mode === "inline" ? full : saved };
  const client = {
    openSessionEvents: async () => ({ async *[Symbol.asyncIterator]() { await new Promise(() => undefined); }, close: async () => undefined }),
    listSessionMessages: async () => ({ data: [{ id: "m", created_at: new Date().toISOString(), role: "assistant", status: "completed", text: "", tool_calls: [call] }], next_cursor: null }),
    getSessionById: async () => ({ id: "session", is_running: false }),
    getSessionToolDetails: vi.fn().mockResolvedValueOnce({ ...summary, arguments: args, result: full })
      .mockResolvedValueOnce({ ...summary, arguments: args, result: saved }),
  };
  const runtime = new CaltraSessionRuntime(client as never, "session");
  await runtime.start();
  const view = render(<CaltraChat runtime={runtime} />);
  fireEvent.click(screen.getByRole("button", { name: "1 tool call" }));
  const trigger = screen.getByRole("button", { name: "Used tool: " + summary.name });
  expect(client.getSessionToolDetails).not.toHaveBeenCalled();
  expect(URL.createObjectURL).not.toHaveBeenCalled();
  fireEvent.click(trigger);
  expect((await screen.findByAltText("Page 1 of 3")).getAttribute("src")).toBe("blob:tool-page");
  expect(screen.getByText("Page 1 of 3")).toBeTruthy();
  expect(view.container.textContent).not.toContain(pageImage);
  expect(view.container.querySelector('[data-slot="tool-fallback-args"]')).toBeNull();
  expect(view.container.innerHTML).not.toContain("Manual.pdf");
  expect(view.container.innerHTML).not.toContain("attachment_id");
  expect(screen.queryByText("Image details")).toBeNull();
  fireEvent.click(trigger);
  await waitFor(() => expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:tool-page"));
  if (mode === "inline") {
    expect(client.getSessionToolDetails).not.toHaveBeenCalled();
  } else {
    expect(runtime.getCachedToolDetails("m", "page", "completed")).toBeUndefined();
    fireEvent.click(trigger);
    await waitFor(() => expect(client.getSessionToolDetails).toHaveBeenCalledTimes(2));
    if (mode === "legacy receipt") {
      await waitFor(() => expect(screen.queryByRole("status", { name: "Loading tool details…" })).toBeNull());
    } else await screen.findByText("Page 1 of 3");
    expect(screen.queryByAltText("Page 1 of 3")).toBeNull();
    expect(view.container.innerHTML).not.toContain("Manual.pdf");
    expect(view.container.textContent).not.toContain("attachment_id");
    expect(runtime.getCachedToolDetails("m", "page", "completed")).toBeUndefined();
  }
  view.unmount();
  await runtime.stop();
});

it.each(["inline", "summary"] as const)("formats a text-only MCP envelope without arguments or metadata for %s", async mode => {
  const block = { type: "text", text: "**caltra-chart.png**" };
  const full = { id: "doc", name: "demo.chart", status: "completed", arguments: { attachment_id: "hidden-arg" },
    result: { status: "completed", result: { content: [block], structuredContent: { name: "hidden-name", id: "hidden-id" } } } };
  const client = {
    openSessionEvents: async () => ({ async *[Symbol.asyncIterator]() { await new Promise(() => undefined); }, close: async () => undefined }),
    listSessionMessages: async () => ({ data: [{ id: "message", created_at: new Date().toISOString(), role: "assistant", status: "completed",
      text: "Assistant **message**", tool_calls: [mode === "inline" ? full : { id: full.id, name: full.name, status: full.status }] }], next_cursor: null }),
    getSessionById: async () => ({ id: "chat", is_running: false }),
    getSessionToolDetails: vi.fn(async () => full),
  };
  const runtime = new CaltraSessionRuntime(client as never, "chat");
  await runtime.start();
  const view = render(<CaltraChat runtime={runtime} />);
  fireEvent.click(screen.getByRole("button", { name: "1 tool call" }));
  fireEvent.click(screen.getByRole("button", { name: "Used tool: demo.chart" }));
  expect((await screen.findByText("caltra-chart.png")).tagName).toBe("STRONG");
  expect(view.container.textContent).not.toMatch(/hidden-|attachment_id|structuredContent/);
  expect(view.container.querySelector('[data-slot="tool-fallback-args"]')).toBeNull();
  expect(client.getSessionToolDetails).toHaveBeenCalledTimes(mode === "inline" ? 0 : 1);
  expect(full.result.result.structuredContent.id).toBe("hidden-id");
  view.unmount();
  await runtime.stop();
});
