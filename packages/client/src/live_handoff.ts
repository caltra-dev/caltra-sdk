/** Sample only remote progress. A local sender can keep counting packets on a broken route. */
export class LiveHandoff {
  private readonly started = performance.now();
  private previous = new Map<string, number>();
  private lastProgress?: number;
  private reading = false;

  constructor(private readonly peer: RTCPeerConnection) {}

  /** Allow native ICE more time only while the remote endpoint is still responding. */
  expired(): boolean {
    const now = performance.now();
    const elapsed = now - this.started;
    return elapsed >= 20_000 || (elapsed >= 10_000 && (this.lastProgress === undefined || now - this.lastProgress > 5_000));
  }

  /** A hanging or unsupported stats read must never extend the recovery deadline. */
  async sample(): Promise<void> {
    if (this.reading) return;
    this.reading = true;
    try {
      const report = await this.peer.getStats();
      const counters = new Map<string, number>();
      report.forEach(stat => {
        if (stat.type === 'inbound-rtp' && (stat.kind ?? stat.mediaType) === 'audio' && typeof stat.packetsReceived === 'number') {
          counters.set(stat.id, stat.packetsReceived);
        }
        if (stat.type === 'transport') {
          const pair = report.get(stat.selectedCandidatePairId);
          if (pair?.type === 'candidate-pair' && typeof pair.responsesReceived === 'number') {
            counters.set(pair.id, pair.responsesReceived);
          }
        }
      });
      for (const [id, count] of counters) {
        const previous = this.previous.get(id);
        if (previous !== undefined && count > previous) this.lastProgress = performance.now();
      }
      this.previous = counters;
    } catch { /* Missing browser statistics leave the ordinary grace period in place. */ }
    finally { this.reading = false; }
  }
}
