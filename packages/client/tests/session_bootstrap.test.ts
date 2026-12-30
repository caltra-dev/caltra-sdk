import { describe, expect, it, vi } from "vitest";
import { CaltraClient } from "../src/client.js";
import type { CaltraSessionEvent, CaltraSessionMessage } from "../src/types.js";

const sessionId = "40000000-0000-4000-8000-000000000001";
const messageId = "50000000-0000-4000-8000-000000000001";
const olderId = "50000000-0000-4000-8000-000000000002";
const turnId = "60000000-0000-4000-8000-000000000001";
const connectionId = "70000000-0000-4000-8000-000000000001";
const now = "2026-10-21T00:00:00Z";
const path = `/client/v1/sessions/${sessionId}`;
const session = { id: sessionId, agent: { id: sessionId, name: "Agent" }, agentIdentity: null, auto_name: false,
  title: "Chat", title_source: "manual", title_updated_at: now, created_at: now, updated_at: now, external_id: null,
  status: "active", is_running: false };
const message: CaltraSessionMessage = { id: messageId, created_at: now, role: "assistant", status: "completed", text: "Latest" };
const live = { enabled: true, transport: "relay", model: "gemini-4-live", video: true, connection: null };
const snapshot = { session, messages: { data: [message], next_cursor: "older" }, attachments: { enabled: true }, live };

/** Serves real SDK HTTP and SSE parsing while allowing individual reads to be delayed. */
class SessionFixture {
  private stream?: ReadableStreamDefaultController<Uint8Array>;
  private readonly encoder = new TextEncoder();
  readonly bootstrap = vi.fn(async (_url: URL) => Response.json(snapshot));
  readonly readLive = vi.fn(async () => Response.json(live));
  readonly metadata = vi.fn(async () => Response.json(session));
  readonly history = vi.fn(async (url: URL) => Response.json(url.searchParams.get("cursor")
    ? { data: [{ ...message, id: olderId, text: "Earlier" }], next_cursor: null }
    : snapshot.messages));
  readonly send = vi.fn(async () => Response.json({ message_id: olderId }));
  readonly fetch = vi.fn(async (input: URL | RequestInfo, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/auth/authenticate")) return Response.json({ client_token: "token",
      expires_at: new Date(Date.now() + 600_000).toISOString(), refresh_after: new Date(Date.now() + 540_000).toISOString() });
    if (url.pathname === `${path}/events`) return new Response(new ReadableStream<Uint8Array>({
      start: controller => { this.stream = controller; },
    }), { headers: { "content-type": "text/event-stream",
      ...(new Headers(init?.headers).get("x-caltra-live-transports")?.includes("photo-command-v1")
        ? { "x-caltra-live-photo-commands": "1" } : {}),
      ...(this.advertised ? { "x-caltra-session-bootstrap": "1" } : {}) } });
    if (url.pathname === `${path}/bootstrap`) return this.bootstrap(url);
    if (url.pathname === `${path}/live`) return this.readLive();
    if (url.pathname === `${path}/attachments`) return Response.json(snapshot.attachments);
    if (url.pathname === `${path}/messages`) return init?.method === "POST" ? this.send() : this.history(url);
    if (url.pathname === path) return this.metadata();
    throw new Error(`Unexpected request to ${url.pathname}`);
  });
  private readonly client = new CaltraClient({ fetch: this.fetch, apiUrl: "https://api.example.test",
    authorizationCodeProvider: async () => "code" });

  constructor(private readonly advertised = true) {}

  runtime(toolHistory?: "count" | "summary") {
    return this.client.createSessionRuntime({ sessionId, toolHistory });
  }

  push(event: CaltraSessionEvent) {
    this.stream!.enqueue(this.encoder.encode(`event: ${event.event}\nid: ${event.id}\ndata: ${JSON.stringify(event.data)}\n\n`));
  }

  get paths() {
    return this.fetch.mock.calls.map(([url]) => new URL(String(url)).pathname);
  }
}

describe("session bootstrap", () => {
  it("negotiates and consumes owner commands while bootstrap is pending and skips turn-driven Live reads", async () => {
    const fixture = new SessionFixture();
    const pending = Promise.withResolvers<Response>();
    fixture.bootstrap.mockReturnValueOnce(pending.promise);
    const runtime = fixture.runtime();
    const owner = { connectionId, controlToken: "a".repeat(64) };
    runtime.live!.owner = owner;
    const request = vi.spyOn(runtime.live!, "requestPhoto").mockImplementation(() => {});
    const subscribe = vi.spyOn(runtime.live!, "setPhotoCommandStream");
    const capture = { id: crypto.randomUUID(), filename: "still.jpg", countdown_seconds: 0 as const,
      expires_at: new Date(Date.now() + 30_000).toISOString(), source_event_id: "event-1",
      shutter_expires_at: new Date(Date.now() + 5000).toISOString() };
    const data = { connection_id: connectionId, session_id: sessionId, photo_capture: capture };
    try {
      const ready = runtime.start();
      await vi.waitFor(() => expect(fixture.bootstrap).toHaveBeenCalledOnce());
      const headers = new Headers(fixture.fetch.mock.calls[1]?.[1]?.headers);
      expect(headers.get("x-caltra-live-transports")).toContain("photo-command-v1");
      expect(headers.get("x-caltra-live-transports")).toContain("photo-command-v2");
      expect(headers.get("x-caltra-live-connection-id")).toBe(connectionId);
      expect(headers.get("x-caltra-live-control-token")).toBe(owner.controlToken);
      expect(subscribe).toHaveBeenCalledWith(owner, true);
      fixture.push({ event: "session.live.photo.requested", id: `photo:${capture.id}`, data });
      await vi.waitFor(() => expect(request).toHaveBeenCalledWith(data));
      expect(fixture.readLive).not.toHaveBeenCalled();
      pending.resolve(Response.json(snapshot));
      await ready;
      await vi.waitFor(() => expect(fixture.readLive).toHaveBeenCalledOnce());
      fixture.push({ event: "session.updated", id: "turn", data: { session_id: sessionId } });
      await vi.waitFor(() => expect(fixture.metadata).toHaveBeenCalledOnce());
      expect(fixture.readLive).toHaveBeenCalledOnce();
      fixture.push({ event: "session.live.updated", id: "live:1",
        data: { session_id: sessionId, connection_id: connectionId, state_revision: 1 } });
      await vi.waitFor(() => expect(fixture.readLive).toHaveBeenCalledTimes(2));
    } finally {
      runtime.live!.owner = undefined;
      await runtime.stop();
    }
  });

  it("keeps queued input distinct from running through bootstrap and metadata refresh", async () => {
    const fixture = new SessionFixture();
    const user = { ...message, role: "user", text: "Queued input" };
    fixture.bootstrap.mockResolvedValueOnce(Response.json({ ...snapshot, session: { ...session, has_pending_input: true },
      messages: { data: [user], next_cursor: null } }));
    fixture.history.mockResolvedValueOnce(Response.json({ data: [user], next_cursor: null }));
    fixture.metadata.mockResolvedValueOnce(Response.json({ ...session, has_pending_input: true }))
      .mockResolvedValueOnce(Response.json({ ...session, has_pending_input: false }));
    const runtime = fixture.runtime();
    try {
      await runtime.start();
      expect(runtime.getSnapshot()).toMatchObject({ isRunning: false, session: { has_pending_input: true }, messages: [user] });
      await runtime.refreshMetadata();
      expect(runtime.getSnapshot()).toMatchObject({ isRunning: false, session: { has_pending_input: false } });
      const metadataHeaders = new Headers(fixture.fetch.mock.calls[fixture.paths.indexOf(path)]?.[1]?.headers);
      expect(metadataHeaders.get("accept")?.split(", ")).toEqual([
        "application/json", "application/vnd.caltra.pending-input+json",
      ]);
    } finally { await runtime.stop(); }
  });

  it("renders bootstrap and posts once with shared authentication before SSE headers, then catches up", async () => {
    const fixture = new SessionFixture();
    const headers = Promise.withResolvers<void>();
    const code = Promise.withResolvers<string>();
    const authorize = vi.fn(() => code.promise);
    const order: string[] = [];
    const user = { ...message, id: olderId, role: "user", text: "Send now" };
    fixture.bootstrap.mockResolvedValueOnce(Response.json({ ...snapshot, messages: { data: [], next_cursor: null } }));
    const tail = Promise.withResolvers<Response>();
    fixture.history.mockReturnValueOnce(tail.promise);
    fixture.metadata.mockResolvedValueOnce(Response.json({ ...session, is_running: true }))
      .mockImplementation(async () => Response.json({ ...session, is_running: false, has_pending_input: false }));
    const client = new CaltraClient({ apiUrl: "https://api.example.test", authorizationCodeProvider: authorize, fetch: async (url, init) => {
      if (new URL(String(url)).pathname === `${path}/events`) {
        order.push("opening");
        await headers.promise;
        order.push("stream");
      }
      if (init?.method === "POST" && new URL(String(url)).pathname === `${path}/messages`) {
        order.push("post");
        expect(new Headers(init.headers).get("authorization")).toBe("Bearer token");
      }
      return fixture.fetch(url, init);
    } });
    const runtime = client.createSessionRuntime({ sessionId });
    try {
      const ready = runtime.start();
      expect(runtime.getSnapshot().sendReady).toBe(true);
      const send = runtime.send(user.text);
      expect(authorize).toHaveBeenCalledOnce();
      expect(fixture.send).not.toHaveBeenCalled();
      code.resolve("code");
      await vi.waitFor(() => expect(fixture.send).toHaveBeenCalledOnce());
      await send;
      expect(order).toEqual(["opening", "post"]);
      await vi.waitFor(() => expect(runtime.getSnapshot()).toMatchObject({
        historyLoaded: true, connection: "connecting", messages: [{ id: olderId, text: user.text }],
      }));
      expect(fixture.bootstrap).toHaveBeenCalledOnce();
      expect(fixture.history).not.toHaveBeenCalled();
      headers.resolve();
      await vi.waitFor(() => expect(fixture.history).toHaveBeenCalledOnce());
      expect(runtime.getSnapshot()).toMatchObject({ historyLoaded: true, connection: "connecting" });
      tail.resolve(Response.json({ data: [user, message], next_cursor: null }));
      await ready;
      expect(fixture.metadata).toHaveBeenCalledTimes(2);
      expect(runtime.getSnapshot().session).toMatchObject({ is_running: false, has_pending_input: false });
      expect(order).toEqual(["opening", "post", "stream"]);
      expect(runtime.getSnapshot().messages).toEqual([user, message]);
      expect(fixture.send).toHaveBeenCalledOnce();
      expect(authorize).toHaveBeenCalledOnce();
    } finally { headers.resolve(); await runtime.stop(); }
  });

  it.each(["identity", "stop", "invalidation"])("drops a pending authenticated send after a %s change", async kind => {
    const fixture = new SessionFixture();
    let identity = "original";
    const credential = Promise.withResolvers<string>();
    const getToken = vi.fn(() => credential.promise);
    const client = new CaltraClient({ apiUrl: "https://api.example.test", fetch: fixture.fetch, auth: {
      ...(kind === "invalidation" ? {} : { getSessionKey: () => identity }),
      getSessionToken: getToken, exchange: async () => Response.json({
        client_token: "client", expires_at: new Date(Date.now() + 600_000).toISOString(),
        refresh_after: new Date(Date.now() + 540_000).toISOString(),
      }),
    } });
    const runtime = client.createSessionRuntime({ sessionId, retryDelay: async () => new Promise(() => {}) });
    try {
      const ready = runtime.start().catch(() => undefined);
      const sending = runtime.send("Private input");
      expect(getToken).toHaveBeenCalledTimes(kind === "invalidation" ? 3 : 1);
      if (kind === "invalidation") await client.invalidateToken();
      else if (kind === "stop") await runtime.stop();
      else identity = "replacement";
      credential.resolve("token");
      await expect(sending).rejects.toMatchObject({ name: "CaltraMessageNotSentError" });
      expect(fixture.send).not.toHaveBeenCalled();
      expect(runtime.getSnapshot().messages).toEqual([]);
      await runtime.stop();
      await ready;
    } finally { await runtime.stop(); }
  });

  it("repairs a completed row and queued state when headers win and bootstrap finishes last", async () => {
    const fixture = new SessionFixture();
    const pending = Promise.withResolvers<Response>();
    fixture.bootstrap.mockReturnValueOnce(pending.promise);
    const runtime = fixture.runtime();
    try {
      const ready = runtime.start();
      await vi.waitFor(() => expect(fixture.bootstrap).toHaveBeenCalledOnce());
      // The subscription cannot replay the completion even if the response
      // carrying a pre-subscription snapshot arrives after stream headers.
      expect(fixture.history).not.toHaveBeenCalled();
      pending.resolve(Response.json({ ...snapshot, session: { ...session, is_running: true, has_pending_input: true },
        messages: { data: [{ ...message, status: "streaming", text: "" }], next_cursor: null } }));
      fixture.metadata.mockResolvedValueOnce(Response.json({ ...session, is_running: false, has_pending_input: false }));
      await ready;
      expect(runtime.getSnapshot()).toMatchObject({ isRunning: false, session: { has_pending_input: false }, messages: [message] });
      fixture.push({ event: "message.delta", id: "duplicate", data: {
        session_id: sessionId, message_id: messageId, turn_id: turnId, delta: "Stale delta",
      } });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(runtime.getSnapshot().messages).toEqual([message]);
    } finally { await runtime.stop(); }
  });

  it.each(["stable", "overflow", "streaming", "compaction", "activity"])(
    "keeps pagination and checks a %s tail boundary", async mode => {
      const fixture = new SessionFixture();
      const rows = Array.from({ length: 10 }, (_, index) => ({ ...message, id: crypto.randomUUID(), text: String(index) }));
      const first = rows[0]!;
      const baseline = [...rows];
      if (mode === "streaming") baseline[0] = { ...first, status: "streaming", text: "" };
      if (mode === "compaction") baseline[0] = { ...first, compaction_status: "in_progress" };
      if (mode === "activity") baseline[0] = { ...first, turn_activity: {
        id: turnId, started_at: now, completed_at: null, commentary: "Working",
      } };
      const added = Array.from({ length: mode === "overflow" ? 5 : 2 },
        (_, index) => ({ ...message, id: crypto.randomUUID(), text: `Gap ${index}` }));
      const current = [...rows, ...added];
      fixture.bootstrap.mockResolvedValueOnce(Response.json({ ...snapshot, messages: { data: baseline, next_cursor: "older" } }));
      fixture.history.mockResolvedValueOnce(Response.json({ data: current.slice(-4), next_cursor: "tail-boundary" }));
      if (mode !== "stable") fixture.history.mockResolvedValueOnce(Response.json({ data: current, next_cursor: "older" }));
      const runtime = fixture.runtime("count");
      try {
        await runtime.start();
        expect(runtime.getSnapshot().messages).toEqual(current);
        expect(fixture.history.mock.calls.map(([url]) => url.searchParams.get("limit")))
          .toEqual(mode === "stable" ? ["4"] : ["4", "20"]);
        await runtime.loadOlder();
        expect(fixture.history.mock.calls.at(-1)?.[0].searchParams.get("cursor")).toBe("older");
        expect(runtime.getSnapshot().messages.map(row => row.id)).toEqual([olderId, ...current.map(row => row.id)]);
      } finally { await runtime.stop(); }
    });

  it("clears already displayed history on SSE denial without a synchronous identity key", async () => {
    const fixture = new SessionFixture();
    const stream = Promise.withResolvers<Response>();
    fixture.fetch.mockImplementationOnce(async () => stream.promise);
    const client = new CaltraClient({ apiUrl: "https://api.example.test", auth: {
      getSessionToken: async () => "user",
      exchange: async () => Response.json({
        client_token: "client", expires_at: new Date(Date.now() + 600_000).toISOString(),
        refresh_after: new Date(Date.now() + 540_000).toISOString(),
      }),
    }, fetch: fixture.fetch });
    const runtime = client.createSessionRuntime({ sessionId });
    try {
      const ready = runtime.start();
      await vi.waitFor(() => expect(runtime.getSnapshot().historyLoaded).toBe(true));
      stream.resolve(Response.json({ code: "not_authorized", detail: "Session unavailable", status: 403,
        retryable: false, title: "Session unavailable", type: "about:blank", request_id: "request" }, { status: 403 }));
      await expect(ready).rejects.toMatchObject({ status: 403 });
      expect(runtime.getSnapshot()).toMatchObject({
        historyLoaded: false, messages: [], session: null, connection: "failed", sendReady: false,
      });
    } finally { await runtime.stop(); }
  });

  it("aborts both reconciliation reads on stop and discards late results", async () => {
    const fixture = new SessionFixture();
    const tail = Promise.withResolvers<Response>();
    const metadata = Promise.withResolvers<Response>();
    fixture.history.mockReturnValueOnce(tail.promise);
    fixture.metadata.mockReturnValueOnce(metadata.promise);
    const runtime = fixture.runtime();
    const ready = expect(runtime.start()).rejects.toThrow("stopped");
    await vi.waitFor(() => expect(fixture.history).toHaveBeenCalledOnce());
    await runtime.stop();
    await ready;
    for (const route of [path, `${path}/messages`]) {
      expect(fixture.fetch.mock.calls[fixture.paths.indexOf(route)]?.[1]?.signal?.aborted).toBe(true);
    }
    tail.resolve(Response.json({ data: [], next_cursor: null }));
    metadata.resolve(Response.json({ ...session, title: "Abandoned" }));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(runtime.getSnapshot()).toMatchObject({ messages: [message], session });
  });

  it("accepts input on the open stream and preserves it and the new run through a stale bootstrap", async () => {
    const fixture = new SessionFixture();
    const bootstrap = Promise.withResolvers<Response>();
    fixture.bootstrap.mockReturnValueOnce(bootstrap.promise);
    fixture.send.mockResolvedValueOnce(Response.json({ message_id: olderId, turn_id: turnId }));
    fixture.metadata.mockResolvedValueOnce(Response.json({ ...session, is_running: true }));
    const runtime = fixture.runtime();
    try {
      const ready = runtime.start();
      expect(runtime.getSnapshot().sendReady).toBe(true);
      await vi.waitFor(() => expect(fixture.bootstrap).toHaveBeenCalledOnce());
      expect(runtime.getSnapshot()).toMatchObject({ connection: "connecting", sendReady: true, historyLoaded: false });
      await runtime.send("Early question");
      expect(fixture.send).toHaveBeenCalledOnce();
      expect(runtime.getSnapshot()).toMatchObject({ isRunning: true, messages: [{ id: olderId, text: "Early question" }] });
      const replyId = "50000000-0000-4000-8000-000000000003";
      fixture.push({ event: "message.delta", id: "early", data: {
        session_id: sessionId, message_id: replyId, turn_id: turnId, delta: "Early answer",
      } });
      await vi.waitFor(() => expect(runtime.getSnapshot().messages.at(-1)?.text).toBe("Early answer"));
      bootstrap.resolve(Response.json(snapshot));
      await ready;
      expect(runtime.getSnapshot()).toMatchObject({ connection: "connected", historyLoaded: true, isRunning: true,
        messages: [message, { id: olderId, text: "Early question" }, { id: replyId, text: "Early answer" }] });
      expect(fixture.send).toHaveBeenCalledOnce();
    } finally { await runtime.stop(); }
    expect(runtime.getSnapshot().sendReady).toBe(false);
  });

  it("reconciles an early send when a failed metadata refresh supersedes a pending legacy startup read", async () => {
    const fixture = new SessionFixture(false);
    fixture.bootstrap.mockImplementation(async url => Response.json({ statusCode: 404, error: "Not Found",
      message: `Route GET:${url.pathname}${url.search} not found` }, { status: 404 }));
    const metadata = Promise.withResolvers<Response>();
    fixture.metadata.mockReturnValueOnce(metadata.promise).mockRejectedValueOnce(new Error("Transient metadata failure"))
      .mockResolvedValueOnce(Response.json({ ...session, has_pending_input: true }));
    const runtime = fixture.runtime();
    try {
      const ready = runtime.start();
      await vi.waitFor(() => expect(fixture.metadata).toHaveBeenCalledOnce());
      await runtime.send("Submit before session metadata");
      expect(fixture.send).toHaveBeenCalledOnce();
      metadata.resolve(Response.json(session));
      await ready;
      expect(runtime.getSnapshot()).toMatchObject({ connection: "connected", session: { has_pending_input: true } });
      expect(fixture.metadata).toHaveBeenCalledTimes(3);
      expect(fixture.send).toHaveBeenCalledOnce();
    } finally { await runtime.stop(); }
  });

  it("deduplicates confirmed history that raced an early acknowledgement", async () => {
    const fixture = new SessionFixture();
    const bootstrap = Promise.withResolvers<Response>();
    const post = Promise.withResolvers<Response>();
    fixture.bootstrap.mockReturnValueOnce(bootstrap.promise);
    fixture.send.mockReturnValueOnce(post.promise);
    const user = { ...message, id: olderId, role: "user", text: "Confirm once" };
    const runtime = fixture.runtime();
    try {
      const ready = runtime.start();
      await vi.waitFor(() => expect(fixture.bootstrap).toHaveBeenCalledOnce());
      const accepted = runtime.send(user.text);
      await vi.waitFor(() => expect(fixture.send).toHaveBeenCalledOnce());
      bootstrap.resolve(Response.json({ ...snapshot, messages: { data: [user, message], next_cursor: null } }));
      await ready;
      post.resolve(Response.json({ message_id: olderId, turn_id: turnId }));
      await accepted;
      expect(runtime.getSnapshot().messages).toEqual([user, message]);
      expect(fixture.send).toHaveBeenCalledOnce();
    } finally { await runtime.stop(); }
  });

  it("recovers a completed turn from a silent stream without resending the accepted message", async () => {
    vi.useFakeTimers();
    const fixture = new SessionFixture();
    const runtime = fixture.runtime();
    const user = { ...message, id: olderId, role: "user", text: "Check the quote" };
    fixture.bootstrap.mockResolvedValueOnce(Response.json({ ...snapshot, messages: { data: [], next_cursor: null } }))
      .mockResolvedValueOnce(Response.json({ ...snapshot, messages: { data: [user, message], next_cursor: null } }));
    fixture.send.mockResolvedValueOnce(Response.json({ message_id: olderId, turn_id: turnId }));
    fixture.history.mockResolvedValueOnce(Response.json({ data: [], next_cursor: null }));
    fixture.metadata.mockResolvedValueOnce(Response.json(session))
      .mockResolvedValueOnce(Response.json({ ...session, is_running: true }));
    try {
      await runtime.start();
      await runtime.send(user.text);
      expect(runtime.getSnapshot().isRunning).toBe(true);
      await vi.advanceTimersByTimeAsync(44_999);
      expect(fixture.bootstrap).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(runtime.getSnapshot().connection).toBe("recovering");
      await vi.advanceTimersByTimeAsync(250);
      expect(fixture.paths.filter(url => url === `${path}/events`)).toHaveLength(2);
      expect(fixture.bootstrap).toHaveBeenCalledTimes(2);
      expect(runtime.getSnapshot()).toMatchObject({
        connection: "connected", error: null, isRunning: false, messages: [user, message],
      });
      expect(fixture.send).toHaveBeenCalledOnce();
    } finally {
      await runtime.stop();
      vi.useRealTimers();
    }
  });

  it("retries when the stream times out during a stalled bootstrap", async () => {
    vi.useFakeTimers();
    const fixture = new SessionFixture();
    const runtime = fixture.runtime();
    fixture.bootstrap.mockReturnValueOnce(new Promise<Response>(() => {}));
    try {
      const ready = runtime.start();
      await vi.advanceTimersByTimeAsync(45_250);
      expect(fixture.bootstrap).toHaveBeenCalledTimes(2);
      await ready;
      expect(runtime.getSnapshot()).toMatchObject({ connection: "connected", messages: [message] });
    } finally {
      await runtime.stop();
      vi.useRealTimers();
    }
  });

  it.each([undefined, "count"] as const)("loads one snapshot and a bounded tail with tool history preference %s", async toolHistory => {
    const fixture = new SessionFixture();
    const runtime = fixture.runtime(toolHistory);
    try {
      await runtime.start();
      expect(fixture.paths.slice(1)).toEqual([`${path}/events`, `${path}/bootstrap`, `${path}/messages`, path]);
      expect(fixture.history.mock.calls[0]?.[0].searchParams.get("limit")).toBe("4");
      expect(fixture.history.mock.calls[0]?.[0].searchParams.get("include_tools")).toBe(toolHistory ?? "summary");
      const [input, init] = fixture.fetch.mock.calls[2]!;
      expect(new URL(String(input)).search).toBe(`?include_tools=${toolHistory ?? "summary"}`);
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBe("Bearer token");
      expect(headers.get("accept")).toContain("application/vnd.caltra.message-parts+json");
      expect(headers.get("accept")).toContain("application/vnd.caltra.vault-password-requests+json");
      expect(headers.get("accept")).toContain("application/vnd.caltra.compaction-status+json");
      expect(headers.get("accept")).toContain("application/vnd.caltra.turn-activity+json");
      expect(headers.get("accept")).toContain("application/vnd.caltra.turn-activity-details+json");
      expect(headers.get("accept")).toContain("application/vnd.caltra.pending-input+json");
      expect(headers.get("x-caltra-live-transports")).toBe("webrtc, relay, webrtc-dcid-4");
      const eventHeaders = new Headers(fixture.fetch.mock.calls[1]?.[1]?.headers);
      expect(eventHeaders.has("x-caltra-live-transports")).toBe(false);
      expect(eventHeaders.get("accept")).toContain("text/event-stream");
      expect(eventHeaders.get("accept")).toContain("application/vnd.caltra.turn-activity+json");
      expect(runtime.getSnapshot()).toMatchObject({ connection: "connected", historyLoaded: true, session,
        messages: [message], attachmentsEnabled: true, hasOlderMessages: true, isRunning: false });
      expect(runtime.live?.getSnapshot()).toMatchObject({ enabled: true, transport: "relay", video: "off", model: live.model });

      await runtime.loadOlder();
      expect(fixture.history.mock.calls[1]?.[0].searchParams.get("cursor")).toBe("older");
      expect(new Headers(fixture.fetch.mock.calls[fixture.paths.indexOf(`${path}/messages`)]?.[1]?.headers).get("accept"))
        .toContain("application/vnd.caltra.turn-activity-details+json");
      expect(runtime.getSnapshot().messages.map(item => item.id)).toEqual([olderId, messageId]);
    } finally { await runtime.stop(); }
  });

  it("keeps live commentary separate, even ahead of its start event, and restores settled activity from history", async () => {
    const fixture = new SessionFixture();
    fixture.bootstrap.mockResolvedValue(Response.json({ ...snapshot, messages: { data: [], next_cursor: null } }));
    let historyMessage: CaltraSessionMessage = {
      ...message, status: "streaming", text: "",
      turn_activity: { id: turnId, started_at: now, completed_at: null, commentary: "" },
    };
    fixture.history.mockImplementation(async () => Response.json({ data: [historyMessage], next_cursor: null }));
    const runtime = fixture.runtime();
    try {
      await runtime.start();
      const data = { session_id: sessionId, message_id: messageId, turn_id: turnId };
      fixture.push({ event: "reasoning.updated", data: { ...data, status: "streaming" }, id: "reasoning" });
      const first: CaltraSessionEvent = { event: "message.delta", data: { ...data, phase: "commentary", delta: "Checking " }, id: "progress-1" };
      fixture.push(first);
      fixture.push({ event: "message.started", data: { ...data, turn_activity: true }, id: "started" });
      fixture.push(first);
      fixture.push({ event: "message.delta", data: { ...data, phase: "commentary", delta: "sources." }, id: "progress-2" });
      fixture.push({ event: "message.delta", data: { ...data, delta: "Visible answer." }, id: "answer" });
      await vi.waitFor(() => expect(runtime.getSnapshot().messages).toEqual([
        expect.objectContaining({ text: "Visible answer.", turn_activity: {
          id: turnId, started_at: now, completed_at: null, commentary: "Checking sources.",
        } }),
      ]));

      historyMessage = { ...historyMessage, status: "completed", text: "Canonical answer.", turn_activity: {
        id: turnId, started_at: now, completed_at: "2026-10-21T00:01:00Z", commentary: "Canonical progress.",
        details: { reasoning: [{ position: 0, text: "Compared the sources." }], tools: [
          { id: "lookup", name: "demo.lookup", status: "completed" },
        ] },
      } };
      fixture.push({ event: "message.completed", data, id: "completed" });
      await vi.waitFor(() => expect(runtime.getSnapshot().messages).toEqual([historyMessage]));
      // Replayed deltas from a previously streamed row cannot change server history.
      fixture.push({ event: "message.delta", data: { ...data, phase: "commentary", delta: " Stale." }, id: "stale" });
      fixture.push({ event: "message.delta", data: { ...data, delta: " Stale." }, id: "stale-answer" });
      await runtime.refresh();
      expect(runtime.getSnapshot().messages).toEqual([historyMessage]);
    } finally { await runtime.stop(); }
  });

  it.each(["absent", "unmatched"])("keeps legacy startup usable while Live is pending when bootstrap is %s", async mode => {
    const fixture = new SessionFixture(mode !== "absent");
    fixture.bootstrap.mockImplementation(async url => Response.json({ statusCode: 404, error: "Not Found",
      message: `Route GET:${url.pathname}${url.search} not found` }, { status: 404 }));
    fixture.readLive.mockImplementation(() => new Promise(() => {}));
    const metadata = Promise.withResolvers<Response>();
    fixture.metadata.mockReturnValue(metadata.promise);
    const runtime = fixture.runtime();
    try {
      const ready = runtime.start();
      await vi.waitFor(() => expect(fixture.paths).toContain(`${path}/attachments`));
      metadata.resolve(Response.json(session));
      await ready;
      expect(fixture.bootstrap).toHaveBeenCalledTimes(1);
      expect(fixture.history).toHaveBeenCalledOnce();
      expect(fixture.metadata).toHaveBeenCalledOnce();
      expect(fixture.readLive).toHaveBeenCalledOnce();
      expect(runtime.getSnapshot()).toMatchObject({ historyLoaded: true, attachmentsEnabled: true });
      await runtime.send("Send while Live is pending");
      expect(fixture.send).toHaveBeenCalledOnce();
    } finally { await runtime.stop(); }
  });

  it.each([[403, "not_authorized"], [404, "resource_not_found"]] as const)(
    "surfaces HTTP %i with code %s without falling back", async (status, code) => {
      const fixture = new SessionFixture();
      fixture.bootstrap.mockResolvedValue(Response.json({ code, detail: "Session unavailable", status,
        retryable: false, title: "Session unavailable", type: "about:blank", request_id: "request" }, { status }));
      const runtime = fixture.runtime();
      try {
        await expect(runtime.start()).rejects.toMatchObject({ status, code });
        expect(fixture.paths.slice(1)).toEqual([`${path}/events`, `${path}/bootstrap`]);
        expect(runtime.getSnapshot()).toMatchObject({ connection: "failed", historyLoaded: false });
      } finally { await runtime.stop(); }
    });

  it.each([null, { enabled: "unexpected" }])("retries unavailable Live state %j without delaying chat", async unavailable => {
    const fixture = new SessionFixture();
    const pending = Promise.withResolvers<Response>();
    fixture.bootstrap.mockResolvedValue(Response.json({ ...snapshot, live: unavailable }));
    fixture.readLive.mockReturnValue(pending.promise);
    const runtime = fixture.runtime();
    try {
      await runtime.start();
      expect(runtime.getSnapshot()).toMatchObject({ connection: "connected", historyLoaded: true, messages: [message] });
      await vi.waitFor(() => expect(fixture.readLive).toHaveBeenCalledOnce());
      await runtime.send("Chat during recovery");
      expect(fixture.send).toHaveBeenCalledOnce();
      pending.resolve(Response.json(live));
      await vi.waitFor(() => expect(runtime.live?.getSnapshot().enabled).toBe(true));
    } finally { await runtime.stop(); }
  });

  it("preserves deltas and reconciles a newer run-state invalidation while bootstrap is pending", async () => {
    const fixture = new SessionFixture();
    const bootstrap = Promise.withResolvers<Response>();
    const metadata = Promise.withResolvers<Response>();
    const streaming = { ...message, status: "streaming", text: "" };
    fixture.bootstrap.mockReturnValue(bootstrap.promise);
    fixture.metadata.mockReturnValue(metadata.promise);
    fixture.history.mockImplementation(async () => Response.json({ data: [streaming], next_cursor: null }));
    const runtime = fixture.runtime();
    try {
      const ready = runtime.start();
      await vi.waitFor(() => expect(fixture.bootstrap).toHaveBeenCalledOnce());
      fixture.push({ event: "message.delta", id: "delta", data: { session_id: sessionId, message_id: messageId, turn_id: turnId, delta: "Streamed text" } });
      fixture.push({ event: "session.updated", id: "turn-started", data: { session_id: sessionId } });
      await vi.waitFor(() => expect(fixture.metadata).toHaveBeenCalledOnce());
      bootstrap.resolve(Response.json({ ...snapshot, messages: { data: [streaming], next_cursor: null } }));
      await vi.waitFor(() => expect(runtime.getSnapshot().historyLoaded).toBe(true));
      expect(runtime.getSnapshot()).toMatchObject({ connection: "connecting", isRunning: true, messages: [{ text: "Streamed text" }] });
      metadata.resolve(Response.json({ ...session, title: "Fresh title", is_running: true }));
      await ready;
      expect(runtime.getSnapshot()).toMatchObject({ connection: "connected", isRunning: true, session: { title: "Fresh title" }, messages: [{ text: "Streamed text" }] });
    } finally { await runtime.stop(); }
  });

  it("becomes ready after the first fresh metadata even while more updates are queued", async () => {
    const fixture = new SessionFixture();
    const bootstrap = Promise.withResolvers<Response>();
    const first = Promise.withResolvers<Response>();
    const next = Promise.withResolvers<Response>();
    fixture.bootstrap.mockReturnValue(bootstrap.promise);
    fixture.metadata.mockReturnValueOnce(first.promise).mockReturnValue(next.promise);
    const runtime = fixture.runtime();
    try {
      const ready = runtime.start();
      await vi.waitFor(() => expect(fixture.bootstrap).toHaveBeenCalledOnce());
      fixture.push({ event: "session.updated", id: "one", data: { session_id: sessionId } });
      await vi.waitFor(() => expect(fixture.metadata).toHaveBeenCalledOnce());
      fixture.push({ event: "session.updated", id: "two", data: { session_id: sessionId } });
      bootstrap.resolve(Response.json(snapshot));
      await vi.waitFor(() => expect(runtime.getSnapshot().historyLoaded).toBe(true));
      first.resolve(Response.json({ ...session, is_running: true }));
      await vi.waitFor(() => expect(fixture.metadata).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => expect(runtime.getSnapshot()).toMatchObject({ connection: "connected", isRunning: true }));
      await ready;
      next.resolve(Response.json(session));
      await vi.waitFor(() => expect(runtime.getSnapshot().isRunning).toBe(false));
    } finally { await runtime.stop(); }
  });

  it("uses newer Live reads over both delayed bootstrap state and older Live reads", async () => {
    const fixture = new SessionFixture();
    const bootstrap = Promise.withResolvers<Response>();
    const delayedLive = Promise.withResolvers<Response>();
    fixture.bootstrap.mockReturnValue(bootstrap.promise);
    fixture.readLive.mockReturnValueOnce(delayedLive.promise).mockImplementation(async () => Response.json({ ...live, enabled: false }));
    const runtime = fixture.runtime();
    try {
      const ready = runtime.start();
      await vi.waitFor(() => expect(fixture.bootstrap).toHaveBeenCalledOnce());
      for (const revision of [1, 2]) fixture.push({ event: "session.live.updated", id: `live:${revision}`,
        data: { session_id: sessionId, connection_id: connectionId, state_revision: revision } });
      await vi.waitFor(() => expect(runtime.live?.getSnapshot()).toMatchObject({ transport: "relay", enabled: false }));
      bootstrap.resolve(Response.json(snapshot));
      delayedLive.resolve(Response.json(live));
      await ready;
      expect(fixture.readLive).toHaveBeenCalledTimes(2);
      expect(runtime.live?.getSnapshot()).toMatchObject({ enabled: false });
    } finally { await runtime.stop(); }
  });

  it("discards responses from before a stop and reconnect", async () => {
    const fixture = new SessionFixture();
    const previous = Promise.withResolvers<Response>();
    fixture.metadata.mockResolvedValueOnce(Response.json({ ...session, title: "Reconnected" }));
    fixture.bootstrap.mockReturnValueOnce(previous.promise).mockImplementation(async () => Response.json({ ...snapshot,
      session: { ...session, title: "Reconnected" }, live: { ...live, enabled: false } }));
    const runtime = fixture.runtime();
    try {
      const stopped = expect(runtime.start()).rejects.toThrow("stopped");
      await vi.waitFor(() => expect(fixture.bootstrap).toHaveBeenCalledOnce());
      await runtime.reconnect();
      await stopped;
      previous.resolve(Response.json(snapshot));
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(runtime.getSnapshot().session?.title).toBe("Reconnected");
      expect(runtime.live?.getSnapshot().enabled).toBe(false);
      expect(fixture.paths.slice(1)).toEqual([`${path}/events`, `${path}/bootstrap`, `${path}/events`, `${path}/bootstrap`, `${path}/messages`, path]);
    } finally { await runtime.stop(); }
  });
});
