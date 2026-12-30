import { CaltraApiError } from "./error.js";
import type { CaltraToolConnection } from "./tool_events.js";

type ResourceState = { loading: boolean; error: Error | null };
type Read<T> = (signal: AbortSignal) => Promise<T>;
type Request<T> = { key: string; read?: Read<T>; stream?: Read<void>; embedded?: T; isTerminal?: (value: T) => boolean };

/** Shares one in-flight request across disclosures. Each new stream starts with an
 * authoritative snapshot, so recovery never races an independent baseline fetch. */
export class ToolResource<T extends ResourceState> {
  private readonly listeners = new Set<() => void>();
  private controller?: AbortController;
  private connection?: CaltraToolConnection<unknown>;
  private request?: Request<T>;
  private terminal = false;
  private loaded?: string;
  private disposed = false;
  private paused = false;
  private streams?: boolean;
  private refreshOnOpen = false;

  constructor(private state: T, private readonly retryDelay: (attempt: number) => Promise<void>,
    private readonly invalidate: (error: CaltraApiError, signal: AbortSignal) => Promise<void>,
    private readonly checkIdentity: () => void,
    private readonly releaseSnapshot?: (state: T) => T | undefined) {}

  readonly getSnapshot = (): T => {
    this.checkIdentity();
    return this.state;
  };

  /** Registration commits the render's selection. Abandoned renders never open a connection. */
  view(request: Request<T>) {
    return {
      getSnapshot: this.getSnapshot,
      retry: this.retry,
      subscribe: (listener: () => void) => {
        if (this.disposed) return () => {};
        const notify = () => listener();
        this.listeners.add(notify);
        if (request.embedded) this.publish(request.embedded, true);
        // Keep the active turn stream through message completion, until the
        // server confirms settlement. Legacy reads refresh on lifecycle changes.
        if (!this.controller || !this.streams || !this.request?.stream) {
          if (this.request?.key !== request.key || !!this.request.stream !== !!request.stream) this.disconnect();
          // A scoped terminal preview has already settled its stream, even if the group still says running.
          this.request = this.refreshOnOpen ? { ...request, stream: undefined } : request;
          this.start();
        }
        return () => {
          this.listeners.delete(notify);
          // React can replace a subscription in the same commit, including when a turn settles.
          if (!this.listeners.size) queueMicrotask(() => { if (!this.listeners.size) this.release(); });
        };
      },
    };
  }

  private readonly retry = () => {
    this.disconnect();
    this.loaded = undefined;
    this.start();
  };

  private start() {
    const request = this.request;
    if (!request || this.paused || this.disposed || this.controller || this.terminal || !this.listeners.size) return;
    if (request.stream && this.streams === undefined) return;
    if (!request.stream || !this.streams) {
      if (!request.read || this.loaded === request.key) return;
    }
    const controller = new AbortController();
    this.controller = controller;
    this.publish({ ...this.state, loading: true, error: null });
    void this.load(request, controller.signal).finally(() => {
      if (this.controller === controller) this.controller = undefined;
    });
  }

  private async load(request: Request<T>, signal: AbortSignal) {
    for (let attempt = 0; !signal.aborted; attempt++) {
      try {
        if (request.stream && this.streams) {
          await request.stream(signal);
          if (!signal.aborted && !this.terminal) throw new Error("The Caltra tool stream disconnected.");
        } else {
          const snapshot = await request.read!(signal);
          if (signal.aborted) return;
          this.loaded = request.key;
          this.publish(snapshot, request.isTerminal?.(snapshot));
        }
        return;
      } catch (reason) {
        if (signal.aborted) return;
        const error = reason instanceof Error ? reason : new Error("Tool data could not be loaded.");
        if (error instanceof CaltraApiError && [401, 403, 404].includes(error.status)) {
          await this.invalidate(error, signal);
          if (signal.aborted) return;
        }
        const recover = request.stream && this.streams && attempt < 3 &&
          !(error instanceof CaltraApiError && (!error.retryable || error.status === 404));
        this.publish({ ...this.state, loading: false, error });
        // A dropped stream can be reopened from its current snapshot. Never
        // poll the HTTP fallback, or loop on a permanently rejected request.
        if (!recover) return;
        await this.retryDelay(attempt + 1);
      }
    }
  }

  async consume<Event>(opening: Promise<CaltraToolConnection<Event>>, signal: AbortSignal,
    apply: (event: Event) => boolean) {
    const connection = await opening;
    if (signal.aborted) {
      await connection.close();
      return;
    }
    this.connection = connection;
    try {
      for await (const event of connection) {
        if (signal.aborted) return;
        if (apply(event)) return;
      }
    } finally {
      if (this.connection === connection) {
        this.connection = undefined;
        void connection.close().catch(() => undefined);
      }
    }
  }

  publish(state: T, terminal = false) {
    if (this.terminal || this.disposed) return;
    this.terminal = terminal;
    this.state = state;
    if (terminal) this.disconnect();
    for (const listener of this.listeners) listener();
  }

  private disconnect() {
    this.controller?.abort();
    this.controller = undefined;
    const connection = this.connection;
    this.connection = undefined;
    void connection?.close().catch(() => undefined);
  }

  /** Discard access-bound previews when the final viewer closes or the chat pauses. */
  private release() {
    this.disconnect();
    const reset = this.releaseSnapshot?.(this.state);
    if (!reset) return;
    this.state = reset;
    this.terminal = false;
    this.loaded = undefined;
    this.refreshOnOpen = true;
    if (this.request) this.request = { ...this.request, stream: undefined };
    for (const listener of this.listeners) listener();
  }

  /** A legacy server's session update can complete a tool without changing the count. */
  reconcile() {
    if (this.terminal || (this.streams && this.request?.stream)) return;
    this.loaded = undefined;
    if (this.listeners.size && !this.paused) this.retry();
  }

  negotiate(streams: boolean | undefined) {
    if (this.streams === streams) return;
    this.streams = streams;
    if (!this.request?.stream) return;
    this.disconnect();
    this.start();
  }

  setPaused(paused: boolean) {
    this.paused = paused;
    if (paused) this.release();
    else this.start();
  }

  /** Revoke even previously returned handles when the session loses its authority. */
  dispose(empty: T) {
    this.disconnect();
    this.disposed = true;
    this.state = empty;
    this.request = undefined;
    for (const listener of this.listeners) listener();
    this.listeners.clear();
  }
}
