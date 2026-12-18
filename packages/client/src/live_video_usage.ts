interface OutboundVideoStat extends RTCStats {
  kind?: string;
  mediaType?: string;
  bytesSent?: number;
}

/**
 * Estimates transmission time from changes in WebRTC's outbound video counters.
 * The peer can stop sending while the self-preview remains active, so camera-on
 * time alone cannot be used. Sparse or delayed samples can only count one interval.
 */
export class CaltraLiveVideoUsage {
  private static readonly interval = 5000;
  private timer?: ReturnType<typeof setInterval>;
  private pending?: Promise<void>;
  private finalReport?: Promise<void>;
  private previous = new Map<string, number>();
  private sampledAt = 0;
  private total = 0;
  private reported = 0;

  constructor(
    private readonly sender: RTCRtpSender,
    private readonly report: (milliseconds: number) => Promise<void>,
  ) {}

  start(): void {
    if (this.timer !== undefined) return;
    this.sampledAt = performance.now();
    this.finalReport = undefined;
    this.timer = setInterval(() => {
      if (!this.pending) void this.sample().then(() => this.publish());
    }, CaltraLiveVideoUsage.interval);
  }

  /** Begins reading counters before the sender detaches and reuses an in-flight sample. */
  pause(): Promise<void> | undefined {
    if (this.timer === undefined) return this.finalReport;
    clearInterval(this.timer);
    this.timer = undefined;
    this.finalReport = this.sample().then(() => this.publish());
    return this.finalReport;
  }

  private sample(): Promise<void> {
    if (this.pending) return this.pending;
    const now = performance.now();
    const elapsed = Math.min(CaltraLiveVideoUsage.interval, now - this.sampledAt);
    this.sampledAt = now;
    this.pending = this.readCounters(elapsed).finally(() => { this.pending = undefined; });
    return this.pending;
  }

  private async readCounters(elapsed: number): Promise<void> {
    try {
      // Some browsers expose the older mediaType field or omit stats during teardown.
      const report = await this.sender.getStats();
      let advanced = false;
      report.forEach((value: OutboundVideoStat) => {
        if (value.type !== "outbound-rtp" || (value.kind ?? value.mediaType) !== "video"
          || typeof value.bytesSent !== "number") return;
        advanced ||= value.bytesSent > (this.previous.get(value.id) ?? 0);
        this.previous.set(value.id, value.bytesSent);
      });
      if (advanced) this.total += elapsed;
    } catch { /* Stats can disappear when the browser closes the peer. */ }
  }

  private async publish(): Promise<void> {
    const total = Math.floor(this.total);
    if (total <= this.reported) return;
    try {
      await this.report(total);
      this.reported = Math.max(total, this.reported);
    } catch { /* A later cumulative report retries usage without affecting the call. */ }
  }
}
