import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import { TestAppLiveDiagnosticsPlugin } from "../server/live_diagnostics_plugin.js";

const diagnostic = {
  connectionId: crypto.randomUUID(), signal: "provider-closed", transport: "webrtc", video: "on",
  peer: "connected", ice: "connected", channel: "open", visibility: "visible", online: true,
  elapsedMs: 15000, serverStatus: "active", endCode: null,
};
const warn = vi.fn<(message: string) => void>();
let server: ViteDevServer;
let origin: string;
let endpoint: string;

beforeEach(async () => {
  server = await createServer({
    configFile: false, base: "/sdk/", appType: "custom", optimizeDeps: { noDiscovery: true },
    plugins: [new TestAppLiveDiagnosticsPlugin().toVitePlugin()], server: { host: "127.0.0.1", port: 0 },
  });
  await server.listen();
  origin = `http://127.0.0.1:${(server.httpServer!.address() as AddressInfo).port}`;
  endpoint = `${origin}/sdk/api/live-diagnostics`;
  warn.mockClear();
  vi.spyOn(server.config.logger, "warn").mockImplementation(warn);
});

afterEach(async () => { await server.close(); });

it("logs a single structured report without request credentials on a mounted demo", async () => {
  const response = await fetch(endpoint, {
    method: "POST", body: JSON.stringify(diagnostic),
    headers: { origin, "content-type": "application/json; charset=utf-8", cookie: "private", authorization: "Bearer secret" },
  });
  expect(response.status).toBe(204);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(JSON.parse(warn.mock.calls[0]![0])).toEqual({
    event: "caltra.live.disconnect", receivedAt: expect.any(String), ...diagnostic,
  });
});

it("rejects foreign, malformed, oversized and out-of-schema input without logging or echoing it", async () => {
  const post = (body: string, source = origin, type = "application/json") =>
    fetch(endpoint, { method: "POST", body, headers: { origin: source, "content-type": type } });
  const valid = JSON.stringify(diagnostic);
  expect((await fetch(endpoint, { headers: { origin } })).status).toBe(405);
  expect((await post(valid, "https://foreign.example")).status).toBe(403);
  expect((await post(valid, origin, "text/plain")).status).toBe(415);
  for (const body of [
    '{"private":', valid.padEnd(4097),
    JSON.stringify({ ...diagnostic, controlToken: "secret" }),
    JSON.stringify({ ...diagnostic, signal: "provider error\nprivate transcript" }),
  ]) {
    const response = await post(body);
    expect(response.status).toBe(400);
    expect(await response.text()).toBe("");
  }
  expect(warn).not.toHaveBeenCalled();
});

it("bounds the preview log volume across connections", async () => {
  const post = () => fetch(endpoint, {
    method: "POST", headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ ...diagnostic, connectionId: crypto.randomUUID() }),
  });
  for (let i = 0; i < 30; i++) expect((await post()).status).toBe(204);
  expect((await post()).status).toBe(429);
  expect(warn).toHaveBeenCalledTimes(30);
});
