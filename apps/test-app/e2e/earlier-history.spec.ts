import { expect, test, type Page } from "@playwright/test";

const sample = "/?session=70000000-0000-4000-8000-000000000001";

// CaltraChat renders the native assistant-ui Thread; these are its stable data-slot and data-role hooks.
function chat(page: Page) {
  return {
    viewport: page.locator("[data-slot=aui_thread-viewport]"),
    messages: page.locator("[data-slot=aui_thread-viewport] [data-role]"),
    earlier: page.locator("[data-slot=caltra-earlier-history]"),
    loading: page.locator("[data-slot=caltra-earlier-history] [role=status]"),
  };
}

for (const width of [390, 1280]) test(`scrolling up loads earlier pages without moving the reader at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 844 });
  await page.goto(sample);
  const { viewport, messages, earlier, loading } = chat(page);
  await expect(messages).toHaveCount(20);
  await expect(page.getByRole("button", { name: "Load older messages", exact: true })).toHaveCount(0);
  await expect.poll(() => viewport.evaluate(el => el.scrollTop)).toBeGreaterThan(100);
  await page.getByRole("textbox", { name: "Message input", exact: true }).fill("Preserve this draft");
  await viewport.hover();
  await page.mouse.wheel(0, -10_000);
  await expect.poll(() => viewport.evaluate(el => el.scrollTop)).toBeLessThan(120);
  const anchor = page.getByText("Saved message 42", { exact: false });
  const offset = () => anchor.evaluate(el => el.getBoundingClientRect().top - document.querySelector("[data-slot=aui_thread-viewport]")!.getBoundingClientRect().top);
  const before = await offset();
  await expect(loading).toHaveText("Loading older messages…");
  expect(await earlier.evaluate(el => el.getBoundingClientRect().bottom)).toBeLessThanOrEqual(
    await messages.first().evaluate(el => el.getBoundingClientRect().top),
  );
  await expect.poll(() => messages.count()).toBeGreaterThanOrEqual(40);
  await expect.poll(async () => Math.abs(await offset() - before)).toBeLessThan(3);
  await expect(page.getByRole("textbox", { name: "Message input", exact: true })).toHaveValue("Preserve this draft");
  await viewport.hover();
  await page.mouse.wheel(0, -10_000);
  // User turns render as one plain paragraph, so match the start of the first message.
  await expect(page.getByText(/^Saved message 1\b/)).toBeAttached();
  await expect(earlier).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("failed history waits for Retry while preserving loaded messages", async ({ page }) => {
  await page.goto(sample);
  const { viewport, messages } = chat(page);
  await expect(messages).toHaveCount(20);
  let failNext = true;
  await page.route("**/client/v1/sessions/*/messages?*", async route => {
    if (new URL(route.request().url()).searchParams.has("cursor") && failNext) {
      failNext = false;
      await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "History unavailable" }) });
    } else await route.continue();
  });
  await viewport.evaluate(el => el.scrollTo({ top: 0, behavior: "instant" }));
  await expect(page.getByRole("alert")).toContainText("Older messages could not be loaded");
  await viewport.evaluate(el => el.scrollTo({ top: 50, behavior: "instant" }));
  await expect(messages).toHaveCount(20);
  await page.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(messages).toHaveCount(40);
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("without IntersectionObserver the native LoadEarlier primitive loads on request", async ({ page }) => {
  // Scroll loading needs IntersectionObserver; without it the chat falls back to the native button.
  await page.addInitScript(() => { Reflect.deleteProperty(window, "IntersectionObserver"); });
  await page.goto(sample);
  const { messages } = chat(page);
  await expect(messages).toHaveCount(20);
  await expect(page.getByText("Saved message 21", { exact: false })).toHaveCount(0);
  await page.getByRole("button", { name: "Load older messages", exact: true }).click();
  await expect(page.getByText("Saved message 21", { exact: false })).toBeAttached();
  await expect(messages).toHaveCount(40);
});
