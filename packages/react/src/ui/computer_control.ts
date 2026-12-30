import type { CaltraClient } from "@caltra/client";
import type RFB from "@novnc/novnc";

export type ClipboardFeedback = "emptyClipboard" | "clipboardTooLarge" | "unsupportedText"
  | "clipboardFailed" | "clipboardUnavailable" | "clipboardSent" | "clipboardCopied";

const maxClipboardBytes = 64 * 1024;

// noVNC only remembers keys pressed by this socket. A previous client may have left these held in X11.
// Include both modern Super and legacy Meta symbols, plus the two macOS Option mappings.
const modifiers = [
  [0xffe3, "ControlLeft"], [0xffe4, "ControlRight"],
  [0xffe9, "AltLeft"], [0xffea, "AltRight"],
  [0xffe1, "ShiftLeft"], [0xffe2, "ShiftRight"],
  [0xffeb, "MetaLeft"], [0xffec, "MetaRight"],
  [0xfe03, "AltRight"], [0xffe7, "MetaLeft"], [0xffe8, "MetaRight"], [0xff7e, "AltLeft"],
] as const;

/** Owns one viewer and its input lease. The lease ID fences late renewals and cleanup to this takeover. */
export class ComputerControl {
  private viewer?: RFB;
  private leaseId?: string;
  private stopped = false;
  private connected = false;
  private controller = false;
  private target?: HTMLElement;
  private inputGeneration = 0;
  private canvas?: HTMLCanvasElement;
  private remoteText?: string;
  private readonly identity: number;
  private heartbeat?: ReturnType<typeof setTimeout>;
  private deadline?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly client: CaltraClient,
    private readonly sessionId: string,
    private readonly disconnected: () => void,
    private readonly clipboardChanged: (available: boolean, message?: ClipboardFeedback) => void,
  ) { this.identity = client.tokenGeneration; }

  async connect(target: HTMLElement, onConnected: () => void, title: string) {
    // Defer all browser-only code until the viewer opens and load it before the single-use grant expires.
    const { default: Viewer } = await import("@novnc/novnc");
    if (this.stopped || this.client.tokenGeneration !== this.identity) return;
    const lease = await this.client.desktops.watch(this.sessionId);
    this.leaseId = lease.leaseId;
    if (this.stopped || this.client.tokenGeneration !== this.identity) return void this.release();
    if (lease.relayOrigin !== "https://app.caltra.dev" &&
        (window.location.protocol !== "https:" || lease.relayOrigin !== window.location.origin)) {
      throw new Error("Untrusted desktop relay.");
    }

    const endpoint = new URL("/desktop-relay", lease.relayOrigin);
    endpoint.protocol = "wss:";
    const viewer = new Viewer(target, endpoint.href, { wsProtocols: ["binary", "grant." + lease.grant] });
    viewer.viewOnly = true;
    this.target = target;
    target.inert = true;
    this.viewer = viewer;
    viewer.scaleViewport = true;
    viewer.resizeSession = false;
    viewer.addEventListener("connect", () => {
      if (this.stopped) return;
      clearTimeout(this.deadline);
      this.connected = true;
      this.canvas = target.querySelector("canvas") ?? undefined;
      this.canvas?.setAttribute("aria-label", title);
      onConnected();
    });
    viewer.addEventListener("clipboard", this.receive);
    viewer.addEventListener("credentialsrequired", this.disconnected);
    viewer.addEventListener("disconnect", this.disconnected);
    this.deadline = setTimeout(this.disconnected, 25_000);
    this.heartbeat = setTimeout(() => void this.renew(lease.leaseId), 15_000);
  }

  private readonly releaseModifiers = () => {
    if (!this.active || !this.controller) return;
    try {
      // The third argument must be false. Omitting it makes noVNC synthesize an entire key press.
      for (const [symbol, code] of modifiers) this.viewer?.sendKey(symbol, code, false);
    } catch {
      // A broken socket may already be closing. The next exclusive connection resets input again.
    }
  };

  /** The existing stream stays connected. Input is disabled locally before asking the API to give it back. */
  async setControl(enabled: boolean) {
    const viewer = this.viewer;
    const leaseId = this.leaseId;
    if (!this.active || !viewer || !leaseId) throw new Error("Desktop unavailable.");
    if (!enabled) {
      this.disableInput();
      await this.client.desktops.handback(this.sessionId, leaseId);
      return;
    }
    await this.client.desktops.control(this.sessionId, leaseId);
    if (!this.active || viewer !== this.viewer) return;
    this.controller = true;
    if (this.target) this.target.inert = false;
    viewer.viewOnly = false;
    this.releaseModifiers();
    this.canvas?.addEventListener("blur", this.releaseModifiers);
    viewer.focus({ preventScroll: true });
  }

  private disableInput() {
    this.inputGeneration++;
    this.canvas?.removeEventListener("blur", this.releaseModifiers);
    this.releaseModifiers();
    this.controller = false;
    this.remoteText = undefined;
    if (this.viewer) this.viewer.viewOnly = true;
    if (this.target) this.target.inert = true;
  }

  private async renew(leaseId: string) {
    try {
      await this.client.desktops.renew(this.sessionId, leaseId);
      if (!this.stopped) this.heartbeat = setTimeout(() => void this.renew(leaseId), 15_000);
    } catch {
      if (!this.stopped) this.disconnected();
    }
  }

  get inputEpoch() { return this.inputGeneration; }

  private get active() {
    return this.connected && !this.stopped && this.client.tokenGeneration === this.identity;
  }

  private static oversized(text: string) {
    // Limit allocation even when a peer ignores the size limit.
    return text.length > maxClipboardBytes || new TextEncoder().encode(text).length > maxClipboardBytes;
  }

  private readonly receive = (event: CustomEvent<{ text: string }>) => {
    if (!this.active || !this.controller) return;
    const text = event.detail.text;
    const oversized = ComputerControl.oversized(text);
    this.remoteText = oversized || !text ? undefined : text;
    this.clipboardChanged(!!this.remoteText, oversized ? "clipboardTooLarge" : undefined);
  };

  /** Only a user gesture can cross the system clipboard boundary. Recheck after each permission prompt. */
  async transfer(direction: "send" | "copy"): Promise<ClipboardFeedback | undefined> {
    const viewer = this.viewer;
    if (!this.active || !viewer || !this.controller) return;
    const input = this.inputGeneration;
    try {
      if (direction === "send") {
        if (!navigator.clipboard?.readText) return "clipboardUnavailable";
        const text = await navigator.clipboard.readText();
        if (!this.active || viewer !== this.viewer || input !== this.inputGeneration) return;
        if (!text) return "emptyClipboard";
        if (ComputerControl.oversized(text)) return "clipboardTooLarge";
        // Legacy RFB converts code points above U+00FF to '?'. The viewer cannot inspect server support.
        if (Array.from(text).some(character => character.charCodeAt(0) > 255)) return "unsupportedText";
        viewer.clipboardPasteFrom(text);
        // The local send supersedes anything previously copied from this VM.
        this.remoteText = undefined;
        this.clipboardChanged(false);
        viewer.focus({ preventScroll: true });
        return "clipboardSent";
      }
      if (!navigator.clipboard?.writeText) return "clipboardUnavailable";
      if (!this.remoteText) return "emptyClipboard";
      await navigator.clipboard.writeText(this.remoteText);
      if (!this.active || viewer !== this.viewer || input !== this.inputGeneration) return;
      viewer.focus({ preventScroll: true });
      return "clipboardCopied";
    } catch {
      return "clipboardFailed";
    }
  }

  /** Tear down the input path before awaiting the server, including when a grant is still in flight. */
  stop(release = true) {
    this.disableInput();
    this.target = undefined;
    this.canvas = undefined;
    this.stopped = true;
    this.connected = false;
    this.remoteText = undefined;
    this.viewer?.removeEventListener("clipboard", this.receive);
    clearTimeout(this.deadline);
    clearTimeout(this.heartbeat);
    this.viewer?.removeEventListener("disconnect", this.disconnected);
    this.viewer?.removeEventListener("credentialsrequired", this.disconnected);
    this.viewer?.disconnect();
    this.viewer = undefined;
    if (!release) this.leaseId = undefined;
    return this.release();
  }

  private async release() {
    const id = this.leaseId;
    this.leaseId = undefined;
    // The old instance can unmount while takeover is still in flight. Never clean up across identities.
    if (!id || this.client.tokenGeneration !== this.identity) return true;
    try {
      await this.client.desktops.release(this.sessionId, id);
      return true;
    } catch {
      // The server also expires an abandoned lease when renewals stop.
      return false;
    }
  }
}
