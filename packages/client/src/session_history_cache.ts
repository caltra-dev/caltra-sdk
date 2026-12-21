import type { CaltraSession, CaltraSessionMessage } from "./types.js";

export type CachedSessionHistory = {
  session: CaltraSession;
  messages: readonly CaltraSessionMessage[];
  olderCursor: string | null;
  olderAnchorId: string | null;
  hasLoadedOlder: boolean;
  olderMessageIds: readonly string[];
};

export type SessionHistoryEntry = {
  read(): CachedSessionHistory | undefined;
  write(value: CachedSessionHistory): void;
  readScroll(): number | undefined;
  writeScroll(top: number | undefined): void;
  isCurrent(): boolean;
  subscribe(onInvalidated: () => void): () => void;
  clear(): void;
};

type Variant = {
  tools: "count" | "summary";
  history: CachedSessionHistory;
  expires: number;
  scroll?: number;
};
type SessionSlot = {
  transcript?: Variant;
  writer: number;
  listeners: Set<() => void>;
};

/**
 * Holds detached, server-confirmed transcripts for one signed-in client. A slot
 * doubles as an identity fence so a delayed response cannot repopulate history
 * after a logout or access denial, even if the same chat is reopened.
 */
export class SessionHistoryCache {
  private static readonly clients = new WeakMap<object, SessionHistoryCache>();
  private static readonly capacity = 20;
  private static readonly lifetime = 5 * 60_000;
  private readonly slots = new Map<string, SessionSlot>();
  private identity?: string | null;
  private sequence = 0;

  constructor(
    client: object,
    private readonly sessionKey?: () => string | null,
    private readonly authorized: (identity?: string | null) => boolean = () => true,
  ) {
    SessionHistoryCache.clients.set(client, this);
  }

  static forClient(client: object): SessionHistoryCache | undefined {
    return this.clients.get(client);
  }

  syncIdentity(): boolean {
    if (!this.sessionKey) return true;
    let key: string | null;
    try {
      key = this.sessionKey();
    } catch {
      key = null;
    }
    if (this.identity !== key) {
      this.identity = key;
      this.clear();
    }
    return key !== null;
  }

  clear(): void {
    const slots = [...this.slots.values()];
    this.slots.clear();
    for (const slot of slots) this.discard(slot);
  }

  /** Opaque authorization codes cannot establish continuity across token exchanges. */
  forgetTranscripts(): void {
    for (const [id, slot] of this.slots) {
      delete slot.transcript;
      if (!slot.listeners.size) this.slots.delete(id);
    }
  }

  /** A direct read can discover lost access even when no chat is mounted.
   * Capture the slot before I/O so an old denial cannot purge a new login.
   * A running runtime handles its own errors, including the 401 retry path.
   */
  onDenied(sessionId: string): (() => void) | undefined {
    const slot = this.slots.get(sessionId);
    if (!slot) return;
    const { transcript } = slot;
    return () => {
      if (this.slots.get(sessionId) !== slot || slot.transcript !== transcript) return;
      delete slot.transcript;
      if (!slot.listeners.size) this.slots.delete(sessionId);
    };
  }

  open(sessionId: string, tools: "count" | "summary"): SessionHistoryEntry | undefined {
    if (!this.syncIdentity()) return undefined;
    const slot: SessionSlot = this.slots.get(sessionId) ?? { listeners: new Set(), writer: 0 };
    this.slots.set(sessionId, slot);
    this.prune(slot);
    const writer = ++this.sequence;
    const isCurrent = () => this.syncIdentity() && this.slots.get(sessionId) === slot;
    const current = () => {
      if (!isCurrent() || !this.authorized(this.identity)) return;
      const variant = slot.transcript;
      if (variant?.tools === tools && Date.now() < variant.expires) return variant;
    };
    const touch = () => {
      this.slots.delete(sessionId);
      this.slots.set(sessionId, slot);
    };
    const clear = () => {
      if (!isCurrent()) return;
      this.slots.delete(sessionId);
      this.discard(slot);
    };
    return {
      isCurrent,
      clear,
      subscribe: listener => {
        if (isCurrent()) slot.listeners.add(listener);
        return () => slot.listeners.delete(listener);
      },
      read: () => {
        const variant = current();
        if (!variant) return;
        touch();
        return structuredClone(variant.history);
      },
      write: value => {
        if (!isCurrent() || !this.authorized(this.identity) || value.session.id !== sessionId) return;
        if (value.session.status === "revoked" || value.session.status === "expired") {
          clear();
          return;
        }
        if (slot.writer > writer) return;
        const messages = value.messages.filter(row => row.status !== "streaming" && !row.id.startsWith("pending-"))
          .map(row => row.tool_calls ? {
            ...row, tool_calls: row.tool_calls.map(({ id, name, status }) => ({ id, name, status })),
          } : row);
        // A provisional-only page is not evidence of an empty conversation.
        if (!messages.length && value.messages.length) return;
        const { is_running, has_pending_input, ...session } = value.session;
        // Keep only one representation. A deletion seen in count mode also
        // invalidates any older summary-mode copy of the same transcript.
        slot.writer = writer;
        slot.transcript = {
          tools,
          history: structuredClone({ ...value, session, messages }),
          expires: Date.now() + SessionHistoryCache.lifetime,
          scroll: current()?.scroll,
        };
        touch();
        this.prune(slot);
      },
      readScroll: () => current()?.scroll,
      writeScroll: top => {
        const variant = current();
        if (variant && writer >= slot.writer) variant.scroll = top;
      },
    };
  }

  private discard(slot: SessionSlot): void {
    delete slot.transcript;
    const listeners = [...slot.listeners];
    slot.listeners.clear();
    for (const notify of listeners) notify();
  }

  private prune(protectedSlot: SessionSlot): void {
    // Drop the oldest data first. Active runtimes still need their revocation
    // callbacks, and a speculative render mustn't evict another chat's data.
    let histories = 0;
    let empty = 0;
    for (const [id, slot] of [...this.slots].reverse()) {
      if (slot.transcript && slot.transcript.expires <= Date.now()) delete slot.transcript;
      if (slot.transcript) {
        if (++histories <= SessionHistoryCache.capacity) continue;
        delete slot.transcript;
      }
      if (!slot.listeners.size && slot !== protectedSlot && ++empty > SessionHistoryCache.capacity) {
        this.slots.delete(id);
      }
    }
  }
}
