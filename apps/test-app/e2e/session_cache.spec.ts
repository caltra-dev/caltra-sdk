import { expect, test, type Page, type Route } from "@playwright/test";
import type { CaltraSessionMessage } from "@caltra/client";

const sampleId = "70000000-0000-4000-8000-000000000001";
const sampleUrl = `/?session=${sampleId}`;
const bootstrapPath = `/demo/stub/client/v1/sessions/${sampleId}/bootstrap`;
const questionText = "Help me finish this installation record.";
const newMessage: CaltraSessionMessage = {
  id: "80000000-0000-4000-8000-000000000061",
  role: "user",
  status: "completed",
  text: "A new message arrived while this chat was closed.",
  created_at: "2026-10-21T12:01:00.000Z",
};

const configured = Boolean(process.env.CALTRA_API_KEY && process.env.CALTRA_WORKSPACE_ID);
test.skip(process.env.CALTRA_DEMO_MODE === "real" || configured, "Uses the local stub transcripts.");

async function selectChat(page: Page, title: string) {
  await page.getByRole("button", { name: "Chats", exact: true }).click();
  await page.getByRole("navigation", { name: "Saved chats" }).getByRole("button", { name: title }).click();
}

function chat(page: Page) {
  const viewport = page.locator("[data-slot=aui_thread-viewport]");
  return {
    viewport,
    messages: viewport.locator("[data-role]"),
    skeleton: viewport.locator("[data-slot=aui_thread-history-skeleton]"),
    input: page.getByRole("textbox", { name: "Message input", exact: true }),
    send: page.getByRole("button", { name: "Send message", exact: true }),
  };
}

/** Hold the next sample bootstrap while leaving the real stub's event stream open. */
async function holdBootstrap(page: Page, respond: (route: Route) => Promise<void> = route => route.continue()) {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route(url => url.pathname === bootstrapPath, async route => {
    await gate;
    await respond(route);
  }, { times: 1 });
  return release;
}

function waitForBootstrap(page: Page) {
  return page.waitForRequest(request => new URL(request.url()).pathname === bootstrapPath);
}

test("switching back restores history and reading position while chat refreshes", async ({ page }) => {
  // Use the native manual history control to load exactly one earlier page.
  await page.addInitScript(() => { Reflect.deleteProperty(window, "IntersectionObserver"); });
  await page.goto(sampleUrl);
  const { viewport, messages, skeleton, input, send } = chat(page);
  await expect(messages).toHaveCount(20);
  await page.getByRole("button", { name: "Load older messages", exact: true }).click();
  await expect(messages).toHaveCount(40);

  const anchor = viewport.getByText(/^Saved message 30\b/);
  await anchor.scrollIntoViewIfNeeded();
  await expect(anchor).toBeInViewport();
  const anchorOffset = () => anchor.evaluate(element => {
    const scrollport = element.closest("[data-slot=aui_thread-viewport]")!;
    return element.getBoundingClientRect().top - scrollport.getBoundingClientRect().top;
  });
  const savedOffset = await anchorOffset();

  await selectChat(page, "Session questions");
  await expect(viewport.getByText(questionText, { exact: true })).toBeVisible();
  await expect(anchor).toHaveCount(0);

  // The tail must see the same saved row as the returning bootstrap.
  await page.route(url => url.pathname === bootstrapPath.replace("/bootstrap", "/messages") && url.searchParams.get("limit") === "4", async route => {
    const response = await route.fetch();
    const tail = await response.json();
    tail.data = [...tail.data.slice(1), newMessage];
    await route.fulfill({ response, json: tail });
  }, { times: 1 });
  const release = await holdBootstrap(page, async route => {
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    const bootstrap = await response.json();
    // Keep the stub's newest page size and advance its offset cursor by one record.
    bootstrap.messages.data = [...bootstrap.messages.data.slice(1), newMessage];
    bootstrap.messages.next_cursor = String(Number(bootstrap.messages.next_cursor) + 1);
    await route.fulfill({ response, json: bootstrap });
  });

  try {
    await Promise.all([waitForBootstrap(page), selectChat(page, "Sample history")]);
    await expect(messages).toHaveCount(40);
    await expect(skeleton).toHaveCount(0);
    await expect(anchor).toBeInViewport();
    await expect.poll(async () => Math.abs(await anchorOffset() - savedOffset)).toBeLessThan(3);
    await expect(viewport.getByText(questionText, { exact: true })).toHaveCount(0);
    await expect(viewport.getByText(newMessage.text, { exact: true })).toHaveCount(0);

    // The restored transcript is read-only. A new POST authorizes its own input.
    await input.fill("Wait for the refreshed chat");
    await expect(send).toBeEnabled();
  } finally {
    release();
  }

  await expect(send).toBeEnabled();
  await expect(input).toHaveValue("Wait for the refreshed chat");
  await expect(messages.last()).toContainText(newMessage.text);
  await expect(messages).toHaveCount(41);
  await expect(viewport.getByText(/^Saved message 41\b/)).toHaveCount(1);
  await expect(viewport.getByText(newMessage.text, { exact: true })).toHaveCount(1);
  await expect(viewport.getByText(/^Saved message 21\b/)).toHaveCount(1);
  await expect(viewport.getByText(/^Saved message 60\b/)).toHaveCount(1);
  await expect(viewport.getByText(questionText, { exact: true })).toHaveCount(0);
  await expect(anchor).toBeInViewport();
  await expect.poll(async () => Math.abs(await anchorOffset() - savedOffset)).toBeLessThan(3);
});

test("a second switch during revalidation keeps the saved bottom and discards the previous draft", async ({ page }) => {
  await page.goto(sampleUrl);
  const { viewport, messages, input } = chat(page);
  await expect(messages).toHaveCount(20);
  const last = viewport.getByText(/^Saved message 60\b/);
  await expect(last).toBeInViewport();
  await input.fill("Unsent sample draft");
  await selectChat(page, "Session questions");
  await expect(viewport.getByText(questionText, { exact: true })).toBeVisible();
  const release = await holdBootstrap(page, route => route.abort());
  try {
    await Promise.all([waitForBootstrap(page), selectChat(page, "Sample history")]);
    await expect(input).toHaveValue("");
    await expect(last).toBeInViewport();
    await selectChat(page, "Session questions");
    await expect(viewport.getByText(questionText, { exact: true })).toBeVisible();
    await expect(last).toHaveCount(0);
    const finish = await holdBootstrap(page);
    try {
      await Promise.all([waitForBootstrap(page), selectChat(page, "Sample history")]);
      await expect(messages).toHaveCount(20);
      await expect(last).toBeInViewport();
      await expect(viewport.getByText(questionText, { exact: true })).toHaveCount(0);
    } finally { finish(); }
  } finally { release(); }
});

test("access denial clears the cached transcript before the next switch", async ({ page }) => {
  await page.goto(sampleUrl);
  const { viewport, messages, skeleton } = chat(page);
  await expect(messages).toHaveCount(20);
  await selectChat(page, "Session questions");
  await expect(viewport.getByText(questionText, { exact: true })).toBeVisible();

  const deny = await holdBootstrap(page, route => route.fulfill({
    status: 403,
    json: { error: "Session access denied" },
  }));
  try {
    await Promise.all([waitForBootstrap(page), selectChat(page, "Sample history")]);
    await expect(messages).toHaveCount(20);
  } finally {
    deny();
  }
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(messages).toHaveCount(0);

  await selectChat(page, "Session questions");
  await expect(viewport.getByText(questionText, { exact: true })).toBeVisible();
  const release = await holdBootstrap(page);
  try {
    await Promise.all([waitForBootstrap(page), selectChat(page, "Sample history")]);
    await expect(skeleton).toBeVisible();
    await expect(messages).toHaveCount(0);
  } finally {
    release();
  }
  await expect(messages).toHaveCount(20);
});

test("revoking access removes the open question and session controls while the draft stays local", async ({ page }) => {
  await page.goto(sampleUrl);
  const { messages, input, send } = chat(page);
  await expect(messages).toHaveCount(20);
  await selectChat(page, "Session questions");
  const question = page.getByRole("region", { name: "Needs your input" });
  await expect(question).toBeVisible();
  await input.fill("Keep private");
  await page.route("**/sessions/*/messages", route => route.fulfill({
    status: 403, json: { error: "Session access denied" },
  }), { times: 1 });
  await input.press("Enter");
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(question).toHaveCount(0);
  await expect(messages).toHaveCount(0);
  await expect(input).toHaveValue("Keep private");
  await expect(send).toBeDisabled();
  await expect(page.getByRole("button", { name: "Start Live", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Add Attachment", exact: true })).toHaveCount(0);
});

test("reloading the demo starts with a cold transcript", async ({ page }) => {
  await page.goto(sampleUrl);
  const { messages, skeleton } = chat(page);
  await expect(messages).toHaveCount(20);

  const release = await holdBootstrap(page);
  try {
    await Promise.all([waitForBootstrap(page), page.reload()]);
    await expect(skeleton).toBeVisible();
    await expect(messages).toHaveCount(0);
  } finally {
    release();
  }
  await expect(messages).toHaveCount(20);
});
