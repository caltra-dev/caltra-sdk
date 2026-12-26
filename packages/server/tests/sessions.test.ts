import { describe, expect, it } from "vitest";
import { CaltraServerClient, CaltraTurnError } from "../src/index.js";

const target = { workspaceId: crypto.randomUUID(), agentId: crypto.randomUUID(), externalId: "ticket-123" };
const session = {
  id: crypto.randomUUID(), workspace_id: target.workspaceId, organization_id: crypto.randomUUID(),
  principal_id: crypto.randomUUID(), status: "active",
};
const ack = { messageId: crypto.randomUUID(), turnId: crypto.randomUUID(), queuedMessageId: crypto.randomUUID(), sequence: 1 };
const completed = { session_id: session.id, turn_id: ack.turnId, status: "completed", text: "five" };
const running = { ...completed, status: "running", text: null };
const problem = {
  code: "turn_in_progress", detail: "Wait for the current turn.", request_id: "r1", retryable: false,
  status: 409, title: "Turn in progress", type: "about:blank",
};

/** Captures the server wire contract including action order and the request-scoped abort signal. */
class SessionApi {
  readonly requests: { action: string; body: Record<string, unknown> }[] = [];
  readonly client = new CaltraServerClient({
    apiKey: "test-secret", apiUrl: "https://api.example.test/",
    fetch: async (url, init) => {
      expect(init?.method).toBe("POST");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-secret");
      const base = `https://api.example.test/server/v1/workspaces/${target.workspaceId}/application-sessions/`;
      expect(String(url).startsWith(base)).toBe(true);
      this.requests.push({ action: String(url).slice(base.length), body: JSON.parse(String(init?.body)) });
      const reply = this.replies.shift();
      if (typeof reply === "function") return reply(init?.signal);
      if (reply instanceof Response) return reply;
      if (reply === undefined) throw new Error("Unexpected request");
      return Response.json(reply);
    },
  });

  constructor(private readonly replies: unknown[]) {}
}

describe("server sessions", () => {
  it("binds a get-or-create handle and waits for its own submission, independent of newer transcript activity", async () => {
    const api = new SessionApi([session, ack, running, completed, ack, completed]);
    const opened = await api.client.sessions.get(target);
    expect(opened).toMatchObject({
      ...target, id: session.id, status: "active", principalId: session.principal_id, organizationId: session.organization_id,
    });
    const input = { text: "2+3?", requestId: ack.messageId };
    const turn = await opened.send(input);
    expect(turn).toMatchObject({ id: ack.turnId, sessionId: session.id, messageId: ack.messageId, requestId: input.requestId });
    expect(api.requests).toHaveLength(2);
    const result = await turn.wait({ pollIntervalMs: 1 });
    expect(result).toEqual({ id: ack.turnId, sessionId: session.id, status: "completed", text: "five" });
    expect(await opened.run(input)).toEqual(result);
    const submit = { action: "submit", body: { text: input.text, session_id: session.id, request_id: input.requestId, require_new_turn: true } };
    const read = { action: "read-turn", body: { session_id: session.id, turn_id: ack.turnId } };
    expect(api.requests).toEqual([
      { action: "get", body: { agent_id: target.agentId, external_id: target.externalId } },
      submit, read, read, submit, read,
    ]);
    expect(JSON.stringify({ opened, turn })).not.toContain("test-secret");
  });

  it("reopens a historical turn by ID and refreshes a stale running snapshot immediately", async () => {
    const api = new SessionApi([{ ...session, status: "closed" }, running, { ...completed, text: null }]);
    const opened = await api.client.sessions.get(target);
    expect(opened.status).toBe("closed");
    const saved = await opened.turns.get(ack.turnId);
    expect(saved.status).toBe("running");
    expect(JSON.stringify(saved)).not.toContain("test-secret");
    await expect(saved.wait({ timeoutMs: 500, pollIntervalMs: 5_000 })).resolves.toMatchObject({ text: null });
    expect(api.requests[2]).toEqual(api.requests[1]);
  });

  it("paginates projected messages and ignores latest-turn metadata", async () => {
    const message = {
      id: crypto.randomUUID(), role: "assistant", status: "completed", text: "hello",
      created_at: "2026-03-20T08:13:59.000Z", internal: "hidden",
    };
    const page = { id: session.id, turn: { id: crypto.randomUUID() }, messages: { data: [message], next_cursor: "older" } };
    const api = new SessionApi([session, page, { ...page, messages: { data: [], next_cursor: null } }]);
    const opened = await api.client.sessions.get(target);
    const first = await opened.messages.list({ limit: 1 });
    expect(first).toEqual({
      data: [{ id: message.id, role: message.role, status: message.status, text: message.text, createdAt: new Date(message.created_at) }],
      nextCursor: "older",
    });
    await expect(opened.messages.list({ cursor: first.nextCursor! })).resolves.toEqual({ data: [], nextCursor: null });
    expect(api.requests.slice(1)).toEqual([
      { action: "read", body: { session_id: session.id, limit: 1 } },
      { action: "read", body: { session_id: session.id, cursor: "older" } },
    ]);
  });

  it.each(["failed", "cancelled"])("propagates %s as a terminal turn error", async status => {
    const api = new SessionApi([session, ack, { ...running, status }]);
    const opened = await api.client.sessions.get(target);
    await expect(opened.run({ text: "test" })).rejects.toEqual(new CaltraTurnError(session.id, ack.turnId, status as "failed" | "cancelled"));
    expect(api.requests[1]?.body.request_id).toMatch(/^[a-f0-9-]{36}$/);
    expect(api.requests).toHaveLength(3);
  });

  it("surfaces concurrent submission conflicts without resubmitting", async () => {
    const api = new SessionApi([session, Response.json(problem, { status: 409 })]);
    const opened = await api.client.sessions.get(target);
    await expect(opened.run({ text: "test" })).rejects.toMatchObject({ code: "turn_in_progress", status: 409 });
    expect(api.requests).toHaveLength(2);
  });

  it("validates options and respects cancellation before a side-effecting submission", async () => {
    const api = new SessionApi([session]);
    const opened = await api.client.sessions.get(target);
    await expect(opened.run({ text: "test", pollIntervalMs: 0 })).rejects.toThrow(RangeError);
    await expect(opened.run({ text: "test", signal: AbortSignal.abort() })).rejects.toMatchObject({ name: "AbortError" });
    expect(api.requests).toHaveLength(1);
  });

  it("bounds submission and in-flight polling and resumes waiting without resubmitting", async () => {
    const stalled = (signal: AbortSignal) => new Promise<Response>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    const api = new SessionApi([session, stalled, ack, stalled, completed]);
    const opened = await api.client.sessions.get(target);
    const input = { text: "test", requestId: ack.messageId };
    await expect(opened.run({ ...input, timeoutMs: 20 })).rejects.toMatchObject({ name: "TimeoutError" });
    const handle = await opened.send(input);
    expect(api.requests[1]).toEqual(api.requests[2]);
    await expect(handle.wait({ timeoutMs: 20 })).rejects.toMatchObject({ name: "TimeoutError" });
    await expect(handle.wait()).resolves.toMatchObject({ text: "five" });
    expect(api.requests.map(row => row.action)).toEqual(["get", "submit", "submit", "read-turn", "read-turn"]);
  });

  it("rejects mismatched workspace, transcript, session and turn IDs", async () => {
    const api = new SessionApi([
      { ...session, workspace_id: crypto.randomUUID() }, session,
      { ...completed, session_id: crypto.randomUUID() }, { ...completed, turn_id: crypto.randomUUID() },
      { id: crypto.randomUUID(), messages: { data: [], next_cursor: null } },
    ]);
    await expect(api.client.sessions.get(target)).rejects.toThrow("different workspace");
    const opened = await api.client.sessions.get(target);
    await expect(opened.turns.get(ack.turnId)).rejects.toThrow("different session or turn");
    await expect(opened.turns.get(ack.turnId)).rejects.toThrow("different session or turn");
    await expect(opened.messages.list()).rejects.toThrow("different session");
  });
});
