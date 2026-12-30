/** Server text events forwarded from the relay once it is ready. */
export type CaltraLiveRelayEvent =
  | { type: 'interrupted' }
  | { type: 'transcript'; role: 'user' | 'assistant'; text: string }
  | { type: 'turn_complete' }
  | { type: 'video'; state: 'on' | 'off' }
  | { type: 'video_rejected'; reason: string };

/** Why the relay closed for good: the call ended, the server refused it, or reconnection gave up. */
export type CaltraLiveRelayClose =
  | { kind: 'ended'; endCode: string | null }
  | { kind: 'refused'; code: number }
  | { kind: 'lost' };

export interface CaltraLiveRelayHandlers {
  /** Startup milestones before the relay is ready to carry media. */
  opened?(): void;
  accepted?(): void;
  /** The first microphone frame written to an authenticated socket. */
  firstAudioSent?(): void;
  /** Each successful attachment, including those after a reconnect. */
  ready(info: { video: boolean; resumed: boolean }): void;
  audio(pcm: Uint8Array): void;
  event(event: CaltraLiveRelayEvent): void;
  closed(reason: CaltraLiveRelayClose): void;
}

/**
 * Speaks the Caltra Live relay protocol over one WebSocket and replaces it after a network
 * drop. Each attachment sends the client's current access token and the tab's control token
 * as its first message, since browsers cannot put headers on a WebSocket and secrets never go
 * in the URL. Close codes that mean the call is over or not ours (4000, 4401, 4403, 4404,
 * 4409) are final; anything else reconnects with the same connection id after 0.5, 1, 2 and
 * 4 second waits, and the relay gives up about 20 seconds after the drop. A socket must be
 * accepted within 5 seconds; after that the server has up to 20 seconds to open the model.
 */
export class CaltraLiveRelay {
  static readonly backoff = [500, 1000, 2000, 4000];
  static readonly giveUpAfter = 20_000;
  private static readonly final = new Set([4000, 4401, 4403, 4404, 4409]);
  private static readonly audioTag = 0x01;
  private static readonly videoTag = 0x02;
  /** 100 ms of 16 kHz audio keeps each frame within the relay's 20 to 100 ms window. */
  private static readonly maxAudioSamples = 1600;
  /** A handshake that neither completes nor fails (a stalled proxy) counts as a drop. */
  static readonly attachTimeout = 5000;
  /**
   * Once the server accepts the socket it may still be opening the model, which can take a while
   * when it retries a refused resume or the provider is slow. The server bounds that below 15 s.
   */
  static readonly openTimeout = 20_000;
  private socket?: WebSocket;
  private retry?: ReturnType<typeof setTimeout>;
  private watchdog?: ReturnType<typeof setTimeout>;
  private droppedAt?: number;
  private attempt = 0;
  private closed = false;
  private attached = false;
  private sentAudio = false;

  constructor(
    private readonly access: () => Promise<{ url: string; token: string }>,
    private readonly controlToken: string,
    private readonly handlers: CaltraLiveRelayHandlers,
  ) {}

  /** True while an authenticated socket can carry media. */
  get ready(): boolean { return this.attached && this.socket?.readyState === WebSocket.OPEN; }

  open(): void { void this.attach(); }

  sendAudio(pcm: Int16Array): void {
    for (let offset = 0; offset < pcm.length; offset += CaltraLiveRelay.maxAudioSamples) {
      const chunk = pcm.subarray(offset, offset + CaltraLiveRelay.maxAudioSamples);
      const frame = new Uint8Array(1 + chunk.length * 2);
      const view = new DataView(frame.buffer);
      frame[0] = CaltraLiveRelay.audioTag;
      for (let index = 0; index < chunk.length; index++) view.setInt16(1 + index * 2, chunk[index]!, true);
      if (this.sendBinary(frame) && !this.sentAudio) {
        this.sentAudio = true;
        this.handlers.firstAudioSent?.();
      }
    }
  }

  sendVideo(jpeg: Uint8Array): void {
    const frame = new Uint8Array(1 + jpeg.byteLength);
    frame[0] = CaltraLiveRelay.videoTag;frame.set(jpeg, 1);
    this.sendBinary(frame);
  }

  sendJson(message: { type: 'mute'; muted: boolean } | { type: 'video'; enabled: boolean }): void {
    if (this.ready) this.socket!.send(JSON.stringify(message));
  }

  /** Hold only established signaling while the owner stops the call. No media or reconnect survives. */
  beginStop(ended: () => void): void {
    if (!this.ready) {
      this.close();
      return;
    }
    this.closed = true;
    this.attached = false;
    clearTimeout(this.retry);
    clearTimeout(this.watchdog);
    const socket = this.socket!;
    socket.onclose = null;
    socket.onmessage = event => {
      if (typeof event.data !== "string") return;
      try {
        if (JSON.parse(event.data)?.type === "ended") ended();
      } catch { /* Only a relay terminal event may end the wait early. */ }
    };
  }

  /** Closes locally without reporting; the caller already knows why the call ends. */
  close(): void {
    this.closed = true;clearTimeout(this.retry);clearTimeout(this.watchdog);
    const socket = this.socket;this.socket = undefined;this.attached = false;
    if (socket) CaltraLiveRelay.detach(socket);
  }

  private sendBinary(frame: Uint8Array): boolean {
    if (!this.ready) return false;
    this.socket!.send(frame);
    return true;
  }

  private async attach(): Promise<void> {
    let access: { url: string; token: string };
    try { access = await this.access(); }
    catch { if (!this.closed) this.dropped(); return; }
    if (this.closed) return;
    let socket: WebSocket;
    try { socket = new WebSocket(access.url); }
    catch { this.dropped(); return; }
    socket.binaryType = 'arraybuffer';this.socket = socket;this.attached = false;
    socket.onopen = () => {
      this.handlers.opened?.();
      socket.send(JSON.stringify({ type: 'auth', token: access.token, control_token: this.controlToken }));
    };
    socket.onmessage = event => { if (this.socket === socket) this.receive(event.data); };
    socket.onclose = event => { if (this.socket === socket) this.disconnected(event.code); };
    // Every error is followed by a close event, which decides what happens next.
    socket.onerror = () => undefined;
    this.watch(socket, CaltraLiveRelay.attachTimeout);
  }

  private watch(socket: WebSocket, timeout: number): void {
    clearTimeout(this.watchdog);
    this.watchdog = setTimeout(() => {
      if (this.socket !== socket || this.attached) return;
      this.socket = undefined;CaltraLiveRelay.detach(socket);this.dropped();
    }, timeout);
  }

  private receive(data: unknown): void {
    if (data instanceof ArrayBuffer) {
      const bytes = new Uint8Array(data);
      if (this.attached && bytes[0] === CaltraLiveRelay.audioTag) this.handlers.audio(bytes.subarray(1));
      return;
    }
    if (typeof data !== 'string') return;
    let message: Record<string, unknown>;
    try { message = JSON.parse(data); } catch { return; }
    // Authenticated and opening the model: a slow setup is progress, not a stalled handshake.
    if (message.type === 'accepted' && !this.attached && this.socket) {
      this.handlers.accepted?.();
      this.watch(this.socket, CaltraLiveRelay.openTimeout);
      return;
    }
    if (message.type === 'ready') {
      this.attached = true;this.attempt = 0;this.droppedAt = undefined;clearTimeout(this.watchdog);
      this.handlers.ready({ video: message.video === 'available', resumed: message.resumed === true });
      return;
    }
    if (message.type === 'ended') {
      this.finish({ kind: 'ended', endCode: typeof message.end_code === 'string' ? message.end_code : null });
      return;
    }
    if (!this.attached) return;
    if (message.type === 'interrupted' || message.type === 'turn_complete') this.handlers.event({ type: message.type });
    else if (message.type === 'transcript' && (message.role === 'user' || message.role === 'assistant') && typeof message.text === 'string')
      this.handlers.event({ type: 'transcript', role: message.role, text: message.text });
    else if (message.type === 'video' && (message.state === 'on' || message.state === 'off')) this.handlers.event({ type: 'video', state: message.state });
    else if (message.type === 'video_rejected') this.handlers.event({ type: 'video_rejected', reason: String(message.reason) });
  }

  private disconnected(code: number): void {
    this.socket = undefined;this.attached = false;clearTimeout(this.watchdog);
    if (this.closed) return;
    if (CaltraLiveRelay.final.has(code)) this.finish({ kind: 'refused', code });
    else this.dropped();
  }

  private dropped(): void {
    const now = Date.now();
    this.droppedAt ??= now;
    if (now - this.droppedAt >= CaltraLiveRelay.giveUpAfter) { this.finish({ kind: 'lost' }); return; }
    const wait = CaltraLiveRelay.backoff[Math.min(this.attempt, CaltraLiveRelay.backoff.length - 1)]!;
    this.attempt++;
    this.retry = setTimeout(() => { if (!this.closed) void this.attach(); }, Math.min(wait, CaltraLiveRelay.giveUpAfter - (now - this.droppedAt)));
  }

  private finish(reason: CaltraLiveRelayClose): void {
    if (this.closed) return;
    this.close();
    this.handlers.closed(reason);
  }

  private static detach(socket: WebSocket): void {
    socket.onopen = null;socket.onmessage = null;socket.onclose = null;socket.onerror = null;
    if (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN) socket.close(1000);
  }
}
