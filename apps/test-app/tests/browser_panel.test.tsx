// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { CaltraBrowserProfile, CaltraClient } from "@caltra/client";
import { BrowserPanel } from "../src/components/browser_panel.js";
import { SuccessToastProvider } from "../src/components/success_toast.js";

afterEach(cleanup);

const profile = (id: string, name: string, extra: Partial<CaltraBrowserProfile> = {}): CaltraBrowserProfile =>
  ({ id, name, dedicatedStickyIp: false, role: "owner", activeSession: null, ...extra });

function setup(options: { profiles?: CaltraBrowserProfile[]; browser?: boolean | null; putStatus?: number } = {}) {
  let profiles = options.profiles ?? [];
  const browserProfiles = {
    list: vi.fn(async () => profiles),
    create: vi.fn(async ({ name }: { name: string }) => {
      const created = profile(`p-${profiles.length + 1}`, name);
      profiles = [...profiles, created];
      return created;
    }),
    liveView: vi.fn(async () => ({ url: "https://live.example/view?token=t", mode: "read_only" as const, sessionId: "s" })),
    takeControl: vi.fn(), heartbeat: vi.fn(), releaseControl: vi.fn(async () => {}), recordActivity: vi.fn(async () => {}),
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
  render(<StrictMode><SuccessToastProvider><BrowserPanel client={{ browserProfiles } as unknown as CaltraClient} fetch={fetchImplementation as typeof fetch} /></SuccessToastProvider></StrictMode>);
  return { browserProfiles, calls };
}

it("lists the user's profiles and shows the selected profile's live view", async () => {
  const { browserProfiles } = setup({ profiles: [profile("p-1", "Supplier portal", { activeSession: { id: "s", startedAt: "", controlledBy: "agent" } }), profile("p-2", "Bank")] });
  expect(await screen.findByText("Supplier portal")).toBeTruthy();
  expect(screen.getByText(/running, assistant controls it/i)).toBeTruthy();
  expect(await screen.findByTitle("Supplier portal")).toBeTruthy();
  fireEvent.click(screen.getByText("Bank"));
  await waitFor(() => expect(browserProfiles.liveView).toHaveBeenLastCalledWith("p-2"));
});

it("explains the empty state and creates and selects a new profile", async () => {
  const { browserProfiles } = setup();
  expect(await screen.findByText(/No browser profiles yet/)).toBeTruthy();
  fireEvent.change(screen.getByLabelText("New browser profile"), { target: { value: "  Supplier portal  " } });
  fireEvent.click(screen.getByRole("button", { name: "Create browser profile" }));
  await waitFor(() => expect(browserProfiles.create).toHaveBeenCalledWith({ name: "Supplier portal" }));
  expect(await screen.findByText("Supplier portal")).toBeTruthy();
  await waitFor(() => expect(browserProfiles.liveView).toHaveBeenCalledWith("p-1"));
});

it("turns the assistant's browser tools on through the demo endpoint", async () => {
  const { calls } = setup({ browser: null });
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
  const toggle = await screen.findByRole("checkbox", { name: /Assistant can use browser tools/ });
  await waitFor(() => expect((toggle as HTMLInputElement).disabled).toBe(false));
  await act(async () => { fireEvent.click(toggle); });
  expect((await screen.findByRole("alert")).textContent).toContain("Agent update failed.");
  expect((toggle as HTMLInputElement).checked).toBe(false);
});

it("loads profiles and the switch state once on mount with the default fetch", async () => {
  const list = vi.fn(async () => [profile("p-1", "Supplier portal")]);
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ browser: false }));
  try {
    const client = { browserProfiles: { list, liveView: vi.fn(async () => ({ url: "https://live.example/v", mode: "read_only" as const, sessionId: "s" })), releaseControl: vi.fn(async () => {}), recordActivity: vi.fn(async () => {}) } };
    render(<StrictMode><SuccessToastProvider><BrowserPanel client={client as unknown as CaltraClient} /></SuccessToastProvider></StrictMode>);
    expect(await screen.findByText("Supplier portal")).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 100));
    // StrictMode runs mount effects twice; anything more means the effect re-runs on every render.
    expect(list.mock.calls.length).toBeLessThanOrEqual(2);
    expect(fetchSpy.mock.calls.length).toBeLessThanOrEqual(2);
  } finally {
    fetchSpy.mockRestore();
  }
});

it("resizes the panel from its edge with the keyboard and a drag, and remembers the width", async () => {
  window.localStorage.removeItem("caltra-demo:browser-rail-width");
  setup();
  const handle = await screen.findByRole("separator", { name: "Resize browser panel" });
  const frame = handle.closest(".browser-rail")!.parentElement!;
  expect(handle.getAttribute("aria-valuenow")).toBe("440");
  expect(frame.style.getPropertyValue("--browser-rail-width")).toBe("440px");
  fireEvent.keyDown(handle, { key: "ArrowLeft" });
  expect(handle.getAttribute("aria-valuenow")).toBe("464");
  fireEvent.keyDown(handle, { key: "Home" });
  expect(handle.getAttribute("aria-valuenow")).toBe("300");
  fireEvent.keyDown(handle, { key: "End" });
  expect(Number(handle.getAttribute("aria-valuenow"))).toBe(Math.round(window.innerWidth * 0.7));
  fireEvent.doubleClick(handle);
  fireEvent.pointerDown(handle, { clientX: 600, pointerId: 1 });
  fireEvent.pointerMove(handle, { clientX: 500, pointerId: 1 });
  fireEvent.pointerUp(handle, { clientX: 500, pointerId: 1 });
  expect(handle.getAttribute("aria-valuenow")).toBe("540");
  fireEvent.pointerMove(handle, { clientX: 100, pointerId: 1 });
  expect(handle.getAttribute("aria-valuenow")).toBe("540");
  expect(frame.style.getPropertyValue("--browser-rail-width")).toBe("540px");
  expect(window.localStorage.getItem("caltra-demo:browser-rail-width")).toBe("540");
});
