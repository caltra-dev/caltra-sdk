import { z } from 'zod';
import { CaltraApiError } from './error.js';
import type { CaltraLiveOwner } from './live.js';
import { LivePhotoLocation } from './live_photo_location.js';
import type { CaltraPhotoLocation } from './types.js';

export const LivePhotoCaptureSchema = z.object({
  id: z.uuid(),
  countdown_seconds: z.number().int().min(0).max(5),
  filename: z.string().min(1),
  expires_at: z.iso.datetime({ offset: true }),
  source_event_id: z.string().min(1).optional(),
});
export const LivePhotoCommandSchema = z.object({
  session_id: z.uuid(),
  connection_id: z.uuid(),
  photo_capture: LivePhotoCaptureSchema.extend({
    source_event_id: z.string().min(1),
    countdown_seconds: z.literal(0),
    shutter_expires_at: z.iso.datetime({ offset: true }),
  }),
});
export type LivePhotoCommand = z.infer<typeof LivePhotoCommandSchema>;
type LivePhotoCaptureRequest = z.infer<typeof LivePhotoCaptureSchema> & { shutter_expires_at?: string };
export type CaltraLivePhotoCaptureResult = { attachment_id: string } | {
  error: 'camera_unavailable' | 'capture_failed' | 'upload_failed' | 'cancelled';
};

/** Transient viewfinder state. The preview URL is valid only while this capture is shown. */
export interface CaltraLivePhotoCaptureSnapshot {
  id: string;
  remaining: number;
  previewUrl?: string;
  status: 'countdown' | 'saving' | 'saved' | 'failed' | 'unconfirmed';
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
  private readonly active = new Map<string, Capture>();
  private readonly previews = new Map<string, CaltraLivePhotoCaptureSnapshot>();
  private readonly clearPreviews = new Map<string, ReturnType<typeof setTimeout>>();
  private locationConsent?: AbortController;
  private automaticLocation?: AbortController;
  constructor(private readonly handlers: {
    track: () => MediaStreamTrack | undefined;
    read: (track: MediaStreamTrack, signal: AbortSignal, onShutter: () => void, shutterDeadline?: string) => Promise<Blob>;
    upload: (name: string, blob: Blob, signal: AbortSignal, location?: CaltraPhotoLocation) => Promise<string>;
    discard: (attachmentId: string) => Promise<unknown>;
    report: (owner: CaltraLiveOwner, id: string, result: CaltraLivePhotoCaptureResult) => Promise<void>;
    changed: (snapshot: CaltraLivePhotoCaptureSnapshot | null, photos: readonly CaltraLivePhotoCaptureSnapshot[]) => void;
  }) {}

  /** Consent lasts for this call and can be withdrawn while a lookup is pending. */
  setLocationConsent(consent: boolean): void {
    if (consent) this.locationConsent ??= new AbortController();
    else {
      this.locationConsent?.abort();
      this.locationConsent = undefined;
    }
  }

  /** Host configuration survives call cleanup. Each lookup still belongs to one shutter. */
  setAutomaticLocation(enabled: boolean): void {
    if (enabled) this.automaticLocation ??= new AbortController();
    else {
      this.automaticLocation?.abort();
      this.automaticLocation = undefined;
    }
  }

  observe(owner: CaltraLiveOwner, request?: LivePhotoCaptureRequest | null): void {
    // A state read can predate any owner command, including a null or a previous countdown.
    if (request === undefined) return;
    let legacy: Capture | undefined;
    if (!request?.shutter_expires_at) {
      for (const capture of this.active.values()) {
        if (capture.request.shutter_expires_at) return;
        if (!capture.submitting) legacy = capture;
      }
      if (!request) {
        if (legacy) this.cancelOne(legacy, false);
        return;
      }
    }

    const now = Date.now();
    const expires = Date.parse(request.expires_at);
    for (const [id, until] of this.seen) if (until <= now) this.seen.delete(id);
    if (expires <= now || this.seen.has(request.id)) return;
    if (request.shutter_expires_at && Date.parse(request.shutter_expires_at) <= now) return;
    if (legacy) this.cancelOne(legacy, false);
    this.seen.set(request.id, expires);

    const track = this.visibleTrack();
    if (!track) {
      this.showResult({ id: request.id, remaining: 0, status: 'failed' });
      void this.handlers.report(owner, request.id, { error: 'camera_unavailable' }).catch(() => undefined);
      return;
    }

    const capture: Capture = { owner, request, track, controller: new AbortController(),
      countdownEndsAt: now + request.countdown_seconds * 1000 };
    this.active.set(request.id, capture);
    capture.expiry = setTimeout(() => this.expire(capture), expires - now);
    document.addEventListener('visibilitychange', this.visibilityChanged);
    this.advance(capture);
  }

  cancelCountdown(): void {
    for (const capture of this.active.values()) {
      if (this.previews.get(capture.request.id)?.status === 'countdown') this.cancelOne(capture, true);
    }
  }

  /** Release resources immediately when the camera stops or the call closes. */
  cancel(notify = true): void {
    for (const capture of [...this.active.values()]) this.cancelOne(capture, notify);
  }

  private cancelOne(capture: Capture, notify: boolean): void {
    this.release(capture);
    this.clear(capture.request.id);
    if (notify && !capture.submitting) {
      void this.handlers.report(capture.owner, capture.request.id, { error: 'cancelled' }).catch(() => undefined);
    }
  }

  close(): void {
    this.setLocationConsent(false);
    this.cancel();
    this.seen.clear();
    for (const id of this.previews.keys()) this.clear(id);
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
    if (this.isActive(capture)) {
      capture.tick = setTimeout(() => this.advance(capture), remainingMs - (remaining - 1) * 1000);
    }
  }

  private canContinue(capture: Capture): boolean {
    if (!this.isActive(capture)) return false;
    const valid = Date.parse(capture.request.expires_at) > Date.now();
    if (valid && this.visibleTrack() === capture.track) return true;
    if (valid) this.cancelOne(capture, true);
    else this.expire(capture);
    return false;
  }

  private async save(capture: Capture): Promise<void> {
    const { id, filename } = capture.request;
    const { signal } = capture.controller;
    let error: 'capture_failed' | 'upload_failed' = 'capture_failed';
    let previewUrl: string;
    let attachmentId: string;
    let location: Promise<CaltraPhotoLocation | undefined> | undefined;
    let locationSignal: AbortSignal | undefined;
    this.publish({ id, remaining: 0, status: 'saving' });
    try {
      signal.throwIfAborted();
      const startLocation = (shutterTime: number, consent?: AbortSignal) => {
        if (!consent || consent.aborted || signal.aborted) return;
        // Reserve time for staging and uploading the still regardless of the location result.
        const budget = Math.min(1500, Date.parse(capture.request.expires_at) - Date.now() - 5000);
        if (budget <= 0) return;
        locationSignal = AbortSignal.any([signal, consent]);
        location = LivePhotoLocation.read(new Date(shutterTime).toISOString(), budget, locationSignal);
      };
      const blob = await this.handlers.read(capture.track, signal,
        () => startLocation(Date.now(), this.locationConsentSignal()), capture.request.shutter_expires_at);
      if (!this.canContinue(capture)) return;
      previewUrl = URL.createObjectURL(blob);
      this.publish({ id, remaining: 0, previewUrl, status: 'saving' });
      error = 'upload_failed';
      const photoLocation = location ? await location : undefined;
      if (!this.canContinue(capture)) return;
      signal.throwIfAborted();
      attachmentId = await this.handlers.upload(filename, blob, signal, locationSignal?.aborted ? undefined : photoLocation);
    } catch {
      if (this.isActive(capture)) {
        void this.handlers.report(capture.owner, id, { error }).catch(() => undefined);
        this.finish(capture, { id, remaining: 0, status: 'failed' });
      }
      return;
    }

    if (!this.canContinue(capture)) {
      void this.handlers.discard(attachmentId).catch(() => undefined);
      return;
    }
    capture.submitting = true;
    // A confirmation can arrive after the request expires. The server still checks whether it can publish.
    clearTimeout(capture.expiry);
    const status = await this.acknowledge(capture, attachmentId);
    if (status === 'failed') void this.handlers.discard(attachmentId).catch(() => undefined);
    if (this.isActive(capture)) {
      this.finish(capture, { id, remaining: 0, status, ...(status === 'failed' ? {} : { previewUrl }) });
    }
  }

  private locationConsentSignal(): AbortSignal | undefined {
    return this.automaticLocation?.signal ?? this.locationConsent?.signal;
  }

  private async acknowledge(capture: Capture, attachmentId: string): Promise<'saved' | 'failed' | 'unconfirmed'> {
    const report = () => this.handlers.report(capture.owner, capture.request.id, { attachment_id: attachmentId });
    try {
      await report();
      return 'saved';
    } catch (error) {
      if (error instanceof CaltraApiError && error.status >= 400 && error.status < 500 && error.status !== 408) return 'failed';
    }

    // A timeout, connection loss or gateway failure can follow publication. Repeating the same
    // attachment acknowledgement is idempotent. Any other result could conflict with it.
    if (!this.isActive(capture)) return 'unconfirmed';
    try {
      await report();
      return 'saved';
    } catch {
      return 'unconfirmed';
    }
  }

  private expire(capture: Capture): void {
    this.finish(capture, { id: capture.request.id, remaining: 0, status: 'failed' });
  }

  private finish(capture: Capture, snapshot: CaltraLivePhotoCaptureSnapshot): void {
    this.release(capture);
    this.showResult(snapshot);
  }

  private showResult(snapshot: CaltraLivePhotoCaptureSnapshot): void {
    this.clearPreviews.set(snapshot.id, setTimeout(() => this.clear(snapshot.id), 3000));
    this.publish(snapshot);
  }

  private isActive(capture: Capture): boolean {
    return this.active.get(capture.request.id) === capture;
  }

  private release(capture: Capture): void {
    this.active.delete(capture.request.id);
    clearTimeout(capture.tick);
    clearTimeout(capture.expiry);
    if (!this.active.size) document.removeEventListener('visibilitychange', this.visibilityChanged);
    capture.controller.abort();
  }

  private clear(id: string): void {
    clearTimeout(this.clearPreviews.get(id));
    this.clearPreviews.delete(id);
    const previous = this.previews.get(id);
    if (previous?.previewUrl) URL.revokeObjectURL(previous.previewUrl);
    if (this.previews.delete(id)) this.changed();
  }

  private publish(snapshot: CaltraLivePhotoCaptureSnapshot): void {
    const previous = this.previews.get(snapshot.id);
    if (previous?.previewUrl && previous.previewUrl !== snapshot.previewUrl) URL.revokeObjectURL(previous.previewUrl);
    this.previews.set(snapshot.id, snapshot);
    this.changed();
  }

  private changed(): void {
    const photos = [...this.previews.values()];
    // Keep the existing cancel control reachable and surface a failure even if a sibling succeeds.
    const selected = photos.find(photo => photo.status === 'countdown')
      ?? photos.find(photo => photo.status === 'failed' || photo.status === 'unconfirmed')
      ?? photos.findLast(photo => photo.status === 'saving')
      ?? photos.at(-1) ?? null;
    this.handlers.changed(selected, photos);
  }
}
