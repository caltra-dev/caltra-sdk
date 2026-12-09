import { expect, test } from "@playwright/test";

test("shows the packaged compaction indicator and leaves a divider above the reply", async ({ page, context }, testInfo) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: "reduce", colorScheme: "light" });
  await page.goto("/?session=70000000-0000-4000-8000-000000000001");
  await page.getByRole("button", { name: "Chats", exact: true }).click();
  await page.getByRole("button", { name: "New chat", exact: true }).click();
  await page.getByRole("textbox", { name: "Message input", exact: true }).fill("/compact");
  await page.getByRole("button", { name: "Send message", exact: true }).click();

  const compaction = page.locator(".caltra-compaction-status");
  const label = compaction.locator(".caltra-compaction-status__label");
  const reply = page.locator('[data-slot="aui_assistant-message-root"]').filter({ has: compaction });
  await expect(compaction).toHaveAttribute("data-state", "in_progress");
  await expect(label).toHaveText("Summarizing earlier messages…");
  await expect(compaction).toHaveCSS("display", "grid");
  await expect(compaction.locator(".caltra-compaction-status__pulse")).toHaveCSS("animation-name", "none");
  await expect(reply.locator('[data-slot="aui_assistant-message-indicator"]')).toBeHidden();
  const readingPosition = await compaction.elementHandle();
  await reply.screenshot({ path: testInfo.outputPath("compaction-loading.png") });

  await expect(compaction).toHaveAttribute("data-state", "completed", { timeout: 10_000 });
  expect(await readingPosition?.evaluate(el => el.isConnected && el.getAttribute("data-state") === "completed")).toBe(true);
  await expect(label).toHaveText("Earlier messages summarized");
  await expect(compaction.locator(".caltra-compaction-status__pulse")).toHaveCount(0);
  await expect(reply.getByText("Ready to continue.", { exact: true })).toBeVisible();
  await reply.screenshot({ path: testInfo.outputPath("compaction-divider.png") });
  await reply.getByRole("button", { name: "Copy", exact: true }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("Ready to continue.");

  await page.reload();
  await expect(compaction).toHaveAttribute("data-state", "completed");
  await expect(compaction.getByRole("status")).toBeEmpty();
});
