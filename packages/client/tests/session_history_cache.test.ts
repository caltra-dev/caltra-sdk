import { describe, expect, it, vi } from "vitest";
import { CaltraApiError } from "../src/error.js";
import { SessionHistoryCache } from "../src/session_history_cache.js";
import { CaltraSessionRuntime, type CaltraSessionRuntimeOptions, type CaltraSessionTransport } from "../src/session_runtime.js";
import type { CaltraPage, CaltraSession, CaltraSessionEvent, CaltraSessionMessage } from "../src/types.js";

const session: CaltraSession = {
  id: "chat", agent: { id: "agent", name: "Agent" }, agentIdentity: null, auto_name: false,
  title: "Chat", title_source: "manual", title_updated_at: null, external_id: null,
  created_at: "2026-12-19T13:00:00Z", updated_at: "2026-12-19T13:00:00Z", status: "active", is_running: false,
};

/** Supplies bootstrap, older pages and a controllable event stream for remounts on the same client. */
class HistoryFixture {
  readonly history = vi.fn(async (_id: string, _input?: { cursor?: string }): Promise<CaltraPage<CaltraSessionMessage>> =>
    ({ data: [], next_cursor: null }));
  private current: CaltraPage<CaltraSessionMessage> = { data: [], next_cursor: null };
  private nextEvent?: (event: CaltraSessionEvent | undefined) => void;
  readonly bootstrap = vi.fn(async () => this.response([], null));
  readonly metadata = vi.fn(async () => session);
  readonly send = vi.fn(async (): Promise<{ message_id: string }> => ({ message_id: "accepted" }));
  readonly invalidateToken = vi.fn(async () => this.cache.clear());
  readonly transport = {
    getSessionBootstrap: async () => {
      const result = await this.bootstrap();
      this.current = result.messages;
      return result;
    },
    getSessionById: this.metadata,
    listSessionMessages: async (id: string, input?: { limit?: number; cursor?: string }) =>
      input?.limit === 4 ? this.current : this.history(id, input),
    listSessionToolSummaries: async () => ({ data: [] }),
    sendMessage: this.send,
    cancelSession: async () => ({ turn_id: null }),
    invalidateToken: this.invalidateToken,
    openSessionEvents: async () => {
      const fixture = this;
      let next = Promise.withResolvers<CaltraSessionEvent | undefined>();
      this.nextEvent = next.resolve;
      return {
        supportsBootstrap: true,
        close: async () => next.resolve(undefined),
        async *[Symbol.asyncIterator]() {
          for (;;) {
            const event = await next.promise;
            if (!event) return;
            next = Promise.withResolvers<CaltraSessionEvent | undefined>();
            fixture.nextEvent = next.resolve;
            yield event;
          }
        },
      };
    },
  } satisfies CaltraSessionTransport;
  readonly cache = new SessionHistoryCache(this.transport);

  runtime(options?: CaltraSessionRuntimeOptions) {
    return new CaltraSessionRuntime(this.transport, session.id, options);
  }

  response(ids: readonly string[], cursor: string | null, revision = session) {
    return { session: { ...revision, is_running: revision.is_running ?? false },
      messages: { data: ids.map(id => this.message(id)), next_cursor: cursor },
      attachments: { enabled: true }, live: null };
  }

  message(id: string): CaltraSessionMessage {
    return { id, role: "assistant", text: id, status: "completed", created_at: session.created_at };
  }

  async delta(id: string, text: string) {
    const receive = this.nextEvent;
    receive?.({ event: "message.delta", id: `${id}-delta`,
      data: { message_id: id, session_id: session.id, turn_id: "turn", delta: text } });
    await vi.waitFor(() => expect(this.nextEvent).not.toBe(receive));
  }

  denial(status: number) {
    return new CaltraApiError({ status, code: "access_denied", detail: "Session unavailable", retryable: false,
      title: "Session unavailable", type: "about:blank", request_id: "request" });
  }

  async seed(ids: readonly string[] = ["original"], cursor: string | null = null) {
    this.bootstrap.mockResolvedValueOnce(this.response(ids, cursor));
    const runtime = this.runtime();
    try { await runtime.start(); }
    finally { await runtime.stop(); }
  }
}

describe("restoring session history", () => {
  it("keeps rejected input out of later visits and never renews stale rows on a failed refresh", async () => {
    vi.useFakeTimers();
    const fixture = new HistoryFixture();
    fixture.bootstrap.mockResolvedValueOnce(fixture.response(["confirmed"], null));
    const runtime = fixture.runtime();
    try {
      await runtime.start();
      vi.advanceTimersByTime(299_999);
      fixture.send.mockRejectedValueOnce(fixture.denial(422));
      await expect(runtime.send("unsaved")).rejects.toMatchObject({ status: 422 });
      fixture.history.mockRejectedValueOnce(new Error("offline"));
      await expect(runtime.refresh()).rejects.toThrow("offline");
      expect(fixture.runtime().getSnapshot().messages.map(row => row.text)).toEqual(["confirmed"]);
      vi.advanceTimersByTime(1);
      expect(fixture.runtime().restoredHistory).toBe(false);
    } finally { await runtime.stop(); vi.useRealTimers(); }
  });

  it("ignores an abandoned bootstrap after a newer visit has replaced the same transcript", async () => {
    const fixture = new HistoryFixture();
    await fixture.seed();
    const pending = Promise.withResolvers<ReturnType<HistoryFixture["response"]>>();
    fixture.bootstrap.mockReturnValueOnce(pending.promise);
    const abandoned = fixture.runtime();
    const stopped = expect(abandoned.start()).rejects.toThrow("stopped");
    await vi.waitFor(() => expect(fixture.bootstrap).toHaveBeenCalledTimes(2));
    await abandoned.stop();
    await stopped;
    const next = fixture.runtime();
    fixture.bootstrap.mockResolvedValueOnce(fixture.response(["new visit"], null));
    try {
      await next.start();
      pending.resolve(fixture.response(["late"], null));
      await pending.promise;
      await next.stop();
      expect(fixture.runtime().getSnapshot().messages.map(row => row.text)).toEqual(["new visit"]);
    } finally { await next.stop(); }
  });

  it("purges mounted and inactive views on logout even if old requests return later", async () => {
    const fixture = new HistoryFixture();
    await fixture.seed();
    const inactive = fixture.runtime();
    fixture.bootstrap.mockResolvedValueOnce(fixture.response(["confirmed"], null));
    const active = fixture.runtime();
    await active.start();
    try {
      const late = Promise.withResolvers<CaltraPage<CaltraSessionMessage>>();
      fixture.history.mockReturnValueOnce(late.promise);
      const refresh = active.refresh();
      await fixture.invalidateToken();
      late.resolve({ data: [fixture.message("private")], next_cursor: null });
      await refresh;
      expect(active.getSnapshot()).toMatchObject({ messages: [], connection: "failed" });
      expect(inactive.getSnapshot()).toMatchObject({ messages: [], historyLoaded: false });
      expect(fixture.runtime().restoredHistory).toBe(false);
    } finally { await active.stop(); }
  });

  it.each([401, 403, 404])("honors HTTP %i during a stream retry delay", async status => {
    const fixture = new HistoryFixture();
    const backoff = Promise.withResolvers<void>();
    const retryDelay = vi.fn(() => backoff.promise);
    fixture.bootstrap.mockRejectedValueOnce(new Error("Stream offline"));
    fixture.send.mockRejectedValueOnce(fixture.denial(status));
    const runtime = fixture.runtime({ retryDelay });
    try {
      const ready = runtime.start();
      await vi.waitFor(() => expect(retryDelay).toHaveBeenCalledOnce());
      expect(runtime.getSnapshot()).toMatchObject({ connection: "recovering", sendReady: true });
      await expect(runtime.send("First attempt")).rejects.toMatchObject({ status });
      expect(runtime.getSnapshot()).toMatchObject({ sendReady: false, messages: [] });
      backoff.resolve();
      if (status === 401) {
        await ready;
        expect(fixture.invalidateToken).toHaveBeenCalledOnce();
        expect(runtime.getSnapshot().sendReady).toBe(true);
      } else {
        await expect(ready).rejects.toMatchObject({ status });
        expect(runtime.getSnapshot()).toMatchObject({ connection: "failed", sendReady: false, messages: [] });
        expect(fixture.bootstrap).toHaveBeenCalledOnce();
        await runtime.reconnect();
        expect(runtime.getSnapshot().sendReady).toBe(true);
      }
      expect(fixture.send).toHaveBeenCalledOnce();
    } finally { backoff.resolve(); await runtime.stop(); }
  });

  it("lets a restored draft reach the write authorization before history, purging denied sessions", async () => {
    const fixture = new HistoryFixture();
    await fixture.seed();
    const bootstrap = Promise.withResolvers<ReturnType<HistoryFixture["response"]>>();
    fixture.bootstrap.mockReturnValueOnce(bootstrap.promise);
    fixture.metadata.mockClear();
    fixture.send.mockRejectedValueOnce(fixture.denial(403));
    const runtime = fixture.runtime();
    try {
      const ready = runtime.start();
      await expect(runtime.send("Check permissions")).rejects.toMatchObject({ status: 403 });
      await expect(ready).rejects.toMatchObject({ status: 403 });
      expect(fixture.metadata).not.toHaveBeenCalled();
      expect(fixture.send).toHaveBeenCalledOnce();
      expect(runtime.getSnapshot()).toMatchObject({ connection: "failed", sendReady: false, messages: [] });
      expect(fixture.runtime().restoredHistory).toBe(false);
    } finally { bootstrap.resolve(fixture.response(["stale"], null)); await runtime.stop(); }
  });

  it("restores a paginated transcript immediately, removes deleted rows, and keeps newer stream deltas", async () => {
    const fixture = new HistoryFixture();
    fixture.bootstrap.mockResolvedValueOnce(fixture.response(["first", "deleted", "latest"], "before-first", { ...session, is_running: true }));
    fixture.history.mockResolvedValueOnce({ data: [fixture.message("older")], next_cursor: "older-cursor" });
    const original = fixture.runtime();
    await original.start();
    await original.loadOlder();
    await original.stop();

    const bootstrap = Promise.withResolvers<ReturnType<HistoryFixture["response"]>>();
    fixture.bootstrap.mockReturnValueOnce(bootstrap.promise);
    const runtime = fixture.runtime();
    expect(runtime.restoredHistory).toBe(true);
    expect(runtime.getSnapshot()).toMatchObject({ connection: "connecting", historyLoaded: true, isRunning: false,
      session: { title: "Chat" }, hasOlderMessages: true });
    expect(runtime.getSnapshot().attachmentsEnabled).toBeUndefined();
    expect(runtime.getSnapshot().session?.is_running).toBeUndefined();
    expect(runtime.getSnapshot().messages.map(message => message.id)).toEqual(["older", "first", "deleted", "latest"]);
    try {
      const ready = runtime.start();
      await vi.waitFor(() => expect(fixture.bootstrap).toHaveBeenCalledTimes(2));
      expect(runtime.getSnapshot().sendReady).toBe(true);
      await runtime.loadOlder();
      expect(fixture.history).toHaveBeenCalledOnce();
      await fixture.delta("first", "duplicate");
      expect(runtime.getSnapshot().messages[1]?.text).toBe("first");
      await fixture.delta("live", "partial");
      await vi.waitFor(() => expect(runtime.getSnapshot().messages.at(-1)?.text).toBe("partial"));
      bootstrap.resolve(fixture.response(["first", "latest", "new"], "stale-boundary"));
      await ready;
      expect(runtime.getSnapshot().messages.map(message => message.id)).toEqual(["older", "first", "latest", "new", "live"]);
      const reopened = fixture.runtime();
      expect(reopened.getSnapshot().messages.map(message => message.id)).toEqual(["older", "first", "latest", "new"]);
      await runtime.loadOlder();
      expect(fixture.history).toHaveBeenLastCalledWith(session.id, { limit: 20, cursor: "older-cursor" });
    } finally { await runtime.stop(); }
  });

  it("discards an earlier page that finishes after a complete newest page reset pagination", async () => {
    const fixture = new HistoryFixture();
    fixture.bootstrap.mockResolvedValueOnce(fixture.response(["active"], "older-cursor"));
    const runtime = fixture.runtime();
    try {
      await runtime.start();
      const pending = Promise.withResolvers<CaltraPage<CaltraSessionMessage>>();
      fixture.history.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ data: [], next_cursor: null });
      const older = runtime.loadOlder();
      await runtime.refresh();
      pending.resolve({ data: [fixture.message("deleted")], next_cursor: "superseded-cursor" });
      await older;
      expect(runtime.getSnapshot()).toMatchObject({ messages: [], hasOlderMessages: false, loadingOlder: false });
      expect(fixture.runtime().getSnapshot()).toMatchObject({ historyLoaded: true, messages: [], hasOlderMessages: false });
    } finally { await runtime.stop(); }
  });

  it.each(["revoked", "expired"] as const)("treats a %s session as inaccessible even with a successful HTTP response", async status => {
    const fixture = new HistoryFixture();
    await fixture.seed();
    fixture.bootstrap.mockResolvedValueOnce(fixture.response(["original"], null, { ...session, status }));
    const runtime = fixture.runtime();
    try {
      await expect(runtime.start()).rejects.toMatchObject({ status: 404 });
      expect(runtime.getSnapshot()).toMatchObject({ connection: "failed", historyLoaded: false, messages: [], session: null });
      expect(fixture.runtime().restoredHistory).toBe(false);
    } finally { await runtime.stop(); }
  });

  it("invalidates an active cached viewer as soon as metadata denies access while history is pending", async () => {
    const fixture = new HistoryFixture();
    await fixture.seed();
    fixture.bootstrap.mockResolvedValueOnce(fixture.response(["original"], null));
    const runtime = fixture.runtime();
    try {
      await runtime.start();
      const history = Promise.withResolvers<CaltraPage<CaltraSessionMessage>>();
      fixture.history.mockReturnValueOnce(history.promise);
      const refresh = runtime.refresh();
      fixture.metadata.mockResolvedValueOnce({ ...session, status: "revoked" });
      await expect(runtime.refreshMetadata()).rejects.toMatchObject({ status: 404 });
      expect(runtime.getSnapshot()).toMatchObject({ connection: "failed", historyLoaded: false, messages: [], session: null });
      history.resolve({ data: [fixture.message("obsolete")], next_cursor: null });
      await refresh;
      expect(runtime.getSnapshot().messages).toEqual([]);
      expect(fixture.runtime().restoredHistory).toBe(false);
    } finally { await runtime.stop(); }
  });

  it("keeps rows pushed outside the newest window by new messages and continues from the oldest cursor", async () => {
    const fixture = new HistoryFixture();
    fixture.bootstrap.mockResolvedValueOnce(fixture.response(["first", "second"], "before-first"));
    fixture.history.mockResolvedValueOnce({ data: [fixture.message("older")], next_cursor: "before-older" });
    const original = fixture.runtime();
    await original.start();
    await original.loadOlder();
    await original.stop();

    fixture.bootstrap.mockResolvedValueOnce(fixture.response(["second", "new"], "before-second"));
    const runtime = fixture.runtime();
    try {
      await runtime.start();
      expect(runtime.getSnapshot().messages.map(message => message.id)).toEqual(["older", "first", "second", "new"]);
      await runtime.loadOlder();
      expect(fixture.history).toHaveBeenLastCalledWith(session.id, { limit: 20, cursor: "before-older" });
    } finally { await runtime.stop(); }
  });

  it("ignores a refresh that finishes after stop and excludes acknowledged input absent from server history", async () => {
    const fixture = new HistoryFixture();
    fixture.bootstrap.mockResolvedValueOnce(fixture.response(["original"], null));
    const runtime = fixture.runtime();
    await runtime.start();
    await runtime.send("optimistic input");
    expect(runtime.getSnapshot().messages.map(message => message.id)).toContain("accepted");
    fixture.history.mockResolvedValueOnce({ data: [fixture.message("confirmed")], next_cursor: null });
    await runtime.refresh();
    expect(fixture.runtime().getSnapshot().messages.map(message => message.id)).toEqual(["confirmed"]);

    const pending = Promise.withResolvers<CaltraPage<CaltraSessionMessage>>();
    fixture.history.mockReturnValueOnce(pending.promise);
    const refresh = runtime.refresh();
    await runtime.stop();
    pending.resolve({ data: [fixture.message("late")], next_cursor: null });
    await refresh;
    expect(fixture.runtime().getSnapshot().messages.map(message => message.id)).toEqual(["confirmed"]);
  });

  it.each([403, 404])("purges cached rows for every viewer on HTTP %i before an overlapping read can finish", async status => {
    const fixture = new HistoryFixture();
    await fixture.seed();
    const runtime = fixture.runtime();
    const observer = fixture.runtime();
    const observed = vi.fn();
    const unsubscribe = observer.subscribe(observed);
    const pending = Promise.withResolvers<CaltraPage<CaltraSessionMessage>>();
    fixture.history.mockReturnValueOnce(pending.promise);
    fixture.bootstrap.mockRejectedValueOnce(fixture.denial(status));
    try {
      const refresh = runtime.refresh();
      await expect(runtime.start()).rejects.toMatchObject({ status });
      expect(observed).toHaveBeenCalled();
      expect(observer.getSnapshot()).toMatchObject({ historyLoaded: false, messages: [], session: null });
      pending.resolve({ data: [fixture.message("late")], next_cursor: null });
      await refresh;
      expect(runtime.getSnapshot()).toMatchObject({ connection: "failed", historyLoaded: false, messages: [], session: null });
      expect(fixture.runtime().restoredHistory).toBe(false);
    } finally {
      unsubscribe();
      await runtime.stop();
    }
  });

  it("scrubs a cached transcript before 401 recovery and allows the retry to populate a new entry", async () => {
    const fixture = new HistoryFixture();
    await fixture.seed();
    const retry = Promise.withResolvers<void>();
    fixture.bootstrap.mockRejectedValueOnce(fixture.denial(401)).mockResolvedValueOnce(fixture.response(["reauthorized"], null));
    const runtime = fixture.runtime({ retryDelay: () => retry.promise });
    const oldEntry = fixture.cache.open(session.id, "summary");
    try {
      const ready = runtime.start();
      await vi.waitFor(() => expect(fixture.invalidateToken).toHaveBeenCalledOnce());
      expect(oldEntry?.isCurrent()).toBe(false);
      expect(runtime.getSnapshot()).toMatchObject({ connection: "recovering", historyLoaded: false, messages: [] });
      retry.resolve();
      await ready;
      expect(runtime.getSnapshot().connection).toBe("connected");
      expect(fixture.runtime().getSnapshot().messages.map(message => message.id)).toEqual(["reauthorized"]);
    } finally { await runtime.stop(); }
  });
});
