import { z } from "zod";
import { CaltraLiveDisconnectSchema } from "./live_disconnect.js";
import type { CaltraLiveSnapshot } from "./live.js";

const state = CaltraLiveDisconnectSchema.pick({
  peer: true, ice: true, channel: true, video: true, visibility: true, online: true,
});
const eventSchema = state.extend({
  kind: z.enum(["start", "active", "peer", "ice", "channel", "camera", "microphone", "visibility", "network", "stats", "disconnect"]),
  ageMs: z.int().min(0).max(30_000),
  muted: z.boolean(),
  packetsLost: z.int().min(0).max(2_147_483_647).nullable(),
  rttMs: z.int().min(0).max(60_000).nullable(),
});
type LiveEvent = z.infer<typeof eventSchema>;
export const LiveDiagnosticReportSchema = CaltraLiveDisconnectSchema.extend({
  grantId: z.uuidv4().optional(),
  events: z.array(eventSchema).max(30).optional(),
}).refine(report => !report.events || !!report.grantId, { message: "Enhanced events require a grant." });
export type CaltraLiveDiagnosticReport = z.infer<typeof LiveDiagnosticReportSchema>;

/** One call's temporary, memory-only history. No listeners or counters run without an unexpired grant. */
export class CaltraLiveDiagnostics {
  private readonly history: { at: number; event: Omit<LiveEvent, "ageMs"> }[] = [];
  private readonly abort = new AbortController();
  private readonly expiry: ReturnType<typeof setTimeout>;
  private readonly timer?: ReturnType<typeof setInterval>;
  private frozenAt?: number;
  private sampling = false;

  static start(policy: { enhanced_until: string | null; grant_id?: string | null }, snapshot: () => CaltraLiveSnapshot,
    peer?: RTCPeerConnection, channel?: RTCDataChannel) {
    const { enhanced_until: until, grant_id: grantId } = policy;
    if (!until || !grantId || !z.uuidv4().safeParse(grantId).success) return;
    const expires = Date.parse(until);
    if (!Number.isFinite(expires) || expires <= Date.now()) return;
    return new CaltraLiveDiagnostics(grantId, expires, snapshot, peer, channel);
  }

  private constructor(
    private readonly grantId: string,
    private readonly expires: number,
    private readonly snapshot: () => CaltraLiveSnapshot,
    private readonly peer?: RTCPeerConnection,
    private readonly channel?: RTCDataChannel,
  ) {
    const options = { signal: this.abort.signal };
    this.expiry = setTimeout(() => this.close(), expires - Date.now());
    globalThis.document?.addEventListener?.("visibilitychange", () => this.record("visibility"), options);
    globalThis.window?.addEventListener?.("online", () => this.record("network"), options);
    globalThis.window?.addEventListener?.("offline", () => this.record("network"), options);
    peer?.addEventListener?.("connectionstatechange", () => this.record("peer"), options);
    peer?.addEventListener?.("iceconnectionstatechange", () => this.record("ice"), options);
    channel?.addEventListener?.("open", () => this.record("channel"), options);
    channel?.addEventListener?.("closing", () => this.record("channel"), options);
    if (peer) this.timer = setInterval(() => void this.sample(peer), 5000);
    this.record("start");
  }

  record(kind: LiveEvent["kind"], packetsLost: number | null = null, rttMs: number | null = null): void {
    if (this.abort.signal.aborted || Date.now() >= this.expires) return;
    const at = performance.now();
    const { video, muted } = this.snapshot();
    const event = {
      kind, video, muted, packetsLost, rttMs,
      peer: this.peer?.connectionState ?? null, ice: this.peer?.iceConnectionState ?? null,
      channel: this.channel?.readyState ?? null, visibility: globalThis.document?.visibilityState ?? null,
      online: globalThis.navigator?.onLine ?? null,
    };
    while (this.history.length >= 30 || (this.history.length && this.history[0]!.at < at - 30_000)) this.history.shift();
    this.history.push({ at, event });
  }

  /** Freeze before cleanup changes camera and microphone states. Server reconciliation may still suppress this report. */
  freeze(): void {
    this.record("disconnect");
    this.frozenAt = performance.now();
    this.abort.abort();
    clearInterval(this.timer);
  }

  /** Bind the history to the grant from admission. A new override cannot authorize the previous grant's events. */
  enhancement(): { grantId: string; events: LiveEvent[] } | undefined {
    const end = this.frozenAt;
    if (end === undefined || Date.now() >= this.expires) return;
    const events = this.history.filter(({ at }) => end - at <= 30_000)
      .map(({ at, event }) => ({ ...event, ageMs: Math.round(end - at) }));
    return { grantId: this.grantId, events };
  }

  close(): void {
    this.abort.abort();
    clearInterval(this.timer);
    clearTimeout(this.expiry);
    this.history.length = 0;
  }

  private async sample(peer: RTCPeerConnection): Promise<void> {
    if (this.sampling || this.abort.signal.aborted || Date.now() >= this.expires) return;
    this.sampling = true;
    try {
      const report = await peer.getStats();
      let lost: number | null = null;
      let rtt: number | null = null;
      // Only aggregate inbound packet loss and nominated-pair RTT. The raw report can include IP addresses.
      report.forEach(stat => {
        if (stat.type === "inbound-rtp" && Number.isSafeInteger(stat.packetsLost)) {
          lost = Math.min(2_147_483_647, (lost ?? 0) + Math.max(0, stat.packetsLost));
        }
        if (stat.type === "candidate-pair" && stat.nominated && stat.state === "succeeded"
          && Number.isFinite(stat.currentRoundTripTime) && stat.currentRoundTripTime >= 0) {
          rtt = Math.min(60_000, Math.round(stat.currentRoundTripTime * 1000));
        }
      });
      if (lost !== null || rtt !== null) this.record("stats", lost, rtt);
    } catch { /* Stats can disappear during a transport failure. */ }
    finally { this.sampling = false; }
  }
}
