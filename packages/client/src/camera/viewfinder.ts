import { CameraZoomControl } from './zoom.js';

/**
 * Produces one camera-only view for the local preview, WebRTC and relay JPEGs.
 * Drawing the source video directly keeps controls and chat out of the transmitted image.
 */
export class MobileViewfinder {
  private readonly video = document.createElement('video');
  private readonly canvas = document.createElement('canvas');
  private readonly context = this.canvas.getContext('2d', { alpha: false });
  readonly output: MediaStream;
  readonly zoom: CameraZoomControl;
  private frame?: number;
  private drawn = false;
  private stopped = false;

  constructor(private readonly source: MediaStream, changed: () => void, ended: () => void) {
    this.size();
    this.output = this.createOutput();
    const track = source.getVideoTracks()[0]!;
    this.zoom = new CameraZoomControl(track, this.output !== source, changed);
    if (this.output === source) return;
    this.output.getVideoTracks()[0]!.addEventListener('ended', ended, { once: true });
    this.video.muted = true;
    this.video.playsInline = true;
    this.video.srcObject = source;
    void this.video.play().catch(() => { if (!this.stopped) ended(); });
    this.schedule();
  }

  /** Skip empty canvases before the first camera frame arrives. */
  get image(): HTMLCanvasElement | undefined { return this.drawn ? this.canvas : undefined; }

  stop(): void {
    this.stopped = true;
    this.zoom.stop();
    if (this.output === this.source) return;
    if (this.frame !== undefined) {
      if (this.video.cancelVideoFrameCallback) this.video.cancelVideoFrameCallback(this.frame);
      else cancelAnimationFrame(this.frame);
    }
    this.video.pause();
    this.video.srcObject = null;
    this.output.getTracks().forEach(track => track.stop());
  }

  private createOutput(): MediaStream {
    if (!this.context || !this.canvas.captureStream) return this.source;
    try {
      const output = this.canvas.captureStream(24);
      if (output.getVideoTracks().length) return output;
    } catch { /* Camera-only browsers can still use native zoom. */ }
    return this.source;
  }

  private size(): void {
    const width = Math.max(1, window.innerWidth);
    const height = Math.max(1, window.innerHeight);
    const scale = 960 / Math.max(width, height);
    this.canvas.width = Math.max(2, 2 * Math.round(width * scale / 2));
    this.canvas.height = Math.max(2, 2 * Math.round(height * scale / 2));
  }

  private schedule(): void {
    this.frame = this.video.requestVideoFrameCallback
      ? this.video.requestVideoFrameCallback(this.draw)
      : requestAnimationFrame(this.draw);
  }

  private readonly draw = (): void => {
    if (this.stopped) return;
    const { videoWidth: w, videoHeight: h } = this.video;
    if (w && h && this.video.readyState >= 2) {
      // Only rotate on orientation changes. Opening the chat keyboard must not reframe the call.
      if ((this.canvas.width > this.canvas.height) !== (window.innerWidth > window.innerHeight)) this.size();
      const { width, height } = this.canvas;
      const scale = Math.min(w / width, h / height) / this.zoom.crop;
      const sw = width * scale, sh = height * scale;
      this.context!.drawImage(this.video, (w - sw) / 2, (h - sh) / 2, sw, sh, 0, 0, width, height);
      this.drawn = true;
    }
    this.schedule();
  };
}
