import { afterEach, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import { WebSocket } from "ws";
import { CaltraApiError, CaltraClient } from "@caltra/client";
import { LocalStub } from "../server/local_stub.js";
import { demoSessionId } from "../src/demo/client.js";

let server: ViteDevServer | undefined;
afterEach(async () => { await server?.close(); });

/** Collects relay messages so a test can wait for a specific one. */
class Relay {
  readonly messages: Array<Record<string, unknown> | Buffer> = [];
  readonly closed: Promise<number>;
  constructor(readonly socket: WebSocket) {
    socket.on("message", (data, binary) => this.messages.push(binary ? data as Buffer : JSON.parse(String(data))));
    this.closed = new Promise(resolve => socket.on("close", code => resolve(code)));
  }
  async next(predicate: (message: Record<string, unknown> | Buffer) => boolean) {
    for (let attempt = 0; attempt < 100; attempt++) {
      const found = this.messages.find(predicate);
      if (found) return found;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error("Relay message did not arrive.");
  }
}

it("simulates a Gemini Live relay call under the stub mount and refuses GPT Live WebRTC", async () => {
  server = await createServer({ configFile: false, optimizeDeps: { noDiscovery: true, include: [] }, plugins: [new LocalStub().toVitePlugin("/demo/stub")], server: { host: "127.0.0.1", port: 0 }, appType: "custom" });
  await server.listen();
  const origin = `http://127.0.0.1:${(server.httpServer!.address() as import("node:net").AddressInfo).port}`;
  const apiUrl = `${origin}/demo/stub`;
  const client = new CaltraClient({ apiUrl, authorizationCodeProvider: async () => (await (await fetch(`${apiUrl}/api/client-authorization`, { method: "POST" })).json()).authorization_code });

  expect(await client.getLiveConnection(demoSessionId)).toMatchObject({ enabled: true, transport: "relay", video: true, model: "gemini-4-live", connection: null });
  const owner = { connectionId: crypto.randomUUID(), controlToken: "a".repeat(64) };
  const started = await client.startLiveRelay(demoSessionId, owner);
  expect(started).toMatchObject({ transport: "relay", relay_path: `/client/v1/sessions/${demoSessionId}/live/${owner.connectionId}/relay`, connection: { status: "active" } });
  const access = await client.getLiveRelayAccess(started.relay_path!);
  expect(access.url).toBe(`ws://127.0.0.1:${new URL(origin).port}/demo/stub${started.relay_path}`);

  // A wrong control token is refused without reconnect-worthy codes.
  const intruder = new Relay(new WebSocket(access.url));
  intruder.socket.on("open", () => intruder.socket.send(JSON.stringify({ type: "auth", token: access.token, control_token: "b".repeat(64) })));
  expect(await intruder.closed).toBe(4403);

  const relay = new Relay(new WebSocket(access.url));
  relay.socket.on("open", () => relay.socket.send(JSON.stringify({ type: "auth", token: access.token, control_token: owner.controlToken })));
  expect(await relay.next(message => !Buffer.isBuffer(message) && message.type === "ready")).toEqual({ type: "ready", video: "available", resumed: false });
  relay.socket.send(JSON.stringify({ type: "video", enabled: true }));
  expect(await relay.next(message => !Buffer.isBuffer(message) && message.type === "video")).toEqual({ type: "video", state: "on" });
  relay.socket.send(Buffer.from([0x02, 0xff, 0xd8, 0xff, 0xd9]));
  for (let chunk = 0; chunk < 31; chunk++) relay.socket.send(Buffer.concat([Buffer.from([0x01]), Buffer.alloc(3200)]));
  const reply = await relay.next(message => !Buffer.isBuffer(message) && message.type === "transcript" && message.role === "assistant");
  expect(String((reply as Record<string, unknown>).text)).toContain("1 camera frame");
  const audio = await relay.next(message => Buffer.isBuffer(message)) as Buffer;
  expect(audio[0]).toBe(0x01);expect(audio.length).toBe(1 + 9600 * 2);

  await client.stopLiveConnection(demoSessionId, owner);
  expect(await relay.next(message => !Buffer.isBuffer(message) && message.type === "ended")).toEqual({ type: "ended", end_code: "user_stopped" });
  expect(await relay.closed).toBe(1000);

  const settings = await fetch(`${apiUrl}/api/live-settings`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ liveModel: "gpt-live-1.2", speechEagerness: "low" }) });
  expect(await settings.json()).toMatchObject({ liveModel: "gpt-live-1.2", videoEnabled: true, speechEagerness: "low", stub: true });
  expect(await client.getLiveConnection(demoSessionId)).toMatchObject({ transport: "webrtc", video: true, model: "gpt-live-1.2" });
  const refused = await client.startLiveConnection(demoSessionId, { connectionId: crypto.randomUUID(), controlToken: "c".repeat(64) }, "offer").catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(CaltraApiError);expect((refused as CaltraApiError).message).toContain("not simulated");
});
