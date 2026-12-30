// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { CaltraApiError, type CaltraClient } from "@caltra/client";
import { StrictMode } from "react";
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


it("automatically starts an idle VM once in StrictMode and accepts typing without a snapshot or second click", async () => {
  const { client, desktops } = setup();
  desktops.status.mockResolvedValue({ enabled: true, ready: false, controlled: false });
  const view = render(<StrictMode><ComputerLiveView client={client} sessionId="chat" /></StrictMode>);
  await screen.findByRole("textbox");
  expect(desktops.status).toHaveBeenCalledOnce();
  expect(desktops.takeover.mock.calls).toEqual([["chat"]]);
  expect(desktops.screenshot).not.toHaveBeenCalled();
  expect(socket.open).toHaveBeenCalledWith("wss://app.caltra.dev/desktop-relay", { wsProtocols: ["binary", "grant.sdk-opaque"] });
  expect(screen.queryByRole("img")).toBeNull();
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "A" } });
  fireEvent.click(screen.getByRole("button", { name: "Type" }));
  expect(socket.sendKey).toHaveBeenCalledWith(65, "");
  view.unmount();
  expect(socket.stop).toHaveBeenCalledOnce();
  expect(desktops.release).toHaveBeenCalledWith("chat", lease.leaseId);
});

it.each([403, 404])("offers a safe disabled state when access is denied (%i)", async status => {
  const { client, desktops } = setup();
  desktops.status.mockRejectedValueOnce(await CaltraApiError.fromResponse(new Response(null, { status })));
  render(<ComputerLiveView client={client} sessionId="chat" labels={{ unavailable: "Off" }} />);
  await screen.findByText("Off");
  expect(desktops.takeover).not.toHaveBeenCalled();
  expect(desktops.screenshot).not.toHaveBeenCalled();
});

it("never opens a disabled desktop or overrides another controller after a bounded wait", async () => {
  const { client, desktops } = setup();
  desktops.status.mockResolvedValueOnce({ enabled: false }).mockResolvedValue({ enabled: true, controlled: true });
  const view = render(<ComputerLiveView client={client} sessionId="off" labels={{ unavailable: "Off" }} />);
  await screen.findByText("Off");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await act(async () => { view.rerender(<ComputerLiveView client={client} sessionId="busy" />); });
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(screen.getByRole("status").textContent).toMatch(/desktop is busy/i);
  expect(desktops.status.mock.calls).toEqual([["off"], ["busy"], ["busy"]]);
  expect(desktops.takeover).not.toHaveBeenCalled();
  expect(socket.open).not.toHaveBeenCalled();
});

it("rechecks once after a quick reopen and connects when the previous viewer has drained", async () => {
  const { client, desktops } = setup();
  desktops.status.mockResolvedValueOnce({ enabled: true, controlled: true });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await act(async () => { render(<ComputerLiveView client={client} sessionId="chat" />); });
  expect(desktops.takeover).not.toHaveBeenCalled();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5_200);
    await vi.dynamicImportSettled();
  });
  expect(screen.getByRole("textbox")).toBeTruthy();
  expect(desktops.status).toHaveBeenCalledTimes(2);
  expect(desktops.takeover).toHaveBeenCalledOnce();
});

it("does not reserve a VM if the view closes while checking availability", async () => {
  const { client, desktops } = setup();
  let resolve!: (value: unknown) => void;
  desktops.status.mockReturnValueOnce(new Promise(value => { resolve = value; }));
  const view = render(<ComputerLiveView client={client} sessionId="chat" />);
  await waitFor(() => expect(desktops.status).toHaveBeenCalled());
  view.unmount();
  await act(async () => resolve({ enabled: true, controlled: false, ready: true }));
  expect(desktops.takeover).not.toHaveBeenCalled();
  expect(socket.open).not.toHaveBeenCalled();
});

it("releases a late grant against the original chat after close without opening a socket", async () => {
  const { client, desktops } = setup();
  let resolve!: (grant: unknown) => void;
  desktops.takeover.mockReturnValueOnce(new Promise(value => { resolve = value; }));
  const view = render(<ComputerLiveView client={client} sessionId="old" />);
  await waitFor(() => expect(desktops.takeover).toHaveBeenCalledWith("old"));
  view.unmount();
  await act(async () => resolve(lease));
  expect(desktops.release).toHaveBeenCalledWith("old", lease.leaseId);
  expect(socket.open).not.toHaveBeenCalled();
});

it("rejects off-origin endpoints and releases the unused lease before explicit retry", async () => {
  const { client, desktops } = setup();
  desktops.takeover.mockResolvedValueOnce({ ...lease, relayOrigin: "https://app.caltra.dev.other.example" });
  render(<ComputerLiveView client={client} sessionId="chat" />);
  await screen.findByRole("alert");
  expect(desktops.release).toHaveBeenCalledWith("chat", lease.leaseId);
  expect(socket.open).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await screen.findByRole("textbox");
  expect(socket.open).toHaveBeenCalledOnce();
});

it("renews only while active, stops on revocation and connects to the newly selected session", async () => {
  const { client, desktops } = setup();
  desktops.renew.mockRejectedValueOnce(new Error("revoked"));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(<ComputerLiveView client={client} sessionId="chat" />);
  });
  await act(async () => { await vi.dynamicImportSettled(); });
  await act(async () => vi.advanceTimersByTimeAsync(15_000));
  expect(screen.getByRole("alert")).toBeTruthy();
  expect(desktops.renew).toHaveBeenCalledWith("chat", lease.leaseId);
  expect(desktops.release).toHaveBeenCalledWith("chat", lease.leaseId);
  expect(socket.stop).toHaveBeenCalledTimes(1);
  vi.useRealTimers();
  view.rerender(<ComputerLiveView client={client} sessionId="new" />);
  await screen.findByRole("textbox");
  view.unmount();
  expect(desktops.release).toHaveBeenCalledWith("new", lease.leaseId);
  expect(socket.stop).toHaveBeenCalledTimes(2);
});

it("retains input across tab switches, but releases and disconnects on pagehide", async () => {
  const { client, desktops } = setup();
  render(<ComputerLiveView client={client} sessionId="chat" />);
  await screen.findByRole("textbox");
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  fireEvent(document, new Event("visibilitychange"));
  hidden.mockRestore();
  expect(socket.stop).not.toHaveBeenCalled();
  fireEvent(window, new PageTransitionEvent("pagehide", { persisted: true }));
  expect(socket.stop).toHaveBeenCalledOnce();
  expect(desktops.release).toHaveBeenCalledWith("chat", lease.leaseId);
  expect(screen.queryByRole("textbox")).toBeNull();
});

it("disconnects immediately on logout without refreshing credentials to release, renew or reconnect", async () => {
  const { client, desktops } = setup();
  const view = render(<ComputerLiveView client={client} sessionId="chat" />);
  await screen.findByRole("textbox");
  expect(view.container.querySelector("canvas")).toBeTruthy();
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "private input" } });
  act(() => { void client.invalidateToken(); });
  expect(socket.stop).toHaveBeenCalledTimes(1);
  expect(view.container.querySelector("canvas")).toBeNull();
  expect(screen.queryByRole("textbox")).toBeNull();
  fireEvent(window, new PageTransitionEvent("pagehide", { persisted: true }));
  fireEvent(window, new PageTransitionEvent("pageshow", { persisted: true }));
  expect(desktops.release).not.toHaveBeenCalled();
  expect(desktops.renew).not.toHaveBeenCalled();
  expect(desktops.status).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await screen.findByRole("textbox");
  expect(desktops.status).toHaveBeenCalledTimes(2);
});

it("never opens or releases a previous identity’s late grant", async () => {
  const { client, desktops } = setup();
  let resolve!: (grant: unknown) => void;
  desktops.takeover.mockReturnValueOnce(new Promise(value => { resolve = value; }));
  render(<ComputerLiveView client={client} sessionId="chat" />);
  await waitFor(() => expect(desktops.takeover).toHaveBeenCalled());
  act(() => { void client.invalidateToken(); });
  desktops.status.mockResolvedValueOnce({ enabled: false });
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await act(async () => resolve(lease));
  expect(socket.open).not.toHaveBeenCalled();
  expect(desktops.release).not.toHaveBeenCalled();
});