import { describe, expect, it, vi } from "vitest";
import { CaltraApiError } from "../src/error.js";
import { ToolEvents } from "../src/tool_events.js";
import { CaltraClient } from "../src/client.js";
import { CaltraSessionRuntime } from "../src/session_runtime.js";
import type { CaltraToolCall } from "../src/types.js";

const sessionId = "40000000-0000-4000-8000-000000000001";
const messageId = "50000000-0000-4000-8000-000000000001";
const turnId = "60000000-0000-4000-8000-000000000001";
const call: CaltraToolCall = { id: "call/1", name: "echo", status: "running" };
const finished: CaltraToolCall = { ...call, status: "completed" };
const step = { messageId, count: 1, status: "streaming" as const, toolCalls: [call] };

/** Delivers snapshots through the authenticated byte reader, including cancellation and EOF. */
class Feed {
  private sink!: ReadableStreamDefaultController<Uint8Array>;
  readonly cancel = vi.fn();
  readonly response = new Response(new ReadableStream<Uint8Array>({
    start: controller => { this.sink = controller; }, cancel: this.cancel,
  }), { headers: { "content-type": "text/event-stream" } });

  emit(event: string, value: unknown) {
    this.sink.enqueue(new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`));
  }

  summary(terminal: boolean, calls = [call]) {
    this.emit("tool.summaries", { session_id: sessionId, turn_id: turnId, terminal,
      data: [{ message_id: messageId, tool_calls: calls }] });
  }

  details(tool: CaltraToolCall) {
    this.emit("tool.details", { session_id: sessionId, message_id: messageId, tool_call: tool });
  }

  end() { this.sink.close(); }
}

class Fixture {
  readonly summary = vi.fn();
  readonly detail = vi.fn();
  readonly list = vi.fn();
  readonly get = vi.fn();
  readonly session = vi.fn(async () => {});
  readonly client = {
    openSessionEvents: async () => ({ supportsToolStreams: this.streams, close: this.session,
      async *[Symbol.asyncIterator]() { await new Promise(() => {}); } }),
    listSessionMessages: vi.fn().mockResolvedValue({ data: [], next_cursor: null }),
    getSessionById: async () => ({ id: sessionId }),
    openSessionToolSummaryEvents: this.summary,
    openSessionToolDetailEvents: this.detail,
    listSessionToolSummaries: this.list,
    getSessionToolDetails: this.get,
  };
  readonly runtime = new CaltraSessionRuntime(this.client as never, sessionId, { retryDelay: async () => {} });

  constructor(readonly streams = true) {}

  connect(summary: Feed, detail: Feed) {
    this.summary.mockImplementationOnce(async () => ToolEvents.summaries(summary.response, sessionId, turnId));
    this.detail.mockImplementationOnce(async () => ToolEvents.details(detail.response, sessionId, messageId, call.id));
  }
}

describe("scoped tool resources", () => {
  it("authenticates, encodes one selected call and rejects a mismatched scope or payload leak", async () => {
    const details = new Feed();
    const summaries = new Feed();
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({
      client_token: "fixture", expires_at: new Date(Date.now() + 600000).toISOString(),
      refresh_after: new Date(Date.now() + 500000).toISOString(),
    })).mockResolvedValueOnce(details.response).mockResolvedValueOnce(summaries.response);
    const client = new CaltraClient({ fetch, authorizationCodeProvider: async () => "unused" });
    const item = await client.openSessionToolDetailEvents(sessionId, messageId, call.id);
    expect(String(fetch.mock.calls[1]?.[0])).toContain(`/sessions/${sessionId}/messages/${messageId}/tools/call%2F1/events`);
    expect(new Headers(fetch.mock.calls[1]?.[1]?.headers).get("authorization")).toBe("Bearer fixture");
    details.details({ ...finished, id: "other", arguments: {} });
    await expect(item[Symbol.asyncIterator]().next()).rejects.toThrow();
    const list = await client.openSessionToolSummaryEvents(sessionId, turnId);
    expect(String(fetch.mock.calls[2]?.[0])).toContain(`/sessions/${sessionId}/turns/${turnId}/tools/events`);
    summaries.summary(false, [{ ...call, arguments: { secret: true } }]);
    await expect(list[Symbol.asyncIterator]().next()).rejects.toThrow();
  });

  it("shares subscriptions through count-only reconciliation and never reopens settled resources", async () => {
    const f = new Fixture();
    const summaries = new Feed();
    const details = new Feed();
    f.connect(summaries, details);
    const rows = f.runtime.toolSummaries(turnId, [step], true);
    const first = rows.subscribe(vi.fn());
    const second = f.runtime.toolSummaries(turnId, [step], true).subscribe(vi.fn());
    expect(f.summary).not.toHaveBeenCalled();
    await f.runtime.start();
    summaries.summary(false);
    await vi.waitFor(() => expect(rows.getSnapshot().summaries.get(messageId)).toEqual([call]));
    expect(f.summary).toHaveBeenCalledTimes(1);
    expect(f.detail).not.toHaveBeenCalled();
    const expanded = f.runtime.toolDetail(messageId, call.id, "running");
    const release = expanded.subscribe(vi.fn());
    details.details({ ...call, arguments: { text: "hello" } });
    await vi.waitFor(() => expect(expanded.getSnapshot().details?.arguments).toEqual({ text: "hello" }));
    first();
    second();
    release();
    const settle = f.runtime.toolSummaries(turnId, [{ ...step, status: "completed" }], false).subscribe(vi.fn());
    const resolve = f.runtime.toolDetail(messageId, call.id, "completed").subscribe(vi.fn());
    summaries.summary(true, [finished]);
    details.details({ ...finished, arguments: {}, result: "done" });
    await vi.waitFor(() => {
      expect(rows.getSnapshot().summaries.get(messageId)).toEqual([finished]);
      expect(expanded.getSnapshot().details?.result).toBe("done");
      expect(details.cancel).toHaveBeenCalledOnce();
      expect(summaries.cancel).toHaveBeenCalledOnce();
    });
    settle();
    resolve();
    await Promise.resolve();
    const remove = rows.subscribe(vi.fn());
    const close = expanded.subscribe(vi.fn());
    expect(f.summary).toHaveBeenCalledTimes(1);
    expect(f.detail).toHaveBeenCalledTimes(1);
    expect(f.get).not.toHaveBeenCalled();
    expect(f.list).not.toHaveBeenCalled();
    remove();
    close();
    await f.runtime.stop();
    expect(expanded.getSnapshot().details).toBeUndefined();
  });

  it("expands a streamed receipt once, clears the image on close and rechecks access after settlement", async () => {
    const f = new Fixture();
    const feed = new Feed();
    f.connect(new Feed(), feed);
    await f.runtime.start();
    const file = { attachment_id: "file", name: "Chart.png" };
    const receipt = { ...finished, name: "read_attachment", arguments: { attachment_id: file.attachment_id },
      result: { content: [{ type: "text", text: file.name }], structuredContent: file } };
    const image = { ...receipt, result: { ...receipt.result,
      content: [...receipt.result.content, { type: "image", mimeType: "image/png", data: "page" }] } };
    f.get.mockResolvedValueOnce(image).mockResolvedValueOnce(receipt);
    const expanded = f.runtime.toolDetail(messageId, call.id, "running");
    expect(f.get).not.toHaveBeenCalled();
    const close = expanded.subscribe(vi.fn());
    feed.details({ ...call, arguments: {} });
    await vi.waitFor(() => expect(expanded.getSnapshot().details?.status).toBe("running"));
    expect(f.get).not.toHaveBeenCalled();
    feed.details(receipt);
    await vi.waitFor(() => expect(expanded.getSnapshot().details).toEqual(image));
    expect(f.get).toHaveBeenCalledExactlyOnceWith(sessionId, messageId, call.id, expect.any(AbortSignal), { includeImages: true });
    expect(feed.cancel).toHaveBeenCalledOnce();
    const settled = f.runtime.toolDetail(messageId, call.id, "completed");
    close();
    const release = settled.subscribe(vi.fn());
    expect(settled.getSnapshot().details).toEqual(image);
    expect(f.get).toHaveBeenCalledTimes(1);
    release();
    await Promise.resolve();
    expect(settled.getSnapshot().details).toBeUndefined();
    const reopen = settled.subscribe(vi.fn());
    await vi.waitFor(() => expect(settled.getSnapshot().details).toEqual(receipt));
    expect(f.get).toHaveBeenCalledTimes(2);
    expect(f.detail).toHaveBeenCalledTimes(1);
    reopen();
    await f.runtime.stop();
  });

  it("cancels the image read when the expanded call closes before authorization finishes", async () => {
    const f = new Fixture();
    await f.runtime.start();
    let finish!: (value: unknown) => void;
    f.get.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const view = f.runtime.toolDetail(messageId, call.id, "completed");
    const release = view.subscribe(vi.fn());
    await vi.waitFor(() => expect(f.get).toHaveBeenCalledOnce());
    const signal = f.get.mock.calls[0]![3] as AbortSignal;
    release();
    await Promise.resolve();
    expect(signal.aborted).toBe(true);
    finish({ ...finished, arguments: {}, result: { content: [{ type: "image", data: "private" }] } });
    await Promise.resolve();
    expect(view.getSnapshot().details).toBeUndefined();
    await f.runtime.stop();
  });

  it("reconnects from snapshots after EOF and retains arguments across pause and collapse", async () => {
    const f = new Fixture();
    const first = new Feed();
    const retry = new Feed();
    const final = new Feed();
    for (const feed of [first, retry, final]) f.connect(new Feed(), feed);
    await f.runtime.start();
    const view = f.runtime.toolDetail(messageId, call.id, "running");
    const release = view.subscribe(vi.fn());
    first.details({ ...call, arguments: { first: true } });
    first.end();
    await vi.waitFor(() => expect(f.detail).toHaveBeenCalledTimes(2));
    retry.details({ ...call, arguments: { second: true } });
    await vi.waitFor(() => expect(view.getSnapshot().details?.arguments).toEqual({ second: true }));
    release();
    await f.runtime.pause();
    expect(retry.cancel).toHaveBeenCalledOnce();
    expect(f.session).toHaveBeenCalledOnce();
    expect(view.getSnapshot().details?.arguments).toEqual({ second: true });
    const close = view.subscribe(vi.fn());
    expect(f.detail).toHaveBeenCalledTimes(2);
    await f.runtime.start();
    final.details({ ...finished, arguments: {}, result: 42 });
    await vi.waitFor(() => expect(view.getSnapshot().details?.result).toBe(42));
    close();
    await f.runtime.stop();
  });

  it("keeps historical reads inert until an unkeyed session can revoke them", async () => {
    const f = new Fixture();
    const client = Object.assign(new CaltraClient({ auth: {
      getSessionToken: async () => "jwt", exchange: async () => new Response(),
    } }), f.client, { getLiveConnection: undefined, getSessionBootstrap: undefined, getAttachmentSettings: undefined });
    const runtime = new CaltraSessionRuntime(client as never, sessionId);
    f.get.mockResolvedValueOnce({ ...finished, arguments: {}, result: 42 });
    const old = runtime.toolDetail(messageId, call.id, "completed");
    const release = old.subscribe(vi.fn());
    await Promise.resolve();
    expect(f.get).not.toHaveBeenCalled();
    await runtime.start();
    await vi.waitFor(() => expect(old.getSnapshot().details?.result).toBe(42));
    expect(f.get).toHaveBeenCalledTimes(1);
    await client.invalidateToken();
    expect(old.getSnapshot().details).toBeUndefined();
    release();
    await runtime.stop();
  });

  it.each(["stable key", "no key", "changed key", "new credential"])("purges hidden disclosures without a transcript subscriber (%s)", async mode => {
    let identity = "viewer-a";
    const auth = { getSessionToken: async () => identity, exchange: async () => Response.json({
      workspace_id: sessionId, client_token: "fixture", expires_at: new Date(Date.now() + 120000).toISOString(),
      refresh_after: new Date(Date.now() + 60000).toISOString(),
    }),
      ...(mode === "no key" || mode === "new credential" ? {} : { getSessionKey: () => identity }) };
    const f = new Fixture();
    const client = Object.assign(new CaltraClient({ auth }), f.client, {
      getLiveConnection: undefined, getSessionBootstrap: undefined, getAttachmentSettings: undefined,
    });
    if (mode === "new credential") await client.connectWorkspace();
    const runtime = new CaltraSessionRuntime(client as never, sessionId);
    f.get.mockResolvedValueOnce({ ...finished, arguments: { private: true }, result: 42 });
    await runtime.start();
    const view = runtime.toolDetail(messageId, call.id, "completed");
    const release = view.subscribe(vi.fn());
    await vi.waitFor(() => expect(view.getSnapshot().details?.result).toBe(42));
    release();
    await runtime.pause();
    expect(view.getSnapshot().details?.result).toBe(42);
    if (mode === "changed key") identity = "viewer-b";
    else if (mode === "new credential") {
      identity = "viewer-b";
      await client.connectWorkspace();
    } else await client.invalidateToken();
    expect(view.getSnapshot().details).toBeUndefined();
    expect(runtime.getCachedToolDetails(messageId, call.id, "completed")).toBeUndefined();
    expect(runtime.getSnapshot().historyLoaded).toBe(false);
    await runtime.stop();
  });

  it.each([200, 404])("checks enclosing access on a missing tool (session HTTP %i)", async status => {
    const f = new Fixture();
    await f.runtime.start();
    const missing = await CaltraApiError.fromResponse(new Response(null, { status: 404 }));
    const verify = vi.spyOn(f.client, "getSessionById");
    if (status === 404) verify.mockRejectedValueOnce(missing);
    f.get.mockResolvedValueOnce({ ...finished, arguments: {}, result: 42 }).mockRejectedValueOnce(missing);
    const cached = f.runtime.toolDetail(messageId, call.id, "completed");
    const release = cached.subscribe(vi.fn());
    await vi.waitFor(() => expect(cached.getSnapshot().details?.result).toBe(42));
    const other = f.runtime.toolDetail(messageId, "missing", "completed");
    const close = other.subscribe(vi.fn());
    await vi.waitFor(() => expect(verify).toHaveBeenCalledOnce());
    if (status === 404) expect(cached.getSnapshot().details).toBeUndefined();
    else {
      expect(other.getSnapshot().error).toBe(missing);
      expect(cached.getSnapshot().details?.result).toBe(42);
    }
    close();
    release();
    await f.runtime.stop();
  });

  it("refreshes a collapsed legacy call on reopen after an equal-count session update", async () => {
    const f = new Fixture(false);
    let send!: () => void;
    f.client.openSessionEvents = async () => ({ supportsToolStreams: false, close: f.session,
      async *[Symbol.asyncIterator]() {
        await new Promise<void>(resolve => { send = resolve; });
        yield { id: "hint", event: "session.updated", data: { session_id: sessionId } };
        await new Promise(() => {});
      } });
    f.get.mockResolvedValueOnce({ ...call, arguments: {} }).mockResolvedValueOnce({ ...finished, arguments: {}, result: 42 });
    await f.runtime.start();
    const view = f.runtime.toolDetail(messageId, call.id, "running");
    const release = view.subscribe(vi.fn());
    await vi.waitFor(() => expect(view.getSnapshot().details?.status).toBe("running"));
    release();
    send();
    await vi.waitFor(() => expect(f.client.listSessionMessages.mock.calls.length).toBeGreaterThan(1));
    expect(f.get).toHaveBeenCalledTimes(1);
    const close = view.subscribe(vi.fn());
    await vi.waitFor(() => expect(view.getSnapshot().details?.result).toBe(42));
    expect(f.get).toHaveBeenCalledTimes(2);
    close();
    await f.runtime.stop();
  });

  it("revokes expanded results, terminal caches and old handles when a scoped read loses access", async () => {
    const f = new Fixture();
    const details = new Feed();
    f.connect(new Feed(), details);
    await f.runtime.start();
    const view = f.runtime.toolDetail(messageId, call.id, "running");
    const release = view.subscribe(vi.fn());
    details.details({ ...finished, arguments: { private: true }, result: 42 });
    await vi.waitFor(() => expect(f.runtime.getCachedToolDetails(messageId, call.id, "completed")?.result).toBe(42));
    f.get.mockRejectedValueOnce(await CaltraApiError.fromResponse(new Response(null, { status: 403 })));
    const other = f.runtime.toolDetail(messageId, "different", "completed").subscribe(vi.fn());
    await vi.waitFor(() => expect(view.getSnapshot().details).toBeUndefined());
    expect(f.runtime.getCachedToolDetails(messageId, call.id, "completed")).toBeUndefined();
    expect(f.runtime.getSnapshot().messages).toEqual([]);
    view.retry();
    expect(f.detail).toHaveBeenCalledTimes(1);
    release();
    other();
    await f.runtime.stop();
  });

  it("keeps the settled legacy HTTP response when an aborted running read resolves late", async () => {
    const f = new Fixture(false);
    f.client.listSessionMessages.mockResolvedValue({ data: [{ id: messageId, tool_call_count: 1, role: "assistant",
      text: "", created_at: "2026-10-19T13:02:00Z", status: "completed" }], next_cursor: null });
    let resolve!: (value: unknown) => void;
    f.list.mockImplementationOnce(() => new Promise(done => { resolve = done; }))
      .mockResolvedValueOnce({ data: [{ message_id: messageId, tool_calls: [finished] }] });
    await f.runtime.start();
    const rows = f.runtime.toolSummaries(turnId, [{ ...step, toolCalls: [] }], true);
    const release = rows.subscribe(vi.fn());
    release();
    const close = f.runtime.toolSummaries(turnId, [{ ...step, status: "completed" }], false).subscribe(vi.fn());
    await vi.waitFor(() => expect(rows.getSnapshot().summaries.get(messageId)).toEqual([finished]));
    expect(f.list.mock.calls[0]?.[2].aborted).toBe(true);
    resolve({ data: [{ message_id: messageId, tool_calls: [call] }] });
    await Promise.resolve();
    expect(rows.getSnapshot().summaries.get(messageId)).toEqual([finished]);
    expect(f.summary).not.toHaveBeenCalled();
    close();
    await f.runtime.stop();
  });
});
