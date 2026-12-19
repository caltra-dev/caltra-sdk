type ZoomRange = { min: number; max: number; step?: number };
type ZoomCapabilities = MediaTrackCapabilities & { zoom?: ZoomRange };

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
      const range = (track.getCapabilities?.() as ZoomCapabilities | undefined)?.zoom;
      const initial = track.getSettings?.().zoom;
      if (range && range.min > 0 && range.min <= 1 && range.max >= 1 && Number.isFinite(range.max)
          && range.max > range.min && initial && initial >= range.min && initial <= range.max) {
        this.native = range;
        this.actual = initial;
      }
    } catch { /* The browser may withhold camera capabilities. */ }
  }

  get state(): CameraZoom | undefined {
    const min = Math.max(0.5, this.native?.min ?? 1);
    const max = Math.max(this.native?.max ?? 1, this.canCrop ? 4 : 1);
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

  private targetZoom({ min, max, step }: ZoomRange, target: number): number {
    const bounded = Math.min(max, target);
    if (!step || step <= 0 || target === 1 || target === min || bounded === max) return bounded;
    // Crop the fraction between hardware steps. Avoid sending floating-point noise
    // such as 2.7000000000000002 to browsers that reject off-step constraints.
    const steps = (this.canCrop ? Math.floor : Math.round)((bounded - min) / step + 1e-7);
    return Math.max(min, Math.min(max, Number((min + steps * step).toFixed(8))));
  }

  private async adjust(zoom: number, exact = false): Promise<void> {
    try {
      const constraints = exact ? { zoom: { exact: zoom } } : { advanced: [{ zoom }] };
      await this.track.applyConstraints(constraints as MediaTrackConstraints);
      if (this.stopped) return;
      const observed = this.track.getSettings().zoom;
      if (observed && Number.isFinite(observed)) this.actual = observed;
    } catch { /* Keep the last confirmed magnification and allow the next adjustment. */ }
  }

  /** Coalesce pinch events so a late hardware adjustment cannot overwrite the last gesture. */
  private async apply(): Promise<void> {
    this.applying = true;
    while (this.native && !this.stopped) {
      const target = this.requested;
      const zoom = this.targetZoom(this.native, target);
      if (Math.abs(zoom - this.actual) > 1e-6) {
        await this.adjust(zoom);
        if (this.stopped) break;
        if (target !== this.requested) continue;
        // A camera may round a request back to its previous value. Never treat that
        // value as the new minimum: digital cropping alone cannot widen the picture.
        if (this.actual > target + 1e-6) {
          await this.adjust(zoom, true);
          if (this.stopped) break;
          if (target !== this.requested) continue;
          if (this.actual > target + 1e-6 && this.actual > 1 && zoom !== 1 && this.canCrop) {
            await this.adjust(1, true);
          }
        }
      }
      if (this.stopped) break;
      if (target !== this.requested) continue;
      // Keep limits independent of the last adjustment. Only reconcile the
      // readout if the device could not deliver the requested framing.
      const value = this.canCrop ? Math.max(this.actual, Math.min(4, target)) : this.actual;
      if (value !== target) {
        this.requested = value;
        this.changed();
      }
      break;
    }
    this.applying = false;
  }
}
