import { expect, test } from "@playwright/test";

// Chromium's fake devices give a real microphone (a beep) and camera, so the SDK's AudioWorklet,
// relay WebSocket and JPEG capture run for real against the local stub relay.
test.use({
  launchOptions: { args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "--autoplay-policy=no-user-gesture-required"] },
  permissions: ["microphone", "camera"],
});

const session = "/?session=70000000-0000-4000-8000-000000000001";

test("runs a stub Gemini Live call with camera and keeps voice controls independent", async ({ page }) => {
  test.skip(process.env.CALTRA_DEMO_MODE === "real", "Uses the local stub relay.");
  const relayFrames: number[] = [];
  page.on("websocket", socket => {
    if (!socket.url().endsWith("/relay")) return;
    socket.on("framesent", frame => { if (typeof frame.payload !== "string") relayFrames.push(frame.payload[0]!); });
  });
  await page.goto(session);
  const composer = page.locator(".aui-composer-root");
  await composer.getByRole("button", { name: "Start Live", exact: true }).click();
  const video = page.getByRole("button", { name: "Start video" });
  await expect(video).toBeEnabled({ timeout: 15_000 });
  await expect(page.getByRole("button", { name: "Turn the microphone off" })).toBeEnabled();
  await video.click();
  await expect(page.getByLabel("Your camera")).toBeVisible();
  await expect(page.getByRole("button", { name: "Stop video" })).toHaveAttribute("aria-pressed", "true");
  // Audio (0x01) and at least one camera frame (0x02) reach the relay.
  await expect.poll(() => relayFrames.includes(0x02), { timeout: 5_000 }).toBe(true);
  expect(relayFrames).toContain(0x01);
  await page.getByRole("button", { name: "Turn the microphone off" }).click();
  await expect(page.getByRole("button", { name: "Stop video" })).toBeVisible();
  await page.getByRole("button", { name: "Stop video" }).click();
  await expect(page.getByLabel("Your camera")).toBeHidden();
  await page.getByRole("button", { name: "End the call" }).click();
  await expect(composer.getByRole("button", { name: "Start Live", exact: true })).toBeEnabled();
});

test("shows the runtime's Live model and keeps GPT Live voice only", async ({ page }) => {
  test.skip(process.env.CALTRA_DEMO_MODE === "real", "Uses the local stub relay.");
  await page.goto(session);
  await page.getByRole("button", { name: "Settings" }).click();
  const model = page.getByRole("combobox", { name: "Live model" });
  await expect(model).toHaveValue("gemini-4-live");
  await expect(page.getByText("Runtime reports:")).toContainText("gemini-4-live");
  await model.selectOption("gpt-live-1.1");
  await expect(page.getByText("Runtime reports:")).toContainText("gpt-live-1.1");
  // The API accepts the camera setting only on Gemini Live.
  await expect(page.getByRole("checkbox", { name: "Allow camera (Gemini Live)" })).toBeDisabled();
  await page.getByRole("button", { name: "Close settings" }).click();
  await page.locator(".aui-composer-root").getByRole("button", { name: "Start Live", exact: true }).click();
  // The stub refuses WebRTC; WebRTC's own close handling may replace the stub's message with "connection was lost".
  await expect(page.getByRole("alert")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole("button", { name: "Start video" })).toHaveCount(0);
  // Leave the shared stub on Gemini Live for other specs.
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("combobox", { name: "Live model" }).selectOption("gemini-4-live");
  await expect(page.getByText("Runtime reports:")).toContainText("gemini-4-live");
  await expect(page.getByRole("checkbox", { name: "Allow camera (Gemini Live)" })).toBeEnabled();
});

for (const viewport of [{ width: 1280, height: 800 }, { width: 375, height: 812 }]) {
  test(`shows the camera preview above the call bar at ${viewport.width} px`, async ({ page }) => {
    test.skip(process.env.CALTRA_DEMO_MODE === "real", "Uses the local stub relay.");
    await page.setViewportSize(viewport);
    await page.goto(session);
    await page.locator(".aui-composer-root").getByRole("button", { name: "Start Live", exact: true }).click();
    const video = page.getByRole("button", { name: "Start video" });
    await expect(video).toBeEnabled({ timeout: 15_000 });
    await video.click();
    const preview = page.getByLabel("Your camera");
    await expect(preview).toBeVisible();
    const box = (await preview.boundingBox())!;
    const bar = await Promise.all(["Turn the microphone off", "Stop video", "End the call"].map(async name => (await page.getByRole("button", { name }).boundingBox())!));
    // Every control sits below the preview, and the preview stays small and centred over them.
    for (const control of bar) expect(control.y).toBeGreaterThanOrEqual(box.y + box.height);
    expect(box.width).toBeLessThanOrEqual(161);
    const barCentre = (Math.min(...bar.map(control => control.x)) + Math.max(...bar.map(control => control.x + control.width))) / 2;
    expect(Math.abs(box.x + box.width / 2 - barCentre)).toBeLessThan(box.width / 2);
    await page.screenshot({ path: test.info().outputPath(`preview-${viewport.width}.png`) });
    await page.getByRole("button", { name: "End the call" }).click();
  });
}
