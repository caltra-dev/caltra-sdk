import { expect, test } from "@playwright/test";

for (const width of [390, 1280]) {
  test(`keeps empty dictation silent and Dictate beside Live at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    // Supply an inaudible stream without requesting the tester's microphone.
    await page.addInitScript(() => {
      Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
        value: async () => new AudioContext().createMediaStreamDestination().stream,
      });
    });
    await page.route("**/client/v1/sessions/*/live", route =>
      route.fulfill({ json: { enabled: true, connection: null } }));
    let messageSends = 0;
    page.on("request", request => {
      if (request.method() === "POST" && new URL(request.url()).pathname.endsWith("/messages")) messageSends++;
    });
    await page.goto("/?session=70000000-0000-4000-8000-000000000001");
    const composer = page.locator(".aui-composer-root");
    const dictate = composer.getByRole("button", { name: "Dictate", exact: true });
    const live = composer.getByRole("button", { name: "Start Live", exact: true });
    await expect(dictate).toBeVisible();
    await expect(live).toBeVisible();
    const micBounds = (await dictate.boundingBox())!;
    const liveBounds = (await live.boundingBox())!;
    const gap = liveBounds.x - (micBounds.x + micBounds.width);
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThan(24);
    expect(Math.abs(micBounds.y - liveBounds.y)).toBeLessThan(8);

    const input = composer.getByRole("textbox", { name: "Message input", exact: true });
    await input.fill("A draft to keep");
    for (const action of ["Stop dictation", "Send dictation"]) {
      await dictate.click();
      const recording = composer.getByRole("group", { name: "Dictation recording" });
      await expect(recording.locator("canvas")).toBeVisible();
      const [transcription] = await Promise.all([
        page.waitForResponse(response =>
          response.request().method() === "POST" && new URL(response.url()).pathname.endsWith("/dictation")),
        recording.getByRole("button", { name: action, exact: true }).click(),
      ]);
      expect(await transcription.json()).toEqual({ text: "" });
      await expect(dictate).toBeVisible();
      await expect(input).toBeFocused();
      await expect(input).toHaveValue("A draft to keep");
      await expect(composer.getByRole("alert")).toHaveCount(0);
      expect(messageSends).toBe(0);
    }
  });
}
