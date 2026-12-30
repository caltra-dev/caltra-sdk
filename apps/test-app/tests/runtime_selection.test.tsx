// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import type { CaltraSession } from "@caltra/client";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../src/app.js";
import { DemoSettingsDialog } from "../src/components/ui/demo_settings.js";
import { SuccessToastProvider } from "../src/components/success_toast.js";

vi.mock("../src/components/browser_drawer.js", () => ({
  BrowserDrawer: () => <button type="button">Browser</button>,
}));
vi.mock("../src/components/chat.js", () => ({
  Chat: ({ session, connectionSettings }: { session: CaltraSession; connectionSettings: ReactNode }) => <>
    <DemoSettingsDialog>{connectionSettings}</DemoSettingsDialog>
    <h1>{session.title}</h1>
    <input aria-label="Draft" />
  </>,
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

it("uses separate chat histories and session creation targets when switching runtimes", async () => {
  const hosted = { id: "10000000-0000-4000-8000-000000000001", name: "SDK demo assistant" };
  const codex = { id: "10000000-0000-4000-8000-000000000002", name: "SDK demo Codex" };
  const timestamp = new Date().toISOString();
  const metadata = {
    auto_name: false, title_source: "manual", title_updated_at: null, agentIdentity: null,
    created_at: timestamp, external_id: null, status: "active", updated_at: timestamp,
  } as const;
  const hostedChat = { ...metadata, agent: hosted, id: "20000000-0000-4000-8000-000000000001", title: "Hosted chat" };
  const codexChat = { ...metadata, agent: codex, id: "20000000-0000-4000-8000-000000000002", title: "Codex chat" };
  const newChat = { ...metadata, agent: codex, id: "20000000-0000-4000-8000-000000000003", title: "New Codex chat" };
  const fetchImplementation = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.origin);
    switch (url.pathname) {
      case "/api/client-authorization":
        return Response.json({ authorization_code: "code", expires_at: new Date(Date.now() + 60_000).toISOString() });
      case "/caltra/v1/auth/authenticate":
        return Response.json({
          client_token: "token",
          refresh_after: new Date(Date.now() + 60_000).toISOString(),
          expires_at: new Date(Date.now() + 120_000).toISOString(),
        });
      case "/api/codex-agent":
        return Response.json(codex);
      case "/client/v1/agents/get":
        return Response.json(hosted);
      case "/client/v1/sessions":
        return Response.json(url.searchParams.has("cursor") ? { data: [codexChat], next_cursor: null }
          : { data: [hostedChat], next_cursor: "later-page" });
      case `/client/v1/agents/${codex.id}/sessions`:
        return Response.json(newChat, { status: 201 });
      default:
        throw new Error(`Unexpected request to ${url.pathname}`);
    }
  });
  vi.stubGlobal("fetch", fetchImplementation);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  window.history.replaceState(null, "", `/?session=${codexChat.id}`);
  render(<SuccessToastProvider><App realApiAvailable defaultConnection="real" /></SuccessToastProvider>);

  expect(screen.queryByRole("combobox", { name: "Runtime" })).toBeNull();
  await screen.findByRole("heading", { name: hostedChat.title });
  expect(fetchImplementation.mock.calls.some(([input]) => input === "/api/codex-agent")).toBe(false);
  fireEvent.change(screen.getByRole("textbox", { name: "Draft" }), { target: { value: "Hosted draft" } });

  fireEvent.click(screen.getByRole("button", { name: "Settings" }));
  const settings = within(await screen.findByRole("dialog", { name: "Settings" }));
  const runtime = settings.getByRole("combobox", { name: "Runtime" }) as HTMLSelectElement;
  expect(runtime.value).toBe("hosted");
  fireEvent.change(runtime, { target: { value: "codex" } });
  await screen.findByRole("heading", { name: codexChat.title });
  expect((screen.getByRole("textbox", { name: "Draft" }) as HTMLInputElement).value).toBe("");
  expect(screen.queryByRole("button", { name: "Browser" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Computer use" })).toBeNull();
  expect(window.location.search).toBe("?runtime=codex");
  expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Settings" }));
  fireEvent.click(screen.getByRole("button", { name: "Chats" }));
  expect(screen.queryByRole("button", { name: /Hosted chat/ })).toBeNull();
  fireEvent.click(await screen.findByRole("button", { name: "New chat" }));
  await screen.findByRole("heading", { name: newChat.title });
  expect(new URLSearchParams(window.location.search).get("session")).toBe(newChat.id);

  fireEvent.click(screen.getByRole("button", { name: "Settings" }));
  const codexSettings = within(await screen.findByRole("dialog", { name: "Settings" }));
  const codexRuntime = codexSettings.getByRole("combobox", { name: "Runtime" }) as HTMLSelectElement;
  expect(codexRuntime.value).toBe("codex");
  fireEvent.change(codexRuntime, { target: { value: "hosted" } });
  await screen.findByRole("heading", { name: hostedChat.title });
  await waitFor(() => expect(screen.getByRole("button", { name: "Browser" })).toBeTruthy());
  expect(screen.getByRole("button", { name: "Computer use" })).toBeTruthy();
  expect(window.location.search).toBe("");
  expect(fetchImplementation.mock.calls.filter(([input]) => input === "/api/codex-agent")).toHaveLength(1);
});
