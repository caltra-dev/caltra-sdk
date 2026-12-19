type ZoomRange = { min: number; max: number; step?: number };

export type CameraZoom = { min: number; max: number; value: number };

/**
 * Lets the device choose its physical lenses. Browsers can silently ignore advanced
 * constraints, so only the observed magnification counts towards the requested crop.
 */
export class CameraZoomControl {
  private native?: ZoomRange;
  private actual = 1;
  private requested = 1;
  private applying = false;
  private stopped = false;

  constructor(
    private readonly track: MediaStreamTrack,
    private readonly canCrop: boolean,
    private readonly changed: () => void,
  ) {
    try {
      const range = (track.getCapabilities?.() as (MediaTrackCapabilities & { zoom?: ZoomRange }) | undefined)?.zoom;
      const initial = track.getSettings?.().zoom;
      if (range && range.min > 0 && range.min <= 1 && range.max >= 1 && Number.isFinite(range.max)
          && range.max > range.min && initial && initial >= range.min && initial <= range.max) {
        this.native = range;
        this.actual = initial;
      }
    } catch { /* The browser may withhold camera capabilities. */ }
  }

  get state(): CameraZoom | undefined {
    const min = this.native?.min ?? this.actual;
    // Limit software magnification to avoid sending a tiny, heavily enlarged crop.
    const max = Math.max(this.native?.max ?? this.actual, this.canCrop ? 4 : 1);
    if (max <= min) return undefined;
    return { min, max, value: this.requested };
  }

  get crop(): number { return this.canCrop ? Math.max(1, this.requested / this.actual) : 1; }

  set(value: number): void {
    const range = this.state;
    if (!range || this.stopped || !Number.isFinite(value)) return;
    const next = Math.min(range.max, Math.max(range.min, value));
    if (next === this.requested && next === this.actual) return;
    this.requested = next;
    this.changed();
    if (this.native && !this.applying) void this.apply();
  }

  stop(): void { this.stopped = true; }

  /** Coalesce pinch events so a late hardware adjustment cannot overwrite the last gesture. */
  private async apply(): Promise<void> {
    this.applying = true;
    while (this.native && !this.stopped) {
      const { min, max, step } = this.native;
      const target = this.requested;
      const bounded = Math.min(max, target);
      const stepped = step && step > 0
        ? min + (this.canCrop ? Math.floor : Math.round)((bounded - min) / step + 1e-7) * step
        : bounded;
      const zoom = Math.max(min, Math.min(max, stepped));
      if (Math.abs(zoom - this.actual) > 1e-6) {
        try {
          await this.track.applyConstraints({ advanced: [{ zoom } as MediaTrackConstraintSet] });
          if (this.stopped) break;
          const previous = this.actual;
          this.actual = this.track.getSettings().zoom ?? previous;
          if (this.actual === previous) this.native = undefined;
        } catch { this.native = undefined; }
      }
      if (this.stopped) break;
      if (target !== this.requested && this.native) continue;
      const range = this.state;
      this.requested = range && this.canCrop
        ? Math.max(this.actual, Math.min(range.max, this.requested))
        : this.actual;
      this.changed();
      break;
    }
    this.applying = false;
  }
}
