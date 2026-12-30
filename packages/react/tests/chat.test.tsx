// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CaltraApiError, CaltraClient, CaltraLive, CaltraSessionRuntime, type CaltraSessionMessage, type CaltraLiveSnapshot } from "@caltra/client";
import { createCaltraTheme } from "../src/themes/index.js";
import { CaltraChat, CaltraComposer, CaltraConnection } from "../src/ui/chat.js";
import { CaltraCallPanel, CaltraComposerControls, CaltraLiveContext } from "../src/ui/live.js";
import { defaultCaltraChatLabels } from "../src/ui/labels.js";
import { ThreadPortalContainer } from "../src/ui/upstream/lib/portal-container.js";

beforeAll(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollTo = vi.fn();
});
afterEach(cleanup);

function fixture() {
  const releases: Array<(value: unknown) => void> = [];
  const client = {
    openSessionEvents: vi.fn(async () => ({
      async *[Symbol.asyncIterator]() { await new Promise(() => undefined); },
      close: vi.fn(async () => undefined),
    })),
    listSessionMessages: vi.fn(() => new Promise((resolve) => releases.push(resolve))),
    getSessionById: vi.fn(async (id: string) => ({ id })),
    sendMessage: vi.fn(async () => ({ message_id: "sent", turn_id: "turn" })),
  };
  return { client, resolve: async (text?: string, tool_calls?: unknown[]) => {
    await waitFor(() => expect(releases.length).toBeGreaterThan(0));
    await act(async () => { releases.shift()!({ data: text ? [{ id: text, role: "assistant", text, tool_calls, status: "completed", created_at: new Date().toISOString() }] : [], next_cursor: null }); });
  } };
}

describe("CaltraChat", () => {
  it.each(["history", "settings"])("keeps the focused composer while %s resolves first and honors caller initialization", async first => {
    const f = fixture();
    let resolveSettings!: (value: { enabled: boolean }) => void;
    const client = { ...f.client, getAttachmentSettings: vi.fn(() => new Promise<{ enabled: boolean }>(resolve => { resolveSettings = resolve; })) };
    const session = new CaltraSessionRuntime(client as never, "initial-loading");
    const components = { ComposerControls: () => <button>Ready model</button> };
    const view = render(<CaltraChat runtime={session} initializing components={components} />);
    const input = screen.getByRole<HTMLTextAreaElement>("textbox");
    input.focus();
    fireEvent.change(input, { target: { value: "Keep my draft" } });
    input.setSelectionRange(2, 6);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send message" }).disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "Add Attachment" })).toBeNull();
    let ready!: Promise<void>;
    act(() => { ready = session.start(); });
    await waitFor(() => expect(client.getAttachmentSettings).toHaveBeenCalledOnce());
    const resolveMetadata = () => act(async () => { resolveSettings({ enabled: true }); });
    if (first === "history") await f.resolve("Saved history");
    else await resolveMetadata();
    // The attachment capability stays independent of text submission.
    view.rerender(<CaltraChat runtime={session} components={components} />);
    expect(screen.getByText("Loading conversation")).toBeTruthy();
    expect(screen.getByRole("textbox")).toBe(input);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send message" }).disabled).toBe(false);
    expect(!!screen.queryByRole("button", { name: "Add Attachment" })).toBe(first === "settings");
    view.rerender(<CaltraChat runtime={session} initializing components={components} />);
    if (first === "history") await resolveMetadata();
    else await f.resolve("Saved history");
    await act(async () => { await ready; });
    expect(screen.getByText("Saved history")).toBeTruthy();
    expect(screen.queryByText("Loading conversation")).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send message" }).disabled).toBe(true);
    expect(screen.getByRole("textbox")).toBe(input);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(f.client.sendMessage).not.toHaveBeenCalled();
    view.rerender(<CaltraChat runtime={session} components={components} />);
    expect(screen.getByRole("textbox")).toBe(input);
    expect(document.activeElement).toBe(input);
    expect([input.selectionStart, input.selectionEnd]).toEqual([2, 6]);
    expect(input.value).toBe("Keep my draft");
    expect(screen.getByText("Saved history")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add Attachment" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Ready model" })).toBeTruthy();
    expect(screen.queryByText("Loading conversation")).toBeNull();
    let refresh!: Promise<void>;
    act(() => { refresh = session.refreshMetadata(); });
    await waitFor(() => expect(client.getAttachmentSettings).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("textbox")).toBe(input);
    await resolveMetadata();
    await act(async () => { await refresh; });
    expect((input as HTMLTextAreaElement).value).toBe("Keep my draft");
    await session.stop();
  });

  it.each(["Enter", "click"])("sends once via %s before history, keeping the draft through stale history", async method => {
    const f = fixture();
    const stream = Promise.withResolvers<Awaited<ReturnType<typeof f.client.openSessionEvents>>>();
    const authorized = await f.client.openSessionEvents();
    f.client.openSessionEvents.mockReturnValueOnce(stream.promise);
    const runtime = new CaltraSessionRuntime(f.client as never, "pending");
    render(<CaltraChat runtime={runtime} components={{ Composer: CaltraComposer }} />);
    const input = screen.getByRole<HTMLTextAreaElement>("textbox");
    fireEvent.change(input, { target: { value: "First question" } });
    const send = screen.getByRole<HTMLButtonElement>("button", { name: "Send message" });
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.click(send);
    expect(send.disabled).toBe(true);
    expect(input.value).toBe("First question");
    expect(f.client.sendMessage).not.toHaveBeenCalled();
    let ready!: Promise<void>;
    act(() => { ready = runtime.start(); });
    await waitFor(() => expect(send.disabled).toBe(false));
    expect(f.client.sendMessage).not.toHaveBeenCalled();
    if (method === "Enter") fireEvent.keyDown(input, { key: "Enter" });
    else fireEvent.click(send);
    await waitFor(() => expect(f.client.sendMessage).toHaveBeenCalledExactlyOnceWith("pending", { text: "First question" }, expect.any(Function)));
    expect(screen.queryByText("Loading conversation")).toBeNull();
    expect(screen.getByText("First question")).toBeTruthy();
    expect(f.client.listSessionMessages).not.toHaveBeenCalled();
    await act(async () => stream.resolve(authorized));
    fireEvent.change(input, { target: { value: "Next draft" } });
    await f.resolve("Older reply");
    await act(async () => { await ready; });
    expect(screen.getAllByText("First question")).toHaveLength(1);
    expect(screen.getByText("Older reply").compareDocumentPosition(screen.getByText("First question")) &
      Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(input.value).toBe("Next draft");
    expect(f.client.sendMessage).toHaveBeenCalledOnce();
    await runtime.stop();
  });

  it("returns the draft when the shared authorization request fails before HTTP dispatch", async () => {
    const auth = Promise.withResolvers<string>();
    const authorize = vi.fn(() => auth.promise);
    const fetch = vi.fn();
    const client = new CaltraClient({ fetch, authorizationCodeProvider: authorize });
    const session = client.createSessionRuntime({ sessionId: "authorization", retryDelay: async () => new Promise(() => {}) });
    render(<CaltraChat runtime={session} />);
    act(() => { void session.start().catch(() => undefined); });
    const input = screen.getByRole<HTMLTextAreaElement>("textbox");
    fireEvent.change(input, { target: { value: "Before login" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(input.value).toBe(""));
    fireEvent.change(input, { target: { value: "New text" } });
    await act(async () => auth.reject(new Error("Sign in required")));
    await waitFor(() => expect(input.value).toBe("Before login\nNew text"));
    expect(authorize).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
    await session.stop();
  });

  it("returns a rejected early message to the draft without overwriting newer edits or resending", async () => {
    const f = fixture();
    const post = Promise.withResolvers<{ message_id: string; turn_id: string }>();
    f.client.sendMessage.mockReturnValueOnce(post.promise);
    render(<CaltraChat client={f.client as never} sessionId="rejected" />);
    const input = screen.getByRole<HTMLTextAreaElement>("textbox");
    fireEvent.change(input, { target: { value: "Rejected input" } });
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send message" }).disabled).toBe(false));
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(f.client.sendMessage).toHaveBeenCalledOnce());
    fireEvent.change(input, { target: { value: "Next draft" } });
    await act(async () => post.reject(await CaltraApiError.fromResponse(new Response(null, { status: 422 }))));
    await waitFor(() => expect(input.value).toBe("Rejected input\nNext draft"));
    await f.resolve();
    expect(input.value).toBe("Rejected input\nNext draft");
    expect(f.client.sendMessage).toHaveBeenCalledOnce();
  });

  it("keeps a delivery warning through hydration without restoring or replaying an ambiguous send", async () => {
    const f = fixture();
    f.client.sendMessage.mockRejectedValueOnce(new Error("Network timeout"));
    render(<CaltraChat client={f.client as never} sessionId="unknown" />);
    const input = screen.getByRole<HTMLTextAreaElement>("textbox");
    fireEvent.change(input, { target: { value: "Check delivery" } });
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send message" }).disabled).toBe(false));
    fireEvent.keyDown(input, { key: "Enter" });
    const warning = await screen.findByRole("alert");
    expect(warning.textContent).toContain(defaultCaltraChatLabels.deliveryUnknown!);
    await f.resolve("Saved answer");
    expect(screen.getByRole("alert")).toBe(warning);
    expect(input.value).toBe("");
    fireEvent.change(input, { target: { value: "Local draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Refresh conversation" }));
    await f.resolve("Updated answer");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("textbox")).toBe(input);
    expect(input.value).toBe("Local draft");
    expect(f.client.sendMessage).toHaveBeenCalledOnce();
  });

  it("uses the native action bar after the full response and copies only answer text", async () => {
    const f = fixture();
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    render(<CaltraChat client={f.client as never} sessionId="mixed-message" />);
    await f.resolve("I will save the confirmed details.", [{ id: "save", name: "demo.save", status: "completed",
      arguments: { internal: "tool-only-input" }, result: { internal: "tool-only-result" } }]);
    const text = screen.getByText("I will save the confirmed details.");
    const copy = screen.getByRole("button", { name: "Copy", exact: true });
    fireEvent.click(screen.getByRole("button", { name: "1 tool call" }));
    const tool = screen.getByRole("button", { name: "Used tool: demo.save" });
    expect(text.compareDocumentPosition(copy) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(tool.compareDocumentPosition(copy) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(copy);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("I will save the confirmed details."));
    await waitFor(() => expect(copy.getAttribute("data-copied")).toBe("true"));
    fireEvent.click(tool);
    expect(screen.getByText(/tool-only-result/)).toBeTruthy();
    expect(tool.compareDocumentPosition(copy) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("keeps Copy disabled when a response contains only tools", async () => {
    const f = fixture();
    f.client.listSessionMessages.mockImplementation(async () => ({ data: [
      { id: "user", role: "user", text: "Please save the details.", status: "completed", created_at: "2026-10-23T00:00:00Z" },
      { id: "tool", role: "assistant", text: "", status: "completed", created_at: "2026-10-23T00:00:01Z",
        tool_calls: [{ id: "save", name: "demo.save", status: "completed", arguments: {}, result: { ok: true } }] },
    ], next_cursor: null }));
    render(<CaltraChat client={f.client as never} sessionId="without-copy" />);
    await screen.findByRole("button", { name: "1 tool call" });
    expect((screen.getByRole("button", { name: "Copy", exact: true }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("keeps transcript nodes mounted through thinking, answer streaming, and a running tool gap", async () => {
    const f = fixture();
    const history: CaltraSessionMessage[] = ["First answer", "Second answer"].flatMap(text => [
      { id: `user-${text}`, role: "user", text: `Question for ${text}`, status: "completed", created_at: "2026-10-21T00:00:00Z" },
      { id: text, role: "assistant", text, status: "completed", created_at: "2026-10-21T00:00:00Z" },
    ]);
    let messages = history;
    let running = false;
    f.client.listSessionMessages.mockImplementation(async () => ({ data: messages, next_cursor: null }));
    f.client.getSessionById.mockImplementation(async id => ({ id, is_running: running }));
    const runtime = new CaltraSessionRuntime(f.client as never, "stable-actions");
    await runtime.start();
    render(<CaltraChat runtime={runtime} reasoningDisplay="collapsed" />);
    const savedMessages = [screen.getByText("First answer"), screen.getByText("Second answer")];

    history.push({ id: "new-question", role: "user", text: "New question", status: "completed", created_at: "2026-10-21T00:01:00Z" });

    running = true;
    const active: CaltraSessionMessage = { id: "active", role: "assistant", text: "", status: "streaming",
      reasoning: { status: "streaming" }, created_at: "2026-10-21T00:01:00Z" };
    messages = [...history, active];
    await act(async () => { await runtime.refresh(); await runtime.refreshMetadata(); });
    expect(screen.getByRole("button", { name: "Stop generating" })).toBeTruthy();
    expect([screen.getByText("First answer"), screen.getByText("Second answer")]).toEqual(savedMessages);

    // Native action bars may hide during a turn; prior transcript content must not remount.
    messages = [...history, { ...active, text: "New answer", reasoning: { status: "completed" } }];
    await act(async () => runtime.refresh());
    expect([screen.getByText("First answer"), screen.getByText("Second answer")]).toEqual(savedMessages);
    messages = [...history, { ...active, text: "New answer", status: "completed", reasoning: { status: "completed" } }];
    await act(async () => runtime.refresh());
    expect([screen.getByText("First answer"), screen.getByText("Second answer")]).toEqual(savedMessages);
    running = false;
    await act(async () => runtime.refreshMetadata());
    const completedButtons = screen.getAllByRole("button", { name: "Copy", exact: true });
    expect(completedButtons).toHaveLength(1);
    expect([screen.getByText("First answer"), screen.getByText("Second answer")]).toEqual(savedMessages);
    expect(screen.queryByRole("button", { name: "Stop generating" })).toBeNull();
    await runtime.stop();
  });

  it("renders one Copy action for a response with multiple text/tool steps", async () => {
    const f = fixture();
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    f.client.listSessionMessages.mockImplementation(async () => ({ data: [
      { id: "one", role: "assistant", text: "Repeated text", status: "completed", created_at: "2026-10-24T00:00:00Z",
        tool_calls: [{ id: "read", name: "demo.read", status: "completed", arguments: {}, result: { ok: true } }] },
      { id: "two", role: "assistant", text: "Repeated text", status: "completed", created_at: "2026-10-24T00:00:01Z" },
    ], next_cursor: null }));
    render(<CaltraChat client={f.client as never} sessionId="multiple-text-parts" />);
    await screen.findByRole("button", { name: "1 tool call" });
    expect(screen.getAllByText("Repeated text")).toHaveLength(2);
    const copy = screen.getByRole("button", { name: "Copy", exact: true });
    expect(screen.getAllByText("Repeated text")[1]!.compareDocumentPosition(copy) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(copy);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("Repeated text\n\nRepeated text"));
  });

  it("renders upstream MarkdownText headings, lists, quotations and code controls", async () => {
    const f = fixture();
    const rendered = render(<CaltraChat client={f.client as never} sessionId="markdown" />);
    await f.resolve("# Title\n\n## Section\n\nParagraph.\n\n- First\n- Second\n\n1. Step\n\n> Quote\n\n```js\nconst value = 1;\n```");
    expect(screen.getByRole("heading", { level: 1, name: "Title" }).className).toContain("aui-md-h1");
    expect(screen.getByRole("heading", { level: 2, name: "Section" }).className).toContain("aui-md-h2");
    expect(rendered.container.querySelector("ul.aui-md-ul")).toBeTruthy();
    expect(rendered.container.querySelector("ol.aui-md-ol")).toBeTruthy();
    expect(rendered.container.querySelector("blockquote.aui-md-blockquote")).toBeTruthy();
    expect(rendered.container.querySelector(".aui-code-header-root")).toBeTruthy();
  });

  it("never shows a welcome while existing history is pending, including a session switch", async () => {
    const f = fixture();
    const rendered = render(<CaltraChat client={f.client as never} sessionId="first" />);
    expect(screen.getByText("Loading conversation")).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Private draft" } });
    expect(screen.queryByText("How can I help you today?")).toBeNull();
    await f.resolve("Existing history");
    expect(screen.getByText("Existing history")).toBeTruthy();
    rendered.rerender(<CaltraChat client={f.client as never} sessionId="second" />);
    expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("");
    expect(screen.queryByText("Existing history")).toBeNull();
    expect(screen.queryByText("How can I help you today?")).toBeNull();
    await f.resolve();
    expect(screen.getByText("How can I help you today?")).toBeTruthy();
  });

  it("defers the empty welcome until composer controls are ready", async () => {
    const f = fixture();
    const view = render(<CaltraChat client={f.client as never} sessionId="fresh" initializing />);
    await f.resolve();
    expect(screen.getByText("Loading conversation")).toBeTruthy();
    expect(screen.queryByText("How can I help you today?")).toBeNull();
    const input = screen.getByRole("textbox");
    view.rerender(<CaltraChat client={f.client as never} sessionId="fresh" />);
    expect(screen.getByText("How can I help you today?")).toBeTruthy();
    expect(screen.getByRole("textbox")).toBe(input);
  });

  it("preserves runtime and draft on theme, label and visibility changes", async () => {
    const f = fixture();
    const rendered = render(<CaltraChat client={f.client as never} sessionId="session" />);
    await f.resolve();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Keep this draft" } });
    rendered.rerender(<CaltraChat client={f.client as never} sessionId="session" hidden theme="ocean" colorMode="dark" labels={{ welcomeTitle: "Ciao" }} style={{ "--caltra-accent": "blue" }} />);
    expect((await f.client.openSessionEvents.mock.results[0]!.value).close).toHaveBeenCalledOnce();
    rendered.rerender(<CaltraChat client={f.client as never} sessionId="session" theme="assistant-ui" colorMode="system" labels={{ welcomeTitle: "Ciao" }} />);
    expect(screen.getByText("Ciao")).toBeTruthy();
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Keep this draft");
    await f.resolve();
    expect(f.client.openSessionEvents).toHaveBeenCalledTimes(2);
    expect(f.client.listSessionMessages).toHaveBeenCalledTimes(2);
  });

  it("allows welcome customization without showing it before confirmed empty history", async () => {
    const f = fixture();
    function Welcome() { return <h2>Project assistant</h2>; }
    render(<CaltraChat client={f.client as never} sessionId="session" components={{ Welcome }} />);
    expect(screen.queryByText("Project assistant")).toBeNull();
    await f.resolve();
    expect(screen.getByText("Project assistant")).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Message input" })).toBeTruthy();
  });

  it("keeps failed initial history distinct from an empty conversation and supports retry", async () => {
    const f = fixture();
    f.client.listSessionMessages.mockRejectedValueOnce(new CaltraApiError({ code: "denied", detail: "Internal detail", request_id: "request", retryable: false, status: 403, title: "Forbidden", type: "about:blank" }));
    render(<CaltraChat client={f.client as never} sessionId="session" />);
    await screen.findByRole("button", { name: "Try again" });
    expect(screen.queryByText("How can I help you today?")).toBeNull();
    expect(screen.queryByText("Internal detail")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await f.resolve("Recovered history");
    expect(screen.getByText("Recovered history")).toBeTruthy();
  });
});


it("keeps independent themes scoped to each chat and lets explicit CSS overrides win", async () => {
  const first = fixture();
  const second = fixture();
  const branded = createCaltraTheme({ name: "brand", dark: { background: "#123456" } });
  const view = render(<>
    <CaltraChat client={first.client as never} sessionId="first" theme={branded} colorMode="dark" style={{ "--caltra-background": "#abcdef" }} />
    <CaltraChat client={second.client as never} sessionId="second" colorMode="light" />
  </>);
  await first.resolve("First");
  await second.resolve("Second");
  const roots = view.container.querySelectorAll<HTMLElement>(".caltra-chat");
  expect(roots[0]!.style.getPropertyValue("--caltra-theme-dark-background")).toBe("#123456");
  expect(roots[0]!.style.getPropertyValue("--caltra-background")).toBe("#abcdef");
  expect(roots[1]!.style.getPropertyValue("--caltra-theme-dark-background")).toBe("#09090b");
  expect(roots[1]!.style.getPropertyValue("--caltra-background")).toBe("");
  expect(roots[0]!.getAttribute("data-color-mode")).toBe("dark");
  expect(roots[1]!.getAttribute("data-color-mode")).toBe("light");
  expect(document.documentElement.getAttribute("style")).toBeNull();
});


it("renders inspectable tool progress, results and failures without executing from the UI", async () => {
  const f = fixture();
  render(<CaltraChat client={f.client as never} sessionId="tools" />);
  await f.resolve("Tool results", [
    { id: "one", name: "demo.echo", arguments: { text: "hello" }, status: "completed", result: { text: "hello" } },
    { id: "two", name: "demo.fail", arguments: {}, status: "failed", result: { message: "Intentional failure" } },
    { id: "three", name: "records.read", arguments: {}, status: "running" },
    { id: "four", name: "cancelled.read", arguments: {}, status: "cancelled" },
  ]);
  fireEvent.click(screen.getByRole("button", { name: "4 tool calls" }));
  expect(screen.getByText("demo.echo")).toBeTruthy();
  const triggers = screen.getAllByRole("button", { name: /(Used|Failed|Running) tool:/ });
  expect(triggers).toHaveLength(3);
  expect(triggers[0]!.getAttribute("aria-expanded")).toBe("false");
  expect(triggers[0]!.querySelector(".lucide-check")).toBeTruthy();
  expect(triggers[1]!.querySelector(".lucide-circle-x")).toBeTruthy();
  expect(triggers[2]!.querySelector(".animate-spin")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Cancelled tool: cancelled.read" })).toBeTruthy();
  fireEvent.click(screen.getByText("demo.fail"));
  expect(screen.getByText(/Intentional failure/)).toBeTruthy();
  expect(f.client.sendMessage).not.toHaveBeenCalled();
});

it.each(["Enter", "click"])("sends from repaired completed history using %s", async (method) => {
  const f = fixture();
  render(<CaltraChat client={f.client as never} sessionId="repaired" />);
  await f.resolve("Completed saved answer");
  const input = screen.getByRole("textbox");
  fireEvent.change(input, { target: { value: "Next question" } });
  fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
  expect(f.client.sendMessage).not.toHaveBeenCalled();
  if (method === "Enter") fireEvent.keyDown(input, { key: "Enter" });
  else fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(f.client.sendMessage).toHaveBeenCalledWith("repaired", { text: "Next question" }, expect.any(Function)));
});

it.each([
  ["built-in", "Enter"], ["built-in", "click"],
  ["CaltraComposer", "Enter"], ["CaltraComposer", "click"],
])("%s swaps Stop for Send while drafting and steers a running turn using %s", async (composer, method) => {
  const f = fixture();
  f.client.getSessionById.mockResolvedValue({ id: "running", is_running: true } as never);
  f.client.listSessionMessages.mockResolvedValue({ data: [], next_cursor: null });
  const sendMessage = vi.fn(async () => ({ message_id: "steering" }));
  const cancelSession = vi.fn(async () => ({ turn_id: "turn" }));
  const components = composer === "CaltraComposer" ? { Composer: CaltraComposer } : {};
  render(<CaltraChat client={{ ...f.client, sendMessage, cancelSession } as never} sessionId="running" components={components} />);

  await screen.findByRole("button", { name: "Stop generating" });
  expect(screen.queryByRole("button", { name: "Steer current turn" })).toBeNull();
  const input = screen.getByRole("textbox");
  fireEvent.change(input, { target: { value: "Focus on the first item" } });
  fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
  expect(sendMessage).not.toHaveBeenCalled();
  const steer = screen.getByRole<HTMLButtonElement>("button", { name: "Steer current turn" });
  expect(steer.disabled).toBe(false);
  expect(screen.queryByRole("button", { name: "Stop generating" })).toBeNull();
  if (method === "Enter") fireEvent.keyDown(input, { key: "Enter" });
  else fireEvent.click(steer);
  await waitFor(() => expect(sendMessage).toHaveBeenCalledExactlyOnceWith("running", {
    text: "Focus on the first item", shouldSteer: true,
  }, expect.any(Function)));
  await screen.findByRole("button", { name: "Stop generating" });
  expect(screen.queryByRole("button", { name: "Steer current turn" })).toBeNull();
  expect(cancelSession).not.toHaveBeenCalled();
});

it("keeps the draft and Stop control when CaltraComposer steering is disabled", async () => {
  const f = fixture();
  f.client.getSessionById.mockResolvedValue({ id: "running", is_running: true } as never);
  f.client.listSessionMessages.mockResolvedValue({ data: [], next_cursor: null });
  render(<CaltraChat client={f.client as never} sessionId="running"
    components={{ Composer: props => <CaltraComposer {...props} allowSteering={false} /> }} />);

  const input = await screen.findByRole<HTMLTextAreaElement>("textbox");
  fireEvent.change(input, { target: { value: "Draft for later" } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(input.value).toBe("Draft for later");
  expect(screen.getByRole("button", { name: "Stop generating" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Steer current turn" })).toBeNull();
  expect(f.client.sendMessage).not.toHaveBeenCalled();
});

it("preserves Stop on cancellation failure until a successful retry", async () => {
  const message = { id: "partial", role: "assistant", text: "Partial answer", status: "streaming", created_at: new Date().toISOString() };
  const f = fixture();
  f.client.listSessionMessages.mockResolvedValue({ data: [message] });
  const cancelSession = vi.fn().mockRejectedValueOnce(new Error("Cancelled request failed")).mockImplementation(async () => {
    f.client.listSessionMessages.mockResolvedValue({ data: [{ ...message, status: "cancelled" }] });
    return { turn_id: "turn" };
  });
  render(<CaltraChat client={{ ...f.client, cancelSession } as never} sessionId="running" />);
  const stop = await screen.findByRole("button", { name: "Stop generating" });
  expect(screen.queryByRole("button", { name: "Send message" })).toBeNull();
  fireEvent.click(stop);
  await screen.findByRole("alert");
  expect(await screen.findByText("Partial answer")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Stop generating" })).toBeTruthy();
  fireEvent.click(stop);
  await screen.findByRole("button", { name: "Send message" });
  expect(cancelSession).toHaveBeenCalledTimes(2);
  expect(cancelSession).toHaveBeenLastCalledWith("running");
  expect(screen.queryByRole("button", { name: "Stop generating" })).toBeNull();
});

it("observes a caller-owned runtime without opening or closing its transport", async () => {
  const { CaltraSessionRuntime } = await import("@caltra/client");
  const f = fixture();
  const runtime = new CaltraSessionRuntime(f.client as never, "shared");
  const view = render(<CaltraChat runtime={runtime} slotProps={{ composerInput: { autoFocus: false, placeholder: "Custom input" }, viewport: { className: "custom-viewport" } }} />);
  expect(f.client.openSessionEvents).not.toHaveBeenCalled();
  const started = runtime.start();
  await f.resolve("Shared history");
  await started;
  expect(screen.getByPlaceholderText("Custom input")).toBeTruthy();
  expect(view.container.querySelector('[data-slot="aui_thread-viewport"].custom-viewport')).toBeTruthy();
  const connection = await f.client.openSessionEvents.mock.results[0]!.value;
  view.unmount();
  expect(connection.close).not.toHaveBeenCalled();
  await runtime.stop();
  expect(connection.close).toHaveBeenCalledOnce();
});

it("isolates transcript and draft when switching supplied runtime identities", async () => {
  const { CaltraSessionRuntime } = await import("@caltra/client");
  const a = fixture(); const b = fixture();
  const first = new CaltraSessionRuntime(a.client as never, "first");
  const second = new CaltraSessionRuntime(b.client as never, "second");
  const view = render(<CaltraChat runtime={first} />);
  const startFirst = first.start(); await a.resolve("First identity"); await startFirst;
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Private draft" } });
  view.rerender(<CaltraChat runtime={second} />);
  expect(screen.queryByText("First identity")).toBeNull();
  const startSecond = second.start(); await b.resolve("Second identity"); await startSecond;
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
  expect((await a.client.openSessionEvents.mock.results[0]!.value).close).not.toHaveBeenCalled();
  view.unmount(); await first.stop(); await second.stop();
});

it("forwards explicit composer options while keeping the native composer and extra controls", async () => {
  const f = fixture();
  function Controls() { return <button type="button">Caller controls</button>; }
  const onKeyDown = vi.fn();
  const view = render(<CaltraChat client={f.client as never} sessionId="options" submitMode="ctrlEnter"
    labels={{ placeholder: "Ask here", send: "Submit question", messageInput: "Question" }}
    components={{ ComposerControls: Controls }} slotProps={{ composerInput: { onKeyDown } }} />);
  await f.resolve();
  const input = screen.getByRole("textbox", { name: "Question" });
  expect(screen.getByPlaceholderText("Ask here")).toBe(input);
  expect(screen.getByRole("button", { name: "Caller controls" }).closest("form")).toBe(input.closest("form"));
  fireEvent.change(input, { target: { value: "Forwarded options" } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(f.client.sendMessage).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
  await waitFor(() => expect(f.client.sendMessage).toHaveBeenCalledWith("options", { text: "Forwarded options" }, expect.any(Function)));
  expect(onKeyDown).toHaveBeenCalledTimes(2);
  view.unmount();
});

it("changes native locale without remounting the composer or grouped tool controls", async () => {
  const f = fixture();
  const view = render(<CaltraChat client={f.client as never} sessionId="locale" />);
  await f.resolve("Saved response", [{ id: "read", name: "demo.read", status: "completed", arguments: {}, result: "value" }]);
  const input = screen.getByRole("textbox");
  const group = screen.getByRole("button", { name: "1 tool call" });
  fireEvent.change(input, { target: { value: "Keep this draft" } });
  view.rerender(<CaltraChat client={f.client as never} sessionId="locale" locale="it" />);
  expect(screen.getByRole("textbox")).toBe(input);
  expect((input as HTMLTextAreaElement).value).toBe("Keep this draft");
  expect(screen.getByRole("button", { name: "1 chiamata a uno strumento" })).toBe(group);
  fireEvent.click(group);
  expect(screen.getByRole("button", { name: "Strumento usato: demo.read" })).toBeTruthy();
  expect(f.client.openSessionEvents).toHaveBeenCalledOnce();
});

it("does not rerender unchanged composer controls for answer text updates", async () => {
  const f = fixture();
  let text = "First chunk";
  f.client.listSessionMessages.mockImplementation(async () => ({ data: [{ id: "stream", role: "assistant", text,
    status: "completed", created_at: "2026-10-24T00:00:00Z" }], next_cursor: null }));
  f.client.getSessionById.mockImplementation(async id => ({ id, is_running: true }));
  const runtime = new CaltraSessionRuntime(f.client as never, "render-count");
  await runtime.start();
  const Controls = vi.fn(() => <button type="button">Stable controls</button>);
  const view = render(<CaltraChat runtime={runtime} components={{ ComposerControls: Controls }} />);
  const initialRenderCount = Controls.mock.calls.length;
  text = "First chunk and second chunk";
  await act(async () => runtime.refresh());
  await screen.findByText(text);
  expect(Controls.mock.calls.length).toBe(initialRenderCount);
  view.unmount();
  await runtime.stop();
});

it('loads live eligibility on connect and preserves caller composer controls',async()=>{
 const f=fixture();const getLiveConnection=vi.fn(async()=>({enabled:true,connection:null}));
 render(<CaltraChat client={{...f.client,getLiveConnection,startLiveConnection:vi.fn(),stopLiveConnection:vi.fn()} as never} sessionId="live-preview" components={{ComposerControls:()=> <button>Customer control</button>}}/>);
 await f.resolve();await waitFor(()=>expect(screen.getByRole('button',{name:'Start Live'})).toBeTruthy());
 expect(getLiveConnection).toHaveBeenCalled();expect(screen.getByRole('button',{name:'Customer control'})).toBeTruthy();
});

it('keeps the draft and viewport visible while connecting and cancels from the Live button',async()=>{
 const f=fixture();
 const originalMedia=Object.getOwnPropertyDescriptor(navigator,'mediaDevices');
 const originalPeer=Object.getOwnPropertyDescriptor(globalThis,'RTCPeerConnection');
 const closePeer=vi.fn();
 const pause=vi.spyOn(HTMLMediaElement.prototype,'pause').mockImplementation(()=>{});
 const startLiveConnection=vi.fn();
 // WebRTC setup now begins while the permission prompt is still pending.
 Object.defineProperty(globalThis,'RTCPeerConnection',{configurable:true,value:class { close=closePeer; }});
 Object.defineProperty(navigator,'mediaDevices',{configurable:true,value:{getUserMedia:vi.fn(()=>new Promise(()=>{}))}});
 const runtime=new CaltraSessionRuntime({...f.client,getLiveConnection:async()=>({enabled:true,connection:null}),startLiveConnection,stopLiveConnection:vi.fn()} as never,'live-presentation');
 const view=render(<CaltraChat runtime={runtime} live={{initialView:'embedded'}}/>);
 try {
  const starting=runtime.start();await f.resolve('Saved conversation');await starting;
  const input=screen.getByRole('textbox') as HTMLTextAreaElement;
  const viewport=view.container.querySelector('[data-slot="aui_thread-viewport"]')!;
  viewport.scrollTop=120;
  fireEvent.change(input,{target:{value:'Keep my draft'}});
  fireEvent.click(screen.getByRole('button',{name:'Start Live'}));
  const cancel=await screen.findByRole('button',{name:'Cancel Live connection'});
  const footer = input.closest('.aui-thread-viewport-footer')!;
  const panel = footer.querySelector('[data-slot="voice-conversation"]')!;
  expect(panel.contains(screen.getByRole('button',{name:'End the call'}))).toBe(true);
  expect(panel.closest('.caltra-live-overlay')?.nextElementSibling?.contains(input)).toBe(true);
  expect(cancel.getAttribute('aria-busy')).toBe('true');
  expect(screen.getByRole('textbox')).toBe(input);
  expect(input.isConnected).toBe(true);
  expect(viewport.closest('[hidden]')).toBeNull();
  fireEvent.click(cancel);
  await screen.findByRole('button',{name:'Start Live'});
  expect(closePeer).toHaveBeenCalledOnce();
  expect(startLiveConnection).not.toHaveBeenCalled();
  expect(screen.getByRole('textbox')).toBe(input);
  expect(input.value).toBe('Keep my draft');
  expect(view.container.querySelector('[data-slot="aui_thread-viewport"]')).toBe(viewport);
  expect(viewport.scrollTop).toBe(120);
 } finally {
  view.unmount();await runtime.stop();
  pause.mockRestore();
  if(originalPeer)Object.defineProperty(globalThis,'RTCPeerConnection',originalPeer);
  else Reflect.deleteProperty(globalThis,'RTCPeerConnection');
  if(originalMedia)Object.defineProperty(navigator,'mediaDevices',originalMedia);
  else Reflect.deleteProperty(navigator,'mediaDevices');
 }
});

it.each([false, true])('respects runtime ownership of pending WebRTC connections when hidden (caller owned: %s)', async (callerOwned) => {
  const f = fixture();
  const client = {
    ...f.client, getLiveConnection: async () => ({ enabled: true, connection: null, transport: 'webrtc' }),
    startLiveConnection: vi.fn(), stopLiveConnection: vi.fn(),
  };
  const runtime = callerOwned ? new CaltraSessionRuntime(client as never, 'hidden-live') : undefined;
  const source = runtime ? { runtime } : { client: client as never, sessionId: 'hidden-live' };
  const start = vi.spyOn(CaltraLive.prototype, 'start');
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  const originalMedia = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
  const getUserMedia = vi.fn(() => new Promise<MediaStream>(() => {}));
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
  const view = render(<CaltraChat {...source} live={{ initialView: 'embedded' }} />);
  try {
    const ready = runtime?.start();
    await f.resolve('Saved history');
    await ready;
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Keep this draft' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Start Live' }));
    const live = start.mock.contexts[0] as CaltraLive;
    expect(live.getSnapshot().status).toBe('connecting');
    view.rerender(<CaltraChat {...source} live={{ initialView: 'embedded' }} hidden />);
    if (callerOwned) {
      expect(live.getSnapshot().status).toBe('connecting');
      await act(() => live.stop());
    } else {
      await waitFor(() => expect(live.getSnapshot().status).toBe('idle'));
      online.mockReturnValue(true);
      // A later connection transition, such as a reconnect, must be cancelled while still hidden.
      await act(() => live.start());
      await waitFor(() => expect(live.getSnapshot().status).toBe('idle'));
    }
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(client.startLiveConnection).not.toHaveBeenCalled();
    view.rerender(<CaltraChat {...source} live={{ initialView: 'embedded' }} />);
    expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('Keep this draft');
    if (!callerOwned) await f.resolve("Saved history");
    expect(f.client.openSessionEvents).toHaveBeenCalledTimes(callerOwned ? 1 : 2);
  } finally {
    view.unmount();
    await runtime?.stop();
    start.mockRestore();
    online.mockRestore();
    if (originalMedia) Object.defineProperty(navigator, 'mediaDevices', originalMedia);
    else Reflect.deleteProperty(navigator, 'mediaDevices');
  }
});

it('keeps the regular transcript visible through Live without duplicating speech beside its composer',()=>{
 let snapshot:CaltraLiveSnapshot={enabled:true,status:'connecting',muted:false,elsewhere:false,error:null,playbackBlocked:false,amplitude:0,speaking:false,transcript:[{id:'speech',role:'user',text:'Recorded speech'}],
  model:'gpt-live-1.2',transport:'webrtc',video:'unavailable',videoError:null,videoStream:null,canSwitchCamera:false};
 const listeners=new Set<()=>void>();
 const live={getSnapshot:()=>snapshot,subscribe:(listener:()=>void)=>{listeners.add(listener);return()=>listeners.delete(listener);},stop:vi.fn(),setMuted:vi.fn()} as unknown as CaltraLive;
 const update=(status:CaltraLiveSnapshot['status'])=>act(()=>{snapshot={...snapshot,status};listeners.forEach(listener=>listener());});
 render(<CaltraLiveContext.Provider value={{live,initialView:'embedded'}}><p>Recorded speech</p><CaltraCallPanel/><input defaultValue="Preserved draft"/></CaltraLiveContext.Provider>);
 const input=screen.getByRole('textbox');
 expect(screen.getByRole('button',{name:'End the call'})).toBeTruthy();
 update('active');
 expect(screen.getByRole('textbox')).toBe(input);expect(input.isConnected).toBe(true);
 expect(screen.getAllByText('Recorded speech')).toHaveLength(1);
 expect(screen.getByRole('button',{name:'End the call'})).toBeTruthy();
 update('ending');expect(screen.getByRole('textbox')).toBe(input);
 expect(screen.queryByRole('button',{name:'End the call'})).toBeNull();
 expect(screen.queryByRole('status')).toBeNull();
 update('idle');expect(screen.getByRole('textbox')).toBe(input);
 expect(screen.queryByRole('button',{name:'End the call'})).toBeNull();
 expect((input as HTMLInputElement).value).toBe('Preserved draft');
});

function fakeLive(initial:Partial<CaltraLiveSnapshot>) {
 let snapshot:CaltraLiveSnapshot={enabled:true,status:'active',muted:false,elsewhere:false,error:null,playbackBlocked:false,amplitude:0,speaking:false,transcript:[],
  model:'gemini-4-live',transport:'relay',video:'off',videoError:null,videoStream:null,canSwitchCamera:false,...initial};
 const listeners=new Set<()=>void>();
 const live={getSnapshot:()=>snapshot,subscribe:(listener:()=>void)=>{listeners.add(listener);return()=>listeners.delete(listener);},
  start:vi.fn(async()=>undefined),stop:vi.fn(),setMuted:vi.fn(),startVideo:vi.fn(async()=>undefined),stopVideo:vi.fn(),switchCamera:vi.fn(async()=>undefined),setCameraZoom:vi.fn(),cancelPhotoCapture:vi.fn()};
 const update=(next:Partial<CaltraLiveSnapshot>)=>act(()=>{snapshot={...snapshot,...next};listeners.forEach(listener=>listener());});
 return {live,update};
}

function mockModalDialogs() {
  // jsdom does not put dialogs in a top layer. The browser suite covers focus trapping and sizing.
  const { showModal, close } = HTMLDialogElement.prototype;
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  return () => { Object.assign(HTMLDialogElement.prototype, { showModal, close }); };
}

describe('Live network notice', () => {
  it('announces an offline episode once, auto-dismisses and resets for another outage', () => {
    vi.useFakeTimers();
    const { live, update } = fakeLive({ status: 'idle', networkNotice: null });
    const view = render(<CaltraLiveContext.Provider value={{ live: live as unknown as CaltraLive, initialView: 'embedded' }}>
      <CaltraCallPanel />
    </CaltraLiveContext.Provider>);
    try {
      update({ status: 'connecting' });
      expect(screen.queryByText('You’re offline')).toBeNull();
      update({ networkNotice: 'offline' });
      expect(screen.getByText('You’re offline').parentElement?.getAttribute('aria-live')).toBe('polite');
      expect(screen.queryByRole('alert')).toBeNull();
      act(() => vi.advanceTimersByTime(3_000));
      update({ amplitude: .4 });
      act(() => vi.advanceTimersByTime(1_000));
      expect(screen.queryByText('You’re offline')).toBeNull();
      update({ networkNotice: null });
      update({ networkNotice: 'offline' });
      expect(screen.getAllByText('You’re offline')).toHaveLength(1);
      update({ status: 'idle', networkNotice: null });
      expect(screen.queryByText('You’re offline')).toBeNull();
      update({ error: 'Microphone permission denied' });
      expect(screen.getByRole('alert').textContent).toBe('Microphone permission denied');
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  it('inherits the document language and renders within the fullscreen call', () => {
    const restoreModal = mockModalDialogs();
    const originalLanguage = document.documentElement.lang;
    document.documentElement.lang = 'it-IT';
    const { live, update } = fakeLive({ status: 'active', networkNotice: null });
    const view = render(<CaltraLiveContext.Provider value={{ live: live as unknown as CaltraLive, initialView: 'fullscreen' }}>
      <CaltraCallPanel />
    </CaltraLiveContext.Provider>);
    try {
      const dialog = screen.getByRole('dialog', { name: 'Live call' });
      const focused = document.activeElement;
      update({ networkNotice: 'offline' });
      const toast = within(dialog).getByText('Sei offline');
      expect(toast.closest('[lang]')?.getAttribute('lang')).toBe('it');
      expect(document.activeElement).toBe(focused);
      update({ networkNotice: null });
      expect(within(dialog).queryByText('Sei offline')).toBeNull();
    } finally {
      view.unmount();
      document.documentElement.lang = originalLanguage;
      restoreModal();
    }
  });
});

it('shows a busy Live trigger until close times out, then offers a recheck with one temporary notice', async () => {
  vi.useFakeTimers();
  const { live, update } = fakeLive({ status: 'idle', awaitingClose: true });
  const view = render(<CaltraLiveContext.Provider value={{ live: live as unknown as CaltraLive }}>
    <CaltraCallPanel /><CaltraComposerControls />
  </CaltraLiveContext.Provider>);
  try {
    const trigger = screen.getByRole<HTMLButtonElement>('button', { name: 'Ending Live call' });
    expect(trigger.disabled).toBe(true);
    expect(trigger.getAttribute('aria-busy')).toBe('true');
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByText('Couldn’t confirm the call ended')).toBeNull();

    update({ closeTimedOut: true });
    const retry = screen.getByRole<HTMLButtonElement>('button', { name: 'Retry Live' });
    expect(retry.disabled).toBe(false);
    expect(retry.getAttribute('aria-busy')).toBe('false');
    expect(screen.getByText('Couldn’t confirm the call ended').parentElement?.getAttribute('aria-live')).toBe('polite');
    expect(screen.queryByRole('alert')).toBeNull();
    act(() => vi.advanceTimersByTime(4_000));
    update({ closeTimedOut: true });
    expect(screen.queryByText('Couldn’t confirm the call ended')).toBeNull();

    await act(async () => { fireEvent.click(retry); });
    expect(live.start).toHaveBeenCalledOnce();
    expect(live.start).toHaveBeenCalledWith({ video: false }, expect.any(AbortSignal));
    update({ awaitingClose: false, closeTimedOut: false });
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Start Live' }).disabled).toBe(false);
  } finally {
    view.unmount();
    vi.useRealTimers();
  }
});

describe('Live video',()=>{
 it.each([{model:'gpt-live-1.2',transport:'webrtc'},{model:'gemini-4-live',transport:'relay'}] as const)(
  'keeps mute available and enables the video control when a $model call is active',({model,transport})=>{
  const {live,update}=fakeLive({status:'connecting',model,transport});
  render(<CaltraLiveContext.Provider value={{live:live as unknown as CaltraLive,initialView:'embedded'}}><CaltraCallPanel/></CaltraLiveContext.Provider>);
  const buttons=screen.getAllByRole('button').map(button=>button.getAttribute('aria-label')).filter(label=>label!=='Expand call');
  expect(buttons).toEqual(['Turn the microphone off','Start video','End the call']);
  fireEvent.click(screen.getByRole('button',{name:'Turn the microphone off'}));
  expect(live.setMuted).toHaveBeenCalledWith(true);
  expect((screen.getByRole('button',{name:'Start video'}) as HTMLButtonElement).disabled).toBe(true);
  update({status:'active'});
  fireEvent.click(screen.getByRole('button',{name:'Start video'}));expect(live.startVideo).toHaveBeenCalledOnce();
  update({video:'on',videoStream:{} as MediaStream,canSwitchCamera:true});
  expect(screen.getByLabelText('Your camera')).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{name:'Switch camera'}));expect(live.switchCamera).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('button',{name:'Stop video'}));expect(live.stopVideo).toHaveBeenCalledOnce();
  update({video:'off',videoStream:null,canSwitchCamera:false,videoError:'denied'});
  expect(screen.queryByLabelText('Your camera')).toBeNull();
  // A refused camera is a brief tooltip on the still-enabled button, not a notice in the chat.
  const start=screen.getByRole('button',{name:'Start video'});
  expect(start.getAttribute('aria-disabled')).toBeNull();
  expect(document.getElementById(start.getAttribute('aria-describedby')!)?.textContent).toBe('Camera access blocked');
  expect(document.querySelector('.caltra-chat__connection')).toBeNull();
 });
 it('hides the camera control when the call has video disabled',()=>{
  const {live}=fakeLive({video:'unavailable',transport:'webrtc',model:'gpt-live-1.2'});
  render(<CaltraLiveContext.Provider value={{live:live as unknown as CaltraLive,initialView:'embedded'}}><CaltraCallPanel/></CaltraLiveContext.Provider>);
  expect(screen.queryByRole('button',{name:'Start video'})).toBeNull();
  expect(screen.getByRole('button',{name:'End the call'})).toBeTruthy();
 });
 it('starts with video only when the chat asks for it',()=>{
  const {live}=fakeLive({status:'idle'});
  const view=render(<CaltraLiveContext.Provider value={{live:live as unknown as CaltraLive,startWithVideo:true}}><CaltraComposerControls/></CaltraLiveContext.Provider>);
  fireEvent.click(screen.getByRole('button',{name:'Start Live'}));expect(live.start).toHaveBeenLastCalledWith({video:true});
  view.unmount();
  render(<CaltraLiveContext.Provider value={{live:live as unknown as CaltraLive}}><CaltraComposerControls/></CaltraLiveContext.Provider>);
  fireEvent.click(screen.getByRole('button',{name:'Start Live'}));expect(live.start).toHaveBeenLastCalledWith({video:false});
 });
 it('passes camera and photo preferences from CaltraChat to the Live call',async()=>{
  const f=fixture();
  const runtime=new CaltraSessionRuntime({...f.client,getLiveConnection:async()=>({enabled:true,connection:null,transport:'relay',video:true}),startLiveConnection:vi.fn(),stopLiveConnection:vi.fn(),startLiveRelay:vi.fn(),getLiveRelayAccess:vi.fn()} as never,'live-video');
  const start=vi.spyOn(runtime.live!,'start').mockResolvedValue(undefined);
  const view=render(<CaltraChat runtime={runtime} live={{startWithVideo:true,decisionPhotos:true,photoOnFirstSilentDelegation:true}}/>);
  try {
   const starting=runtime.start();await f.resolve('Saved conversation');await starting;
   fireEvent.click(await screen.findByRole('button',{name:'Start Live'}));
   expect(start).toHaveBeenCalledWith({video:true,decisionPhotos:true,photoOnFirstSilentDelegation:true});
  } finally { view.unmount();await runtime.stop(); }
 });
});

describe('Live presentation', () => {
  beforeAll(mockModalDialogs);

  it.each(['embedded', 'expanded', 'fullscreen'] as const)('keeps media privacy controls available during %s recovery', (initialView) => {
    const { live, update } = fakeLive({ model: 'gpt-live-1.2', transport: 'webrtc', video: 'on', videoStream: {} as MediaStream });
    live.setMuted.mockImplementation((muted: boolean) => update({ muted }));
    live.stopVideo.mockImplementation(() => update({ video: 'off' }));
    render(<CaltraLiveContext.Provider value={{ live: live as unknown as CaltraLive, initialView }}>
      <CaltraCallPanel />
    </CaltraLiveContext.Provider>);

    update({ status: 'connecting', reconnecting: true, video: 'starting', videoStream: null });
    fireEvent.click(screen.getByRole('button', { name: 'Turn the microphone off' }));
    expect(live.setMuted).toHaveBeenCalledWith(true);
    expect(screen.getByRole('button', { name: 'Turn the microphone on' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Stop video' }));
    expect(live.stopVideo).toHaveBeenCalledOnce();

    const startVideo = screen.getByRole<HTMLButtonElement>('button', { name: 'Start video' });
    expect(startVideo.disabled).toBe(true);
    fireEvent.click(startVideo);
    expect(live.startVideo).not.toHaveBeenCalled();
  });

  it.each([
    [undefined, 'expanded'],
    ['embedded', 'fullscreen'],
    ['expanded', 'expanded'],
    ['fullscreen', 'fullscreen'],
  ] as const)('uses the %s initial view independently of the fullscreen expansion target', async (initialView, largeView) => {
    const f = fixture();
    const runtime = new CaltraSessionRuntime({
      ...f.client, getLiveConnection: async () => ({ enabled: true, connection: null }),
      startLiveConnection: vi.fn(), stopLiveConnection: vi.fn(),
    } as never, 'live-initial-view');
    const { live, update } = fakeLive({ status: 'idle' });
    vi.spyOn(runtime.live!, 'getSnapshot').mockImplementation(live.getSnapshot);
    vi.spyOn(runtime.live!, 'subscribe').mockImplementation(live.subscribe);
    vi.spyOn(runtime.live!, 'start').mockImplementation(live.start);
    const view = render(<CaltraChat runtime={runtime} live={{ initialView, expandTo: 'fullscreen' }} />);
    try {
      const starting = runtime.start();
      await f.resolve('Saved conversation');
      await starting;
      fireEvent.click(await screen.findByRole('button', { name: 'Start Live' }));
      update({ status: 'connecting' });
      update({ status: 'active' });
      if (initialView === 'embedded') {
        expect(screen.queryByRole('dialog')).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: 'Expand call' }));
      }
      const dialog = screen.getByRole<HTMLDialogElement>('dialog', { name: 'Live call' });
      expect(dialog.open).toBe(true);
      expect(dialog.dataset.liveView).toBe(largeView);
      expect(within(dialog).getByRole('button', { name: 'End the call' })).toBeTruthy();
      if (initialView === 'embedded') {
        update({ status: 'idle' });
        update({ status: 'connecting' });
        update({ status: 'active' });
        expect(screen.queryByRole('dialog')).toBeNull();
        expect(screen.getByRole('button', { name: 'Expand call' })).toBeTruthy();
      }
    } finally {
      view.unmount();
      await runtime.stop();
    }
  });

  it('covers the chat while preserving the conversation and keeping the host interactive', async () => {
    const f = fixture();
    const runtime = new CaltraSessionRuntime({
      ...f.client, getLiveConnection: async () => ({ enabled: true, connection: null }),
      startLiveConnection: vi.fn(), stopLiveConnection: vi.fn(),
    } as never, 'live-expanded');
    const { live, update } = fakeLive({ status: 'idle' });
    vi.spyOn(runtime.live!, 'getSnapshot').mockImplementation(live.getSnapshot);
    vi.spyOn(runtime.live!, 'subscribe').mockImplementation(live.subscribe);
    const hostAction = vi.fn();
    const view = render(<div onKeyDown={hostAction}>
      <button type="button" onClick={hostAction}>Host action</button>
      <CaltraChat runtime={runtime} />
    </div>);
    try {
      const starting = runtime.start();
      await f.resolve('Saved conversation');
      await starting;
      const draft = screen.getByRole<HTMLTextAreaElement>('textbox');
      fireEvent.change(draft, { target: { value: 'Preserved draft' } });
      const thread = draft.closest('.caltra-chat__content')!;
      const host = thread.closest('.caltra-chat')!;
      const bounds = vi.spyOn(host, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 100, 320, 400));

      update({ status: 'active' });
      const dialog = screen.getByRole<HTMLDialogElement>('dialog', { name: 'Live call' });
      expect(dialog.parentElement).toBe(host);
      expect(dialog.dataset.liveView).toBe('expanded');
      expect(dialog.getAttribute('aria-modal')).toBeNull();
      expect(thread.hasAttribute('inert')).toBe(true);
      expect(draft.isConnected).toBe(true);
      expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Minimize call' }));
      fireEvent.click(screen.getByRole('button', { name: 'Host action' }));
      expect(hostAction).toHaveBeenCalledOnce();

      bounds.mockReturnValue(new DOMRect(0, 0, window.innerWidth, window.innerHeight));
      fireEvent(window, new Event('resize'));
      expect(within(dialog).queryByRole('button', { name: 'Enter full screen' })).toBeNull();
      bounds.mockReturnValue(new DOMRect(100, 100, 320, 400));
      fireEvent(window, new Event('resize'));
      fireEvent.click(within(dialog).getByRole('button', { name: 'Enter full screen' }));
      expect(dialog.dataset.liveView).toBe('fullscreen');
      expect(dialog.getAttribute('aria-modal')).toBe('true');
      const exit = within(dialog).getByRole('button', { name: 'Exit full screen' });
      expect(document.activeElement).toBe(exit);
      fireEvent.click(exit);
      expect(dialog.dataset.liveView).toBe('expanded');
      expect(thread.hasAttribute('inert')).toBe(true);

      fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(thread.hasAttribute('inert')).toBe(false);
      expect(screen.getByRole('textbox')).toBe(draft);
      expect(draft.value).toBe('Preserved draft');
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Expand call' }));
      expect(hostAction).toHaveBeenCalledOnce();
    } finally { view.unmount(); await runtime.stop(); }
  });

  it('defaults to expanded and remembers the latest large view until the call ends', () => {
    const { live, update } = fakeLive({ status: 'idle' });
    render(<CaltraLiveContext.Provider value={{ live: live as unknown as CaltraLive }}>
      <CaltraCallPanel/>
      <input defaultValue="Preserved draft"/>
    </CaltraLiveContext.Provider>);
    const draft = screen.getByRole('textbox');
    expect(screen.queryByRole('dialog')).toBeNull();

    update({ status: 'connecting' });
    const dialog = screen.getByRole<HTMLDialogElement>('dialog', { name: 'Live call' });
    expect(dialog.dataset.liveView).toBe('expanded');
    update({ status: 'active' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Enter full screen' }));
    fireEvent.click(screen.getByRole('button', { name: 'Minimize call' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    const expand = screen.getByRole('button', { name: 'Expand call' });
    expect(document.activeElement).toBe(expand);
    expect(screen.getByRole('textbox')).toBe(draft);
    fireEvent.keyDown(screen.getByRole('group'), { key: 'ArrowLeft' });
    fireEvent.click(expand);
    expect(screen.getByRole('dialog', { name: 'Live call' }).dataset.liveView).toBe('fullscreen');
    fireEvent.click(screen.getByRole('button', { name: 'Minimize call' }));
    expect(screen.getByRole('group').style.left).toBe('0%');

    fireEvent.click(screen.getByRole('button', { name: 'End the call' }));
    expect(live.stop).toHaveBeenCalledOnce();
    update({ status: 'ending' });
    update({ status: 'idle' });
    expect(screen.queryByRole('button', { name: 'Expand call' })).toBeNull();
    update({ status: 'connecting' });
    expect(screen.getByRole('dialog', { name: 'Live call' }).dataset.liveView).toBe('expanded');
  });

  it('flashes once per shutter when an older upload returns to the viewfinder', () => {
    const { live, update } = fakeLive({ video: 'on', videoStream: {} as MediaStream });
    render(<CaltraLiveContext.Provider value={{ live: live as unknown as CaltraLive }}>
      <CaltraCallPanel/>
    </CaltraLiveContext.Provider>);
    const first = { id: 'first', status: 'saving' as const, remaining: 0, previewUrl: 'blob:first' };
    const second = { ...first, id: 'second', previewUrl: 'blob:second' };
    const flashes = () => {
      const still = document.querySelector('.caltra-camera-photo__still')!;
      fireEvent.load(still);
      return still.parentElement?.hasAttribute('data-animate');
    };
    update({ photoCapture: first, photoCaptures: [first] });
    expect(flashes()).toBe(true);
    update({ photoCapture: second, photoCaptures: [first, second] });
    expect(flashes()).toBe(true);
    update({ photoCapture: first, photoCaptures: [first, { ...second, status: 'saved' }] });
    expect(flashes()).toBe(false);
  });

  it('keeps focus within the expanded call during camera changes and cancels a photo before minimizing', () => {
    const { live, update } = fakeLive({});
    render(<CaltraLiveContext.Provider value={{ live: live as unknown as CaltraLive }}><CaltraCallPanel/></CaltraLiveContext.Provider>);
    const audio = () => within(screen.getByRole('dialog', { name: 'Live call' }));
    const start = audio().getByRole('button', { name: 'Start video' });
    start.focus();
    fireEvent.click(start);
    expect(live.startVideo).toHaveBeenCalledOnce();

    update({ video: 'on', videoStream: {} as MediaStream });
    const camera = within(screen.getByRole('dialog', { name: 'Live camera' }));
    expect(camera.getByLabelText('Your camera')).toBeTruthy();
    const minimize = camera.getByRole('button', { name: 'Minimize video' });
    expect(document.activeElement).toBe(minimize);
    update({ photoCapture: { id: 'photo', status: 'countdown', remaining: 3 } });
    fireEvent.keyDown(minimize, { key: 'Escape' });
    expect(live.cancelPhotoCapture).toHaveBeenCalledOnce();
    const stop = camera.getByRole('button', { name: 'Stop video' });
    stop.focus();
    fireEvent.click(stop);
    expect(live.stopVideo).toHaveBeenCalledOnce();
    update({ video: 'off', videoStream: null, photoCapture: undefined });
    expect(screen.queryByLabelText('Your camera')).toBeNull();
    expect(audio().getByRole('button', { name: 'Start video' })).toBeTruthy();
    expect(audio().getByRole('button', { name: 'End the call' })).toBeTruthy();
    expect(document.activeElement).toBe(audio().getByRole('button', { name: 'Minimize call' }));
  });

  it('uses the expanded controls when native modal dialogs are unavailable', () => {
    const prototype = HTMLDialogElement.prototype;
    const showModal = Object.getOwnPropertyDescriptor(prototype, 'showModal')!;
    Object.defineProperty(prototype, 'showModal', { ...showModal, value: undefined });
    try {
      const { live } = fakeLive({});
      render(<CaltraLiveContext.Provider value={{ live: live as unknown as CaltraLive, initialView: 'fullscreen', expandTo: 'fullscreen' }}>
        <CaltraCallPanel/>
      </CaltraLiveContext.Provider>);
      expect(screen.getByRole('dialog', { name: 'Live call' }).dataset.liveView).toBe('expanded');
      expect(screen.queryByRole('button', { name: 'Enter full screen' })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Minimize call' }));
      fireEvent.click(screen.getByRole('button', { name: 'Expand call' }));
      expect(screen.getByRole('dialog', { name: 'Live call' }).dataset.liveView).toBe('expanded');
      fireEvent.click(screen.getByRole('button', { name: 'End the call' }));
      expect(live.stop).toHaveBeenCalledOnce();
    } finally {
      Object.defineProperty(prototype, 'showModal', showModal);
    }
  });
});

describe('Live mobile camera', () => {
  const media = Object.assign(new EventTarget(), { matches: true });
  beforeAll(() => {
    const restoreDialogs = mockModalDialogs();
    const original = window.matchMedia;
    window.matchMedia = () => media as MediaQueryList;
    return () => {
      restoreDialogs();
      window.matchMedia = original;
    };
  });
  const camera = () => {
    media.matches = true;
    const fake = fakeLive({ video: 'on', videoStream: {} as MediaStream, canSwitchCamera: true,
      cameraZoom: { min: 0.5, max: 4, value: 1.5 } });
    render(<CaltraLiveContext.Provider value={{ live: fake.live as unknown as CaltraLive }}><CaltraCallPanel/></CaltraLiveContext.Provider>);
    return fake;
  };
  const touches = (span: number) => ({ targetTouches: [{ clientX: 0, clientY: 0 }, { clientX: 0, clientY: span }] });
  it('reverses immediately after overshooting either limit and can pinch through 1× to 0.5×', () => {
    const { live, update } = camera();
    const view = within(screen.getByRole('dialog'));
    const feed = view.getByLabelText('Your camera');
    fireEvent.touchStart(feed, touches(100));
    fireEvent.touchMove(feed, touches(150));
    expect(live.setCameraZoom).toHaveBeenLastCalledWith(2.25);
    update({ cameraZoom: { min: 0.5, max: 4, value: 2.25 } });
    fireEvent.touchMove(feed, touches(200));
    expect(live.setCameraZoom).toHaveBeenLastCalledWith(3);
    fireEvent.touchMove(feed, touches(500));
    expect(live.setCameraZoom).toHaveBeenLastCalledWith(4);
    fireEvent.touchMove(feed, touches(475));
    expect(live.setCameraZoom).toHaveBeenLastCalledWith(3.8);
    fireEvent.touchMove(feed, touches(126));
    expect(live.setCameraZoom).toHaveBeenLastCalledWith(1);
    fireEvent.touchMove(feed, touches(50));
    expect(live.setCameraZoom).toHaveBeenLastCalledWith(0.5);
    fireEvent.touchMove(feed, touches(75));
    expect(live.setCameraZoom).toHaveBeenLastCalledWith(0.75);
  });
  it('lets a short pinch return from 4× and hides the readout when resting at 1×', () => {
    const { live, update } = camera();
    const view = within(screen.getByRole('dialog'));
    const feed = view.getByLabelText('Your camera');
    const setValue = (value: number) => update({ cameraZoom: { min: 1, max: 4, value } });
    setValue(4);
    fireEvent.touchStart(feed, touches(120));
    fireEvent.touchMove(feed, touches(40));
    expect(live.setCameraZoom).toHaveBeenLastCalledWith(1);
    setValue(1);
    expect(view.getByLabelText('Camera zoom').textContent).toBe('1×');
    fireEvent.touchEnd(feed);
    expect(view.queryByLabelText('Camera zoom')).toBeNull();
    expect(view.queryByRole('button', { name: 'Reset camera zoom' })).toBeNull();
    fireEvent.touchStart(feed, touches(100));
    expect(view.getByLabelText('Camera zoom').textContent).toBe('1×');
    fireEvent.touchMove(feed, touches(200));
    expect(live.setCameraZoom).toHaveBeenLastCalledWith(2);
    setValue(2);
    fireEvent.touchEnd(feed);
    expect(view.getByLabelText('Camera zoom').textContent).toBe('2×');
    fireEvent.click(view.getByRole('button', { name: 'Reset camera zoom' }));
    expect(live.setCameraZoom).toHaveBeenLastCalledWith(1);
    setValue(1);
    expect(view.queryByLabelText('Camera zoom')).toBeNull();
  });
  it('discards the gesture on cancellation or camera switch', () => {
    const { live, update } = camera();
    const view = within(screen.getByRole('dialog'));
    const feed = view.getByLabelText('Your camera');
    fireEvent.touchStart(feed, touches(100));
    fireEvent.touchCancel(feed);
    fireEvent.touchMove(feed, touches(250));
    expect(live.setCameraZoom).not.toHaveBeenCalled();
    fireEvent.touchStart(feed, touches(100));
    update({ videoStream: {} as MediaStream, cameraZoom: { min: 1, max: 2, value: 1 } });
    fireEvent.touchMove(feed, touches(200));
    expect(live.setCameraZoom).not.toHaveBeenCalled();
    expect(view.queryByLabelText('Camera zoom')).toBeNull();
    update({ cameraZoom: undefined, canSwitchCamera: false });
    expect(view.queryByLabelText('Camera zoom')).toBeNull();
    expect(view.queryByRole('button', { name: 'Switch camera' })).toBeNull();
  });
  it('keeps the stream and zoom through minimize, restore and desktop resizing', () => {
    const { live, update } = camera();
    const stream = live.getSnapshot().videoStream;
    const view = within(screen.getByRole('dialog'));
    update({ videoError: 'switch-failed' });
    expect(view.getByRole('alert').textContent).toBe(defaultCaltraChatLabels.cameraSwitchFailed);
    update({ videoError: null });
    fireEvent.click(view.getByRole('button', { name: 'Minimize video' }));
    const expand = screen.getByRole('button', { name: 'Expand video' });
    expect(document.activeElement).toBe(expand);
    expect((screen.getByLabelText('Your camera') as HTMLVideoElement).srcObject).toBe(stream);
    fireEvent.click(expand);
    expect(within(screen.getByRole('dialog')).getByLabelText('Camera zoom').textContent).toBe('1.5×');
    act(() => { media.matches = false; media.dispatchEvent(new Event('change')); });
    const desktop = within(screen.getByRole('dialog', { name: 'Live camera' }));
    expect((desktop.getByLabelText('Your camera') as HTMLVideoElement).srcObject).toBe(stream);
    expect(live.stopVideo).not.toHaveBeenCalled();
    expect(live.setCameraZoom).not.toHaveBeenCalled();
  });
});

describe('Live camera problems',()=>{
 // A closing popup may stay mounted for its exit animation, so only an open one counts.
 const tooltip=()=>document.querySelector('[data-slot="tooltip-content"][data-open]');
 const panel=(initial:Partial<CaltraLiveSnapshot>,labels?:typeof defaultCaltraChatLabels)=>{
  const fake=fakeLive(initial);
  // CaltraChat portals tooltips into its own root; the panel alone needs a container.
  render(<ThreadPortalContainer.Provider value={document.body}><CaltraLiveContext.Provider value={{live:fake.live as unknown as CaltraLive,labels,initialView:'embedded'}}><CaltraCallPanel/><p>Outside</p></CaltraLiveContext.Provider></ThreadPortalContainer.Provider>);
  return fake;
 };
 afterEach(()=>{vi.useRealTimers();});
 it('greys the video button when no camera is found and explains it without a chat notice',async()=>{
  vi.useFakeTimers();
  const {live,update}=panel({});
  const start=screen.getByRole('button',{name:'Start video'});
  update({videoError:'not-found'});
  // Stays in place between mute and end, focusable and named, with the reason linked and announced once.
  expect(screen.getAllByRole('button').map(button=>button.getAttribute('aria-label')).filter(label=>label!=='Expand call')).toEqual(['Turn the microphone off','Start video','End the call']);
  expect(screen.getByRole('button',{name:'Start video'})).toBe(start);
  expect(start.getAttribute('aria-disabled')).toBe('true');expect((start as HTMLButtonElement).disabled).toBe(false);
  const description=document.getElementById(start.getAttribute('aria-describedby')!)!;
  expect(description.textContent).toBe('No camera found');expect(description.getAttribute('role')).toBe('status');
  expect(document.querySelector('.caltra-chat__connection')).toBeNull();
  expect(screen.queryByText('No camera was found. Voice continues.')).toBeNull();
  // The problem opens the tooltip briefly by itself, then it goes away.
  expect(tooltip()?.textContent).toBe('No camera found');
  await act(async()=>{vi.advanceTimersByTime(3600);});
  expect(tooltip()).toBeNull();
  // A press shows the reason again and does not start the camera.
  fireEvent.click(start);
  expect(live.startVideo).not.toHaveBeenCalled();
  expect(tooltip()?.textContent).toBe('No camera found');
  // The same state does not reopen on its own after it closes.
  await act(async()=>{vi.advanceTimersByTime(3600);});
  expect(tooltip()).toBeNull();
  update({amplitude:0.5});await act(async()=>{vi.advanceTimersByTime(100);});
  expect(tooltip()).toBeNull();
 });
 it('opens on a tap and closes on an outside tap or Escape',async()=>{
  const {live}=panel({videoError:'not-found'});
  const start=screen.getByRole('button',{name:'Start video'});
  fireEvent.keyDown(document,{key:'Escape'});
  await waitFor(()=>expect(tooltip()).toBeNull());
  fireEvent.pointerDown(start,{pointerType:'touch'});fireEvent.pointerUp(start,{pointerType:'touch'});fireEvent.click(start);
  await waitFor(()=>expect(tooltip()?.textContent).toBe('No camera found'));
  expect(live.startVideo).not.toHaveBeenCalled();
  fireEvent.pointerDown(screen.getByText('Outside'),{pointerType:'touch'});fireEvent.mouseDown(screen.getByText('Outside'));
  fireEvent.pointerUp(screen.getByText('Outside'),{pointerType:'touch'});fireEvent.click(screen.getByText('Outside'));
  await waitFor(()=>expect(tooltip()).toBeNull());
  fireEvent.click(start);
  await waitFor(()=>expect(tooltip()).not.toBeNull());
  fireEvent.keyDown(start,{key:'Escape'});
  await waitFor(()=>expect(tooltip()).toBeNull());
 });
 it('opens on mouse hover and keyboard focus and closes on leave and blur',async()=>{
  panel({videoError:'not-found'});
  const start=screen.getByRole('button',{name:'Start video'});
  fireEvent.keyDown(document,{key:'Escape'});
  await waitFor(()=>expect(tooltip()).toBeNull());
  fireEvent.pointerEnter(start,{pointerType:'mouse'});fireEvent.mouseEnter(start);fireEvent.mouseMove(start);
  await waitFor(()=>expect(tooltip()?.textContent).toBe('No camera found'));
  fireEvent.pointerLeave(start,{pointerType:'mouse'});fireEvent.mouseLeave(start);
  await waitFor(()=>expect(tooltip()).toBeNull());
  fireEvent.keyDown(document.body,{key:'Tab'});act(()=>start.focus());
  await waitFor(()=>expect(tooltip()?.textContent).toBe('No camera found'));
  act(()=>start.blur());
  await waitFor(()=>expect(tooltip()).toBeNull());
 });
 it('re-enables the button when a camera appears',()=>{
  const {live,update}=panel({videoError:'not-found'});
  update({videoError:null});
  const start=screen.getByRole('button',{name:'Start video'});
  expect(start.getAttribute('aria-disabled')).toBeNull();expect(start.getAttribute('aria-describedby')).toBeNull();
  expect(tooltip()).toBeNull();
  fireEvent.click(start);expect(live.startVideo).toHaveBeenCalledOnce();
 });
 it('keeps the button enabled for other camera problems and shows them briefly',()=>{
  const {live,update}=panel({});
  for(const [videoError,text] of [['denied','Camera access blocked'],['stopped','Camera stopped'],['failed',"Camera couldn't start"]] as const) {
   update({videoError:null});update({videoError});
   const start=screen.getByRole('button',{name:'Start video'});
   expect(start.getAttribute('aria-disabled')).toBeNull();expect((start as HTMLButtonElement).disabled).toBe(false);
   expect(tooltip()?.textContent).toBe(text);
   expect(document.querySelector('.caltra-chat__connection')).toBeNull();
  }
  fireEvent.click(screen.getByRole('button',{name:'Start video'}));expect(live.startVideo).toHaveBeenCalledOnce();
  update({videoError:'switch-failed',video:'on'});
  expect(tooltip()?.textContent).toBe("Couldn't switch camera");
  expect(screen.getByRole('button',{name:'Stop video'}).getAttribute('aria-disabled')).toBeNull();
 });
 it('keeps the button greyed while the call is still connecting',()=>{
  const {live}=panel({status:'connecting',videoError:'not-found'});
  const start=screen.getByRole('button',{name:'Start video'});
  expect(start.getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(start);expect(live.startVideo).not.toHaveBeenCalled();
 });
 it('uses the chat labels and keeps a notice only when the call stops accepting video',()=>{
  const {update}=panel({videoError:'not-found'},{...defaultCaltraChatLabels,cameraNotFound:'Nessuna fotocamera trovata'});
  expect(tooltip()?.textContent).toBe('Nessuna fotocamera trovata');
  update({videoError:'rejected',video:'unavailable'});
  expect(screen.queryByRole('button',{name:'Start video'})).toBeNull();
  expect(document.querySelector('.caltra-chat__connection')?.textContent).toBe("This call doesn't accept video");
 });
});

it('keeps automatic recovery silent but exposes retry after connection failure',async()=>{
 const retry=vi.fn(async()=>{});
 const props={labels:defaultCaltraChatLabels,error:new Error('Disconnected'),historyLoaded:true,retry};
 const view=render(<CaltraConnection {...props} connection="recovering"/>);
 expect(view.container.childElementCount).toBe(0);
 view.rerender(<CaltraConnection {...props} connection="failed"/>);
 expect(screen.getByRole('alert')).toBeTruthy();
 fireEvent.click(screen.getByRole('button'));await waitFor(()=>expect(retry).toHaveBeenCalledOnce());
 view.rerender(<CaltraConnection {...props} error={null} connection="connected"/>);
 expect(view.container.childElementCount).toBe(0);
});
