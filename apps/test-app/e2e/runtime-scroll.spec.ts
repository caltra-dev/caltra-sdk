import { expect, test } from "@playwright/test";

const sample = "/?session=70000000-0000-4000-8000-000000000001";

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
