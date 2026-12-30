// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { CaltraApiError, type CaltraClient } from "@caltra/client";
import { afterEach, expect, it, vi } from "vitest";
import { ComputerLiveView } from "../src/ui/computer_live_view.js";

const socket = vi.hoisted(() => ({ open: vi.fn(), stop: vi.fn(), sendKey: vi.fn() }));
vi.mock("@novnc/novnc", () => ({
  default: class extends EventTarget {
    constructor(target: HTMLElement, endpoint: string, options: { wsProtocols: string[] }) {
      super();
      target.appendChild(document.createElement("canvas"));
      socket.open(endpoint, options);
      queueMicrotask(() => this.dispatchEvent(new Event("connect")));
    }
    sendKey = socket.sendKey;
    disconnect = socket.stop;
  },
}));

const lease = { grant: "sdk-opaque", leaseId: "lease-1", relayOrigin: "https://app.caltra.dev" };
function setup() {
  const desktops = {
    status: vi.fn().mockResolvedValue({ enabled: true, ready: true, controlled: false }),
    screenshot: vi.fn().mockResolvedValue({ screenshotBase64: "aW1hZ2U=" }),
    takeover: vi.fn().mockResolvedValue(lease),
    renew: vi.fn().mockResolvedValue({ leaseId: lease.leaseId }),
    release: vi.fn().mockResolvedValue(undefined),
  };
  const invalidations = new Set<() => void>();
  const client = {
    desktops,
    tokenGeneration: 0,
    onTokenInvalidated(callback: () => void) {
      invalidations.add(callback);
      return () => invalidations.delete(callback);
    },
    invalidateToken() {
      this.tokenGeneration++;
      invalidations.forEach(reset => reset());
      return Promise.resolve();
    },
  };
  return { client: client as unknown as CaltraClient, desktops };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
});

it("only reads the selected chat on mount and never starts a disabled, idle or already controlled computer", async () => {
  const { client, desktops } = setup();
  desktops.status.mockResolvedValueOnce({ enabled: false }).mockResolvedValueOnce({ enabled: true, ready: false })
    .mockResolvedValueOnce({ enabled: true, ready: true, controlled: true });
  const { rerender } = render(<ComputerLiveView client={client} sessionId="a" labels={{ unavailable: "Off" }} />);
  await screen.findByText("Off");
  expect(screen.queryByRole("button", { name: "Take over" })).toBeNull();
  rerender(<ComputerLiveView client={client} sessionId="b" />);
  await screen.findByRole("button", { name: "Take over" });
  rerender(<ComputerLiveView client={client} sessionId="c" />);
  await screen.findByText(/desktop is busy/i);
  expect(desktops.status.mock.calls).toEqual([["a"], ["b"], ["c"]]);
  expect(desktops.screenshot).not.toHaveBeenCalled();
  expect(desktops.takeover).not.toHaveBeenCalled();
  expect(socket.open).not.toHaveBeenCalled();
});

it.each([403, 404])("offers a safe disabled state when access is denied (%i)", async status => {
  const { client, desktops } = setup();
  desktops.status.mockRejectedValueOnce(await CaltraApiError.fromResponse(new Response(null, { status })));
  render(<ComputerLiveView client={client} sessionId="chat" labels={{ unavailable: "Unavailable" }} />);
  await screen.findByText("Unavailable");
  expect(screen.queryByRole("button", { name: "Take over" })).toBeNull();
  expect(desktops.screenshot).not.toHaveBeenCalled();
});

it("shows a snapshot, sends the one-time grant only as a subprotocol, renews and stops before handing back", async () => {
  const { client, desktops } = setup();
  const view = render(<ComputerLiveView client={client} sessionId="chat" />);
  expect((await screen.findByRole("img") as HTMLImageElement).src).toBe("data:image/png;base64,aW1hZ2U=");
  expect(desktops.screenshot).toHaveBeenCalledWith("chat");
  expect(desktops.takeover).not.toHaveBeenCalled();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Take over" }));
    await vi.dynamicImportSettled();
  });
  const back = screen.getByRole("button", { name: "Hand back" });
  expect(socket.open).toHaveBeenCalledWith("wss://app.caltra.dev/desktop-relay", { wsProtocols: ["binary", "grant.sdk-opaque"] });
  expect(screen.queryByRole("img")).toBeNull();
  await act(async () => vi.advanceTimersByTimeAsync(15_000));
  expect(desktops.renew).toHaveBeenCalledWith("chat", lease.leaseId);
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "A" } });
  fireEvent.click(screen.getByRole("button", { name: "Type" }));
  expect(socket.sendKey).toHaveBeenCalledWith(65, "");
  await act(async () => { fireEvent.click(back); });
  expect(socket.stop).toHaveBeenCalledTimes(1);
  expect(desktops.release).toHaveBeenCalledWith("chat", lease.leaseId);
  expect(desktops.screenshot).toHaveBeenCalledTimes(1);
  await act(async () => vi.advanceTimersByTimeAsync(5_200));
  expect(desktops.screenshot).toHaveBeenCalledTimes(2);
  view.unmount();
  await act(async () => vi.advanceTimersByTimeAsync(45_000));
  expect(desktops.renew).toHaveBeenCalledTimes(1);
  expect(desktops.release).toHaveBeenCalledTimes(1);
});

it("returns late grants to their original chat without opening a socket", async () => {
  const { client, desktops } = setup();
  let resolve!: (lease: unknown) => void;
  desktops.takeover.mockReturnValueOnce(new Promise(value => { resolve = value; }));
  const view = render(<ComputerLiveView client={client} sessionId="old" />);
  fireEvent.click(await screen.findByRole("button", { name: "Take over" }));
  await waitFor(() => expect(desktops.takeover).toHaveBeenCalledWith("old"));
  view.rerender(<ComputerLiveView client={client} sessionId="new" />);
  await act(async () => resolve(lease));
  expect(desktops.release).toHaveBeenCalledWith("old", lease.leaseId);
  expect(socket.open).not.toHaveBeenCalled();
  expect(desktops.screenshot).toHaveBeenLastCalledWith("new");
});

it("rejects off-origin endpoints and releases the unused lease before retry", async () => {
  const { client, desktops } = setup();
  desktops.takeover.mockResolvedValueOnce({ ...lease, relayOrigin: "https://app.caltra.dev.other.example" });
  render(<ComputerLiveView client={client} sessionId="chat" />);
  fireEvent.click(await screen.findByRole("button", { name: "Take over" }));
  await screen.findByRole("alert");
  expect(desktops.release).toHaveBeenCalledWith("chat", lease.leaseId);
  expect(socket.open).not.toHaveBeenCalled();
});

it("stops input on renewal denial and releases on session change", async () => {
  const { client, desktops } = setup();
  desktops.renew.mockRejectedValueOnce(new Error("revoked"));
  const view = render(<ComputerLiveView client={client} sessionId="chat" />);
  const button = await screen.findByRole("button", { name: "Take over" });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await act(async () => { fireEvent.click(button); await vi.dynamicImportSettled(); });
  await act(async () => vi.advanceTimersByTimeAsync(15_000));
  expect(screen.getByRole("alert")).toBeTruthy();
  expect(desktops.release).toHaveBeenCalledWith("chat", lease.leaseId);
  expect(socket.stop).toHaveBeenCalledTimes(1);
  vi.useRealTimers();
  view.rerender(<ComputerLiveView client={client} sessionId="new" />);
  fireEvent.click(await screen.findByRole("button", { name: "Take over" }));
  await screen.findByRole("textbox");
  view.unmount();
  expect(desktops.release).toHaveBeenCalledWith("new", lease.leaseId);
  expect(socket.stop).toHaveBeenCalledTimes(2);
});

it("clears the snapshot synchronously and stays signed out until an explicit refresh", async () => {
  const { client, desktops } = setup();
  render(<ComputerLiveView client={client} sessionId="chat" />);
  await screen.findByRole("img");
  act(() => { void client.invalidateToken(); });
  expect(screen.queryByRole("img")).toBeNull();
  expect(screen.queryByRole("button", { name: "Take over" })).toBeNull();
  fireEvent(window, new PageTransitionEvent("pagehide", { persisted: true }));
  fireEvent(window, new PageTransitionEvent("pageshow", { persisted: true }));
  expect(desktops.status).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await screen.findByRole("img");
  expect(desktops.status).toHaveBeenCalledTimes(2);
});

it("discards a snapshot returned after invalidation even if the same chat is refreshed", async () => {
  const { client, desktops } = setup();
  let resolve!: (image: unknown) => void;
  desktops.screenshot.mockReturnValueOnce(new Promise(value => { resolve = value; }));
  render(<ComputerLiveView client={client} sessionId="chat" />);
  await waitFor(() => expect(desktops.screenshot).toHaveBeenCalledOnce());
  act(() => { void client.invalidateToken(); });
  desktops.status.mockResolvedValueOnce({ enabled: false });
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await act(async () => resolve({ screenshotBase64: "cHJpdmF0ZQ==" }));
  expect(screen.queryByRole("img")).toBeNull();
  expect(screen.queryByRole("button", { name: "Take over" })).toBeNull();
});

it("disconnects immediately on logout without refreshing credentials to release or renew", async () => {
  const { client, desktops } = setup();
  const view = render(<ComputerLiveView client={client} sessionId="chat" />);
  const button = await screen.findByRole("button", { name: "Take over" });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await act(async () => { fireEvent.click(button); await vi.dynamicImportSettled(); });
  expect(view.container.querySelector("canvas")).toBeTruthy();
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "private input" } });
  act(() => { void client.invalidateToken(); });
  expect(socket.stop).toHaveBeenCalledTimes(1);
  expect(view.container.querySelector("canvas")).toBeNull();
  expect(screen.queryByRole("textbox")).toBeNull();
  view.unmount();
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(desktops.release).not.toHaveBeenCalled();
  expect(desktops.renew).not.toHaveBeenCalled();
  expect(desktops.status).toHaveBeenCalledTimes(1);
});

it("never opens or releases a previous identity’s late grant", async () => {
  const { client, desktops } = setup();
  let resolve!: (grant: unknown) => void;
  desktops.takeover.mockReturnValueOnce(new Promise(value => { resolve = value; }));
  render(<ComputerLiveView client={client} sessionId="chat" />);
  fireEvent.click(await screen.findByRole("button", { name: "Take over" }));
  await waitFor(() => expect(desktops.takeover).toHaveBeenCalled());
  act(() => { void client.invalidateToken(); });
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await screen.findByRole("img");
  await act(async () => resolve(lease));
  expect(socket.open).not.toHaveBeenCalled();
  expect(desktops.release).not.toHaveBeenCalled();
  expect(screen.getByRole("img")).toBeTruthy();
});
