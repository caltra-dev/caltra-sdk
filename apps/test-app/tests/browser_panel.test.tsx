// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { CaltraBrowserProfile, CaltraClient } from "@caltra/client";
import { ComputerDrawer } from "../src/components/computer_drawer.js";
import { BrowserDrawer } from "../src/components/browser_drawer.js";

beforeAll(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(cleanup);

const profile = (id: string, name: string, extra: Partial<CaltraBrowserProfile> = {}): CaltraBrowserProfile =>
  ({ id, name, dedicatedStickyIp: false, role: "owner", activeSession: null, ...extra });

function setup(options: { profiles?: CaltraBrowserProfile[]; browser?: boolean | null; putStatus?: number; initiallyClosed?: boolean } = {}) {
  let profiles = options.profiles ?? [];
  const browserProfiles = {
    list: vi.fn(async () => profiles),
    create: vi.fn(async ({ name }: { name: string }) => {
      const created = profile(`p-${profiles.length + 1}`, name);
      profiles = [...profiles, created];
      return created;
    }),
    liveView: vi.fn(async () => ({ url: "https://live.example/view?token=t", mode: "read_only" as const, sessionId: "s" })),
    takeControl: vi.fn(async () => ({ url: "https://live.example/control?token=t", mode: "interactive" as const, sessionId: "s" })),
    heartbeat: vi.fn(), releaseControl: vi.fn(async () => {}), recordActivity: vi.fn(async () => {}),
  };
  const calls: { method: string; body?: unknown }[] = [];
  const fetchImplementation = vi.fn(async (_path: string | URL | Request, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) as { browser: boolean } : undefined;
    calls.push({ method, body });
    if (method === "GET") return Response.json({ browser: options.browser ?? null });
    if ((options.putStatus ?? 200) !== 200) return Response.json({ error: "Agent update failed." }, { status: options.putStatus });
    return Response.json({ browser: body?.browser });
  });
  // StrictMode matches the demo's entry point, which mounts components twice in development.
  render(<StrictMode><BrowserDrawer client={{ browserProfiles } as unknown as CaltraClient} fetch={fetchImplementation} /></StrictMode>);
  const trigger = screen.getByRole("button", { name: "Browser" });
  if (!options.initiallyClosed) fireEvent.click(trigger);
  return { browserProfiles, calls, trigger };
}

it("lists the user's profiles and shows the selected profile's live view", async () => {
  const { browserProfiles } = setup({ profiles: [profile("p-1", "Supplier portal", { activeSession: { id: "s", startedAt: "", controlledBy: "agent" } }), profile("p-2", "Bank")] });
  expect(await screen.findByRole("option", { name: "Supplier portal" })).toBeTruthy();
  expect(await screen.findByTitle("Supplier portal")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Browser settings" }));
  expect(await screen.findByText(/running, assistant controls it/i)).toBeTruthy();
  fireEvent.change(screen.getByRole("combobox", { name: "Browser profile" }), { target: { value: "p-2" } });
  await waitFor(() => expect(browserProfiles.liveView).toHaveBeenLastCalledWith("p-2"));
});

it("explains the empty state and creates and selects a new profile", async () => {
  const { browserProfiles } = setup();
  expect(await screen.findByText(/No browser profiles yet/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Browser settings" }));
  fireEvent.change(await screen.findByLabelText("New browser profile"), { target: { value: "  Supplier portal  " } });
  fireEvent.click(screen.getByRole("button", { name: "Create browser profile" }));
  await waitFor(() => expect(browserProfiles.create).toHaveBeenCalledWith({ name: "Supplier portal" }));
  expect(await screen.findByRole("option", { name: "Supplier portal" })).toBeTruthy();
  await waitFor(() => expect(browserProfiles.liveView).toHaveBeenCalledWith("p-1"));
});

it("turns the assistant's browser tools on through the demo endpoint", async () => {
  const { calls } = setup({ browser: null });
  fireEvent.click(await screen.findByRole("button", { name: "Browser settings" }));
  const toggle = await screen.findByRole("checkbox", { name: /Assistant can use browser tools/ });
  await waitFor(() => expect((toggle as HTMLInputElement).disabled).toBe(false));
  expect((toggle as HTMLInputElement).checked).toBe(false);
  expect(screen.getByText(/Not set in this demo run/)).toBeTruthy();
  await act(async () => { fireEvent.click(toggle); });
  await waitFor(() => expect((toggle as HTMLInputElement).checked).toBe(true));
  expect(calls).toContainEqual({ method: "PUT", body: { browser: true } });
  expect(await screen.findByText("Assistant browser tools on.")).toBeTruthy();
});

it("keeps the previous switch state and reports a failed update", async () => {
  setup({ browser: false, putStatus: 502 });
  fireEvent.click(await screen.findByRole("button", { name: "Browser settings" }));
  const toggle = await screen.findByRole("checkbox", { name: /Assistant can use browser tools/ });
  await waitFor(() => expect((toggle as HTMLInputElement).disabled).toBe(false));
  await act(async () => { fireEvent.click(toggle); });
  expect((await screen.findByRole("alert")).textContent).toContain("Agent update failed.");
  expect((toggle as HTMLInputElement).checked).toBe(false);
});

it("loads profiles and the switch state on open with the default fetch", async () => {
  const list = vi.fn(async () => [profile("p-1", "Supplier portal")]);
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ browser: false }));
  try {
    const client = { browserProfiles: { list, liveView: vi.fn(async () => ({ url: "https://live.example/v", mode: "read_only" as const, sessionId: "s" })), releaseControl: vi.fn(async () => {}), recordActivity: vi.fn(async () => {}) } };
    render(<StrictMode><BrowserDrawer client={client as unknown as CaltraClient} /></StrictMode>);
    expect(list).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Browser" }));
    expect(await screen.findByRole("option", { name: "Supplier portal" })).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 100));
    // StrictMode runs mount effects twice; anything more means the effect re-runs on every render.
    expect(list.mock.calls.length).toBeLessThanOrEqual(2);
    expect(fetchSpy.mock.calls.length).toBeLessThanOrEqual(2);
  } finally {
    fetchSpy.mockRestore();
  }
});

it("returns focus, releases manual control on Escape, and remembers the profile on reopen", async () => {
  const { browserProfiles, trigger } = setup({
    initiallyClosed: true,
    profiles: [profile("p-1", "Supplier portal"), profile("p-2", "Bank")],
  });
  expect(browserProfiles.list).not.toHaveBeenCalled();
  trigger.focus();
  fireEvent.click(trigger);
  const close = await screen.findByRole("button", { name: "Close browser" });
  await waitFor(() => expect(document.activeElement).toBe(close));
  const select = await screen.findByRole("combobox", { name: "Browser profile" });
  await waitFor(() => expect((select as HTMLSelectElement).value).toBe("p-1"));
  fireEvent.change(select, { target: { value: "p-2" } });
  fireEvent.click(await screen.findByRole("button", { name: "Take over" }));
  await waitFor(() => expect(document.querySelectorAll("iframe")).toHaveLength(2));
  fireEvent.load(document.querySelectorAll("iframe")[1]!);
  expect(await screen.findByRole("button", { name: "Hand back" })).toBeTruthy();

  fireEvent.keyDown(close, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Browser" })).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(trigger));
  expect(browserProfiles.releaseControl).toHaveBeenCalledWith("p-2", { keepalive: true });

  fireEvent.click(trigger);
  const reopened = await screen.findByRole("combobox", { name: "Browser profile" });
  await waitFor(() => expect((reopened as HTMLSelectElement).value).toBe("p-2"));
  expect(await screen.findByRole("button", { name: "Take over" })).toBeTruthy();
});

it("only starts the hosted session desktop in the open computer drawer and cancels pending startup on close", async () => {
  let resolve!: (status: unknown) => void;
  const desktops = {
    status: vi.fn().mockReturnValueOnce(new Promise(value => { resolve = value; })),
    watch: vi.fn(),
  };
  const client = { desktops, onTokenInvalidated: () => () => {} } as unknown as CaltraClient;
  render(<StrictMode><ComputerDrawer client={client} sessionId="selected-chat" theme="ocean" colorMode="dark" /></StrictMode>);
  const trigger = screen.getByRole("button", { name: "Computer use" });
  expect(desktops.status).not.toHaveBeenCalled();
  fireEvent.click(trigger);
  await waitFor(() => expect(desktops.status.mock.calls).toEqual([["selected-chat"]]));
  const close = screen.getByRole("button", { name: "Close computer use" });
  const toolbar = close.closest("header")!;
  expect(screen.getByRole("dialog", { name: "Computer use" }).querySelectorAll("header")).toHaveLength(1);
  expect(toolbar.querySelectorAll("button")).toHaveLength(1);
  expect(toolbar.querySelector("button")).toBe(close);
  const viewer = screen.getByRole("region", { name: "Computer use" });
  expect(viewer.contains(toolbar)).toBe(true);
  expect(viewer.dataset.theme).toBe("ocean");
  expect(viewer.dataset.colorMode).toBe("dark");
  fireEvent.click(close);
  await act(async () => resolve({ enabled: true, ready: false, controlled: false }));
  expect(desktops.watch).not.toHaveBeenCalled();
  await waitFor(() => expect(document.activeElement).toBe(trigger));
});
