import { z } from 'zod';
import type { CaltraLiveOwner } from './live.js';

export const LivePhotoCaptureSchema = z.object({
  id: z.uuid(),
  countdown_seconds: z.number().int().min(0).max(5),
  filename: z.string().min(1),
  expires_at: z.iso.datetime({ offset: true }),
});
type LivePhotoCaptureRequest = z.infer<typeof LivePhotoCaptureSchema>;
export type CaltraLivePhotoCaptureResult = { attachment_id: string } | {
  error: 'camera_unavailable' | 'capture_failed' | 'upload_failed' | 'cancelled';
};

/** Transient viewfinder state. The preview URL is valid only while this capture is shown. */
export interface CaltraLivePhotoCaptureSnapshot {
  id: string;
  remaining: number;
  previewUrl?: string;
  status: 'countdown' | 'saving' | 'saved' | 'failed';
}

interface Capture {
  owner: CaltraLiveOwner;
  request: LivePhotoCaptureRequest;
  track: MediaStreamTrack;
  countdownEndsAt: number;
  controller: AbortController;
  tick?: ReturnType<typeof setTimeout>;
  expiry?: ReturnType<typeof setTimeout>;
  submitting?: boolean;
}

/** Executes at most one still per owned request and keeps the browser preview local. */
export class CaltraLivePhotoCapture {
  private readonly seen = new Map<string, number>();
  private capture?: Capture;
  private snapshot: CaltraLivePhotoCaptureSnapshot | null = null;
  private clearPreview?: ReturnType<typeof setTimeout>;

  constructor(private readonly handlers: {
    track: () => MediaStreamTrack | undefined;
    read: (track: MediaStreamTrack, signal: AbortSignal) => Promise<Blob>;
    upload: (name: string, blob: Blob, signal: AbortSignal) => Promise<string>;
    discard: (attachmentId: string) => Promise<unknown>;
    report: (owner: CaltraLiveOwner, id: string, result: CaltraLivePhotoCaptureResult) => Promise<void>;
    changed: (snapshot: CaltraLivePhotoCaptureSnapshot | null) => void;
  }) {}

  observe(owner: CaltraLiveOwner, request?: LivePhotoCaptureRequest | null): void {
    // Undefined is an older response without authoritative capture state.
    if (request === undefined) return;
    if (!request) {
      if (this.capture && !this.capture.submitting) this.cancel(false);
      return;
    }

    const now = Date.now();
    const expires = Date.parse(request.expires_at);
    for (const [id, until] of this.seen) if (until <= now) this.seen.delete(id);
    if (expires <= now || this.seen.has(request.id)) return;
    this.cancel(false);
    this.seen.set(request.id, expires);

    const track = this.visibleTrack();
    if (!track) {
      void this.handlers.report(owner, request.id, { error: 'camera_unavailable' }).catch(() => undefined);
      return;
    }

    const capture: Capture = { owner, request, track, controller: new AbortController(),
      countdownEndsAt: now + request.countdown_seconds * 1000 };
    this.capture = capture;
    capture.expiry = setTimeout(() => this.cancel(false), expires - now);
    document.addEventListener('visibilitychange', this.visibilityChanged);
    this.advance(capture);
  }

  cancelCountdown(): void {
    if (this.snapshot?.status === 'countdown') this.cancel();
  }

  /** Release resources immediately when the camera stops or the call closes. */
  cancel(notify = true): void {
    const capture = this.capture;
    if (!capture) return;
    this.release(capture);
    this.publish(null);
    if (notify && !capture.submitting) {
      void this.handlers.report(capture.owner, capture.request.id, { error: 'cancelled' }).catch(() => undefined);
    }
  }

  close(): void {
    this.cancel();
    this.seen.clear();
    this.publish(null);
  }

  private visibleTrack(): MediaStreamTrack | undefined {
    if (typeof document === 'undefined' || document.visibilityState !== 'visible') return;
    return this.handlers.track();
  }

  private readonly visibilityChanged = (): void => {
    if (document.visibilityState !== 'visible') this.cancel();
  };

  private advance(capture: Capture): void {
    if (!this.canContinue(capture)) return;
    const remainingMs = capture.countdownEndsAt - Date.now();
    if (remainingMs <= 0) {
      void this.save(capture);
      return;
    }
    const remaining = Math.ceil(remainingMs / 1000);
    this.publish({ id: capture.request.id, remaining, status: 'countdown' });
    if (this.capture === capture) {
      capture.tick = setTimeout(() => this.advance(capture), remainingMs - (remaining - 1) * 1000);
    }
  }

  private canContinue(capture: Capture): boolean {
    if (this.capture !== capture) return false;
    const valid = Date.parse(capture.request.expires_at) > Date.now();
    if (valid && this.visibleTrack() === capture.track) return true;
    this.cancel(valid);
    return false;
  }

  private async save(capture: Capture): Promise<void> {
    const { id, filename } = capture.request;
    const { signal } = capture.controller;
    let error: 'capture_failed' | 'upload_failed' = 'capture_failed';
    let attachmentId: string | undefined;
    this.publish({ id, remaining: 0, status: 'saving' });
    try {
      signal.throwIfAborted();
      const blob = await this.handlers.read(capture.track, signal);
      if (!this.canContinue(capture)) return;
      const previewUrl = URL.createObjectURL(blob);
      this.publish({ id, remaining: 0, previewUrl, status: 'saving' });
      error = 'upload_failed';
      signal.throwIfAborted();
      attachmentId = await this.handlers.upload(filename, blob, signal);
      if (!this.canContinue(capture)) return;
      capture.submitting = true;
      await this.handlers.report(capture.owner, id, { attachment_id: attachmentId });
      if (this.capture === capture) this.finish(capture, { id, remaining: 0, previewUrl, status: 'saved' });
    } catch {
      if (this.capture === capture) {
        void this.handlers.report(capture.owner, id, { error }).catch(() => undefined);
        this.finish(capture, { id, remaining: 0, status: 'failed' });
      }
    } finally {
      // Once a completion is in flight it can have attached the JPEG even if the response was lost.
      if (attachmentId && !capture.submitting) void this.handlers.discard(attachmentId).catch(() => undefined);
    }
  }

  private finish(capture: Capture, snapshot: CaltraLivePhotoCaptureSnapshot): void {
    this.release(capture);
    this.publish(snapshot);
    if (this.snapshot === snapshot) this.clearPreview = setTimeout(() => this.publish(null), 3000);
  }

  private release(capture: Capture): void {
    this.capture = undefined;
    clearTimeout(capture.tick);
    clearTimeout(capture.expiry);
    document.removeEventListener('visibilitychange', this.visibilityChanged);
    capture.controller.abort();
  }

  private publish(snapshot: CaltraLivePhotoCaptureSnapshot | null): void {
    clearTimeout(this.clearPreview);
    const previous = this.snapshot;
    if (previous?.previewUrl && previous.previewUrl !== snapshot?.previewUrl) URL.revokeObjectURL(previous.previewUrl);
    this.snapshot = snapshot;
    if (previous || snapshot) this.handlers.changed(snapshot);
  }
}
