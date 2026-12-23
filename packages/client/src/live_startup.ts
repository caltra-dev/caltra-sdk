import { z } from "zod";
import type { CaltraLiveOwner } from "./live.js";

const maxTimingMs = 3_600_000;
const timing = z.int().min(0).max(maxTimingMs).optional();
const webRtcTimings = {
  iceCheckingMs: timing,
  iceConnectedMs: timing,
  dtlsConnectingMs: timing,
  dtlsConnectedMs: timing,
  peerConnectedMs: timing,
  sctpConnectedMs: timing,
  dataChannelOpenMs: timing,
  firstMessageMs: timing,
};
export const LiveStartupReportSchema = z.strictObject({
  signal: z.literal("startup"),
  connectionId: z.uuidv4(),
  transport: z.enum(["webrtc", "relay"]),
  grantId: z.uuidv4(),
  outcome: z.enum(["ready", "failed", "cancelled"]),
  timings: z.strictObject({
    microphoneMs: timing,
    offerMs: timing,
    iceMs: timing,
    audioGraphMs: timing,
    requestMs: timing,
    fetchMs: timing,
    responseMs: timing,
    remoteDescriptionMs: timing,
    relayOpenMs: timing,
    relayAcceptedMs: timing,
    readyMs: timing,
    firstOutboundMs: timing,
    playbackMs: timing,
    playbackBlockedMs: timing,
    elapsedMs: timing,
    ...webRtcTimings,
  }),
});
export type CaltraLiveStartupReport = z.infer<typeof LiveStartupReportSchema>;
type TimingKey = Exclude<keyof CaltraLiveStartupReport["timings"], "elapsedMs">;
type StartupGrant = {
  connectionId: string;
  grantId: string;
  expiresAt: number;
  webRtcStartup: boolean;
  upload: (report: CaltraLiveStartupReport) => Promise<void>;
};

/** Records one attempt without retaining media or raw stats. Only a granted attempt can send its timings. */
export class CaltraLiveStartup {
  private static readonly observationMs = 1500;
  private static readonly statsIntervalMs = 150;
  private readonly timings: CaltraLiveStartupReport["timings"] = {};
  private readonly removeListeners: (() => void)[] = [];
  private observedTransports = new WeakSet<EventTarget>();
  private grant?: StartupGrant;
  private finished = false;
  private deadline?: ReturnType<typeof setTimeout>;
  private poll?: ReturnType<typeof setTimeout>;
  private peer?: RTCPeerConnection;

  constructor(
    private readonly transport: CaltraLiveStartupReport["transport"],
    private readonly startedAt: number,
  ) {}

  authorize(
    policy: { startup?: boolean; webrtc_startup?: boolean; enhanced_until: string | null; grant_id?: string | null },
    owner: CaltraLiveOwner,
    upload: StartupGrant["upload"],
  ): void {
    if (this.finished || policy.startup !== true || !policy.enhanced_until) return;
    const grantId = z.uuidv4().safeParse(policy.grant_id);
    const expiresAt = Date.parse(policy.enhanced_until);
    if (!grantId.success || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) return;
    this.grant = { connectionId: owner.connectionId, grantId: grantId.data, expiresAt, webRtcStartup: policy.webrtc_startup === true, upload };
  }

  record(stage: TimingKey): void {
    if (this.finished || this.timings[stage] !== undefined) return;
    this.timings[stage] = this.elapsed();
    if (this.timings.readyMs !== undefined && this.timings.firstOutboundMs !== undefined &&
        this.timings.playbackMs !== undefined) {
      this.finish("ready");
    }
  }

  ready(): void {
    if (this.finished || this.timings.readyMs !== undefined) return;
    this.record("readyMs");
    if (this.finished) return;
    this.deadline = setTimeout(() => this.finish("ready"), CaltraLiveStartup.observationMs);
    if (this.peer) void this.sampleOutbound(this.peer);
  }

  /** Watch startup-only state changes without taking over the peer's media or lifecycle handlers. */
  observeWebRtc(peer: RTCPeerConnection, channel: RTCDataChannel): void {
    const sample = () => this.sampleWebRtc(peer, channel);
    this.listen(peer, "signalingstatechange", sample);
    this.listen(peer, "iceconnectionstatechange", sample);
    this.listen(peer, "connectionstatechange", sample);
    this.listen(channel, "open", sample);
    this.listen(channel, "message", () => this.record("firstMessageMs"));
    sample();
  }

  /** A discarded local peer cannot contribute media milestones to the submitted offer. */
  resetWebRtcAttempt(): void {
    this.releaseListeners();
    this.observedTransports = new WeakSet<EventTarget>();
    delete this.timings.offerMs;
    delete this.timings.iceMs;
    for (const stage of Object.keys(webRtcTimings) as (keyof typeof webRtcTimings)[]) delete this.timings[stage];
  }

  resetMicrophone(): void { delete this.timings.microphoneMs; }

  /** Read current states as well as future events. SCTP and DTLS may only appear once SDP is applied. */
  sampleWebRtc(peer: RTCPeerConnection, channel?: RTCDataChannel): void {
    if (this.finished) return;
    try {
      const ice = peer.iceConnectionState;
      if (ice === "checking") this.record("iceCheckingMs");
      if (ice === "connected" || ice === "completed") this.record("iceConnectedMs");
      if (peer.connectionState === "connected") this.record("peerConnectedMs");
      if (channel?.readyState === "open") this.record("dataChannelOpenMs");
      const sctp = peer.sctp;
      const dtls = sctp?.transport;
      for (const transport of [sctp, dtls]) {
        if (!transport || this.observedTransports.has(transport)) continue;
        this.observedTransports.add(transport);
        this.listen(transport, "statechange", () => this.sampleWebRtc(peer, channel));
      }
      if (sctp?.state === "connected") this.record("sctpConnectedMs");
      if (dtls?.state === "connecting") this.record("dtlsConnectingMs");
      if (dtls?.state === "connected") this.record("dtlsConnectedMs");
    } catch { /* Older or partial WebRTC implementations may omit transport state. */ }
  }

  private listen(target: EventTarget, name: string, handler: () => void): void {
    try {
      if (this.finished || typeof target.addEventListener !== "function" || typeof target.removeEventListener !== "function") return;
      target.addEventListener(name, handler);
      this.removeListeners.push(() => target.removeEventListener(name, handler));
    } catch { /* Optional timing observers may not be supported by this browser. */ }
  }

  /** Begin polling only after the microphone is enabled and the provider has signalled readiness. */
  observeOutbound(peer: RTCPeerConnection): void {
    if (this.finished || !this.grant) return;
    this.peer = peer;
    if (this.timings.readyMs !== undefined) void this.sampleOutbound(peer);
  }

  finish(outcome: CaltraLiveStartupReport["outcome"]): void {
    if (this.finished) return;
    this.finished = true;
    if (this.timings.readyMs !== undefined) outcome = "ready";
    clearTimeout(this.deadline);
    clearTimeout(this.poll);
    this.releaseListeners();
    this.peer = undefined;
    this.timings.elapsedMs = this.elapsed();
    const grant = this.grant;
    this.grant = undefined;
    void this.publish(outcome, grant);
  }

  private releaseListeners(): void {
    for (const remove of this.removeListeners.splice(0)) {
      try { remove(); } catch { /* Listener cleanup must not interrupt call cleanup. */ }
    }
  }

  private elapsed(): number {
    return Math.min(maxTimingMs, Math.max(0, Math.round(performance.now() - this.startedAt)));
  }

  private async sampleOutbound(peer: RTCPeerConnection): Promise<void> {
    if (this.finished || !this.grant || Date.now() >= this.grant.expiresAt) return;
    try {
      const stats = await peer.getStats();
      if (this.finished || !this.grant || Date.now() >= this.grant.expiresAt) return;
      let sent = false;
      stats.forEach(stat => {
        if (stat.type === "outbound-rtp" && (stat.kind ?? stat.mediaType) === "audio" && stat.packetsSent > 0) sent = true;
      });
      if (sent) this.record("firstOutboundMs");
      else this.poll = setTimeout(() => void this.sampleOutbound(peer), CaltraLiveStartup.statsIntervalMs);
    } catch { /* Stats can be unavailable or the peer may have closed. */ }
  }

  private async publish(outcome: CaltraLiveStartupReport["outcome"], grant?: StartupGrant): Promise<void> {
    // Let media and cleanup continue before recording measures or calling a custom transport.
    await Promise.resolve();
    for (const [stage, duration] of Object.entries(this.timings)) {
      const name = `caltra.live.startup.${this.transport}.${outcome}.${stage}`;
      try {
        performance.clearMeasures(name);
        performance.measure(name, { start: this.startedAt, duration });
      } catch { /* Older or restricted User Timing implementations may reject the options. */ }
    }
    if (!grant || Date.now() >= grant.expiresAt) return;
    try {
      await grant.upload({
        signal: "startup",
        connectionId: grant.connectionId,
        transport: this.transport,
        grantId: grant.grantId,
        outcome,
        // Earlier servers accept the startup signal but reject unfamiliar timing keys.
        timings: grant.webRtcStartup ? this.timings : Object.fromEntries(
          Object.entries(this.timings).filter(([stage]) => !Object.hasOwn(webRtcTimings, stage)),
        ),
      });
    } catch { /* A startup report is best effort and never retries. */ }
  }
}
