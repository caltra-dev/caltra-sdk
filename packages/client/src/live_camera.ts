import { MobileViewfinder } from './camera/viewfinder.js';
import type { CameraZoom } from './camera/zoom.js';

export interface CaltraLiveCameraHandlers {
  /** One JPEG frame, at most 640 px on its long side, about once a second. */
  frame(jpeg: Uint8Array): void;
  /** Publish the exact outgoing stream and the zoom limits for the current camera. */
  changed(state: { stream: MediaStream; canSwitch: boolean; zoom?: CameraZoom }): void;
  /** The camera stopped on its own (unplugged, revoked); the call continues without video. */
  ended(): void;
}

/**
 * Owns the call's camera separately from its microphone so a refusal never blocks voice.
 * A generation counter makes a permission answer arriving after stop() release its track.
 */
export class CaltraLiveCamera {
  static readonly mobileQuery = '(max-width: 767px), (pointer: coarse) and (max-height: 767px)';
  static readonly frameInterval = 1000;
  static readonly maxLongSide = 640;
  static readonly maxFrameBytes = 256 * 1024;
  private stream?: MediaStream;
  private view?: MobileViewfinder;
  private video?: HTMLVideoElement;
  private canvas?: HTMLCanvasElement;
  private timer?: ReturnType<typeof setInterval>;
  private generation = 0;
  private encoding = false;
  private keepPhotoSource = false;
  private mobile = false;
  private facing: 'user' | 'environment' = 'user';
  private cameras = 0;
  private rearDevice?: string;
  private switching?: MediaStream;

  constructor(private readonly handlers: CaltraLiveCameraHandlers) {}

  private get output(): MediaStream | undefined { return this.view?.output ?? this.stream; }
  get track(): MediaStreamTrack | undefined { return this.output?.getVideoTracks()[0]; }
  get direction(): 'user' | 'environment' { return this.facing; }

  /** Uses the physical track to detect a paused sensor even when the viewfinder has a canvas track. */
  get photoTrack(): MediaStreamTrack | undefined {
    const track = this.stream?.getVideoTracks()[0];
    if (!this.switching && track?.readyState === 'live' && track.enabled && !track.muted) return track;
  }

  /** Encode the current viewfinder image with a dedicated canvas, preserving mobile framing and zoom. */
  async capturePhoto(track: MediaStreamTrack, signal: AbortSignal, onShutter: () => void): Promise<Blob> {
    const stream = this.output;
    if (!stream || this.photoTrack !== track) throw new Error('The Live camera changed.');
    let temporary: HTMLVideoElement | undefined;
    try {
      const image = this.view?.image;
      let video = this.video;
      if (!image && (!video || video.readyState < 2)) {
        temporary = document.createElement('video');
        temporary.muted = true;
        temporary.playsInline = true;
        temporary.srcObject = stream;
        video = temporary;
        await CaltraLiveCamera.playForPhoto(temporary, signal);
      }
      signal.throwIfAborted();
      if (this.photoTrack !== track) throw new Error('The Live camera changed.');

      const width = image?.width ?? video?.videoWidth;
      const height = image?.height ?? video?.videoHeight;
      const source = image ?? video;
      if (!source || !width || !height) throw new Error('No camera frame is available.');
      const encode = CaltraLiveCamera.copyFrame(source, width, height);
      onShutter();
      return await encode();
    } finally {
      if (temporary) { temporary.pause(); temporary.srcObject = null; }
    }
  }

  /** Copy only an already playing source. Encoding can wait for an authorized request. */
  freezePhoto(track: MediaStreamTrack): (() => Promise<Blob>) | undefined {
    if (this.photoTrack !== track) return;
    const image = this.view?.image;
    if (image) return CaltraLiveCamera.copyFrame(image, image.width, image.height);
    const video = this.video;
    if (video && video.readyState >= 2 && video.videoWidth && video.videoHeight) {
      return CaltraLiveCamera.copyFrame(video, video.videoWidth, video.videoHeight);
    }
  }

  private static copyFrame(source: CanvasImageSource, width: number, height: number): () => Promise<Blob> {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) throw new Error('Camera frame encoding is unavailable.');
    context.drawImage(source, 0, 0, width, height);
    return async () => {
      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.9));
      if (!blob?.size || blob.type !== 'image/jpeg') throw new Error('Could not encode a JPEG frame.');
      return blob;
    };
  }

  private static async playForPhoto(video: HTMLVideoElement, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    let abort: (() => void) | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        video.play().then(resolve, reject);
      });
    } finally {
      if (abort) signal.removeEventListener('abort', abort);
    }
  }

  /** Resolves false when stop() ran while the browser was still asking for permission. */
  async start(encodeFrames: boolean, keepPhotoSource = false, facing?: 'user' | 'environment'): Promise<boolean> {
    const generation = ++this.generation;
    this.keepPhotoSource = keepPhotoSource;
    this.mobile = typeof window !== 'undefined' && !!window.matchMedia?.(CaltraLiveCamera.mobileQuery).matches;
    this.facing = facing ?? (this.mobile ? 'environment' : 'user');
    if (this.mobile) {
      const rear = await CaltraLiveCamera.wideRearCamera();
      if (generation !== this.generation) return false;
      this.rearDevice = rear;
    }
    const stream = await this.open(this.facing);
    if (generation !== this.generation) { CaltraLiveCamera.release(stream); return false; }
    this.attach(stream, encodeFrames);
    this.cameras = await CaltraLiveCamera.countCameras();
    if (generation !== this.generation) return false;
    this.publish();
    if (encodeFrames) this.timer ??= setInterval(() => void this.capture(), CaltraLiveCamera.frameInterval);
    return true;
  }

  setZoom(value: number): void { this.view?.zoom.set(value); }

  /** Keep the existing feed until the replacement is available on devices that allow it. */
  async switch(): Promise<void> {
    const previous = this.stream;
    if (!previous || this.switching === previous) return;
    this.switching = previous;
    const facing = this.facing === 'user' ? 'environment' : 'user';
    try {
      let stream: MediaStream;
      try {
        stream = await this.open({ exact: facing });
      } catch (error) {
        // Some mobile platforms only permit one active camera. Release and retry
        // exclusively for a busy sensor, never for a permission refusal.
        if (previous !== this.stream || !this.mobile || !(error instanceof DOMException)
            || error.name !== 'NotReadableError') throw error;
        CaltraLiveCamera.release(previous);
        try {
          stream = await this.open({ exact: facing });
        } catch {
          if (previous === this.stream) this.handlers.ended();
          return;
        }
      }
      if (this.stream !== previous) { CaltraLiveCamera.release(stream); return; }
      this.facing = facing;
      this.detach();
      this.attach(stream, this.timer !== undefined);
      this.publish();
    } finally {
      if (this.switching === previous) this.switching = undefined;
    }
  }

  stop(): void {
    this.generation++;
    clearInterval(this.timer);
    this.timer = undefined;
    this.detach();
    this.canvas = undefined;
  }

  private open(facingMode: ConstrainDOMString): Promise<MediaStream> {
    // Request camera zoom access only for mobile. An ideal facing direction still
    // permits single-camera devices to join with whichever camera they have.
    const rear = facingMode === 'environment' || (typeof facingMode === 'object' && !Array.isArray(facingMode) && facingMode.exact === 'environment');
    const preference = rear && this.rearDevice ? { deviceId: { ideal: this.rearDevice } } : {};
    const video = this.mobile
      ? { facingMode, ...preference, width: { ideal: 1280 }, height: { ideal: 1280 }, zoom: true }
      : { facingMode, width: { ideal: 640 }, height: { ideal: 640 } };
    return navigator.mediaDevices.getUserMedia({ audio: false, video });
  }

  private publish(): void {
    const stream = this.output;
    if (stream) this.handlers.changed({ stream, canSwitch: this.cameras > 1, zoom: this.view?.zoom.state });
  }

  private detach(): void {
    const stream = this.stream;
    this.stream = undefined;
    this.view?.stop();
    this.view = undefined;
    if (stream) CaltraLiveCamera.release(stream);
    if (this.video) { this.video.pause(); this.video.srcObject = null; this.video = undefined; }
  }

  private attach(stream: MediaStream, encodeFrames: boolean): void {
    this.stream = stream;
    const track = stream.getVideoTracks()[0]!;
    const facing = track.getSettings?.().facingMode;
    if (facing === 'user' || facing === 'environment') this.facing = facing;
    const ended = () => {
      if (this.stream !== stream) return;
      this.stop();
      this.handlers.ended();
    };
    track.addEventListener('ended', ended, { once: true });
    if (this.mobile) {
      this.view = new MobileViewfinder(stream, () => this.publish(), ended);
      this.view.zoom.set(1);
    }
    if ((!encodeFrames && !this.keepPhotoSource) || this.output !== stream) return;
    const video = document.createElement('video');
    video.muted = true; video.playsInline = true; video.srcObject = stream;
    this.video = video;
    void video.play().catch(() => undefined);
  }

  private async capture(): Promise<void> {
    const source = this.video ?? this.view?.image, stream = this.stream;
    const width = this.video?.videoWidth ?? this.view?.image?.width;
    const height = this.video?.videoHeight ?? this.view?.image?.height;
    if (!source || this.encoding || !width || !height) return;
    const scale = Math.min(1, CaltraLiveCamera.maxLongSide / Math.max(width, height));
    const canvas = this.canvas ?? document.createElement('canvas');this.canvas = canvas;
    canvas.width = Math.round(width * scale);canvas.height = Math.round(height * scale);
    const context = canvas.getContext('2d');
    if (!context) return;
    context.drawImage(source, 0, 0, canvas.width, canvas.height);
    this.encoding = true;
    try {
      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.7));
      if (!blob || blob.size > CaltraLiveCamera.maxFrameBytes || stream !== this.stream) return;
      const jpeg = new Uint8Array(await blob.arrayBuffer());
      if (stream === this.stream) this.handlers.frame(jpeg);
    } finally { this.encoding = false; }
  }

  /** Prefer a rear input covering both normal and ultrawide framing when the
   * browser already exposes device capabilities. Never infer a lens from its name or order. */
  private static async wideRearCamera(): Promise<string | undefined> {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      for (const device of devices) {
        if (device.kind !== 'videoinput' || !device.deviceId || !('getCapabilities' in device)) continue;
        const capabilities = (device as InputDeviceInfo).getCapabilities() as MediaTrackCapabilities & { zoom?: { min: number; max: number } };
        const range = capabilities.zoom;
        if (capabilities.facingMode?.includes('environment') && range && range.min > 0 && range.min <= 0.5 && range.max >= 1) {
          return device.deviceId;
        }
      }
    } catch { /* Device metadata is often unavailable until permission is granted. */ }
    return undefined;
  }

  private static async countCameras(): Promise<number> {
    try { return (await navigator.mediaDevices.enumerateDevices()).filter(device => device.kind === 'videoinput').length; }
    catch { return 0; }
  }

  private static release(stream: MediaStream): void { stream.getTracks().forEach(track => track.stop()); }
}
