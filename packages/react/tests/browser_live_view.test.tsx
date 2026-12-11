// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { CaltraApiError } from "@caltra/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BrowserLiveView } from "../src/ui/browser_live_view.js";

const id = "30000000-0000-4000-8000-000000000001";
const problem = (status: number, code: string) => new CaltraApiError({ type: "x", title: "t", status, code, detail: "d", request_id: "r", retryable: false });

function fakeClient(overrides: Record<string, unknown> = {}) {
  const browserProfiles = {
    liveView: vi.fn().mockResolvedValue({ url: "https://view.example/ro", mode: "read_only", sessionId: "s" }),
    takeControl: vi.fn().mockResolvedValue({ url: "https://view.example/rw", mode: "interactive", expiresAt: "2026-11-22T00:00:45Z" }),
    heartbeat: vi.fn().mockResolvedValue({ expiresAt: "2026-11-22T00:01:00Z" }),
    releaseControl: vi.fn().mockResolvedValue(undefined),
    recordActivity: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
  return { client: { browserProfiles } as never, browserProfiles };
}

const iframe = () => document.querySelector("iframe")!;
const settle = () => act(async () => { await Promise.resolve(); });
const anchorOrigin = "https://live.anchorbrowser.io";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

it("keeps the current view and the busy button until takeover loads, then reveals the same read-only view on handback", async () => {
  let grant!: (value: unknown) => void;
  let release!: () => void;
  const { client, browserProfiles } = fakeClient({
    takeControl: vi.fn(() => new Promise((resolve) => { grant = resolve; })),
    releaseControl: vi.fn(() => new Promise<void>((resolve) => { release = resolve; })),
  });
  render(<BrowserLiveView client={client} browserProfileId={id} />);
  await settle();
  expect(browserProfiles.liveView).toHaveBeenCalledWith(id);
  const readOnly = iframe();
  expect(readOnly.getAttribute("src")).toBe("https://view.example/ro");
  expect(readOnly.getAttribute("sandbox")).toBe("allow-same-origin allow-scripts");

  const takeOver = screen.getByRole<HTMLButtonElement>("button", { name: "Take over" });
  fireEvent.click(takeOver);
  expect(takeOver.disabled).toBe(true);
  expect(takeOver.getAttribute("aria-busy")).toBe("true");
  expect(takeOver.querySelector(".animate-spin")).not.toBeNull();
  await act(async () => grant({ url: "https://view.example/rw" }));
  const interactive = document.querySelectorAll("iframe")[1]!;
  expect(iframe()).toBe(readOnly);
  expect(interactive.getAttribute("src")).toBe("https://view.example/rw");
  expect(interactive.hasAttribute("inert")).toBe(true);
  expect(readOnly.hasAttribute("inert")).toBe(false);
  expect(takeOver.getAttribute("aria-busy")).toBe("true");

  fireEvent.load(interactive);
  const handBack = screen.getByRole<HTMLButtonElement>("button", { name: "Hand back" });
  expect(interactive.hasAttribute("inert")).toBe(false);
  expect(readOnly.hasAttribute("inert")).toBe(true);
  fireEvent.click(handBack);
  expect(handBack.disabled).toBe(true);
  expect(handBack.getAttribute("aria-busy")).toBe("true");
  expect(handBack.querySelector(".animate-spin")).not.toBeNull();
  expect(interactive.isConnected).toBe(false);
  expect(readOnly.hasAttribute("inert")).toBe(false);
  expect(browserProfiles.releaseControl).toHaveBeenCalledWith(id);
  await act(async () => release());
  expect(browserProfiles.liveView).toHaveBeenCalledTimes(2);
  expect(iframe()).toBe(readOnly);
  expect(takeOver.disabled).toBe(false);
});

it("keeps the old view and spinner until the exact Anchor iframe reports a connection", async () => {
  const takeControl = vi.fn().mockResolvedValue({ url: `${anchorOrigin}/inspector.html?token=takeover` });
  const { client } = fakeClient({ takeControl });
  render(<BrowserLiveView client={client} browserProfileId={id} />);
  await settle();
  const readOnly = iframe();
  const takeOver = screen.getByRole("button", { name: "Take over" });
  fireEvent.click(takeOver);
  await settle();
  const interactive = document.querySelectorAll("iframe")[1]!;
  const url = new URL(interactive.src);
  expect(url.searchParams.get("token")).toBe("takeover");
  expect(url.searchParams.get("brand")).toBe("0");
  fireEvent.load(interactive);

  const notify = (source: Window | null, origin: string) => fireEvent(window, new MessageEvent("message", {
    source, origin, data: { anchorbrowser: { status: "connected" } },
  }));
  notify(interactive.contentWindow, "https://untrusted.example");
  notify(readOnly.contentWindow, anchorOrigin);
  expect(takeOver.getAttribute("aria-busy")).toBe("true");
  expect(readOnly.hasAttribute("inert")).toBe(false);
  expect(interactive.hasAttribute("inert")).toBe(true);

  notify(interactive.contentWindow, anchorOrigin);
  expect(screen.getByRole("button", { name: "Hand back" })).toBeTruthy();
  expect(interactive.hasAttribute("inert")).toBe(false);
  expect(readOnly.hasAttribute("inert")).toBe(true);
});

it("closes a stalled takeover, keeps the old view, and waits for release before retry", async () => {
  let release!: () => void;
  const { client, browserProfiles } = fakeClient({
    takeControl: vi.fn().mockResolvedValue({ url: `${anchorOrigin}/inspector.html?token=takeover` }),
    releaseControl: vi.fn(() => new Promise<void>((resolve) => { release = resolve; })),
  });
  render(<BrowserLiveView client={client} browserProfileId={id} />);
  await settle();
  const readOnly = iframe();
  const takeOver = screen.getByRole<HTMLButtonElement>("button", { name: "Take over" });
  fireEvent.click(takeOver);
  await settle();
  const interactive = document.querySelectorAll("iframe")[1]!;
  await act(async () => { vi.advanceTimersByTime(25_000); });
  expect(interactive.isConnected).toBe(false);
  expect(iframe()).toBe(readOnly);
  expect(takeOver.disabled).toBe(true);
  expect(browserProfiles.releaseControl).toHaveBeenCalledWith(id);
  await act(async () => release());
  expect(takeOver.disabled).toBe(false);
  expect(screen.getByRole("alert").textContent).toContain("Could not take over");
});

it("keeps Hand back busy until a replacement read-only session's iframe loads", async () => {
  const liveView = vi.fn()
    .mockResolvedValueOnce({ url: "https://view.example/ro", sessionId: "s" })
    .mockResolvedValueOnce({ url: "https://view.example/new", sessionId: "new" });
  const { client } = fakeClient({ liveView });
  render(<BrowserLiveView client={client} browserProfileId={id} />);
  await settle();
  const original = iframe();
  fireEvent.click(screen.getByRole("button", { name: "Take over" }));
  await settle();
  fireEvent.load(document.querySelectorAll("iframe")[1]!);
  fireEvent.click(screen.getByRole("button", { name: "Hand back" }));
  await settle();
  const replacement = document.querySelectorAll("iframe")[1]!;
  expect(iframe()).toBe(original);
  expect(replacement.getAttribute("src")).toBe("https://view.example/new");
  expect(replacement.hasAttribute("inert")).toBe(true);
  expect(screen.getByRole("button", { name: "Hand back" }).getAttribute("aria-busy")).toBe("true");
  fireEvent.load(replacement);
  expect(iframe()).toBe(replacement);
  expect(replacement.hasAttribute("inert")).toBe(false);
  expect(screen.getByRole("button", { name: "Take over" }).hasAttribute("aria-busy")).toBe(false);
});

it("offers a refresh in the empty state when no browser session is active", async () => {
  const liveView = vi.fn().mockRejectedValueOnce(problem(409, "no_active_session"))
    .mockResolvedValue({ url: "https://view.example/ro", mode: "read_only", sessionId: "s" });
  const { client } = fakeClient({ liveView });
  render(<BrowserLiveView client={client} browserProfileId={id} />);
  await settle();
  expect(iframe()).toBeNull();
  expect(screen.getByRole("status").textContent).toContain("No browser session");
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await settle();
  expect(iframe().getAttribute("src")).toBe("https://view.example/ro");
});

it("heartbeats every 20 seconds only while interactive", async () => {
  const { client, browserProfiles } = fakeClient();
  render(<BrowserLiveView client={client} browserProfileId={id} />);
  await settle();
  await act(async () => { vi.advanceTimersByTime(60_000); });
  expect(browserProfiles.heartbeat).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Take over" }));
  await settle();
  await act(async () => { vi.advanceTimersByTime(19_999); });
  expect(browserProfiles.heartbeat).not.toHaveBeenCalled();
  await act(async () => { vi.advanceTimersByTime(1); });
  expect(browserProfiles.heartbeat).toHaveBeenCalledTimes(1);
  await act(async () => { vi.advanceTimersByTime(20_000); });
  expect(browserProfiles.heartbeat).toHaveBeenCalledTimes(2);
});

it("falls back to read-only and stops heartbeating when control is lost", async () => {
  const heartbeat = vi.fn().mockRejectedValue(problem(409, "not_controller"));
  const { client, browserProfiles } = fakeClient({ heartbeat });
  render(<BrowserLiveView client={client} browserProfileId={id} />);
  await settle();
  fireEvent.click(screen.getByRole("button", { name: "Take over" }));
  await settle();
  await act(async () => { vi.advanceTimersByTime(20_000); });
  await settle();
  expect(iframe().getAttribute("src")).toBe("https://view.example/ro");
  expect(screen.getByRole("alert").textContent).toContain("lost");
  await act(async () => { vi.advanceTimersByTime(60_000); });
  expect(heartbeat).toHaveBeenCalledTimes(1);
  // The lease is already gone, so unmounting must not send a release.
  cleanup();
  expect(browserProfiles.releaseControl).not.toHaveBeenCalled();
});

it.each([
  ["no_active_session", 409, "No browser session"],
  ["resource_not_found", 404, "could not be loaded"],
] as const)("stops heartbeating and leaves the interactive view when the heartbeat answers %s", async (code, status, shown) => {
  const heartbeat = vi.fn().mockRejectedValue(problem(status, code));
  // The session or profile is gone, so the read-only reload fails the same way.
  const liveView = vi.fn().mockResolvedValueOnce({ url: "https://view.example/ro", mode: "read_only", sessionId: "s" })
    .mockRejectedValue(problem(status, code));
  const { client, browserProfiles } = fakeClient({ heartbeat, liveView });
  render(<BrowserLiveView client={client} browserProfileId={id} />);
  await settle();
  fireEvent.click(screen.getByRole("button", { name: "Take over" }));
  await settle();
  await act(async () => { vi.advanceTimersByTime(20_000); });
  await settle();
  expect(iframe()).toBeNull();
  expect(document.body.textContent).toContain(shown);
  await act(async () => { vi.advanceTimersByTime(60_000); });
  expect(heartbeat).toHaveBeenCalledTimes(1);
  cleanup();
  expect(browserProfiles.releaseControl).not.toHaveBeenCalled();
});

it("releases control with keepalive on unmount and on pagehide, but only while held", async () => {
  const first = fakeClient();
  const view = render(<BrowserLiveView client={first.client} browserProfileId={id} />);
  await settle();
  view.unmount();
  expect(first.browserProfiles.releaseControl).not.toHaveBeenCalled();

  const second = fakeClient();
  const held = render(<BrowserLiveView client={second.client} browserProfileId={id} />);
  await settle();
  fireEvent.click(screen.getByRole("button", { name: "Take over" }));
  await settle();
  window.dispatchEvent(new Event("pagehide"));
  expect(second.browserProfiles.releaseControl).toHaveBeenCalledWith(id, { keepalive: true });
  held.unmount();
  expect(second.browserProfiles.releaseControl).toHaveBeenCalledTimes(1);

  const third = fakeClient();
  const again = render(<BrowserLiveView client={third.client} browserProfileId={id} />);
  await settle();
  fireEvent.click(screen.getByRole("button", { name: "Take over" }));
  await settle();
  again.unmount();
  expect(third.browserProfiles.releaseControl).toHaveBeenCalledWith(id, { keepalive: true });
});

it("stays read-only and reports when take over is refused", async () => {
  const { client } = fakeClient({ takeControl: vi.fn().mockRejectedValue(problem(409, "controlled_by_other_user")) });
  render(<BrowserLiveView client={client} browserProfileId={id} />);
  await settle();
  fireEvent.click(screen.getByRole("button", { name: "Take over" }));
  await settle();
  expect(iframe().getAttribute("src")).toBe("https://view.example/ro");
  expect(screen.getByRole("alert").textContent).toContain("take over");
});

const idB = "30000000-0000-4000-8000-000000000002";

it("discards a late liveView result for the previous profile and heartbeats only the current one", async () => {
  let resolveA!: (value: unknown) => void;
  const liveView = vi.fn((profile: string) => profile === id
    ? new Promise((resolve) => { resolveA = resolve; })
    : Promise.resolve({ url: "https://view.example/b", mode: "read_only", sessionId: "s" }));
  const { client, browserProfiles } = fakeClient({ liveView });
  const view = render(<BrowserLiveView client={client} browserProfileId={id} />);
  view.rerender(<BrowserLiveView client={client} browserProfileId={idB} />);
  await settle();
  await act(async () => resolveA({ url: "https://view.example/a", mode: "read_only", sessionId: "s" }));
  expect(iframe().getAttribute("src")).toBe("https://view.example/b");
  fireEvent.click(screen.getByRole("button", { name: "Take over" }));
  await settle();
  await act(async () => { vi.advanceTimersByTime(20_000); });
  expect(browserProfiles.heartbeat.mock.calls).toEqual([[idB]]);
});

it("releases a late takeControl for the previous profile against that profile and resets the view", async () => {
  let resolveTake!: (value: unknown) => void;
  const takeControl = vi.fn(() => new Promise((resolve) => { resolveTake = resolve; }));
  const { client, browserProfiles } = fakeClient({ takeControl });
  const view = render(<BrowserLiveView client={client} browserProfileId={id} />);
  await settle();
  fireEvent.click(screen.getByRole("button", { name: "Take over" }));
  view.rerender(<BrowserLiveView client={client} browserProfileId={idB} />);
  await settle();
  expect(screen.getByRole("button", { name: "Take over" })).toBeTruthy();
  await act(async () => resolveTake({ url: "https://view.example/rw-a", mode: "interactive", expiresAt: "x" }));
  expect(browserProfiles.releaseControl.mock.calls).toEqual([[id, { keepalive: true }]]);
  expect(iframe().getAttribute("src")).toBe("https://view.example/ro");
  view.unmount();
  expect(browserProfiles.releaseControl).toHaveBeenCalledTimes(1);
});

it("releases the held lease against the previous profile when the id changes", async () => {
  const { client, browserProfiles } = fakeClient();
  const view = render(<BrowserLiveView client={client} browserProfileId={id} />);
  await settle();
  fireEvent.click(screen.getByRole("button", { name: "Take over" }));
  await settle();
  view.rerender(<BrowserLiveView client={client} browserProfileId={idB} />);
  await settle();
  expect(browserProfiles.releaseControl.mock.calls).toEqual([[id, { keepalive: true }]]);
  expect(iframe().getAttribute("src")).toBe("https://view.example/ro");
  await act(async () => { vi.advanceTimersByTime(60_000); });
  expect(browserProfiles.heartbeat).not.toHaveBeenCalled();
});

it("reports activity on open and while the person is engaged, and stops after a hidden tab or a long quiet focus", async () => {
  const { client, browserProfiles } = fakeClient();
  let visibility: DocumentVisibilityState = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  render(<BrowserLiveView client={client} browserProfileId={id} />);
  await settle();
  // Opening the live view counts.
  expect(browserProfiles.recordActivity).toHaveBeenCalledTimes(1);
  expect(browserProfiles.recordActivity).toHaveBeenCalledWith(id);

  // A recent signal keeps reporting every 30 seconds; it lapses a minute after the signal.
  await act(async () => { vi.advanceTimersByTime(30_000); });
  expect(browserProfiles.recordActivity).toHaveBeenCalledTimes(2);
  await act(async () => { vi.advanceTimersByTime(60_000); });
  expect(browserProfiles.recordActivity).toHaveBeenCalledTimes(2);

  // Clicking into the browser moves focus to the iframe; steady focus counts for up to 10 minutes.
  iframe().focus();
  await act(async () => { window.dispatchEvent(new Event("blur")); vi.advanceTimersByTime(1); });
  expect(browserProfiles.recordActivity).toHaveBeenCalledTimes(3);
  await act(async () => { vi.advanceTimersByTime(5 * 60_000); });
  const afterFiveMinutes = browserProfiles.recordActivity.mock.calls.length;
  expect(afterFiveMinutes).toBeGreaterThan(10);
  await act(async () => { vi.advanceTimersByTime(10 * 60_000); });
  const afterQuiet = browserProfiles.recordActivity.mock.calls.length;
  await act(async () => { vi.advanceTimersByTime(5 * 60_000); });
  expect(browserProfiles.recordActivity.mock.calls.length).toBe(afterQuiet);

  // A hidden tab reports nothing, even right after a signal.
  visibility = "hidden";
  await act(async () => { fireEvent.pointerEnter(iframe().parentElement!); vi.advanceTimersByTime(60_000); });
  expect(browserProfiles.recordActivity.mock.calls.length).toBe(afterQuiet);
  // Coming back to the tab is a signal.
  visibility = "visible";
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(browserProfiles.recordActivity.mock.calls.length).toBe(afterQuiet + 1);
});

it("does not report activity when no browser is running", async () => {
  const { client, browserProfiles } = fakeClient({ liveView: vi.fn().mockRejectedValue(problem(409, "no_active_session")) });
  render(<BrowserLiveView client={client} browserProfileId={id} />);
  await settle();
  await act(async () => { vi.advanceTimersByTime(120_000); });
  expect(browserProfiles.recordActivity).not.toHaveBeenCalled();
});

it("still reports on a timer tick that fires slightly early", async () => {
  const { client, browserProfiles } = fakeClient();
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  render(<BrowserLiveView client={client} browserProfileId={id} />);
  await settle();
  expect(browserProfiles.recordActivity).toHaveBeenCalledTimes(1);
  // Move the clock back a moment so the 30-second tick lands just before a full interval.
  vi.setSystemTime(Date.now() - 50);
  await act(async () => { vi.advanceTimersByTime(30_000); });
  expect(browserProfiles.recordActivity).toHaveBeenCalledTimes(2);
});
