import { afterEach, describe, expect, it, vi } from "vitest";
import { CaltraApiError, CaltraClient } from "../src/index.js";
import { SessionHistoryCache, type CachedSessionHistory } from "../src/session_history_cache.js";

const history = (id = "A", text = "one"): CachedSessionHistory => ({
  session: { id, status: "active", agent: { id: "agent", name: "Agent" }, agentIdentity: null,
    is_running: true, has_pending_input: true, created_at: "", updated_at: "", auto_name: true, title: null,
    title_source: null, title_updated_at: null, external_id: null },
  messages: [{ id: "1", status: "completed", created_at: "", text, role: "assistant",
    tool_calls: [{ id: "call", name: "lookup", status: "completed", arguments: { secret: true }, result: "private" }] }],
  olderCursor: null, olderAnchorId: null, olderMessageIds: [], hasLoadedOlder: false,
});
const workspace = "10000000-0000-4000-8000-000000000001";
const exchange = async (id = workspace) => Response.json({
  workspace_id: id, client_token: "token", expires_at: new Date(Date.now() + 120_000).toISOString(),
  refresh_after: new Date(Date.now() + 60_000).toISOString(),
});

describe("session history isolation", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("isolates nested data, strips expanded tools, pending rows and stream state, and rejects wrong sessions", () => {
    const cache = new SessionHistoryCache({});
    const entry = cache.open("A", "summary")!;
    const original = history();
    const row = original.messages[0]!;
    entry.write({ ...original, messages: [row, { ...row, id: "pending-1" }, { ...row, id: "2", status: "streaming" }] });
    row.text = "mutated";
    original.session.agent.name = "renamed";
    entry.write(history("B", "wrong chat"));
    const first = entry.read()!;
    expect(first.messages).toHaveLength(1);
    expect(first.messages[0]!.tool_calls).toEqual([{ id: "call", name: "lookup", status: "completed" }]);
    expect(first.session).not.toHaveProperty("is_running");
    expect(first.session).not.toHaveProperty("has_pending_input");
    expect(first.session.agent.name).toBe("Agent");
    first.messages[0]!.tool_calls![0]!.name = "modified";
    expect(entry.read()!.messages[0]).toMatchObject({ text: "one", tool_calls: [{ name: "lookup" }] });
    expect(cache.open("A", "count")!.read()).toBeUndefined();
  });

  it("ignores delayed writes and scroll events from superseded views and evicts both modes on denial", () => {
    const cache = new SessionHistoryCache({});
    const old = cache.open("A", "count")!;
    const summary = cache.open("A", "summary")!;
    summary.write(history());
    const changed = vi.fn();
    summary.subscribe(changed);
    const latest = cache.open("A", "count")!;
    latest.write(history("A", "new"));
    summary.write(history("A", "removed"));
    expect(summary.read()).toBeUndefined();
    latest.writeScroll(20);
    old.write(history());
    old.writeScroll(3);
    expect(latest.read()?.messages[0]?.text).toBe("new");
    expect(latest.readScroll()).toBe(20);
    latest.clear();
    expect(changed).toHaveBeenCalledOnce();
    expect(summary.read()).toBeUndefined();
    const replacement = cache.open("A", "count")!;
    old.write(history());
    expect(replacement.read()).toBeUndefined();
    replacement.write(history("A", "replacement"));
    old.clear();
    expect(replacement.read()?.messages[0]?.text).toBe("replacement");
  });

  it("evicts least recently viewed chats without extending expiry on reads, scroll or failed refresh", () => {
    vi.useFakeTimers();
    const cache = new SessionHistoryCache({});
    const open = (id: number) => cache.open(String(id), "count")!;
    for (let id = 1; id <= 20; id++) open(id).write(history(String(id)));
    vi.advanceTimersByTime(299_999);
    const first = open(1);
    expect(first.read()).toBeDefined();
    first.writeScroll(104);
    open(21).write(history("21"));
    expect(open(2).read()).toBeUndefined();
    expect(open(1).readScroll()).toBe(104);
    first.write(history("wrong"));
    vi.advanceTimersByTime(1);
    expect(first.read()).toBeUndefined();
    expect(first.readScroll()).toBeUndefined();
    expect(open(21).read()).toBeDefined();
  });

  it("fences an account change, sign-out, token invalidation, and a return to the original key", async () => {
    let identity: string | null = "A";
    const auth = { getSessionKey: () => identity, getSessionToken: async () => "jwt", exchange: () => exchange() };
    const client = new CaltraClient({ auth });
    const cache = SessionHistoryCache.forClient(client)!;
    const a = cache.open("A", "count")!;
    await client.connectWorkspace();
    a.write(history());
    const onLogout = vi.fn();
    a.subscribe(onLogout);
    expect(a.read()).toBeDefined();
    const other = new CaltraClient({ auth });
    await other.connectWorkspace();
    expect(SessionHistoryCache.forClient(other)!.open("A", "count")!.read()).toBeUndefined();
    identity = "B";
    const b = cache.open("A", "count")!;
    expect(b.read()).toBeUndefined();
    expect(onLogout).toHaveBeenCalledOnce();
    await client.connectWorkspace();
    b.write(history("A", "B"));
    expect(b.read()?.messages[0]?.text).toBe("B");
    identity = null;
    expect(cache.open("A", "count")).toBeUndefined();
    identity = "A";
    await client.connectWorkspace();
    a.write(history());
    b.write(history());
    const fresh = cache.open("A", "count")!;
    expect(fresh.read()).toBeUndefined();
    fresh.write(history());
    await client.invalidateToken();
    await client.connectWorkspace();
    expect(fresh.isCurrent()).toBe(false);
    expect(cache.open("A", "count")!.read()).toBeUndefined();
  });

  it("skips synchronous reuse without a session key and refuses reads past token refresh or after workspace change", async () => {
    vi.useFakeTimers();
    let id = workspace;
    const auth = { getSessionToken: async () => "jwt", exchange: () => exchange(id) };
    expect(SessionHistoryCache.forClient(new CaltraClient({ auth }))).toBeUndefined();
    const client = new CaltraClient({ auth: { ...auth, getSessionKey: () => "A" } });
    await client.connectWorkspace();
    const cache = SessionHistoryCache.forClient(client)!;
    const old = cache.open("A", "count")!;
    old.write(history());
    expect(old.read()).toBeDefined();
    vi.advanceTimersByTime(60_000);
    expect(old.read()).toBeUndefined();
    id = "10000000-0000-4000-8000-000000000002";
    await client.connectWorkspace();
    expect(old.isCurrent()).toBe(false);
    expect(cache.open("A", "count")!.read()).toBeUndefined();
  });

  it("does not restore opaque authorization-code history across a fresh token exchange", async () => {
    vi.useFakeTimers();
    const client = new CaltraClient({ authorizationCodeProvider: async () => "code", fetch: async () => exchange() });
    await client.connectWorkspace();
    const cache = SessionHistoryCache.forClient(client)!;
    const original = cache.open("A", "count")!;
    original.write(history());
    expect(original.read()).toBeDefined();
    vi.advanceTimersByTime(60_000);
    await client.connectWorkspace();
    original.write(history());
    expect(cache.open("A", "count")!.read()).toBeUndefined();
  });

  it.each([401, 403, 404])("discards inactive history after HTTP %i and fences a late denial from another login", async status => {
    let response = Promise.withResolvers<Response>();
    const client = new CaltraClient({ authorizationCodeProvider: async () => "code",
      fetch: async input => String(input).endsWith("/authenticate") ? exchange() : response.promise });
    await client.connectWorkspace();
    const cache = SessionHistoryCache.forClient(client)!;
    const original = cache.open("A", "count")!;
    original.write(history());
    const request = client.sessions.getById("A");
    response.resolve(Response.json({ error: "access lost" }, { status }));
    await expect(request).rejects.toMatchObject({ status });
    expect(original.read()).toBeUndefined();
    cache.open("A", "count")!.write(history());
    response = Promise.withResolvers<Response>();
    const delayed = client.listSessionMessages("A");
    await client.invalidateToken();
    await client.connectWorkspace();
    const replacement = cache.open("A", "count")!;
    replacement.write(history("A", "new login"));
    response.resolve(Response.json({ error: "access lost" }, { status }));
    await expect(delayed).rejects.toMatchObject({ status });
    expect(replacement.read()?.messages[0]?.text).toBe("new login");
  });

  it.each([401, 403, 404])("uses HTTP %i even when the gateway supplies a misleading problem", async status => {
    const error = await CaltraApiError.fromResponse(Response.json({ detail: "access lost", status: 500 }, { status }));
    expect(error.status).toBe(status);
  });
});
