import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CaltraClient, CaltraSessionEventConnection } from "../src/index.js";

const sessionId = "40000000-0000-4000-8000-000000000001";
const messageId = "50000000-0000-4000-8000-000000000001";
const turnId = "60000000-0000-4000-8000-000000000001";

describe("event stream inactivity", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  function open(cancel = vi.fn<() => Promise<void> | void>()) {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({ start(c) { controller = c; }, cancel });
    const connection = new CaltraSessionEventConnection(new Response(stream));
    const iterator = connection[Symbol.asyncIterator]();
    return { cancel, connection, controller, iterator };
  }

  it("rejects after 45 seconds of silence even if transport cancellation never settles", async () => {
    const { cancel, connection, controller, iterator } = open(vi.fn(() => new Promise<void>(() => {})));
    const pending = expect(iterator.next()).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(44_999);
    controller.enqueue(new Uint8Array());
    expect(cancel).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    await expect(iterator.next()).rejects.toThrow("timed out");
    await connection.close();
    expect(cancel).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("renews the deadline on comments and partial bytes without emitting extra events", async () => {
    const { cancel, controller, iterator } = open();
    const next = iterator.next();
    const encoder = new TextEncoder();
    for (const chunk of [": heartbeat\n\n", ": heartbeat\n\n", "event: session.updated\n", `data: {"session_id":"${sessionId}"}\n\n`]) {
      await vi.advanceTimersByTimeAsync(30_000);
      controller.enqueue(encoder.encode(chunk));
    }
    await expect(next).resolves.toMatchObject({ value: { event: "session.updated" } });
    await vi.advanceTimersByTimeAsync(44_999);
    expect(cancel).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(iterator.next()).rejects.toThrow("timed out");
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each(["close", "EOF", "error"] as const)("clears the timer on %s", async (reason) => {
    const { connection, controller, iterator } = open();
    const next = iterator.next();
    if (reason === "error") {
      controller.error(new Error("disconnected"));
      await expect(next).rejects.toThrow("disconnected");
    } else {
      if (reason === "close") await connection.close();
      else controller.close();
      await expect(next).resolves.toMatchObject({ done: true });
    }
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("CaltraSessionEventConnection", () => {
  it("parses lifecycle events split across arbitrary response chunks", async () => {
    const payload = [
      `id: stream:started\nevent: message.started\ndata: ${JSON.stringify({
        message_id: messageId,
        session_id: sessionId,
        turn_id: turnId,
      })}\n\n`,
      `id: stream:0\nevent: message.delta\ndata: ${JSON.stringify({
        delta: "Hello",
        message_id: messageId,
        session_id: sessionId,
        turn_id: turnId,
      })}\n\n`,
      `id: stream:completed\nevent: message.completed\ndata: ${JSON.stringify({
        message_id: messageId,
        session_id: sessionId,
        turn_id: turnId,
      })}\n\n`,
      `id: tool:1\nevent: tool.started\ndata: ${JSON.stringify({ message_id: messageId, session_id: sessionId, turn_id: turnId, tool_call_id: "call-1", tool_name: "execute_action" })}\n\n`,
      `id: metadata:1\nevent: session.updated\ndata: ${JSON.stringify({
        session_id: sessionId,
      })}\n\n`,
    ].join("");
    const bytes = new TextEncoder().encode(payload);
    const splitPoints = [7, 31, 88, bytes.length];
    let offset = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const end = splitPoints.shift();
        if (end === undefined) {
          controller.close();
          return;
        }
        controller.enqueue(bytes.slice(offset, end));
        offset = end;
      },
    });
    const client = new CaltraClient({
      apiUrl: "https://api.example.test",
      authorizationCodeProvider: async () => "cac_test",
      fetch: (async (input) => input.toString().endsWith("/caltra/v1/auth/authenticate")
        ? Response.json({
          client_token: "client-token",
          expires_at: new Date(Date.now() + 600_000).toISOString(),
          refresh_after: new Date(Date.now() + 540_000).toISOString(),
        })
        : new Response(body, {
          headers: { "content-type": "text/event-stream; charset=utf-8" },
        })) as typeof fetch,
    });

    const connection = await client.openSessionEvents(sessionId);
    const events = [];
    for await (const event of connection) events.push(event);

    expect(events.map((event) => event.event)).toEqual([
      "message.started",
      "message.delta",
      "message.completed",
      "tool.started",
      "session.updated",
    ]);
    expect(events[1]).toMatchObject({ data: { delta: "Hello" }, id: "stream:0" });
    expect(events[3]).toMatchObject({ data: { tool_call_id: "call-1", tool_name: "execute_action" } });
    expect(events[4]).toMatchObject({ data: { session_id: sessionId }, id: "metadata:1" });
  });
});
