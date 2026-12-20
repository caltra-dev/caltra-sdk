import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RsbuildDevServer } from "@rsbuild/core";
import { createTestAppServer } from "./test_server.js";
import { CaltraClient } from "@caltra/client";
import { LocalStub } from "../server/local_stub.js";
import { DemoClient, demoReasoningModelId, demoFastModelId } from "../src/demo/client.js";
import { DemoConfig } from "../../../scripts/demo/config.ts";

let server: RsbuildDevServer | undefined;
afterEach(async () => { await server?.close(); });

it.each(["abort", "cancel"])("keeps idle demo streams alive until %s", async end => {
  vi.useFakeTimers();
  const controller = new AbortController();
  try {
    const reader = new DemoClient().eventResponse({ signal: controller.signal }).body!.getReader();
    for (let index = 0; index < 4; index++) {
      await vi.advanceTimersByTimeAsync(15_000);
      expect(new TextDecoder().decode((await reader.read()).value)).toBe(": heartbeat\n\n");
    }
    if (end === "abort") controller.abort();
    else await reader.cancel();
    expect(vi.getTimerCount()).toBe(0);
    expect((await reader.read()).done).toBe(true);
  } finally {
    controller.abort();
    vi.useRealTimers();
  }
});

describe("Demo launcher", () => {
  it("defaults to stub and lets explicit stub override and remove inherited secrets", () => {
    expect(new DemoConfig([], {}).environment.CALTRA_DEMO_MODE).toBe("stub");
    const config = new DemoConfig(["--local-stub"], { CALTRA_API_KEY: "secret", npm_config_api_key: "old-secret" });
    expect(config.environment.CALTRA_DEMO_MODE).toBe("stub");
    expect(JSON.stringify(config.environment)).not.toContain("secret");
  });
  it("supports environment and CLI overrides", () => {
    expect(new DemoConfig([], { CALTRA_API_KEY: "env-key" }).environment.CALTRA_API_KEY).toBe("env-key");
    expect(new DemoConfig(["--caltra-api-key", "flag-key"], { CALTRA_API_KEY: "env-key" }).environment.CALTRA_API_KEY).toBe("flag-key");
    expect(() => new DemoConfig(["--caltra-api-key"], {})).toThrow();
  });
});

it("exercises auth, paginated history, tools, session creation, send, SSE and cancel through the real SDK", async () => {
  server = await createTestAppServer({
    setup: ({ action, server }) => { if (action === "dev") new LocalStub().register(server); },
  });
  const address = server.httpServer!.address() as import("node:net").AddressInfo;
  const apiUrl = `http://127.0.0.1:${address.port}`;
  const client = new CaltraClient({ apiUrl, authorizationCodeProvider: async () => {
    const response = await fetch(`${apiUrl}/api/client-authorization`, { method: "POST" });
    return (await response.json()).authorization_code;
  } });
  expect((await fetch(`${apiUrl}/client/v1/sessions`)).status).toBe(401);
  const agent = await client.agents.get();
  const saved = (await client.listSessions()).data[0]!;
  const page = await client.listSessionMessages(saved.id);
  expect(page.data).toHaveLength(20);
  expect(page.next_cursor).toBe("40");
  expect((await client.listSessionMessages(saved.id, { cursor: page.next_cursor! })).data[0]!.text).toContain("Saved message 21");
  const reasoningMessage = page.data.find(message => message.reasoning)!;
  expect((await client.getSessionReasoning(saved.id, reasoningMessage.id)).parts[0]!.text).toContain("Simulated reasoning summary");
  const toolMessage = page.data.find(message => message.tool_calls?.length)!;
  expect((await client.getSessionToolDetails(saved.id, toolMessage.id, toolMessage.tool_calls![0]!.id)).arguments).toEqual({ text: "Loaded on expansion" });
  const counts = await client.listSessionMessages(saved.id, { tools: "count" });
  expect(counts.data.find(message => message.id === toolMessage.id)).toMatchObject({ tool_call_count: 1 });
  expect(counts.data.every(message => !message.tool_calls)).toBe(true);
  const tools = await client.listSessionToolSummaries(saved.id, [toolMessage.id]);
  expect(tools.data).toEqual([{ message_id: toolMessage.id, tool_calls: toolMessage.tool_calls }]);
  const session = await client.agents.sessions(agent.id).create();
  expect(session.id).not.toBe(saved.id);
  expect((await client.listSessionMessages(session.id)).data).toHaveLength(0);
  const connection = await client.openSessionEvents(session.id);
  const iterator = connection[Symbol.asyncIterator]();
  const next = iterator.next();
  const acknowledgement = await client.sendMessage(session.id, { text: "Check transport" });
  expect(acknowledgement).toEqual({ message_id: expect.any(String) });
  expect((await next).value?.event).toBe("session.updated");
  expect((await client.getSessionById(session.id)).is_running).toBe(true);
  await client.cancelSession(session.id);
  await connection.close();
  expect((await client.getSessionById(session.id)).is_running).toBe(false);
  expect((await client.listSessionMessages(session.id)).data[0]).toMatchObject({
    id: acknowledgement.message_id, text: "Check transport",
  });
  const runtime = client.createSessionRuntime({ sessionId: session.id });
  await runtime.start();
  const available = await client.getSessionModelChoices(session.id);
  expect(available.choices.filter(choice => choice.platform_model_id === demoReasoningModelId).map(choice => choice.reasoning_level)).toEqual([null, "low", "high"]);
  await expect(client.sendMessage(session.id, { text: "reject unsupported", modelSelection: { platformModelId: demoFastModelId, reasoningLevel: "high" } })).rejects.toThrow();
  runtime.setModelSelection({ platformModelId: demoReasoningModelId, reasoningLevel: "high" });
  await runtime.send("Explain a test using the selected model");
  await vi.waitFor(() => {
    const snapshot = runtime.getSnapshot();
    expect(snapshot.isRunning).toBe(true);
    expect(snapshot.messages.some(message => message.reasoning?.status === "streaming")).toBe(true);
  }, { timeout: 3000 });
  expect(() => runtime.setModelSelection(undefined)).toThrow("current reply");
  const thinking = runtime.getSnapshot().messages.find(message => message.reasoning?.status === "streaming")!;
  const reasoning = runtime.reasoning(thinking.id);
  try {
    await reasoning.start();
    await vi.waitFor(() => expect(reasoning.getSnapshot().parts[0]!.text).toContain("high effort"), { timeout: 2500 });
    await vi.waitFor(() => expect(runtime.getSnapshot().isRunning).toBe(false), { timeout: 6000 });
    expect(reasoning.getSnapshot().error).toBeNull();
    expect((await client.getSessionReasoning(session.id, thinking.id)).status).toBe("completed");
    expect(runtime.getSnapshot().messages.find(message => message.id === thinking.id)?.text).toBe("Thinking demo complete.");
    await runtime.send("/tools");
    await vi.waitFor(() => {
      const snapshot = runtime.getSnapshot();
      expect(snapshot.messages.at(-1)).toMatchObject({ text: "Three tool steps complete." });
      expect(snapshot.isRunning).toBe(false);
    }, { timeout: 6000 });
    const toolSteps = runtime.getSnapshot().messages.slice(-4);
    expect(toolSteps.slice(0, 3).every(message => message.text === "" && message.tool_calls?.length === 1)).toBe(true);
  } finally { await reasoning.stop(); await runtime.stop(); }
}, 20_000);


it("reconciles a compaction notice from SSE and restores the settled status on reconnect", async () => {
  server = await createTestAppServer({
    setup: ({ action, server }) => { if (action === "dev") new LocalStub().register(server); },
  });
  const address = server.httpServer!.address() as import("node:net").AddressInfo;
  const apiUrl = `http://127.0.0.1:${address.port}`;
  const client = new CaltraClient({ apiUrl, authorizationCodeProvider: async () => "local-stub-code" });
  const agent = await client.agents.get();
  const { id: sessionId } = await client.agents.sessions(agent.id).create();
  const runtime = client.createSessionRuntime({ sessionId });
  const notice = () => runtime.getSnapshot().messages.filter(message => message.compaction_status);
  try {
    await runtime.start();
    await runtime.send("/compact");
    await vi.waitFor(() => expect(notice()).toEqual([expect.objectContaining({ compaction_status: "in_progress" })]));
    const id = notice()[0]!.id;
    await vi.waitFor(() => expect(notice()).toEqual([expect.objectContaining({ id, compaction_status: "completed" })]), { timeout: 6000 });
    await runtime.send("/compact fail");
    await vi.waitFor(() => expect(notice()[1]?.compaction_status).toBe("in_progress"));
    await runtime.stop();
    await vi.waitFor(async () => expect((await client.getSessionById(sessionId)).is_running).toBe(false), { timeout: 6000 });
    await runtime.start();
    expect(notice().map(message => message.compaction_status)).toEqual(["completed", "failed"]);
    expect(notice()[0]!.id).toBe(id);
    const legacy = await fetch(`${apiUrl}/client/v1/sessions/${sessionId}/messages`, {
      headers: { authorization: "Bearer local-stub-token", accept: "application/vnd.caltra.message-parts+json" },
    });
    expect((await legacy.json()).data.map((message: { text: string }) => message.text)).toEqual(["/compact", "Ready to continue.", "/compact fail"]);
  } finally { await runtime.stop(); }
}, 16_000);

it("accepts both options through npm argument forwarding", () => {
  const directory = mkdtempSync(join(tmpdir(), "caltra-demo-cli-"));
  try {
    writeFileSync(join(directory, "package.json"), JSON.stringify({ scripts: { demo: "node capture.cjs" } }));
    writeFileSync(join(directory, "capture.cjs"), 'console.log(JSON.stringify({args:process.argv.slice(2),key:process.env.npm_config_caltra_api_key,stub:process.env.npm_config_local_stub}))');
    const keyRun = spawnSync("npm", ["run", "demo", "--", "--caltra-api-key", "sample-key"], { cwd: directory, encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.HOME } });
    expect(keyRun.status, keyRun.stderr).toBe(0);
    const wire = JSON.parse(keyRun.stdout.trim().split("\n").at(-1)!);
    expect(new DemoConfig(wire.args, { npm_config_caltra_api_key: wire.key }).environment.CALTRA_API_KEY).toBe("sample-key");
    const stubRun = spawnSync("npm", ["run", "demo", "--", "--local-stub"], { cwd: directory, encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.HOME } });
    expect(stubRun.status, stubRun.stderr).toBe(0);
    const stub = JSON.parse(stubRun.stdout.trim().split("\n").at(-1)!);
    expect(new DemoConfig(stub.args, { npm_config_local_stub: stub.stub, CALTRA_API_KEY: "inherited" }).environment.CALTRA_DEMO_MODE).toBe("stub");
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
