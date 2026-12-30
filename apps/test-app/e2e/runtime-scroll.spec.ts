import { expect, test } from "@playwright/test";
import type { CaltraSessionMessage } from "@caltra/client";
import { DemoQuestions } from "../src/demo/questions.js";

const sample = "/?session=70000000-0000-4000-8000-000000000001";

test.use({ launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] } });

test("keeps the user message anchored as a typed vault request resolves after streaming", async ({ page }) => {
  test.skip(process.env.CALTRA_DEMO_MODE !== "stub", "Uses the local queue simulation.");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(sample);
  await page.getByRole("button", { name: "Chats", exact: true }).click();
  await page.getByRole("button", { name: "New chat", exact: true }).click();
  const requestId = "40000000-0000-4000-8000-000000000002";
  await page.route(url => /\/sessions\/[^/]+\/(?:messages|bootstrap)$/.test(url.pathname), async route => {
    if (route.request().method() !== "GET") return route.continue();
    const response = await route.fetch();
    const result = await response.json() as { messages?: { data: CaltraSessionMessage[] }; data?: CaltraSessionMessage[] };
    const messages = result.messages?.data ?? result.data ?? [];
    const answer = messages.find(message => message.role === "assistant" && message.status === "completed" && message.text === "The total is 24 items.");
    if (answer) answer.parts = [{ type: "vault_password_request", request_id: requestId }];
    return route.fulfill({ response, json: result });
  });
  const target = Promise.withResolvers<void>();
  const replies: unknown[] = [];
  await page.route(`**/vault-password-requests/${requestId}`, async route => {
    if (route.request().method() === "POST") {
      replies.push(route.request().postDataJSON());
      return route.fulfill({ json: { status: "updated", submission_message_id: requestId } });
    }
    await target.promise;
    await route.fulfill({ json: { id: requestId, vault_item_id: requestId, status: "pending", vault_name: "Scheduling",
      label: "Daily bookings", username: "operator", origins: ["https://example.test"], expires_at: new Date(Date.now() + 60000).toISOString() } });
  });
  const input = page.getByRole("textbox", { name: "Message input", exact: true });
  const viewport = page.locator("[data-slot=aui_thread-viewport]");
  const latest = viewport.locator("[data-role=user]").last();
  const offset = () => latest.evaluate(el =>
    el.getBoundingClientRect().top - el.closest("[data-slot=aui_thread-viewport]")!.getBoundingClientRect().top);
  await input.fill("/activity");
  await input.press("Enter");
  await expect(latest).toHaveText("/activity");
  await expect(latest).toBeInViewport({ ratio: 1 });
  const initial = await offset();
  try {
    await expect(viewport.locator("[data-slot=aui_assistant-message-indicator]").last()).toBeVisible();
    expect(Math.abs(await offset() - initial)).toBeLessThan(2);
    await expect(viewport.getByText(/There are four groups of six items each/)).toBeVisible({ timeout: 15000 });
    expect(Math.abs(await offset() - initial)).toBeLessThan(2);
    await expect(page.getByText("Checking password request…")).toBeVisible({ timeout: 15000 });
    expect(Math.abs(await offset() - initial)).toBeLessThan(2);
  } finally {
    target.resolve();
  }
  const password = viewport.getByLabel("New password", { exact: true });
  const confirmation = viewport.getByLabel("Confirm new password", { exact: true });
  await expect(password).toHaveAttribute("type", "password");
  await expect(confirmation).toHaveAttribute("type", "password");
  await expect(page.getByRole("button", { name: "Stop generating", exact: true })).toBeHidden();
  expect(Math.abs(await offset() - initial)).toBeLessThan(2);
  const card = viewport.getByRole("region", { name: "Update vault password" });
  expect(await card.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThan(2);
  await input.fill("Keep this draft");
  await password.fill("fixture only");
  await confirmation.fill("fixture only ");
  await card.getByRole("button", { name: "Show new password" }).click();
  await expect(password).toHaveAttribute("type", "text");
  await expect(confirmation).toHaveAttribute("type", "password");
  await card.getByRole("button", { name: "Show password confirmation" }).click();
  await expect(confirmation).toHaveAttribute("type", "text");
  await card.getByRole("button", { name: "Hide new password" }).click();
  await expect(password).toHaveAttribute("type", "password");
  await expect(confirmation).toHaveAttribute("type", "text");
  await confirmation.press("Enter");
  await expect(card.getByRole("alert")).toBeVisible();
  expect(replies).toEqual([]);
  await confirmation.fill("fixture only");
  await expect(card.getByRole("alert")).toBeHidden();
  await card.getByRole("button", { name: "OK", exact: true }).click();
  await expect(viewport.getByText("Password updated", { exact: true })).toBeVisible();
  expect(replies).toEqual([{ password: "fixture only" }]);
  await expect(input).toHaveValue("Keep this draft");
  await expect(latest).toHaveText("/activity");
});

test("keeps the latest message anchored with a compact question above the composer", async ({ page }) => {
  test.skip(process.env.CALTRA_DEMO_MODE !== "stub", "Uses the local activity simulation.");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(sample);
  await page.getByRole("button", { name: "Chats", exact: true }).click();
  const { batch } = new DemoQuestions();
  // Keep the shared question session untouched while the private chat streams a reply.
  await page.route("**/question-batches/open", route => route.fulfill({
    json: { can_answer: true, batches: [{ id: batch.id, questions: batch.questions }] },
  }));
  await page.getByRole("button", { name: "New chat", exact: true }).click();
  const card = page.getByRole("region", { name: "Needs your input" });
  await card.getByRole("radio", { name: /North entrance/ }).click();
  const gate = card.getByRole("checkbox", { name: "Gate" });
  await expect(gate).toBeVisible();
  const skip = card.getByRole("button", { name: "Skip" });
  const before = await skip.boundingBox();
  await gate.check();
  const next = card.getByRole("button", { name: "Next", exact: true });
  await expect(next).toBeVisible();
  expect(await next.boundingBox()).toEqual(before);
  await gate.uncheck();
  await card.getByRole("button", { name: "Skip" }).click();
  const field = card.getByRole("textbox");
  await field.fill("Check the gate");
  await expect(card.getByRole("button", { name: "Done" })).toBeVisible();
  const bounds = await card.boundingBox();
  const composer = await page.locator("[data-slot=aui_composer-shell]").boundingBox();
  expect(bounds!.height).toBeLessThan(160);
  const gap = composer!.y - bounds!.y - bounds!.height;
  expect(gap).toBeGreaterThanOrEqual(0);
  expect(gap).toBeLessThanOrEqual(8);

  // Publish a private attachment in the authoritative history at completion without making a provider call.
  const imageId = "a0f98333-2439-4ad3-b7d7-12d0766ec427";
  const imageDescription = "Flat illustration of a yellow sailboat on a blue lake with mountains in the background";
  const [landscape, portrait] = await page.evaluate(() => [[960, 640], [640, 960]].map(([width, height]) => {
    const canvas = document.createElement("canvas");
    canvas.width = width!;
    canvas.height = height!;
    const context = canvas.getContext("2d")!;
    context.fillStyle = "#156097";
    context.fillRect(0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/png").split(",")[1]!;
  }));
  let standalone = false;
  const previewBytes = () => Buffer.from((standalone ? portrait : landscape)!, "base64");
  const previewReady = Promise.withResolvers<void>();
  let authorizationCount = 0;
  await page.route(`**/attachments/${imageId}/download`, route => {
    authorizationCount += 1;
    return route.fulfill({ json: { url: new URL("/proof-image.png", page.url()).href } });
  });
  await page.route("**/proof-image.png", async route => {
    await previewReady.promise;
    await route.fulfill({ contentType: "image/png", body: previewBytes() });
  });
  await page.route(url => /\/sessions\/[^/]+\/(?:messages|bootstrap)$/.test(url.pathname), async route => {
    if (route.request().method() !== "GET") return route.continue();
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    const result = await response.json() as { messages?: { data: CaltraSessionMessage[] }; data?: CaltraSessionMessage[] };
    const messages = result.messages?.data ?? result.data ?? [];
    const reply = messages.find(message => message.role === "assistant"
      && message.status === "completed" && message.text === "The total is 24 items.");
    if (reply) {
      const toolStep = messages.find(message => message.role === "assistant" && message.id !== reply.id
        && message.turn_activity?.id === reply.turn_activity?.id);
      if (toolStep) toolStep.attachments = [{ id: imageId, name: "diagram.png", media_type: "image/png", size_bytes: previewBytes().length }];
      reply.text = (standalone ? "" : reply.text + "\n\n") + "![" + imageDescription + "](attachment:" + imageId + ")";
    }
    return route.fulfill({ response, json: result });
  });

  const input = page.getByRole("textbox", { name: "Message input", exact: true });
  const viewport = page.locator("[data-slot=aui_thread-viewport]");
  const latest = viewport.locator("[data-role=user]").last();
  const offset = () => latest.evaluate(el =>
    el.getBoundingClientRect().top - el.closest("[data-slot=aui_thread-viewport]")!.getBoundingClientRect().top);
  await input.fill("/activity");
  await input.press("Enter");
  await expect(latest).toHaveText("/activity");
  // The very first message keeps the thread's top padding. Measure movement from that position.
  await expect(latest).toBeInViewport({ ratio: 1 });
  const initial = await offset();
  await expect(viewport.locator("[data-slot=aui_assistant-message-indicator]").last()).toBeVisible();
  expect(Math.abs(await offset() - initial)).toBeLessThan(2);
  const stop = page.getByRole("button", { name: "Stop generating", exact: true });
  await expect(stop).toBeVisible();
  await expect(viewport.getByText(/There are four groups of six items each/)).toBeVisible({ timeout: 15000 });
  expect(Math.abs(await offset() - initial)).toBeLessThan(2);
  await expect(stop).toBeHidden({ timeout: 15000 });
  await expect(viewport.getByText("The total is 24 items.")).toBeVisible();
  const skeleton = viewport.locator('[data-slot="caltra-image-skeleton"]');
  const download = viewport.getByRole("link", { name: "Download diagram.png" });
  try {
    await expect(skeleton).toBeVisible();
    await expect(download).toHaveCount(0);
    expect(Math.abs(await offset() - initial)).toBeLessThan(2);
  } finally {
    previewReady.resolve();
  }
  const attachment = viewport.getByRole("img", { name: imageDescription });
  await expect(skeleton).toHaveCount(0);
  await expect(viewport.locator("[data-role=assistant] img")).toHaveCount(1);
  await expect(attachment).toBeVisible();
  await expect(attachment).toHaveAttribute("src", /^blob:/);
  await expect(download).toBeVisible();
  const image = (await attachment.boundingBox())!;
  const action = (await download.boundingBox())!;
  expect(image.width).toBeGreaterThan(240);
  expect(image.width / image.height).toBeCloseTo(1.5, 1);
  expect(action.width).toBeGreaterThanOrEqual(44);
  expect(action.x + action.width).toBeLessThan(image.x + image.width);
  expect(action.x).toBeGreaterThan(image.x + image.width / 2);
  expect(action.y).toBeGreaterThan(image.y);
  expect(action.y + action.height).toBeLessThan(image.y + image.height / 2);
  expect(Math.abs(await offset() - initial)).toBeLessThan(2);
  const beforeDownload = authorizationCount;
  const downloadEvent = page.waitForEvent("download");
  await download.click();
  expect((await downloadEvent).suggestedFilename()).toBe("diagram.png");
  expect(authorizationCount).toBe(beforeDownload + 1);
  await expect(page.getByRole("dialog", { name: "Zoomed image" })).toHaveCount(0);
  const zoom = viewport.getByRole("button", { name: "Click to zoom image" });
  await zoom.press("Enter");
  const overlay = page.getByRole("dialog", { name: "Zoomed image" });
  await expect(overlay.getByRole("button", { name: "Close zoomed image" })).toBeInViewport({ ratio: 1 });
  await expect(overlay.getByRole("img")).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Escape");
  await expect(field).toHaveValue("Check the gate");

  await page.setViewportSize({ width: 1280, height: 900 });
  await expect.poll(async () => (await attachment.boundingBox())?.width ?? 0).toBeGreaterThanOrEqual(440);
  const desktop = (await attachment.boundingBox())!;
  expect(desktop.width).toBeLessThanOrEqual(480);
  expect(desktop.width / desktop.height).toBeCloseTo(1.5, 1);
  const assistantMessage = viewport.locator("[data-role=assistant]").last();
  const copy = assistantMessage.getByRole("button", { name: "Copy", exact: true });
  await expect(copy).toBeEnabled();

  standalone = true;
  await page.reload();
  await expect(viewport.getByText("The total is 24 items.")).toHaveCount(0);
  await expect(attachment).toBeVisible();
  await expect(copy).toBeHidden();
  const portraitBox = (await attachment.boundingBox())!;
  const portraitAction = (await download.boundingBox())!;
  expect(portraitBox.height).toBeLessThanOrEqual(384);
  expect(portraitBox.width / portraitBox.height).toBeCloseTo(2 / 3, 1);
  expect(portraitAction.x).toBeGreaterThan(portraitBox.x + portraitBox.width / 2);
  expect(portraitAction.x + portraitAction.width).toBeLessThan(portraitBox.x + portraitBox.width);
  expect(portraitAction.y).toBeGreaterThan(portraitBox.y);
  expect(portraitAction.y + portraitAction.height).toBeLessThan(portraitBox.y + portraitBox.height / 2);
});

test("opening demo settings preserves an active turn", async ({ page }) => {
  await page.goto(sample);
  await page.getByRole("button", { name: "Chats", exact: true }).click();
  await page.getByRole("button", { name: "New chat", exact: true }).click();
  await page.getByRole("textbox", { name: "Message input", exact: true }).fill("Shared runtime check");
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect(page.getByRole("button", { name: "Stop generating", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
  await page.getByLabel("Thinking display", { exact: true }).selectOption("collapsed");
  await page.getByRole("button", { name: "Close settings" }).click();
  await expect(page.getByText("Shared runtime check", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Stop generating", exact: true })).toBeVisible();
  await expect(page.getByText("Incoming step 7: reading position preserved.", { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole("button", { name: "Stop generating", exact: true })).toHaveCount(0);
});

for (const width of [360, 1280]) {
  test(`keeps the header compact and preserves the draft when changing settings at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(sample);
    const settings = page.getByRole("button", { name: "Settings", exact: true });
    const dialog = page.getByRole("dialog", { name: "Settings" });
    const composer = page.getByRole("textbox", { name: "Message input", exact: true });
    await composer.fill("Keep this draft");
    await expect(dialog).toHaveCount(0);
    await expect(page.locator(".demo-toolbar")).toHaveCSS("height", "53px");
    const chats = page.getByRole("button", { name: "Chats", exact: true });
    await chats.click();
    await expect(page.getByRole("dialog", { name: "Chats" })).toBeVisible();
    await expect(page.locator(".demo-settings-popup")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(chats).toBeFocused();

    await settings.focus();
    await page.keyboard.press("Enter");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel("Connection")).toHaveValue("stub");
    await expect(dialog.getByLabel("Thinking display")).toHaveValue("auto");
    await expect(dialog.getByRole("button", { name: "Stream thinking" })).toBeVisible();
    await dialog.getByLabel("Language").selectOption("it");
    await dialog.getByLabel("Theme").selectOption("ocean");
    await dialog.getByLabel("Color mode").selectOption("dark");
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(settings).toBeFocused();
    await expect(page.getByRole("textbox", { name: "Messaggio", exact: true })).toHaveValue("Keep this draft");
    await expect(page.locator(".caltra-chat")).toHaveCSS("background-color", "rgb(15, 23, 42)");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBeLessThanOrEqual(800);
  });
}

for (const width of [390, 1280]) {
  test(`keeps a queued reply anchored and respects manual scrolling at ${width}px`, async ({ page }) => {
    test.skip(process.env.CALTRA_DEMO_MODE !== "stub", "Uses the local queue simulation.");
    await page.setViewportSize({ width, height: 800 });
    await page.goto(sample);
    await page.getByRole("button", { name: "Chats", exact: true }).click();
    await page.getByRole("button", { name: "New chat", exact: true }).click();
    const input = page.getByRole("textbox", { name: "Message input", exact: true });
    const stop = page.getByRole("button", { name: "Stop generating", exact: true });
    const viewport = page.locator("[data-slot=aui_thread-viewport]");
    const latest = viewport.locator("[data-role=user]").last();
    const offset = () => latest.evaluate(el =>
      el.getBoundingClientRect().top - el.closest("[data-slot=aui_thread-viewport]")!.getBoundingClientRect().top);
    const arrow = page.locator(".aui-thread-scroll-to-bottom");

    // Seed a private chat so this test never changes the shared sample transcript.
    await input.fill("Show several steps");
    await input.press("Enter");
    await expect(stop).toBeVisible();
    await expect(stop).toBeHidden({ timeout: 15_000 });

    // Keep the baseline narrow case and exercise the same turn lifecycle below
    // the floating camera on desktop. Use the private chat's own Live session.
    if (width === 1280) {
      await page.getByRole("button", { name: "Start Live", exact: true }).click();
      await page.getByRole("button", { name: "Start video" }).click({ timeout: 15_000 });
      await page.getByRole("button", { name: "Minimize video" }).click();
      await expect(page.getByLabel("Your camera")).toBeVisible();
    }

    for (const manual of [false, true]) {
      const prompt = manual ? "/queued" : "/activity";
      // Hold submission until the optimistic scroll settles. A fast local response
      // can otherwise hide a collapse between acceptance and the first token.
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      await page.route("**/sessions/*/messages", async route => {
        await gate;
        await route.continue();
      }, { times: 1 });
      try {
        await input.fill(prompt);
        await page.getByRole("button", { name: "Send message", exact: true }).click();
        await expect(stop).toBeVisible();
        await expect(latest).toHaveText(prompt);
        await expect.poll(async () => Math.abs(await offset())).toBeLessThan(2);
      } finally {
        release();
      }

      // The accepted input has no cancellable turn yet.
      await expect(stop).toBeHidden();
      await expect(viewport.locator("[data-slot=aui_assistant-message-indicator]").last()).toBeVisible();
      expect(Math.abs(await offset())).toBeLessThan(2);
      if (manual) {
        await viewport.hover();
        await page.mouse.wheel(0, -240);
        await expect(arrow).toBeVisible();
        await expect.poll(offset).toBeGreaterThan(150);
      }
      const expected = manual ? await offset() : 0;
      await expect(stop).toBeVisible();
      const answer = viewport.locator("[data-role=assistant]").last();
      const worked = answer.getByRole("button", { name: /^Worked for / });
      const tool = answer.getByRole("button", { name: /demo\.calculate/ });
      const summary = answer.getByText(/There are four groups of six items each/);
      const commentary = answer.getByText("I’ll verify the total with the calculator.");
      if (manual) {
        await expect(answer).toContainText("Incoming step 1");
        if (width === 1280) {
          await page.getByRole("button", { name: "Expand video" }).click();
          await expect(page.getByRole("dialog", { name: "Live camera" })).toHaveAttribute("data-live-view", "expanded");
          await page.getByRole("button", { name: "Minimize video" }).click();
          expect(Math.abs(await offset() - expected)).toBeLessThan(2);
        }
      } else {
        await expect(summary).toBeVisible();
        expect(Math.abs(await offset())).toBeLessThan(2);
        await expect(commentary).toBeVisible();
        await expect(tool).toBeVisible();
        await expect(answer.getByText("The total is 24 items.")).toHaveCount(0);
        await expect(worked).toHaveCount(0);
        await expect(stop).toBeVisible();
        expect(Math.abs(await offset())).toBeLessThan(2);
        await expect(answer).toContainText("The total is 24 items.");
        await expect(tool).toBeVisible();
      }
      expect(Math.abs(await offset() - expected)).toBeLessThan(2);
      await expect(stop).toBeHidden();
      expect(Math.abs(await offset() - expected)).toBeLessThan(2);
      if (!manual) {
        await expect(worked).toHaveAttribute("aria-expanded", "false");
        await expect(summary).toBeHidden();
        await expect(commentary).toBeHidden();
        await expect(tool).toBeHidden();
        await expect(answer.getByText("The total is 24 items.")).toBeVisible();
        expect(Math.abs(await offset())).toBeLessThan(2);
        await worked.press("Enter");
        await expect(summary).toBeVisible();
        await expect(commentary).toBeVisible();
        await expect(tool).toBeVisible();
        await expect(answer.getByText("The total is 24 items.")).toBeVisible();
        await worked.click();
      } else {
        await arrow.click();
        // Returning to the latest content uses assistant-ui's sticky footer
        // tolerance. Top alignment applies until the reader scrolls manually.
        await expect.poll(offset).toBeLessThan(expected - 100);
        await expect(latest).toBeInViewport({ ratio: 1 });
        await expect(answer).toBeInViewport({ ratio: 1 });
        const composerTop = await input.evaluate(el => el.getBoundingClientRect().top);
        expect(await answer.evaluate(el => el.getBoundingClientRect().bottom)).toBeLessThan(composerTop);
      }
      await expect(arrow).toBeHidden();
    }
    if (width === 1280) await page.getByRole("button", { name: "End the call" }).click();
  });
}
