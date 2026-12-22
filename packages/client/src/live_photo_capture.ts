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
const photoAction = z.object({ type: z.literal('choice'), name: z.literal('photo_action'), choice: z.literal('capture_photo') });
export const LivePhotoDecisionSchema = z.object({
  type: z.literal('decision.event'),
  delegation_id: z.null(),
  trigger_id: z.string().min(1),
  source_event_type: z.literal('session.output_transcript.delta'),
  source_event_id: z.string().min(1),
  event: z.object({
    type: z.literal('decision.completed'),
    decision: z.object({
      answers: z.array(z.unknown()).refine(answers => answers.some(answer => photoAction.safeParse(answer).success)),
    }),
  }),
});
const decisionFrameLifetimeMs = 5000;
const maxRecentDecisionSources = 64;

type LivePhotoCaptureRequest = z.infer<typeof LivePhotoCaptureSchema>;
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
  frozen?: FrozenFrame;
}

interface FrozenFrame {
  owner: CaltraLiveOwner;
  sourceId: string;
  track: MediaStreamTrack;
  expiresAt: number;
  shutterTime: number;
  locationConsent?: AbortSignal;
  encode: () => Promise<Blob>;
}

/** Executes at most one still per owned request and keeps the browser preview local. */
export class CaltraLivePhotoCapture {
  private readonly seen = new Map<string, number>();
  private capture?: Capture;
  private snapshot: CaltraLivePhotoCaptureSnapshot | null = null;
  private clearPreview?: ReturnType<typeof setTimeout>;
  private locationConsent?: AbortController;
  private automaticLocation?: AbortController;
  private readonly transcriptSources = new Map<string, { track: MediaStreamTrack; receivedAt: number }>();
  private readonly seenDecisionSources = new Set<string>();
  private frozen?: FrozenFrame;
  private frozenExpiry?: ReturnType<typeof setTimeout>;

  constructor(private readonly handlers: {
    track: () => MediaStreamTrack | undefined;
    read: (track: MediaStreamTrack, signal: AbortSignal, onShutter: () => void) => Promise<Blob>;
    freeze: (track: MediaStreamTrack) => (() => Promise<Blob>) | undefined;
    upload: (name: string, blob: Blob, signal: AbortSignal, location?: CaltraPhotoLocation) => Promise<string>;
    discard: (attachmentId: string) => Promise<unknown>;
    report: (owner: CaltraLiveOwner, id: string, result: CaltraLivePhotoCaptureResult) => Promise<void>;
    changed: (snapshot: CaltraLivePhotoCaptureSnapshot | null) => void;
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

  observeDecisionSource(sourceId: string): void {
    const track = this.visibleTrack();
    if (!track || this.transcriptSources.has(sourceId) || this.seenDecisionSources.has(sourceId)) return;
    document.addEventListener('visibilitychange', this.decisionVisibilityChanged);
    this.transcriptSources.set(sourceId, { track, receivedAt: performance.now() });
    if (this.transcriptSources.size > maxRecentDecisionSources) {
      this.transcriptSources.delete(this.transcriptSources.keys().next().value!);
    }
  }

  freezeDecisionFrame(owner: CaltraLiveOwner, sourceId: string): void {
    const source = this.transcriptSources.get(sourceId);
    const now = performance.now();
    if (!source || now - source.receivedAt >= decisionFrameLifetimeMs || this.visibleTrack() !== source.track
        || this.capture || this.frozen || this.seenDecisionSources.has(sourceId)) return;

    try {
      const encode = this.handlers.freeze(source.track);
      if (!encode) return;
      this.markDecisionSource(sourceId);
      this.frozen = { owner, sourceId, track: source.track, expiresAt: now + decisionFrameLifetimeMs,
        shutterTime: Date.now(), locationConsent: this.locationConsentSignal(), encode };
      this.frozenExpiry = setTimeout(() => this.releaseFrozenFrame(), decisionFrameLifetimeMs);
    } catch { /* An unreadable frame leaves the authorized capture path available. */ }
  }

  invalidateDecisionFrame(): void {
    this.transcriptSources.clear();
    this.releaseFrozenFrame();
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.decisionVisibilityChanged);
  }

  private readonly decisionVisibilityChanged = (): void => {
    if (document.visibilityState !== 'visible') this.invalidateDecisionFrame();
  };

  private markDecisionSource(sourceId: string): void {
    this.transcriptSources.delete(sourceId);
    this.seenDecisionSources.add(sourceId);
    if (this.seenDecisionSources.size > maxRecentDecisionSources) {
      this.seenDecisionSources.delete(this.seenDecisionSources.values().next().value!);
    }
  }

  private releaseFrozenFrame(): void {
    this.frozen = undefined;
    clearTimeout(this.frozenExpiry);
  }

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
    const sourceId = request.source_event_id;
    const seenSource = sourceId !== undefined && this.seenDecisionSources.has(sourceId);
    const frozen = this.frozen?.sourceId === sourceId ? this.frozen : undefined;
    if (sourceId) this.markDecisionSource(sourceId);
    if (frozen) this.releaseFrozenFrame();
    if (!track) {
      void this.handlers.report(owner, request.id, { error: 'camera_unavailable' }).catch(() => undefined);
      return;
    }

    const capture: Capture = { owner, request, track, controller: new AbortController(),
      countdownEndsAt: now + request.countdown_seconds * 1000 };
    if (frozen && frozen.owner === owner && frozen.track === track
        && request.countdown_seconds === 0 && performance.now() < frozen.expiresAt) {
      capture.frozen = frozen;
    } else if (seenSource) {
      // This source already froze a frame or took the command-first path. Never take a replacement still.
      void this.handlers.report(owner, request.id, { error: 'cancelled' }).catch(() => undefined);
      return;
    }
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
    this.setLocationConsent(false);
    this.cancel();
    this.seen.clear();
    this.seenDecisionSources.clear();
    this.invalidateDecisionFrame();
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
      const frozen = capture.frozen;
      if (frozen) startLocation(frozen.shutterTime, frozen.locationConsent);
      const blob = frozen
        ? await frozen.encode()
        : await this.handlers.read(capture.track, signal, () => startLocation(Date.now(), this.locationConsentSignal()));
      if (!this.canContinue(capture)) return;
      previewUrl = URL.createObjectURL(blob);
      this.publish({ id, remaining: 0, previewUrl, status: 'saving' });
      error = 'upload_failed';
      const photoLocation = location ? await location : undefined;
      if (!this.canContinue(capture)) return;
      signal.throwIfAborted();
      attachmentId = await this.handlers.upload(filename, blob, signal, locationSignal?.aborted ? undefined : photoLocation);
    } catch {
      if (this.capture === capture) {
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
    if (this.capture === capture) {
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
    if (this.capture !== capture) return 'unconfirmed';
    try {
      await report();
      return 'saved';
    } catch {
      return 'unconfirmed';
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
