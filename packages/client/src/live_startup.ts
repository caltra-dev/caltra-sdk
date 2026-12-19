import { z } from "zod";
import type { CaltraLiveOwner } from "./live.js";

const maxTimingMs = 3_600_000;
const timing = z.int().min(0).max(maxTimingMs).optional();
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
  }),
});
export type CaltraLiveStartupReport = z.infer<typeof LiveStartupReportSchema>;
type TimingKey = Exclude<keyof CaltraLiveStartupReport["timings"], "elapsedMs">;
type StartupGrant = {
  connectionId: string;
  grantId: string;
  expiresAt: number;
  upload: (report: CaltraLiveStartupReport) => Promise<void>;
};

/** Records one attempt without retaining media or raw stats. Only a granted attempt can send its timings. */
export class CaltraLiveStartup {
  private static readonly observationMs = 1500;
  private static readonly statsIntervalMs = 150;
  private readonly timings: CaltraLiveStartupReport["timings"] = {};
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
    policy: { startup?: boolean; enhanced_until: string | null; grant_id?: string | null },
    owner: CaltraLiveOwner,
    upload: StartupGrant["upload"],
  ): void {
    if (this.finished || policy.startup !== true || !policy.enhanced_until) return;
    const grantId = z.uuidv4().safeParse(policy.grant_id);
    const expiresAt = Date.parse(policy.enhanced_until);
    if (!grantId.success || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) return;
    this.grant = { connectionId: owner.connectionId, grantId: grantId.data, expiresAt, upload };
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
    this.peer = undefined;
    this.timings.elapsedMs = this.elapsed();
    const grant = this.grant;
    this.grant = undefined;
    void this.publish(outcome, grant);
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
        timings: this.timings,
      });
    } catch { /* A startup report is best effort and never retries. */ }
  }
}
