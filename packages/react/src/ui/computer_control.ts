import type { CaltraClient } from "@caltra/client";
import type RFB from "@novnc/novnc";

/** Owns one viewer and its input lease. The lease ID fences late renewals and cleanup to this takeover. */
export class ComputerControl {
  private viewer?: RFB;
  private leaseId?: string;
  private stopped = false;
  private readonly identity: number;
  private heartbeat?: ReturnType<typeof setTimeout>;
  private deadline?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly client: CaltraClient,
    private readonly sessionId: string,
    private readonly disconnected: () => void,
  ) { this.identity = client.tokenGeneration; }

  async connect(target: HTMLElement, onConnected: () => void, title: string) {
    // Defer all browser-only code until the viewer opens and load it before the single-use grant expires.
    const { default: Viewer } = await import("@novnc/novnc");
    if (this.stopped || this.client.tokenGeneration !== this.identity) return;
    const lease = await this.client.desktops.takeover(this.sessionId);
    this.leaseId = lease.leaseId;
    if (this.stopped || this.client.tokenGeneration !== this.identity) return void this.release();
    if (lease.relayOrigin !== "https://app.caltra.dev" &&
        (window.location.protocol !== "https:" || lease.relayOrigin !== window.location.origin)) {
      throw new Error("Untrusted desktop relay.");
    }

    const endpoint = new URL("/desktop-relay", lease.relayOrigin);
    endpoint.protocol = "wss:";
    const viewer = new Viewer(target, endpoint.href, { wsProtocols: ["binary", "grant." + lease.grant] });
    this.viewer = viewer;
    viewer.scaleViewport = true;
    viewer.resizeSession = false;
    viewer.addEventListener("connect", () => {
      if (this.stopped) return;
      clearTimeout(this.deadline);
      target.querySelector("canvas")?.setAttribute("aria-label", title);
      onConnected();
    });
    viewer.addEventListener("credentialsrequired", this.disconnected);
    viewer.addEventListener("disconnect", this.disconnected);
    this.deadline = setTimeout(this.disconnected, 25_000);
    this.heartbeat = setTimeout(() => void this.renew(lease.leaseId), 15_000);
  }

  private async renew(leaseId: string) {
    try {
      await this.client.desktops.renew(this.sessionId, leaseId);
      if (!this.stopped) this.heartbeat = setTimeout(() => void this.renew(leaseId), 15_000);
    } catch {
      if (!this.stopped) this.disconnected();
    }
  }

  /** Touch keyboards need explicit key presses for keys like Enter and Tab. */
  key(symbol: number, code: string) { this.viewer?.sendKey(symbol, code); }

  type(text: string) {
    for (const character of text) {
      const point = character.codePointAt(0)!;
      this.key(point <= 255 ? point : 0x01000000 + point, "");
    }
  }

  /** Tear down the input path before awaiting the server, including when a grant is still in flight. */
  stop(release = true) {
    this.stopped = true;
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
