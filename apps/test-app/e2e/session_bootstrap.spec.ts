import { expect, test } from "@playwright/test";

const sessionId = "70000000-0000-4000-8000-000000000001";
const echoMessageId = "80000000-0000-4000-8000-000000000058";
const sessionPath = `/demo/stub/client/v1/sessions/${sessionId}`;

test("recovers the saved answer after a silent stream without posting the message twice", async ({ page }) => {
  test.skip(process.env.CALTRA_DEMO_MODE !== "stub", "Exercises the isolated demo server.");
  await page.clock.install();
  // Leave the reader open after the first tool begins, including when the server finishes.
  await page.addInitScript(() => {
    const fetch = window.fetch.bind(window);
    let silent = false;
    window.fetch = async (input, init) => {
      const response = await fetch(input, init);
      if (silent || !new URL(response.url).pathname.endsWith("/events")) return response;
      const body = response.body!.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, output) {
          if (silent) return;
          output.enqueue(chunk);
          if (new TextDecoder().decode(chunk).includes("tool.started")) silent = true;
        },
      }));
      return new Response(body, { headers: response.headers });
    };
  });
  const sends: string[] = [];
  page.on("request", request => {
    if (request.method() === "POST" && request.url().endsWith("/messages")) sends.push(request.url());
  });
  await page.goto(`/?session=${sessionId}`);
  await page.getByRole("button", { name: "Chats", exact: true }).click();
  await page.getByRole("button", { name: "New chat", exact: true }).click();
  await page.getByRole("textbox", { name: "Message input" }).fill("/tools");
  await page.getByRole("button", { name: "Send message" }).click();
  const stop = page.getByRole("button", { name: "Stop generating" });
  await expect(stop).toBeVisible();
  await expect.poll(async () => {
    if (!sends.length) return;
    const session = await page.request.get(sends[0]!.replace(/\/messages$/, ""), {
      headers: { authorization: "Bearer local-stub-token" },
    });
    return (await session.json()).is_running;
  }, { timeout: 10_000 }).toBe(false);
  await expect(stop).toBeVisible();
  const fresh = page.waitForResponse(response => new URL(response.url()).pathname.endsWith("/bootstrap"));
  await page.clock.fastForward(45_000);
  expect((await fresh).ok()).toBe(true);
  await expect(page.getByText("Three tool steps complete.", { exact: true })).toBeVisible();
  await expect(stop).toHaveCount(0);
  expect(sends).toHaveLength(1);
});

test("loads the saved chat through bootstrap and fetches tools only on expansion", async ({ page }) => {
  const configured = Boolean(process.env.CALTRA_API_KEY && process.env.CALTRA_WORKSPACE_ID);
  test.skip(process.env.CALTRA_DEMO_MODE === "real" || configured, "Uses the local stub transcript.");

  // Keep earlier pages tied to the explicit button rather than viewport changes during tool expansion.
  await page.addInitScript(() => { Reflect.deleteProperty(window, "IntersectionObserver"); });
  const sessionReads: string[] = [];
  const toolReads: string[] = [];
  page.on("request", request => {
    const { pathname } = new URL(request.url());
    if (!pathname.startsWith(sessionPath)) return;
    const suffix = pathname.slice(sessionPath.length);
    if (request.method() === "GET" && ["", "/attachments", "/bootstrap", "/events", "/live", "/messages"].includes(suffix)) {
      sessionReads.push(suffix);
    }
    if (suffix === "/tools/list" || suffix.includes("/tools/")) toolReads.push(suffix);
  });

  const [events, bootstrap, tail] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === `${sessionPath}/events`),
    page.waitForResponse(response => new URL(response.url()).pathname === `${sessionPath}/bootstrap`),
    page.waitForResponse(response => new URL(response.url()).pathname === `${sessionPath}/messages`),
    page.goto(`/?session=${sessionId}`),
  ]);
  expect(events.headers()["x-caltra-session-bootstrap"]).toBe("1");
  expect(bootstrap.ok()).toBe(true);
  expect(new URL(tail.url()).searchParams.get("limit")).toBe("4");
  expect((await tail.json()).data).toHaveLength(4);
  expect(new URL(bootstrap.url()).searchParams.get("include_tools")).toBe("count");
  const payload = await bootstrap.json();
  expect(payload).toMatchObject({
    session: { id: sessionId, is_running: false },
    attachments: { enabled: false },
    live: { enabled: true, transport: expect.stringMatching(/^(relay|webrtc)$/) },
  });
  expect(payload.live).toHaveProperty("connection");
  expect(payload.messages.data).toHaveLength(20);
  expect(payload.messages.next_cursor).toEqual(expect.any(String));
  const savedToolMessage = payload.messages.data.find((message: { id: string }) => message.id === echoMessageId);
  expect(savedToolMessage).toMatchObject({ tool_call_count: 1 });
  expect(savedToolMessage).not.toHaveProperty("tool_calls");

  const messages = page.locator("[data-slot=aui_thread-viewport] [data-role]");
  await expect(messages).toHaveCount(20);
  await expect(page.getByRole("textbox", { name: "Message input", exact: true })).toBeEnabled();
  expect(sessionReads).toEqual(["/events", "/bootstrap", "/messages", ""]);
  expect(toolReads).toEqual([]);

  const echo = messages.filter({ hasText: /Saved message 58\b/ });
  const [summaries] = await Promise.all([
    page.waitForRequest(request => new URL(request.url()).pathname === `${sessionPath}/tools/list`),
    echo.getByRole("button", { name: "1 tool call", exact: true }).click(),
  ]);
  expect(summaries.postDataJSON()).toEqual({ message_ids: [echoMessageId] });
  const tool = echo.getByRole("button", { name: /demo\.echo/ });
  await expect(tool).toBeVisible();
  expect(toolReads).toEqual(["/tools/list"]);
  await tool.click();
  await expect(echo.getByText(/Lazy details loaded/)).toBeVisible();
  expect(toolReads).toEqual(["/tools/list", `/messages/${echoMessageId}/tools/saved-tool-57`]);
  expect(sessionReads).toEqual(["/events", "/bootstrap", "/messages", ""]);

  const [earlier] = await Promise.all([
    page.waitForRequest(request => new URL(request.url()).pathname === `${sessionPath}/messages`),
    page.getByRole("button", { name: "Load older messages", exact: true }).click(),
  ]);
  expect(new URL(earlier.url()).searchParams.get("cursor")).toBe(payload.messages.next_cursor);
  await expect(messages).toHaveCount(40);
  expect(sessionReads).toEqual(["/events", "/bootstrap", "/messages", "", "/messages"]);
});

test("submits before event headers and restores a completed reply from the post-subscription tail", async ({ page }) => {
  test.skip(process.env.CALTRA_DEMO_MODE !== "stub", "Exercises only the isolated demo server.");
  await page.goto(`/?session=${sessionId}`);
  await page.getByRole("button", { name: "Chats", exact: true }).click();
  await page.getByRole("button", { name: "New chat", exact: true }).click();
  await expect(page.getByRole("button", { name: "Start Live", exact: true })).toBeVisible();
  const gate = Promise.withResolvers<void>();
  let streamPending = false;
  const posts: string[] = [];
  await page.route("**/sessions/*/events?*", async route => {
    streamPending = true;
    await gate.promise;
    await route.continue();
  }, { times: 1 });
  page.on("request", request => {
    if (request.method() === "POST" && request.url().endsWith("/messages")) posts.push(request.postDataJSON().text);
  });
  const began = Date.now();
  try {
    await page.reload();
    await expect.poll(() => streamPending).toBe(true);
    await expect(page.getByRole("button", { name: "Start Live", exact: true })).toBeVisible();
    const input = page.getByRole("textbox", { name: "Message input", exact: true });
    const text = "/tools";
    await input.fill(text);
    const submitted = Date.now();
    const response = page.waitForResponse(item => item.request().method() === "POST" && item.url().endsWith("/messages"));
    await input.press("Enter");
    expect((await response).status()).toBe(202);
    console.log("Cold HTTP send in ms", { mountToAck: Date.now() - began, enterToAck: Date.now() - submitted });
    const question = page.locator("[data-role=user]").filter({ hasText: text });
    await expect(question).toHaveCount(1);
    await expect(question).toBeInViewport();
    await input.fill("Next draft");
    const id = new URL(page.url()).searchParams.get("session");
    const read = async () => {
      const reply = await page.request.get(`/demo/stub/client/v1/sessions/${id}/messages`,
        { headers: { authorization: "Bearer local-stub-token" } });
      return (await reply.json()).data.at(-1)?.text;
    };
    await expect.poll(read, { timeout: 15_000 }).toBe("Three tool steps complete.");
    expect(posts).toEqual([text]);
    gate.resolve();
    await expect(page.getByText("Three tool steps complete.", { exact: true })).toHaveCount(1);
    await expect(question).toHaveCount(1);
    await expect(input).toHaveValue("Next draft");
    await expect(input).toBeFocused();
    expect(posts).toEqual([text]);
  } finally { gate.resolve(); }
});

for (const width of [390, 1280]) {
  test(`renders a saved transcript before stream admission and keeps its position during catch-up at ${width}px`, async ({ page }) => {
    test.skip(process.env.CALTRA_DEMO_MODE !== "stub", "Uses the local stub transcript.");
    await page.setViewportSize({ width, height: 800 });
    const admission = Promise.withResolvers<void>();
    const tail = Promise.withResolvers<void>();
    await page.route(`**/sessions/${sessionId}/events?*`, async route => {
      await admission.promise;
      await route.continue();
    });
    await page.route(`**/sessions/${sessionId}/messages?*`, async route => {
      await tail.promise;
      await route.continue();
    });
    const latestUser = page.locator("[data-role=user]").last();
    const offset = () => latestUser.evaluate(element => element.getBoundingClientRect().top -
      element.closest("[data-slot=aui_thread-viewport]")!.getBoundingClientRect().top);
    try {
      await page.goto(`/?session=${sessionId}`);
      await expect(page.locator("[data-slot=aui_thread-viewport] [data-role]")).toHaveCount(20);
      await expect(latestUser).toBeInViewport();
      const input = page.getByRole("textbox", { name: "Message input", exact: true });
      await input.fill("Keep my draft");
      const position = await offset();
      const checking = page.waitForRequest(request => new URL(request.url()).pathname === `${sessionPath}/messages`);
      admission.resolve();
      await checking;
      await expect(latestUser).toBeInViewport();
      expect(Math.abs(await offset() - position)).toBeLessThan(3);
      const caughtUp = page.waitForResponse(response => new URL(response.url()).pathname === `${sessionPath}/messages`);
      tail.resolve();
      await caughtUp;
      await expect(page.getByRole("button", { name: "Start Live", exact: true })).toBeVisible();
      await expect(input).toHaveValue("Keep my draft");
      await expect(input).toBeFocused();
      expect(Math.abs(await offset() - position)).toBeLessThan(3);
    } finally { admission.resolve(); tail.resolve(); }
  });
}

for (const { width, saved } of [{ width: 390, saved: true }, { width: 1280, saved: true }, { width: 390, saved: false }, { width: 1280, saved: false }]) {
  test(`sends from a cold composer and keeps the new turn anchored through ${saved ? "saved" : "empty"} bootstrap at ${width}px`, async ({ page }) => {
    test.skip(process.env.CALTRA_DEMO_MODE !== "stub", "Exercises the isolated demo server.");
    await page.setViewportSize({ width, height: 800 });
    await page.goto(`/?session=${sessionId}`);
    await expect(page.locator("[data-slot=aui_thread-viewport] [data-role]")).toHaveCount(20);
    await page.getByRole("button", { name: "Chats", exact: true }).click();
    await page.getByRole("button", { name: "New chat", exact: true }).click();
    // Use a private chat so the shared sample always stays read-only.
    const input = page.getByRole("textbox", { name: "Message input", exact: true });
    const stop = page.getByRole("button", { name: "Stop generating", exact: true });
    if (saved) {
      await input.fill("Save previous steps");
      await input.press("Enter");
      await expect(stop).toBeVisible();
      await expect(stop).toBeHidden({ timeout: 15_000 });
    } else {
      await expect(page.getByRole("button", { name: "Start Live", exact: true })).toBeVisible();
    }
    const bootstrap = Promise.withResolvers<void>();
    const post = Promise.withResolvers<void>();
    const requests: string[] = [];
    // Keep an idle transcript that predates the new message.
    await page.route("**/sessions/*/bootstrap?*", async route => {
      const response = await route.fetch();
      await bootstrap.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    await page.route("**/sessions/*/messages", async route => {
      if (route.request().method() === "POST") {
        requests.push(route.request().postDataJSON().text);
        await post.promise;
      }
      await route.continue();
    });
    try {
      await page.reload();
      const skeleton = page.locator("[data-slot=aui_thread-history-skeleton]");
      await expect(skeleton).toBeVisible();
      await expect(input).toBeInViewport();
      await input.fill("/queued");
      await expect(page.getByRole("button", { name: "Send message", exact: true })).toBeEnabled();
      await input.press("Enter");
      const viewport = page.locator("[data-slot=aui_thread-viewport]");
      const user = viewport.locator("[data-role=user]").filter({ hasText: "/queued" });
      const offset = () => user.evaluate(element => element.getBoundingClientRect().top -
        element.closest("[data-slot=aui_thread-viewport]")!.getBoundingClientRect().top);
      await expect.poll(() => requests).toEqual(["/queued"]);
      await expect(user).toHaveText("/queued");
      await expect(skeleton).toHaveCount(0);
      await expect(user).toBeInViewport();
      // assistant-ui measures its reserved space on the next animation frame.
      const settle = () => input.evaluate(() => new Promise(resolve =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(0)))));
      await settle();
      const settled = await offset();
      expect(Math.abs(settled)).toBeLessThan(2);
      await input.fill("Draft for later");
      if (!saved) post.resolve();
      bootstrap.resolve();
      await expect(page.getByRole("button", { name: "Start Live", exact: true })).toBeVisible();
      if (saved) await expect(viewport.getByText("Save previous steps", { exact: true })).toHaveCount(1);
      await expect(input).toBeFocused();
      await expect(input).toHaveValue("Draft for later");
      await settle();
      expect(Math.abs(await offset() - settled)).toBeLessThan(2);
      await input.fill("");
      post.resolve();
      await expect(viewport.locator("[data-slot=aui_assistant-message-indicator]").last()).toBeVisible();
      expect(Math.abs(await offset() - settled)).toBeLessThan(2);
      const answer = viewport.locator("[data-role=assistant]").last();
      await expect(page.getByRole("button", { name: "Stop generating" })).toBeVisible();
      await expect(answer).toContainText("Incoming step 1");
      expect(Math.abs(await offset() - settled)).toBeLessThan(2);
      await expect(page.getByRole("button", { name: "Stop generating" })).toBeHidden({ timeout: 15_000 });
      await expect(user).toHaveCount(1);
      expect(Math.abs(await offset() - settled)).toBeLessThan(2);
      expect(requests).toEqual(["/queued"]);
    } finally {
      post.resolve();
      bootstrap.resolve();
    }
  });
}

test("opens an authorized tool image on demand, zooms it and rechecks on reopen", async ({ page }) => {
  test.skip(process.env.CALTRA_DEMO_MODE !== "stub", "Exercises the isolated demo server.");
  const data = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 750;
    canvas.height = 980;
    const context = canvas.getContext("2d")!;
    context.fillStyle = "white";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = "black";
    context.font = "36px sans-serif";
    context.fillText("Page one", 25, 55);
    return canvas.toDataURL("image/png").split(",")[1]!;
  });
  const requests: string[] = [];
  await page.route("**/tools/saved-tool-57?*", route => {
    requests.push(new URL(route.request().url()).search);
    const result = { content: [{ type: "text", text: "**Page 1 of 2**" }], structuredContent: { name: "Private.pdf", attachment_id: "private-file-id" } };
    return route.fulfill({ json: { id: "saved-tool-57", name: "demo.echo", arguments: { attachment_id: "private-file-id", page: 1 }, status: "completed",
      result: requests.length === 1 ? { ...result, content: [...result.content, { type: "image", mimeType: "image/png", data }] } : result } });
  });
  await page.goto(`/?session=${sessionId}`);
  const echo = page.locator("[data-role=assistant]").filter({ hasText: /Saved message 58\b/ });
  await echo.getByRole("button", { name: "1 tool call", exact: true }).click();
  const trigger = echo.getByRole("button", { name: /demo\.echo/ });
  await expect(trigger).toBeVisible();
  expect(requests).toEqual([]);
  await trigger.press("Enter");
  const preview = echo.getByRole("img", { name: "**Page 1 of 2**" });
  await expect(preview).toBeVisible();
  await expect(preview).toHaveAttribute("src", /^blob:/);
  await expect(echo.getByText("Page 1 of 2")).toBeVisible();
  expect(requests).toEqual(["?include_images=true"]);
  await expect(echo).not.toContainText(data);
  await expect(echo.locator("strong").filter({ hasText: "Page 1 of 2" })).toBeVisible();
  await expect(echo).not.toContainText(/private-file-id|Private.pdf|attachment_id|structuredContent|Image details/);
  await expect(echo.locator('[data-slot="tool-fallback-args"]')).toHaveCount(0);
  await preview.click();
  const dialog = page.getByRole("dialog", { name: "Zoomed image" });
  await expect(dialog).toBeVisible();
  const close = dialog.getByRole("button", { name: "Close zoomed image" });
  await expect(close).toBeInViewport({ ratio: 1 });
  await expect(close).toBeFocused();
  const picture = dialog.getByRole("img", { name: "**Page 1 of 2**" });
  await expect(picture).toBeInViewport({ ratio: 1 });
  const image = (await picture.boundingBox())!;
  const viewport = page.viewportSize()!;
  expect(Math.abs(image.x + image.width / 2 - viewport.width / 2)).toBeLessThan(2);
  expect(Math.abs(image.y + image.height / 2 - viewport.height / 2)).toBeLessThan(2);
  expect(image.height).toBeLessThanOrEqual(viewport.height * 0.91);
  expect(image.width).toBeLessThanOrEqual(viewport.width * 0.91);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Zoomed image" })).toBeHidden();
  await expect(echo.getByRole("button", { name: "Click to zoom image" })).toBeFocused();
  await preview.click();
  await close.click();
  await expect(dialog).toBeHidden();
  await trigger.click();
  await expect(preview).toHaveCount(0);
  await trigger.click();
  await expect(echo.getByText(/Page 1 of 2/)).toBeVisible();
  await expect(preview).toHaveCount(0);
  expect(requests).toEqual(["?include_images=true", "?include_images=true"]);
});
