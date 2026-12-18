export interface CaltraLiveCameraHandlers {
  /** One JPEG frame, at most 640 px on its long side, about once a second. */
  frame(jpeg: Uint8Array): void;
  /** The preview stream or the number of cameras changed. */
  changed(state: { stream: MediaStream | null; canSwitch: boolean }): void;
  /** The camera stopped on its own (unplugged, revoked); the call continues without video. */
  ended(): void;
}

/**
 * Owns the call's camera, separately from its microphone so a refusal never blocks voice.
 * WebRTC consumes the native camera track. For relay calls, frames are drawn into a canvas
 * and encoded once a second inside the relay's size limits. A generation counter makes a
 * permission answer that arrives after stop() release its track instead of reviving the camera.
 */
export class CaltraLiveCamera {
  static readonly frameInterval = 1000;
  static readonly maxLongSide = 640;
  static readonly maxFrameBytes = 256 * 1024;
  private stream?: MediaStream;
  private video?: HTMLVideoElement;
  private canvas?: HTMLCanvasElement;
  private timer?: ReturnType<typeof setInterval>;
  private generation = 0;
  private encoding = false;
  private facing: 'user' | 'environment' = 'user';
  private cameras = 0;

  constructor(private readonly handlers: CaltraLiveCameraHandlers) {}

  get track(): MediaStreamTrack | undefined { return this.stream?.getVideoTracks()[0]; }

  /** Resolves false when stop() ran while the browser was still asking for permission. */
  async start(encodeFrames: boolean): Promise<boolean> {
    const generation = ++this.generation;
    const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: this.facing, width: { ideal: 640 }, height: { ideal: 640 } } });
    if (generation !== this.generation) { CaltraLiveCamera.release(stream); return false; }
    this.attach(stream, encodeFrames);
    this.cameras = await CaltraLiveCamera.countCameras();
    if (generation !== this.generation) return false;
    this.handlers.changed({ stream, canSwitch: this.cameras > 1 });
    if (encodeFrames) this.timer ??= setInterval(() => void this.capture(), CaltraLiveCamera.frameInterval);
    return true;
  }

  /** Flips between the front and back camera; the previous camera keeps running if the switch fails. */
  async switch(): Promise<void> {
    if (!this.stream) return;
    const generation = this.generation;
    const facing = this.facing === 'user' ? 'environment' : 'user';
    const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { exact: facing }, width: { ideal: 640 }, height: { ideal: 640 } } });
    if (generation !== this.generation || !this.stream || this.facing === facing) { CaltraLiveCamera.release(stream); return; }
    this.facing = facing;CaltraLiveCamera.release(this.stream);this.attach(stream, this.timer !== undefined);
    this.handlers.changed({ stream, canSwitch: this.cameras > 1 });
  }

  stop(): void {
    this.generation++;clearInterval(this.timer);this.timer = undefined;
    if (this.stream) CaltraLiveCamera.release(this.stream);
    this.stream = undefined;
    if (this.video) { this.video.pause();this.video.srcObject = null;this.video = undefined; }
    this.canvas = undefined;
  }

  private attach(stream: MediaStream, encodeFrames: boolean): void {
    this.stream = stream;
    stream.getVideoTracks().forEach(track => track.addEventListener('ended', () => {
      if (this.stream !== stream) return;
      this.stop();this.handlers.ended();
    }, { once: true }));
    if (!encodeFrames) return;
    const video = this.video ?? document.createElement('video');
    video.muted = true;video.playsInline = true;video.srcObject = stream;
    this.video = video;
    void video.play().catch(() => undefined);
  }

  private async capture(): Promise<void> {
    const video = this.video, stream = this.stream;
    if (!video || this.encoding || !video.videoWidth || !video.videoHeight) return;
    const scale = Math.min(1, CaltraLiveCamera.maxLongSide / Math.max(video.videoWidth, video.videoHeight));
    const canvas = this.canvas ?? document.createElement('canvas');this.canvas = canvas;
    canvas.width = Math.round(video.videoWidth * scale);canvas.height = Math.round(video.videoHeight * scale);
    const context = canvas.getContext('2d');
    if (!context) return;
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    this.encoding = true;
    try {
      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.7));
      if (!blob || blob.size > CaltraLiveCamera.maxFrameBytes || stream !== this.stream) return;
      const jpeg = new Uint8Array(await blob.arrayBuffer());
      if (stream === this.stream) this.handlers.frame(jpeg);
    } finally { this.encoding = false; }
  }

  private static async countCameras(): Promise<number> {
    try { return (await navigator.mediaDevices.enumerateDevices()).filter(device => device.kind === 'videoinput').length; }
    catch { return 0; }
  }

  private static release(stream: MediaStream): void { stream.getTracks().forEach(track => track.stop()); }
}
