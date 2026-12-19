import { expect, test } from "@playwright/test";

const sessionId = "70000000-0000-4000-8000-000000000001";
const echoMessageId = "80000000-0000-4000-8000-000000000058";
const sessionPath = `/demo/stub/client/v1/sessions/${sessionId}`;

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

  const [events, bootstrap] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === `${sessionPath}/events`),
    page.waitForResponse(response => new URL(response.url()).pathname === `${sessionPath}/bootstrap`),
    page.goto(`/?session=${sessionId}`),
  ]);
  expect(events.headers()["x-caltra-session-bootstrap"]).toBe("1");
  expect(bootstrap.ok()).toBe(true);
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
  expect(sessionReads).toEqual(["/events", "/bootstrap"]);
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
  expect(sessionReads).toEqual(["/events", "/bootstrap"]);

  const [earlier] = await Promise.all([
    page.waitForRequest(request => new URL(request.url()).pathname === `${sessionPath}/messages`),
    page.getByRole("button", { name: "Load older messages", exact: true }).click(),
  ]);
  expect(new URL(earlier.url()).searchParams.get("cursor")).toBe(payload.messages.next_cursor);
  await expect(messages).toHaveCount(40);
  expect(sessionReads).toEqual(["/events", "/bootstrap", "/messages"]);
});
