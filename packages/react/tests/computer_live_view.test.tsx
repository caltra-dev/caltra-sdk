// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { CaltraApiError, type CaltraClient } from "@caltra/client";
import { StrictMode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { createCaltraTheme } from "../src/themes/index.js";
import type { ComputerLiveViewComponents } from "../src/ui/computer_components.js";
import { ComputerLiveView } from "../src/ui/computer_live_view.js";

const socket = vi.hoisted(() => ({ open: vi.fn(), stop: vi.fn(), focus: vi.fn(), sendKey: vi.fn(), paste: vi.fn(), current: undefined as EventTarget | undefined }));
vi.mock("@novnc/novnc", () => ({
  default: class extends EventTarget {
    constructor(target: HTMLElement, endpoint: string, options: { wsProtocols: string[] }) {
      super();
      this.canvas.tabIndex = 0;
      target.appendChild(this.canvas);
      socket.current = this;
      socket.open(endpoint, options);
      queueMicrotask(() => this.dispatchEvent(new Event("connect")));
    }
    viewOnly = false;
    canvas = document.createElement("canvas");
    focus(options: FocusOptions) { socket.focus(options); this.canvas.focus(options); }
    sendKey = socket.sendKey;
    clipboardPasteFrom = socket.paste;
    disconnect = socket.stop;
  },
}));

const lease = { grant: "sdk-opaque", leaseId: "lease-1", relayOrigin: "https://app.caltra.dev" };
function setup() {
  const desktops = {
    status: vi.fn().mockResolvedValue({ enabled: true, ready: true, controlled: false }),
    screenshot: vi.fn().mockResolvedValue({ screenshotBase64: "aW1hZ2U=" }),
    watch: vi.fn().mockResolvedValue(lease),
    control: vi.fn().mockResolvedValue(undefined),
    handback: vi.fn().mockResolvedValue(undefined),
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
  socket.current = undefined;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});


async function takeControl() {
  const button = await screen.findByRole("button", { name: "Take control" });
  fireEvent.click(button);
  await screen.findByRole("button", { name: "Hand back" });
}

function readOnly() { return (socket.current as EventTarget & { viewOnly: boolean }).viewOnly; }

it("starts an idle VM once in StrictMode, watches without input and uses the same socket for control", async () => {
  const { client, desktops } = setup();
  desktops.status.mockResolvedValue({ enabled: true, ready: false, controlled: false });
  const view = render(<StrictMode><ComputerLiveView client={client} sessionId="chat" /></StrictMode>);
  await screen.findByRole("button", { name: "Take control" });
  expect(readOnly()).toBe(true);
  expect(desktops.control).not.toHaveBeenCalled();
  expect(socket.sendKey).not.toHaveBeenCalled();
  expect(socket.focus).not.toHaveBeenCalled();
  await takeControl();
  expect(readOnly()).toBe(false);
  expect(desktops.status).toHaveBeenCalledOnce();
  expect(desktops.watch.mock.calls).toEqual([["chat"]]);
  expect(desktops.screenshot).not.toHaveBeenCalled();
  expect(socket.open).toHaveBeenCalledWith("wss://app.caltra.dev/desktop-relay", { wsProtocols: ["binary", "grant.sdk-opaque"] });
  expect(screen.queryByRole("img")).toBeNull();
  expect(socket.focus).toHaveBeenCalledWith({ preventScroll: true });
  expect(document.activeElement).toBe(view.container.querySelector("canvas"));
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.queryByRole("button", { name: /^(Type|Enter|Tab)$/ })).toBeNull();
  view.unmount();
  expect(socket.stop).toHaveBeenCalledOnce();
  expect(desktops.release).toHaveBeenCalledWith("chat", lease.leaseId);
});

it.each([403, 404])("offers a safe disabled state when access is denied (%i)", async status => {
  const { client, desktops } = setup();
  desktops.status.mockRejectedValueOnce(await CaltraApiError.fromResponse(new Response(null, { status })));
  render(<ComputerLiveView client={client} sessionId="chat" labels={{ unavailable: "Off" }} />);
  await screen.findByText("Off");
  expect(desktops.watch).not.toHaveBeenCalled();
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
  expect(desktops.watch).not.toHaveBeenCalled();
  expect(socket.open).not.toHaveBeenCalled();
});

it("rechecks once after a quick reopen and connects when the previous viewer has drained", async () => {
  const { client, desktops } = setup();
  desktops.status.mockResolvedValueOnce({ enabled: true, controlled: true });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await act(async () => { render(<ComputerLiveView client={client} sessionId="chat" />); });
  expect(desktops.watch).not.toHaveBeenCalled();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5_200);
    await vi.dynamicImportSettled();
  });
  expect(screen.getByRole("button", { name: "Take control" })).toBeTruthy();
  expect(desktops.status).toHaveBeenCalledTimes(2);
  expect(desktops.watch).toHaveBeenCalledOnce();
});

it("does not reserve a VM if the view closes while checking availability", async () => {
  const { client, desktops } = setup();
  let resolve!: (value: unknown) => void;
  desktops.status.mockReturnValueOnce(new Promise(value => { resolve = value; }));
  const view = render(<ComputerLiveView client={client} sessionId="chat" />);
  await waitFor(() => expect(desktops.status).toHaveBeenCalled());
  view.unmount();
  await act(async () => resolve({ enabled: true, controlled: false, ready: true }));
  expect(desktops.watch).not.toHaveBeenCalled();
  expect(socket.open).not.toHaveBeenCalled();
});

it("releases a late grant against the original chat after close without opening a socket", async () => {
  const { client, desktops } = setup();
  let resolve!: (grant: unknown) => void;
  desktops.watch.mockReturnValueOnce(new Promise(value => { resolve = value; }));
  const view = render(<ComputerLiveView client={client} sessionId="old" />);
  await waitFor(() => expect(desktops.watch).toHaveBeenCalledWith("old"));
  view.unmount();
  await act(async () => resolve(lease));
  expect(desktops.release).toHaveBeenCalledWith("old", lease.leaseId);
  expect(socket.open).not.toHaveBeenCalled();
});

it("rejects off-origin endpoints and releases the unused lease before explicit retry", async () => {
  const { client, desktops } = setup();
  desktops.watch.mockResolvedValueOnce({ ...lease, relayOrigin: "https://app.caltra.dev.other.example" });
  render(<ComputerLiveView client={client} sessionId="chat" />);
  await screen.findByRole("alert");
  expect(desktops.release).toHaveBeenCalledWith("chat", lease.leaseId);
  expect(socket.open).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await takeControl();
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
  await takeControl();
  view.unmount();
  expect(desktops.release).toHaveBeenCalledWith("new", lease.leaseId);
  expect(socket.stop).toHaveBeenCalledTimes(2);
});

it("retains input across tab switches, but releases and disconnects on pagehide", async () => {
  const { client, desktops } = setup();
  render(<ComputerLiveView client={client} sessionId="chat" />);
  await takeControl();
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  fireEvent(document, new Event("visibilitychange"));
  hidden.mockRestore();
  expect(socket.stop).not.toHaveBeenCalled();
  fireEvent(window, new PageTransitionEvent("pagehide", { persisted: true }));
  expect(socket.stop).toHaveBeenCalledOnce();
  expect(desktops.release).toHaveBeenCalledWith("chat", lease.leaseId);
  expect(screen.queryByRole("button", { name: "Send clipboard to desktop" })).toBeNull();
});

it("disconnects immediately on logout without refreshing credentials to release, renew or reconnect", async () => {
  const { client, desktops } = setup();
  const view = render(<ComputerLiveView client={client} sessionId="chat" />);
  await takeControl();
  expect(view.container.querySelector("canvas")).toBeTruthy();
  act(() => { void client.invalidateToken(); });
  expect(socket.stop).toHaveBeenCalledTimes(1);
  expect(view.container.querySelector("canvas")).toBeNull();
  expect(screen.queryByRole("button", { name: "Send clipboard to desktop" })).toBeNull();
  fireEvent(window, new PageTransitionEvent("pagehide", { persisted: true }));
  fireEvent(window, new PageTransitionEvent("pageshow", { persisted: true }));
  expect(desktops.release).not.toHaveBeenCalled();
  expect(desktops.renew).not.toHaveBeenCalled();
  expect(desktops.status).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await takeControl();
  expect(desktops.status).toHaveBeenCalledTimes(2);
});

it("never opens or releases a previous identity’s late grant", async () => {
  const { client, desktops } = setup();
  let resolve!: (grant: unknown) => void;
  desktops.watch.mockReturnValueOnce(new Promise(value => { resolve = value; }));
  render(<ComputerLiveView client={client} sessionId="chat" />);
  await waitFor(() => expect(desktops.watch).toHaveBeenCalled());
  act(() => { void client.invalidateToken(); });
  desktops.status.mockResolvedValueOnce({ enabled: false });
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await act(async () => resolve(lease));
  expect(socket.open).not.toHaveBeenCalled();
  expect(desktops.release).not.toHaveBeenCalled();
});
it("releases both sides of standard modifiers before focus, on canvas blur and before socket close", async () => {
  const { client } = setup();
  const view = render(<ComputerLiveView client={client} sessionId="chat" />);
  await takeControl();
  const button = screen.getByRole("button", { name: "Send clipboard to desktop" });
  const expected = [
    [0xffe3, "ControlLeft", false], [0xffe4, "ControlRight", false],
    [0xffe9, "AltLeft", false], [0xffea, "AltRight", false],
    [0xffe1, "ShiftLeft", false], [0xffe2, "ShiftRight", false],
    [0xffeb, "MetaLeft", false], [0xffec, "MetaRight", false],
    [0xfe03, "AltRight", false], [0xffe7, "MetaLeft", false],
    [0xffe8, "MetaRight", false], [0xff7e, "AltLeft", false],
  ];
  expect(socket.sendKey.mock.calls).toEqual(expected);
  expect(socket.sendKey.mock.invocationCallOrder.at(-1)!).toBeLessThan(socket.focus.mock.invocationCallOrder[0]!);
  act(() => button.focus());
  expect(socket.sendKey.mock.calls).toEqual([...expected, ...expected]);
  view.unmount();
  expect(socket.sendKey.mock.calls).toEqual([...expected, ...expected, ...expected]);
  expect(socket.sendKey.mock.invocationCallOrder.at(-1)!).toBeLessThan(socket.stop.mock.invocationCallOrder[0]!);
});

it("still releases the lease when the input socket breaks before closing", async () => {
  const { client, desktops } = setup();
  const view = render(<ComputerLiveView client={client} sessionId="chat" />);
  await takeControl();
  socket.sendKey.mockImplementationOnce(() => { throw new Error("closed"); });
  view.unmount();
  expect(socket.stop).toHaveBeenCalledOnce();
  expect(desktops.release).toHaveBeenCalledWith("chat", lease.leaseId);
});

function mockClipboard() {
  const clipboard = { readText: vi.fn().mockResolvedValue("hello"), writeText: vi.fn().mockResolvedValue(undefined) };
  vi.stubGlobal("navigator", Object.create(navigator, { clipboard: { value: clipboard } }));
  return clipboard;
}

function received(text: string) {
  act(() => { socket.current!.dispatchEvent(new CustomEvent("clipboard", { detail: { text } })); });
}

it("transfers only text from an explicit click, keeps it out of the DOM and focuses the desktop for paste", async () => {
  const { client } = setup();
  const clipboard = mockClipboard();
  const view = render(<ComputerLiveView client={client} sessionId="chat" />);
  await takeControl();
  const send = screen.getByRole("button", { name: "Send clipboard to desktop" });
  const copy = screen.getByRole("button", { name: "Copy from desktop" }) as HTMLButtonElement;
  expect(copy.disabled).toBe(true);
  expect(clipboard.readText).not.toHaveBeenCalled();
  received("remote private text");
  expect(clipboard.writeText).not.toHaveBeenCalled();
  expect(copy.disabled).toBe(false);
  act(() => copy.focus());
  await act(async () => { fireEvent.click(copy); });
  expect(clipboard.writeText).toHaveBeenCalledWith("remote private text");
  expect(document.activeElement).toBe(view.container.querySelector("canvas"));
  act(() => send.focus());
  await act(async () => { fireEvent.click(send); });
  expect(socket.paste).toHaveBeenCalledWith("hello");
  expect(copy.disabled).toBe(true);
  expect(document.activeElement).toBe(view.container.querySelector("canvas"));
  expect(view.container.textContent).not.toMatch(/hello|remote private text/);
  expect(screen.getByRole("status").textContent).toMatch(/Ctrl\+V/);
  view.rerender(<ComputerLiveView client={client} sessionId="next" />);
  await takeControl();
  expect((screen.getByRole("button", { name: "Copy from desktop" }) as HTMLButtonElement).disabled).toBe(true);
});

it("drops oversized guest data and rejects denied, unsupported and oversized local sends without leaking content", async () => {
  const { client } = setup();
  const clipboard = mockClipboard();
  render(<ComputerLiveView client={client} sessionId="chat" />);
  await takeControl();
  const send = screen.getByRole("button", { name: "Send clipboard to desktop" });
  const copy = screen.getByRole("button", { name: "Copy from desktop" }) as HTMLButtonElement;
  received("previous");
  received("é".repeat(33_000));
  expect(copy.disabled).toBe(true);
  expect(screen.getByRole("status").textContent).toContain("64 KiB");
  clipboard.readText.mockResolvedValueOnce("☁").mockResolvedValueOnce("x".repeat(65_537))
    .mockRejectedValueOnce(new Error("private browser detail"));
  await act(async () => { fireEvent.click(send); });
  expect(screen.getByRole("status").textContent).toContain("Latin-1");
  await act(async () => { fireEvent.click(send); });
  expect(screen.getByRole("status").textContent).toContain("64 KiB");
  await act(async () => { fireEvent.click(send); });
  expect(screen.getByRole("status").textContent).toMatch(/permissions/i);
  expect(socket.paste).not.toHaveBeenCalled();
  expect(clipboard.writeText).not.toHaveBeenCalled();
});

it("does not deliver delayed clipboard reads across sign-out, and forgets the previous guest clipboard", async () => {
  const { client } = setup();
  const clipboard = mockClipboard();
  let resolve!: (text: string) => void;
  clipboard.readText.mockReturnValueOnce(new Promise(value => { resolve = value; }));
  render(<ComputerLiveView client={client} sessionId="chat" />);
  await takeControl();
  const send = screen.getByRole("button", { name: "Send clipboard to desktop" });
  received("copied in old chat");
  fireEvent.click(send);
  act(() => { void client.invalidateToken(); });
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await takeControl();
  await act(async () => resolve("private previous text"));
  expect(socket.paste).not.toHaveBeenCalled();
  expect(clipboard.writeText).not.toHaveBeenCalled();
  expect((screen.getByRole("button", { name: "Copy from desktop" }) as HTMLButtonElement).disabled).toBe(true);
});

it("leaves keyboard focus alone when a clipboard write resolves after the session closes", async () => {
  const { client } = setup();
  const clipboard = mockClipboard();
  let resolve!: () => void;
  clipboard.writeText.mockReturnValueOnce(new Promise<void>(value => { resolve = value; }));
  const view = render(<ComputerLiveView client={client} sessionId="chat" />);
  await takeControl();
  const copy = screen.getByRole("button", { name: "Copy from desktop" });
  received("remote");
  fireEvent.click(copy);
  expect(clipboard.writeText).toHaveBeenCalledWith("remote");
  view.unmount();
  socket.focus.mockClear();
  await act(async () => resolve());
  expect(socket.focus).not.toHaveBeenCalled();
});

it("cancels the watch overlay prompt and transfers control on the original canvas only after confirmation", async () => {
  const { client, desktops } = setup();
  const view = render(<ComputerLiveView client={client} sessionId="chat" />);
  const overlay = await screen.findByRole("button", { name: "Watching the desktop" });
  const canvas = view.container.querySelector("canvas");
  const header = view.container.querySelector("header")!;
  expect(screen.getByRole("status").closest("header")).toBe(header);
  expect(screen.getByRole("button", { name: "Take control" }).closest("header")).toBe(header);
  expect(screen.getByRole("button", { name: "Copy from desktop" }).closest("header")).toBe(header);
  fireEvent.click(overlay);
  const dialog = await screen.findByRole("dialog");
  expect(dialog.textContent).toMatch(/agent/i);
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(desktops.control).not.toHaveBeenCalled();
  expect(readOnly()).toBe(true);
  fireEvent.click(overlay);
  const modal = await screen.findByRole("dialog");
  const confirm = Array.from(modal.querySelectorAll("button")).find(button => button.textContent === "Take control")!;
  fireEvent.click(confirm);
  expect((await screen.findByRole("button", { name: "Hand back" })).closest("header")).toBe(header);
  expect(desktops.control.mock.calls).toEqual([["chat", lease.leaseId]]);
  expect(readOnly()).toBe(false);
  expect(document.activeElement).toBe(canvas);
  fireEvent.click(screen.getByRole("button", { name: "Hand back" }));
  expect(readOnly()).toBe(true);
  await screen.findByRole("button", { name: "Watching the desktop" });
  expect(desktops.handback.mock.calls).toEqual([["chat", lease.leaseId]]);
  expect(view.container.querySelector("canvas")).toBe(canvas);
  expect(socket.open).toHaveBeenCalledOnce();
  expect(socket.stop).not.toHaveBeenCalled();
  expect(desktops.release).not.toHaveBeenCalled();
  expect((screen.getByRole("button", { name: "Copy from desktop" }) as HTMLButtonElement).disabled).toBe(true);
  view.unmount();
});

it("keeps the socket read-only during a delayed control request and discards a late acknowledgement on logout", async () => {
  const { client, desktops } = setup();
  let resolve!: () => void;
  desktops.control.mockReturnValueOnce(new Promise<void>(value => { resolve = value; }));
  render(<ComputerLiveView client={client} sessionId="chat" />);
  fireEvent.click(await screen.findByRole("button", { name: "Take control" }));
  expect(readOnly()).toBe(true);
  expect((screen.getByRole("button", { name: "Taking control…" }) as HTMLButtonElement).disabled).toBe(true);
  act(() => { void client.invalidateToken(); });
  await act(async () => resolve());
  expect(socket.focus).not.toHaveBeenCalled();
  expect(socket.sendKey).not.toHaveBeenCalled();
  expect(socket.stop).toHaveBeenCalledOnce();
  expect(desktops.release).not.toHaveBeenCalled();
});

it("disconnects and requires an explicit retry after an ambiguous handback", async () => {
  const { client, desktops } = setup();
  desktops.handback.mockRejectedValueOnce(new Error("network"));
  render(<ComputerLiveView client={client} sessionId="chat" />);
  await takeControl();
  fireEvent.click(screen.getByRole("button", { name: "Hand back" }));
  await screen.findByRole("alert");
  expect(readOnly()).toBe(true);
  expect(desktops.release).toHaveBeenCalledWith("chat", lease.leaseId);
  expect(socket.stop).toHaveBeenCalledOnce();
  expect(screen.getByRole("button", { name: "Refresh" })).toBeTruthy();
});

it("drops a pending clipboard read even if control returns on the same connection", async () => {
  const { client, desktops } = setup();
  const clipboard = mockClipboard();
  let resolve!: (value: string) => void;
  clipboard.readText.mockReturnValueOnce(new Promise(value => { resolve = value; }));
  render(<ComputerLiveView client={client} sessionId="chat" />);
  await takeControl();
  received("secret");
  fireEvent.click(screen.getByRole("button", { name: "Send clipboard to desktop" }));
  fireEvent.click(screen.getByRole("button", { name: "Hand back" }));
  await takeControl();
  await act(async () => resolve("private previous text"));
  expect(socket.paste).not.toHaveBeenCalled();
  expect((screen.getByRole("button", { name: "Copy from desktop" }) as HTMLButtonElement).disabled).toBe(true);
  expect(desktops.watch).toHaveBeenCalledOnce();
});

it("continues watching when the agent is busy and allows a second request over the same socket", async () => {
  const { client, desktops } = setup();
  desktops.control.mockRejectedValueOnce(await CaltraApiError.fromResponse(new Response(null, { status: 409 })));
  render(<ComputerLiveView client={client} sessionId="chat" />);
  fireEvent.click(await screen.findByRole("button", { name: "Take control" }));
  await screen.findByText(/agent is using the desktop/i);
  expect(readOnly()).toBe(true);
  expect(socket.sendKey).not.toHaveBeenCalled();
  expect(socket.stop).not.toHaveBeenCalled();
  expect(desktops.release).not.toHaveBeenCalled();
  await takeControl();
  expect(readOnly()).toBe(false);
  expect(desktops.watch).toHaveBeenCalledOnce();
  expect(socket.open).toHaveBeenCalledOnce();
});

it("follows chat palettes and style overrides without replacing the active connection", async () => {
  const { client, desktops } = setup();
  const view = render(<ComputerLiveView client={client} sessionId="chat" />);
  await takeControl();
  const root = screen.getByRole("region");
  const canvas = root.querySelector("canvas");
  expect(root.dataset.theme).toBe("assistant-ui");
  expect(root.dataset.colorMode).toBe("system");
  view.rerender(<ComputerLiveView client={client} sessionId="chat" theme="ocean" colorMode="dark" className="viewer"
    style={{ "--caltra-accent": "rebeccapurple" }} headerEnd={<button>Close viewer</button>} />);
  expect(root.classList.contains("dark")).toBe(true);
  expect(root.classList.contains("viewer")).toBe(true);
  expect(root.dataset.theme).toBe("ocean");
  expect(root.style.getPropertyValue("--caltra-accent")).toBe("rebeccapurple");
  expect(screen.getByRole("button", { name: "Close viewer" }).closest("header")).toBe(root.querySelector("header"));
  const custom = createCaltraTheme({ name: "studio", light: { background: "#eefada" } });
  view.rerender(<ComputerLiveView client={client} sessionId="chat" theme={custom} colorMode="light" />);
  expect(root.style.getPropertyValue("--caltra-theme-light-background")).toBe("#eefada");
  expect(root.classList.contains("dark")).toBe(false);
  expect(root.querySelector("canvas")).toBe(canvas);
  expect(readOnly()).toBe(false);
  expect(desktops.watch).toHaveBeenCalledOnce();
  expect(socket.open).toHaveBeenCalledOnce();
});

it("supports a bare viewer with custom slots and rejects actions retained after handback or cancellation", async () => {
  const { client, desktops } = setup();
  let stale!: () => void;
  let previous!: () => void;
  const components: ComputerLiveViewComponents = {
    Header: ({ control, status }) => <nav>{status}
      {control && <button disabled={control.disabled} onClick={control.onClick}>{control.label}</button>}
    </nav>,
    Confirmation: ({ cancel, confirm }) => {
      stale = confirm;
      return <><button onClick={cancel}>Stay here</button><button onClick={confirm}>Confirm input</button></>;
    },
  };
  const view = render(<ComputerLiveView client={client} sessionId="chat" unstyled components={components} />);
  const shield = await screen.findByRole("button", { name: "Watching the desktop" });
  expect(view.container.querySelector(".caltra-chat")).toBeNull();
  expect(view.container.querySelector("[data-slot=button]")).toBeNull();
  expect(shield.style.position).toBe("absolute");
  expect(readOnly()).toBe(true);
  fireEvent.click(shield);
  fireEvent.click(await screen.findByRole("button", { name: "Stay here" }));
  await act(async () => stale());
  expect(desktops.control).not.toHaveBeenCalled();
  fireEvent.click(shield);
  fireEvent.click(await screen.findByRole("button", { name: "Confirm input" }));
  await screen.findByRole("button", { name: "Hand back" });
  previous = stale;
  expect(readOnly()).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Hand back" }));
  await screen.findByRole("button", { name: "Take control" });
  await act(async () => previous());
  expect(desktops.control).toHaveBeenCalledOnce();
  expect(desktops.handback).toHaveBeenCalledOnce();
  expect(readOnly()).toBe(true);
  expect(socket.open).toHaveBeenCalledOnce();
});

it("keeps the plain confirmation and custom error notice functional without theme CSS", async () => {
  const { client, desktops } = setup();
  desktops.status.mockRejectedValueOnce(new Error("offline"));
  render(<ComputerLiveView client={client} sessionId="chat" unstyled components={{
    Notice: ({ refresh, message }) => <aside>{message}{refresh && <button onClick={refresh.onClick}>Try this session</button>}</aside>,
  }} />);
  fireEvent.click(await screen.findByRole("button", { name: "Try this session" }));
  fireEvent.click(await screen.findByRole("button", { name: "Watching the desktop" }));
  const dialog = await screen.findByRole("dialog");
  expect(dialog.querySelector("[class]")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(readOnly()).toBe(true);
  expect(desktops.control).not.toHaveBeenCalled();
  await takeControl();
  expect(desktops.watch).toHaveBeenCalledOnce();
});
