import { expect, test } from "@playwright/test";

declare global {
  interface Window {
    replay: {
      log: string[];
      start(): void;
      arguments(): void;
      complete(): void;
      summary(): void;
      finish(): void;
    };
  }
}

const session = "70000000-0000-4000-8000-000000000001";

test("keeps an expanded live tool and the working indicator in place through count reconciliation", async ({ page }) => {
  test.skip(process.env.CALTRA_DEMO_MODE !== "stub", "Uses the deterministic transcript replay.");
  await page.setViewportSize({ width: 390, height: 844 });
  // Replay independent SSEs through the SDK's real fetch transport. Control the
  // model-step gap separately from the end of the turn and sample every paint.
  await page.addInitScript(sessionId => {
    const fetch = window.fetch.bind(window);
    const turn_id = crypto.randomUUID();
    const message_id = crypto.randomUUID();
    const input = { id: crypto.randomUUID(), role: "user", text: "Open the file manager.",
      status: "completed", created_at: new Date().toISOString() };
    const tool = { id: "call_001", name: "sandbox_shell_execute", status: "running" };
    const context = { session_id: sessionId, turn_id, message_id };
    const activity = { id: turn_id, started_at: input.created_at, completed_at: null as string | null, commentary: "" };
    const streams = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
    const log: string[] = [];
    let completed = false;
    let sequence = 0;
    function emit(key: string, event: string, data: unknown) {
      const stream = streams.get(key)!;
      stream.enqueue(new TextEncoder().encode(`id: ${++sequence}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
    }
    function events(key: string) {
      log.push("open " + key);
      // StrictMode can cancel an earlier fetch after its replacement opens.
      let current: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({
        start(controller) { current = controller; streams.set(key, controller); },
        cancel() {
          log.push("close " + key);
          if (streams.get(key) === current) streams.delete(key);
        },
      });
      return new Response(body, { headers: {
        "content-type": "text/event-stream", "x-caltra-session-bootstrap": "1", "x-caltra-tool-streams": "1",
      } });
    }
    window.fetch = async (inputUrl, init) => {
      const request = new Request(inputUrl, init);
      const path = new URL(request.url).pathname;
      const base = `/demo/stub/client/v1/sessions/${sessionId}`;
      if (path === base + "/events") return events("session");
      if (path === base + "/turns/" + turn_id + "/tools/events") return events("summary");
      if (path === base + "/messages/" + message_id + "/tools/" + tool.id + "/events") return events("details");
      if (path.includes("/tools/")) log.push("unexpected " + path);
      if (path === base + "/bootstrap" || path === base) {
        const response = await fetch(request);
        const snapshot = await response.json();
        if (snapshot.session) {
          snapshot.messages = { data: [input], next_cursor: null };
          snapshot.session.is_running = true;
        } else snapshot.is_running = true;
        return Response.json(snapshot);
      }
      if (path === base + "/messages") {
        const message = { id: message_id, role: "assistant", created_at: input.created_at, text: "",
          status: completed ? "completed" : "streaming", turn_activity: activity, tool_call_count: completed ? 1 : 0 };
        if (completed) log.push("count history");
        return Response.json({ data: [input, message], next_cursor: null });
      }
      return fetch(request);
    };
    Object.assign(window, {
      replay: {
        log,
        start() {
          emit("session", "message.started", { ...context, turn_activity: true });
          activity.commentary = "I’ll open the file manager on the session desktop.";
          emit("session", "message.delta", { ...context, phase: "commentary", delta: activity.commentary });
          emit("session", "tool.started", { ...context, tool_call_id: tool.id, tool_name: tool.name });
        },
        arguments() {
          emit("details", "tool.details", { session_id: sessionId, message_id,
            tool_call: { ...tool, arguments: { command: "open-file-manager" } } });
        },
        complete() {
          completed = true;
          emit("session", "message.completed", context);
        },
        summary() {
          emit("summary", "tool.summaries", { session_id: sessionId, turn_id, terminal: false,
            data: [{ message_id, tool_calls: [tool] }] });
        },
        finish() {
          tool.status = "completed";
          emit("details", "tool.details", { session_id: sessionId, message_id,
            tool_call: { ...tool, arguments: { command: "open-file-manager" }, result: "File manager opened" } });
          emit("summary", "tool.summaries", { session_id: sessionId, turn_id, terminal: true,
            data: [{ message_id, tool_calls: [tool] }] });
        },
      },
    });
  }, session);
  await page.goto("/?session=" + session);
  const viewport = page.locator("[data-slot=aui_thread-viewport]");
  const latest = viewport.locator("[data-role=user]").last();
  await expect(latest).toHaveText("Open the file manager.");
  const offset = () => latest.evaluate(el => el.getBoundingClientRect().top
    - el.closest("[data-slot=aui_thread-viewport]")!.getBoundingClientRect().top);
  await expect.poll(offset).toBeGreaterThanOrEqual(0);
  const initial = await offset();
  const log = () => page.evaluate(() => window.replay.log.filter(item => !item.endsWith(" session")));
  expect(await log()).toEqual([]);
  await page.evaluate(() => window.replay.start());
  const row = page.getByRole("button", { name: /sandbox_shell_execute/ });
  await expect(row).toBeVisible();
  expect(Math.abs(await offset() - initial)).toBeLessThan(2);
  await row.press("Enter");
  await expect.poll(log).toContain("open details");
  await page.evaluate(() => window.replay.arguments());
  await expect(page.getByText(/open-file-manager/)).toBeVisible();

  // Wait for the native disclosure's opening animation before measuring
  // reconciliation. Its intentional height change moves the indicator.
  await row.evaluate(async button => {
    const activity = button.closest(".caltra-turn-activity-live")!;
    const transitions = activity.getAnimations({ subtree: true }).filter(animation =>
      animation.effect?.getComputedTiming().iterations !== Infinity);
    await Promise.allSettled(transitions.map(animation => animation.finished));
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  const frames = await row.evaluateHandle(button => {
    const indicator = () => document.querySelector('[aria-label="Assistant is working"]')?.nextElementSibling;
    const start = indicator()!.getBoundingClientRect().y;
    const samples: Array<{ connected: boolean; expanded: boolean; shift: number }> = [];
    function measure() {
      samples.push({ connected: button.isConnected, expanded: button.getAttribute("aria-expanded") === "true",
        shift: Math.abs((indicator()?.getBoundingClientRect().y ?? -1) - start) });
      if (samples.length < 240) requestAnimationFrame(measure);
    }
    requestAnimationFrame(measure);
    return samples;
  });
  await page.evaluate(() => window.replay.complete());
  await expect.poll(log).toContain("count history");
  await page.waitForTimeout(200);
  await page.evaluate(() => window.replay.summary());
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const measured = await frames.jsonValue();
  expect(measured.length).toBeGreaterThan(2);
  expect(measured.filter(frame => !frame.connected || !frame.expanded || frame.shift > 1)).toEqual([]);
  expect(Math.abs(await offset() - initial)).toBeLessThan(2);
  await page.evaluate(() => window.replay.finish());
  await expect(page.getByText(/File manager opened/)).toBeVisible();
  await expect(row).toHaveAttribute("aria-expanded", "true");
  await expect.poll(log).toContain("close summary");
  await expect.poll(log).toContain("close details");
  await row.click();
  await row.click();
  await expect(page.getByText(/File manager opened/)).toBeVisible();
  expect((await log()).filter(item => item !== "count history").sort()).toEqual([
    "close details", "close summary", "open details", "open summary",
  ]);
});
