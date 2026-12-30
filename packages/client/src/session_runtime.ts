import type { CaltraVaultPasswordReply } from "./vault_password_requests.js";
import type { CaltraSessionQuestionAnswer } from "./session_questions.js";
import { CaltraLive } from "./live.js";
import type { CaltraAttachment, CaltraMessageContext, CaltraModelSelection, CaltraPhotoLocation } from "./types.js";
import { ToolRuntime, type CaltraToolMessage } from "./tool_runtime.js";
import { CaltraReasoningRuntime } from "./reasoning_runtime.js";
import {
  type CaltraMessageDeltaEvent,
  type CaltraMessageStartedEvent,
  type CaltraSessionEvent,
  type CaltraSessionMessage,
  type CaltraSession,
  type CaltraPage,
  type CaltraToolCall,
} from "./types.js";
import type { CaltraClient } from "./client.js";
import { CaltraApiError, CaltraMessageNotSentError } from "./error.js";
import { SessionHistoryCache, type SessionHistoryEntry } from "./session_history_cache.js";

export type CaltraConnectionState = "connecting" | "connected" | "recovering" | "failed";

export interface CaltraSessionSnapshot {
  attachmentsEnabled?: boolean;
  photoLocationEnabled?: boolean;
  session: CaltraSession | null;
  /** Selection for future sends only; never changes an accepted turn. */
  modelSelection?: CaltraModelSelection;
  connection: CaltraConnectionState;
  /** Text can be submitted through authenticated HTTP independently of event delivery. */
  sendReady: boolean;
  /** A submission failed without a definitive server rejection. Reconcile before resending. */
  unconfirmedSend?: boolean;
  error: Error | null;
  /** True when a previously authorized transcript is available, including an empty one. */
  historyLoaded: boolean;
  /** Queued/running turn or pending submission. Older servers fall back to message activity. */
  isRunning: boolean;
  messages: readonly CaltraSessionMessage[];
  hasOlderMessages: boolean;
  loadingOlder: boolean;
  olderError: Error | null;
}

export interface CaltraSessionRuntimeOptions {
  retryDelay?: (attempt: number) => Promise<void>;
  toolHistory?: "count" | "summary";
}

/** Minimal transport contract; useful for deterministic fixtures and custom transports. */
export type CaltraSessionTransport = Pick<CaltraClient,
  "listSessionMessages" | "getSessionById" | "sendMessage" | "cancelSession" | "invalidateToken"> & Partial<Pick<CaltraClient, "sessionAccessSignal" | "getSessionBootstrap" | "downloadAttachment" | "getAttachmentSettings" | "stageAttachment" | "finalizeAttachment" | "removeAttachment" | "getLiveConnection" | "startLiveConnection" | "stopLiveConnection" | "startLiveRelay" | "getLiveRelayAccess" | "reportLiveVideoUsage" | "reportLiveDisconnect" | "reportLiveStartup" | "completeLivePhotoCapture" | "uploadLivePhoto" | "listSessionToolSummaries" | "getSessionToolDetails" | "openSessionToolSummaryEvents" | "openSessionToolDetailEvents" | "getSessionReasoning" | "openSessionReasoningEvents" | "getSessionQuestionBatch" | "submitSessionQuestionBatch" | "listOpenSessionQuestions" | "submitOpenSessionQuestions" | "getVaultPasswordRequest" | "submitVaultPasswordRequest">> & {
    openSessionEvents(...args: Parameters<CaltraClient["openSessionEvents"]>): Promise<{
      readonly supportsBootstrap?: boolean;
      readonly supportsToolStreams?: boolean;
      readonly supportsPhotoCommands?: boolean;
      close(): Promise<void>;
    } & AsyncIterable<CaltraSessionEvent>>;
  };

/** Identify image blocks and completed attachment receipts that need a scoped detail read. */
export function toolMedia(result: unknown, call?: { name: string; status: unknown; arguments?: unknown }) {
  if (!result || typeof result !== "object") return;
  const envelope = "status" in result && result.status === "completed" && "result" in result ? result.result : result;
  if (!envelope || typeof envelope !== "object") return;
  const blocks: unknown[] = "content" in envelope && Array.isArray(envelope.content) ? envelope.content : [];
  const content = blocks.filter((block): block is Record<string, unknown> =>
    !!block && typeof block === "object" && "type" in block && (block.type === "image" || block.type === "text"));
  const metadata = "structuredContent" in envelope ? envelope.structuredContent : undefined;
  if (content.some(block => block.type === "image")) return { content, metadata, hasImages: true };

  if (call?.status !== "completed" || (call.name !== "read_attachment" && call.name !== "pdf_render")) return;
  // Older read_attachment responses contain only the original file ID and name.
  const legacy = call.name === "read_attachment" && "attachment_id" in result && "name" in result
    && Object.keys(result).length === 2;
  const receipt = legacy ? result : metadata;
  if (!receipt || typeof receipt !== "object" || !("attachment_id" in receipt) || typeof receipt.attachment_id !== "string"
    || !("name" in receipt) || typeof receipt.name !== "string" || !call.arguments || typeof call.arguments !== "object"
    || !("attachment_id" in call.arguments) || receipt.attachment_id !== call.arguments.attachment_id) return;
  return { content, metadata: receipt, hasImages: false };
}

type ToolDetailCacheEntry = { pending: Promise<CaltraToolCall>; result?: CaltraToolCall };

/** Owns reconnectable session state while keeping React and assistant-ui as presentation layers. */
export class CaltraSessionRuntime {
  readonly live?: CaltraLive;
  /** True when construction restored history synchronously for this session. */
  readonly restoredHistory: boolean;
  private readonly historyCache?: SessionHistoryCache;
  private cachedEntry?: SessionHistoryEntry;
  private viewport?: { entry: SessionHistoryEntry; position: Pick<SessionHistoryEntry, "readScroll" | "writeScroll"> };
  private unwatchHistory?: () => void;
  private paused = false;
  private readonly olderMessageIds = new Set<string>();
  private latestMessageIds = new Set<string>();
  private readonly durableMessages = new Map<string, CaltraSessionMessage>();
  private durableSession?: CaltraSession;
  private attemptController?: AbortController;
  private readonly pageSize = 20;
  private readonly reasoningResources = new Set<CaltraReasoningRuntime>();
  private olderCursor: string | null = null;
  private olderAnchorId: string | null = null;
  private olderPromise?: Promise<void>;
  private hasLoadedOlder = false;
  private historyRequest = 0;
  private appliedHistoryRequest = 0;
  private readonly eventIds = new Set<string>();
  private readonly canonicalMessages = new Set<string>();
  private refreshPending?: Promise<void>;
  private metadataPending?: Promise<void>;
  private refreshAgain = false;
  private readonly tools: ToolRuntime;
  private readonly toolDetails = new Map<string, ToolDetailCacheEntry>();
  private abortController?: AbortController;
  private connection?: Awaited<ReturnType<CaltraSessionTransport["openSessionEvents"]>>;
  private readonly listeners = new Set<() => void>();
  private readyPromise?: Promise<void>;
  private rejectReady?: (reason: unknown) => void;
  private resolveReady?: () => void;
  private generation = 0;
  private tokenReset?: Promise<void>;
  private metadataRequest = 0;
  private appliedMetadataRequest = 0;
  private legacyIsRunning = false;
  private readonly pendingSends = new Set<string>();
  private readonly messageKeys = new Map<string, string>();
  private readonly emptySnapshot: CaltraSessionSnapshot = {
    session: null,
    connection: "connecting",
    sendReady: false,
    unconfirmedSend: false,
    error: null,
    historyLoaded: false,
    isRunning: false,
    messages: [],
    hasOlderMessages: false,
    loadingOlder: false,
    olderError: null,
  };
  private snapshot = this.emptySnapshot;

  constructor(
    private readonly client: CaltraSessionTransport,
    readonly sessionId: string,
    private readonly options: CaltraSessionRuntimeOptions = {},
  ) {
    this.tools = new ToolRuntime(client, sessionId, this.listToolSummaries.bind(this), options.retryDelay ?? this.delay,
      (error, signal) => this.checkToolAccess(error, signal), () => this.cachedEntry?.isCurrent());
    // A disclosure can subscribe before the chat's start effect. Delay every
    // read until the session has installed its identity revocation listener.
    this.tools.setPaused(true);
    this.historyCache = SessionHistoryCache.forClient(client);
    this.cachedEntry = this.historyCache?.open(sessionId, this.toolHistory);
    const restored = this.cachedEntry?.read();
    this.restoredHistory = restored !== undefined;
    if (restored) {
      const { session, messages, olderCursor, olderAnchorId, hasLoadedOlder, olderMessageIds } = restored;
      this.olderCursor = olderCursor;
      this.olderAnchorId = olderAnchorId;
      this.hasLoadedOlder = hasLoadedOlder;
      for (const id of olderMessageIds) this.olderMessageIds.add(id);
      for (const message of messages) {
        this.durableMessages.set(message.id, message);
        this.canonicalMessages.add(message.id);
        if (!this.olderMessageIds.has(message.id)) this.latestMessageIds.add(message.id);
      }
      this.update({ session, messages, historyLoaded: true, hasOlderMessages: olderCursor !== null });
    }
    if(client.getLiveConnection&&client.startLiveConnection&&client.stopLiveConnection) this.live=new CaltraLive({
      getLiveConnection:client.getLiveConnection.bind(client),startLiveConnection:client.startLiveConnection.bind(client),stopLiveConnection:client.stopLiveConnection.bind(client),
      ...(client.startLiveRelay&&client.getLiveRelayAccess?{startLiveRelay:client.startLiveRelay.bind(client),getLiveRelayAccess:client.getLiveRelayAccess.bind(client)}:{}),
      ...(client.reportLiveVideoUsage?{reportLiveVideoUsage:client.reportLiveVideoUsage.bind(client)}:{}),
      ...(client.reportLiveDisconnect?{reportLiveDisconnect:client.reportLiveDisconnect.bind(client)}:{}),
      ...(client.reportLiveStartup?{reportLiveStartup:client.reportLiveStartup.bind(client)}:{}),
      ...(client.completeLivePhotoCapture&&client.uploadLivePhoto&&client.removeAttachment?{
        completeLivePhotoCapture:async (...args: Parameters<NonNullable<CaltraSessionTransport["completeLivePhotoCapture"]>>) => {
          const generation = this.generation;
          await client.completeLivePhotoCapture!(...args);
          if (generation === this.generation && "attachment_id" in args[3]) void this.refresh().catch(() => undefined);
        },
        uploadLivePhoto:client.uploadLivePhoto.bind(client),
        removeAttachment:client.removeAttachment.bind(client),
      }:{}),
    },sessionId,()=>{void this.connection?.close().catch(()=>undefined);},true);
  }

  /** Session-scoped handle for consumers restoring an associated viewport. */
  get historyEntry(): Pick<SessionHistoryEntry, "readScroll" | "writeScroll"> | undefined {
    const entry = this.cachedEntry;
    if (!entry?.isCurrent()) return;
    if (this.viewport?.entry !== entry) {
      this.viewport = { entry, position: { readScroll: entry.readScroll, writeScroll: entry.writeScroll } };
    }
    return this.viewport.position;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    this.watchHistoryEntry();
    return () => {
      this.listeners.delete(listener);
      this.releaseHistoryWatchIfIdle();
    };
  };

  // Construction can happen during a render that never subscribes or starts.
  // Keep the cache from retaining those runtimes while still checking identity.
  readonly getSnapshot = (): CaltraSessionSnapshot =>
    this.cachedEntry && !this.unwatchHistory && !this.cachedEntry.isCurrent() ? this.emptySnapshot : this.snapshot;

  /** Stable consumer key across send acknowledgement and history refresh. API
   * resource operations must still use the canonical message ID in the snapshot.
   */
  readonly getMessageKey = (messageId: string): string => this.messageKeys.get(messageId) ?? messageId;

  async getQuestionBatch(messageId: string, toolCallId: string, signal?: AbortSignal) {
    if (!this.client.getSessionQuestionBatch) throw new Error("Session questions are unavailable.");
    return this.client.getSessionQuestionBatch(this.sessionId, messageId, toolCallId, signal);
  }

  async submitQuestionBatch(batchId: string, answers: CaltraSessionQuestionAnswer[]) {
    if (!this.client.submitSessionQuestionBatch) throw new Error("Session questions are unavailable.");
    const settled = await this.client.submitSessionQuestionBatch(this.sessionId, batchId, answers);
    this.scheduleRefresh();
    return settled;
  }

  async listOpenQuestions(signal?: AbortSignal) {
    return await this.client.listOpenSessionQuestions?.(this.sessionId, signal);
  }

  async submitOpenQuestions(batchIds: string[], answers: CaltraSessionQuestionAnswer[]) {
    if (!this.client.submitOpenSessionQuestions) throw new Error("Session questions are unavailable.");
    const submission = await this.client.submitOpenSessionQuestions(this.sessionId, batchIds, answers);
    this.scheduleRefresh();
    return submission;
  }
  async getVaultPasswordRequest(requestId: string, signal?: AbortSignal) {
    if (!this.client.getVaultPasswordRequest) throw new Error("Vault password requests are unavailable.");
    return this.client.getVaultPasswordRequest(this.sessionId, requestId, signal);
  }

  async submitVaultPasswordRequest(requestId: string, reply: CaltraVaultPasswordReply, signal?: AbortSignal) {
    if (!this.client.submitVaultPasswordRequest) throw new Error("Vault password requests are unavailable.");
    const generation = this.generation;
    const receipt = await this.client.submitVaultPasswordRequest(this.sessionId, requestId, reply, signal);
    // The API publishes its own receipt. Never send an optimistic chat message or retain a draft.
    if (generation === this.generation) this.scheduleRefresh();
    return receipt;
  }

  /** Creates an independent, inert reasoning resource. Its consumer owns start/stop. */
  reasoning(messageId: string): CaltraReasoningRuntime {
    return new CaltraReasoningRuntime(this.client, this.sessionId, messageId, (resource, active) => {
      if (active) this.reasoningResources.add(resource);
      else this.reasoningResources.delete(resource);
    }, this);
  }

  async start(): Promise<void> {
    if (this.readyPromise) return await this.readyPromise;
    this.watchHistoryEntry();
    this.paused = false;
    this.tools.setPaused(false);
    this.abortController = new AbortController();
    this.generation += 1;
    this.createReadyPromise();
    void this.run(this.abortController.signal);
    return await this.readyPromise;
  }

  private createReadyPromise(): void {
    this.readyPromise = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    // Transport may lose access after the original start has already resolved.
    void this.readyPromise.catch(() => undefined);
  }

  /** Release a hidden chat's ordinary session stream while preserving history and draft state. */
  async pause(): Promise<void> {
    if (this.live && (this.live.owner || this.live.getSnapshot().status !== "idle")) return;
    this.paused = true;
    this.tools.setPaused(true);
    this.tools.reconcile();
    await this.disconnect();
  }

  async stop(): Promise<void> {
    this.paused = false;
    const liveStop = this.live?.stop();
    this.tools.setPaused(true);
    this.tools.clear();
    this.toolDetails.clear();
    await Promise.all([liveStop, this.disconnect()]);
  }

  private async disconnect(): Promise<void> {
    const reasoningStops = [...this.reasoningResources].map(resource => resource.stop());
    this.generation += 1;
    const generation = this.generation;
    this.update({ sendReady: false, messages: this.snapshot.messages.filter(message => !this.pendingSends.has(message.id)) });
    this.pendingSends.clear();
    const connection = this.connection;
    this.abortController?.abort();
    this.attemptController?.abort();
    this.abortController = undefined;
    this.releaseHistoryWatchIfIdle();
    this.attemptController = undefined;
    this.connection = undefined;
    this.readyPromise = undefined;
    this.olderPromise = undefined;
    this.refreshPending = undefined;
    this.metadataPending = undefined;
    this.update({ loadingOlder: false });
    this.rejectReady?.(new Error("The Caltra session connection was stopped."));
    this.rejectReady = undefined;
    this.resolveReady = undefined;
    await Promise.all([...reasoningStops, connection?.close().catch(() => undefined)]);
    if (generation === this.generation) this.live?.stopWatchingClose();
  }

  async refresh(): Promise<void> {
    const generation = this.generation;
    if (await this.refreshHistory() && generation === this.generation) this.saveHistory();
  }

  private async refreshHistory(baseline?: CaltraPage<CaltraSessionMessage>): Promise<boolean> {
    const generation = this.generation;
    const signal = this.attemptController?.signal;
    const request = ++this.historyRequest;
    const reasoningAtRequest = this.captureReasoning();
    try {
      const page = baseline && signal
        ? await this.readStartupTail(baseline, signal)
        : await this.listHistory();
      if (generation !== this.generation || signal?.aborted) return false;
      const history = this.reconcileHistory(page, request, reasoningAtRequest);
      if (!history) return false;
      this.update(history);
      return generation === this.generation && !signal?.aborted;
    } catch (error) {
      if (generation === this.generation && !signal?.aborted) this.handleHistoryDenial(error);
      throw error;
    }
  }

  private captureReasoning(): Map<string, CaltraSessionMessage["reasoning"]> {
    return new Map(this.snapshot.messages.map(message => [message.id, message.reasoning]));
  }

  private reconcileHistory(page: CaltraPage<CaltraSessionMessage>, request: number,
    reasoningAtRequest: ReadonlyMap<string, CaltraSessionMessage["reasoning"]>): Partial<CaltraSessionSnapshot> | undefined {
    if (request < this.appliedHistoryRequest) return;
    this.appliedHistoryRequest = request;
    const existingIds = new Set(this.snapshot.messages.map(message => message.id));
    const overlaps = page.data.some(message => existingIds.has(message.id));
    const previousBoundary = this.latestMessageIds.values().next().value;
    const firstNewRow = this.snapshot.messages.findIndex(message => message.id === page.data[0]?.id);
    const hasGap = previousBoundary !== undefined && firstNewRow === -1 && !page.data.some(message => message.id === previousBoundary);
    if ((!this.hasLoadedOlder && !this.olderPromise) || !overlaps || (hasGap && !this.olderPromise) ||
      (this.historyCache && !page.next_cursor)) {
      // A reconnect can introduce more than one page of unseen messages. Start
      // pagination at that new gap instead of skipping it with the old cursor.
      // An overlapping refresh must preserve an in-flight earlier-page boundary
      // so that request can advance its cursor instead of repeating the same page.
      this.olderCursor = page.next_cursor ?? null;
      this.olderAnchorId = page.data[0]?.id ?? null;
    }
    let replaced: ReadonlySet<string> | undefined;
    if (this.historyCache) {
      // The overlapping prefix is outside the returned window when newer rows
      // move that window forward. Keep it with the older pages so pagination
      // stays contiguous. Missing rows inside the returned window were removed.
      const latestIds = new Set(page.data.map(message => message.id));
      if (page.next_cursor && firstNewRow > 0) {
        for (const message of this.snapshot.messages.slice(0, firstNewRow)) this.olderMessageIds.add(message.id);
      }
      replaced = new Set([...this.durableMessages.keys()].filter(id => !latestIds.has(id) &&
        (!page.next_cursor || !this.olderMessageIds.has(id))));
      for (const id of replaced) this.olderMessageIds.delete(id);
      for (const message of page.data) {
        this.olderMessageIds.delete(message.id);
        this.recordDurableMessage(message);
      }
      this.latestMessageIds = latestIds;
    }
    const messages = this.mergeHistory(page.data, false, !page.next_cursor, null, reasoningAtRequest, replaced);
    for (const id of replaced ?? []) {
      this.canonicalMessages.delete(id);
      this.durableMessages.delete(id);
    }
    return { historyLoaded: true, messages, hasOlderMessages: this.olderCursor !== null,
      isRunning: messages.some(message => message.status === "streaming") };
  }

  /** Fetches exactly one older page. Concurrent callers share the same request. */
  async loadOlder(): Promise<void> {
    if (this.historyCache && this.snapshot.connection !== "connected") return;
    if (this.olderPromise) return await this.olderPromise;
    if (!this.snapshot.historyLoaded || !this.olderCursor) return;
    const generation = this.generation;
    const signal = this.attemptController?.signal;
    const cursor = this.olderCursor;
    const anchor = this.olderAnchorId;
    this.update({ loadingOlder: true, olderError: null });
    const pending = (async () => {
      try {
        const page = await this.listHistory(cursor);
        // A new latest page can reset the boundary while this request is in
        // flight. Inserting that obsolete page would revive discarded rows.
        if (generation !== this.generation || signal?.aborted || (this.historyCache && this.olderCursor !== cursor)) return;
        this.hasLoadedOlder = true;
        if (this.olderCursor === cursor) {
          this.olderCursor = page.next_cursor ?? null;
          this.olderAnchorId = page.data[0]?.id ?? null;
        }
        if (this.historyCache) {
          for (const message of page.data) {
            if (this.latestMessageIds.has(message.id)) continue;
            this.olderMessageIds.add(message.id);
            if (!this.durableMessages.has(message.id)) this.recordDurableMessage(message);
          }
        }
        this.update({ messages: this.mergeHistory(page.data, true, false, anchor), hasOlderMessages: this.olderCursor !== null });
        if (generation === this.generation) this.saveHistory();
      } catch (error) {
        if (generation === this.generation && !signal?.aborted && !this.handleHistoryDenial(error)) this.update({ olderError: this.toError(error) });
        throw error;
      } finally {
        if (generation === this.generation && (!this.historyCache || !signal?.aborted)) {
          this.olderPromise = undefined;
          this.update({ loadingOlder: false });
        }
      }
    })();
    this.olderPromise = pending;
    return await pending;
  }

  /** The API pages backwards only. Keep the bootstrap cursor and immutable
   * prefix if the tail has a common boundary. Otherwise repair the newest
   * window with one normal page and let older pagination cover larger gaps. */
  private async readStartupTail(baseline: CaltraPage<CaltraSessionMessage>, signal: AbortSignal) {
    const limit = 4;
    const tail = await this.listHistory(undefined, limit, signal);
    if (!tail.next_cursor || signal.aborted) return tail;
    const boundary = baseline.data.findIndex(message => message.id === tail.data[0]?.id);
    const prefix = baseline.data.slice(0, boundary);
    if (boundary < 0 || prefix.some(message => message.status === "streaming" ||
      message.compaction_status === "in_progress" || message.reasoning?.status === "streaming" ||
      (message.turn_activity && !message.turn_activity.completed_at))) {
      return await this.listHistory(undefined, this.pageSize, signal);
    }
    return { data: [...prefix, ...tail.data], next_cursor: baseline.next_cursor };
  }

  private listHistory(cursor?: string, limit = this.pageSize, signal?: AbortSignal) {
    return this.client.listSessionMessages(this.sessionId, {
      limit,
      ...(signal ? { signal } : {}),
      ...(cursor ? { cursor } : {}),
      ...(this.toolHistory === "count" ? { tools: "count" as const } : {}),
    });
  }

  private get toolHistory(): "count" | "summary" {
    return this.options.toolHistory === "count" && this.client.listSessionToolSummaries ? "count" : "summary";
  }

  private recordDurableMessage(message: CaltraSessionMessage): void {
    if (message.status === "streaming") this.durableMessages.delete(message.id);
    else this.durableMessages.set(message.id, message);
  }

  private saveHistory(): void {
    if (this.snapshot.connection !== "connected" || !this.snapshot.historyLoaded || !this.durableSession) return;
    if (!this.attemptController || this.attemptController.signal.aborted) return;
    const entry = this.cachedEntry;
    if (!entry?.isCurrent()) return;
    const { is_running: _running, has_pending_input: _pendingInput, ...session } = this.durableSession;
    // The displayed transcript also contains optimistic input and SSE deltas.
    // Persist only server history while keeping the displayed order of its rows.
    const messages = this.snapshot.messages.flatMap(message => {
      const durable = this.durableMessages.get(message.id);
      return durable ? [durable] : [];
    });
    if (messages.length === 0 && this.latestMessageIds.size > 0) return;
    entry.write({ session, messages, olderCursor: this.olderCursor, olderAnchorId: this.olderAnchorId,
      hasLoadedOlder: this.hasLoadedOlder, olderMessageIds: messages.filter(message => this.olderMessageIds.has(message.id)).map(message => message.id) });
  }

  private watchHistoryEntry(): void {
    const entry = this.cachedEntry;
    if (this.unwatchHistory) return;
    const invalidate = () => this.purgeHistory(new Error("Access to this Caltra session changed."));
    if (entry) {
      if (entry.isCurrent()) this.unwatchHistory = entry.subscribe(invalidate);
      else invalidate();
      return;
    }
    const signal = this.client.sessionAccessSignal;
    if (!signal) return;
    signal.addEventListener("abort", invalidate, { once: true });
    this.unwatchHistory = () => signal.removeEventListener("abort", invalidate);
  }

  private releaseHistoryWatchIfIdle(): void {
    if (this.paused || this.abortController || this.listeners.size > 0) return;
    this.unwatchHistory?.();
    this.unwatchHistory = undefined;
  }

  private handleHistoryDenial(error: unknown): boolean {
    if (!(error instanceof CaltraApiError) || ![401, 403, 404].includes(error.status)) return false;
    if (!this.attemptController?.signal.aborted) this.purgeHistory(error, true);
    return true;
  }

  private async checkToolAccess(error: CaltraApiError, signal: AbortSignal) {
    // A selected call may have disappeared while its session is still readable.
    // Only a denial of the enclosing session can revoke every disclosure on 404.
    if (error.status === 404) {
      try {
        const session = await this.client.getSessionById(this.sessionId, signal);
        if (!signal.aborted) this.validateSessionAccess(session);
        return;
      } catch (reason) {
        if (!signal.aborted) this.handleHistoryDenial(reason);
        return;
      }
    }
    if (!signal.aborted) this.purgeHistory(error, true);
  }

  private validateSessionAccess(session: CaltraSession): void {
    if (session.id === this.sessionId && session.status !== "revoked" && session.status !== "expired") return;
    throw new CaltraApiError({ status: 404, code: "resource_not_found", detail: "Session unavailable.",
      retryable: false, title: "Session unavailable", type: "about:blank", request_id: "" });
  }

  private purgeHistory(error: Error, clearEntry = false): void {
    const entry = this.cachedEntry;
    this.unwatchHistory?.();
    this.unwatchHistory = undefined;
    this.cachedEntry = undefined;
    this.viewport = undefined;
    this.generation += 1;
    this.olderCursor = null;
    this.olderAnchorId = null;
    this.olderPromise = undefined;
    this.hasLoadedOlder = false;
    this.latestMessageIds.clear();
    this.olderMessageIds.clear();
    this.durableMessages.clear();
    this.durableSession = undefined;
    this.pendingSends.clear();
    this.messageKeys.clear();
    this.canonicalMessages.clear();
    this.toolDetails.clear();
    this.tools.clear();
    this.eventIds.clear();
    this.refreshPending = undefined;
    this.metadataPending = undefined;
    this.refreshAgain = false;
    const attempt = this.attemptController;
    if (this.abortController && !this.rejectReady) this.createReadyPromise();
    const reauthorize = clearEntry && error instanceof CaltraApiError && error.status === 401;
    if (clearEntry && attempt && !attempt.signal.aborted) {
      attempt.abort(error);
    } else if (reauthorize && this.abortController) {
      // A write can be denied while the stream is sleeping between attempts.
      this.tokenReset = this.client.invalidateToken();
      void this.tokenReset.catch(() => undefined);
    } else if (this.abortController) {
      // Another viewer or an identity transition revoked this runtime's entry.
      // End its whole lifecycle so backoff cannot reopen under a new identity.
      this.abortController.abort(error);
      attempt?.abort(error);
      const connection = this.connection;
      this.connection = undefined;
      void connection?.close().catch(() => undefined);
      this.rejectReady?.(error);
      this.rejectReady = undefined;
      this.resolveReady = undefined;
    }
    if (clearEntry) entry?.clear();
    const retrying = reauthorize;
    this.update({ ...this.emptySnapshot, attachmentsEnabled: undefined, photoLocationEnabled: undefined, modelSelection: undefined,
      connection: retrying ? "recovering" : "failed", error });
    for (const resource of this.reasoningResources) void resource.stop();
  }

  private mergeHistory(history: readonly CaltraSessionMessage[], older: boolean, complete = false, anchor: string | null = null,
    reasoningAtRequest?: ReadonlyMap<string, CaltraSessionMessage["reasoning"]>,
    replaced?: ReadonlySet<string>): CaltraSessionMessage[] {
    const existing = new Map(this.snapshot.messages.map(message => [message.id, message]));
    const merged = history.map(message => {
      const live = existing.get(message.id);
      // Caltra commits canonical text at message completion; in-flight transcript
      // rows do not include token deltas. Never append deltas to canonical text.
      if (message.status !== "streaming") {
        this.canonicalMessages.add(message.id);
        if (older && live) return live;
        // Count-only history can settle a message before its calls settle. Keep
        // provisional identities in the displayed row, outside durable history.
        if ((message.tool_call_count ?? 0) > 0 && !message.tool_calls?.length && !message.turn_activity?.details && live?.tool_calls?.length) {
          return { ...message, tool_calls: live.tool_calls };
        }
        return message;
      }
      if (!live || (this.historyCache && live.status !== "streaming" && reasoningAtRequest &&
        this.canonicalMessages.delete(message.id))) return message;
      // Preserve answer deltas, but accept refreshed thinking status unless a newer
      // metadata event arrived while this history request was in flight.
      const reasoning = reasoningAtRequest && live.reasoning === reasoningAtRequest.get(message.id)
        ? message.reasoning ?? live.reasoning : live.reasoning;
      const historyActivity = message.turn_activity;
      const liveActivity = live.turn_activity;
      // Timing comes from history. Streaming commentary follows the same ownership
      // as answer deltas until the server supplies the completed message.
      const turnActivity = historyActivity && liveActivity?.id === historyActivity.id
        ? { ...historyActivity, commentary: liveActivity.commentary || historyActivity.commentary }
        : historyActivity ?? liveActivity;
      return { ...message, ...live, created_at: message.created_at,
        ...(message.tool_call_count === undefined ? {} : { tool_call_count: message.tool_call_count }),
        ...(turnActivity ? { turn_activity: turnActivity } : {}),
        ...(reasoning ? { reasoning } : {}) };
    });
    const ids = new Set(history.map(message => message.id));
    const retained = this.snapshot.messages.filter(message => !ids.has(message.id) && !replaced?.has(message.id)
      && !(complete && !older && this.canonicalMessages.has(message.id)));
    if (older) {
      // A reconnect can put the next cursor in a gap between previously loaded
      // pages. Insert before its captured boundary, not before all older history.
      const boundary = this.snapshot.messages.findIndex(message => message.id === anchor);
      const index = boundary < 0 ? 0 : boundary;
      return [...this.snapshot.messages.slice(0, index).filter(message => !ids.has(message.id)),
        ...merged, ...this.snapshot.messages.slice(index).filter(message => !ids.has(message.id))];
    }
    // Older loaded pages precede the newest page; new stream/optimistic messages
    // belong after it. Preserve their relative order without sorting timestamps.
    const firstOverlap = this.snapshot.messages.findIndex(message => ids.has(message.id));
    const retainedIds = new Set(retained.map(message => message.id));
    const before = firstOverlap < 0 ? retained.filter(message => this.canonicalMessages.has(message.id))
      : this.snapshot.messages.slice(0, firstOverlap).filter(message => retainedIds.has(message.id));
    const beforeIds = new Set(before.map(message => message.id));
    return [...before, ...merged, ...retained.filter(message => !beforeIds.has(message.id))];
  }

  /** The returned external store opens only when the disclosure acquires a subscription. */
  toolSummaries(turnId: string, messages: readonly CaltraToolMessage[], live: boolean) {
    return this.tools.summary(turnId, messages, live,
      id => this.snapshot.messages.some(row => row.id === id && (row.tool_call_count ?? 0) > 0));
  }

  /** Shares the expanded call's latest snapshot independently of its enclosing turn. */
  toolDetail(messageId: string, toolId: string, status?: CaltraToolCall["status"]) {
    const { details, lifecycle } = this.toolDetailState(messageId, toolId, status);
    return this.tools.detail(messageId, toolId, lifecycle, details);
  }

  /** Reads summaries for an expanded group, including groups spanning multiple loaded pages. */
  async listToolSummaries(messageIds: readonly string[], signal?: AbortSignal) {
    if (!this.client.listSessionToolSummaries) throw new Error("This transport does not support tool summaries.");
    const ids = [...new Set(messageIds)];
    const summaries: { message_id: string; tool_calls: CaltraToolCall[] }[] = [];
    for (let offset = 0; offset < ids.length; offset += this.pageSize) {
      const page = await this.client.listSessionToolSummaries(this.sessionId, ids.slice(offset, offset + this.pageSize), signal);
      summaries.push(...page.data);
    }
    return summaries;
  }

  private toolDetailState(messageId: string, toolId: string, summaryStatus?: CaltraToolCall["status"]) {
    this.cachedEntry?.isCurrent();
    const tool = this.snapshot.messages.find(message => message.id === messageId)?.tool_calls?.find(call => call.id === toolId);
    const lifecycle = tool && tool.status !== "running" ? tool.status : summaryStatus ?? tool?.status;
    const key = lifecycle && JSON.stringify([messageId, toolId, lifecycle]);
    const cached = key ? this.toolDetails.get(key) : undefined;
    // A completed attachment receipt still needs a scoped read for its preview.
    const media = toolMedia(tool?.result, tool);
    const embedded = tool?.status === lifecycle && tool?.arguments !== undefined && (!media || media.hasImages) ? tool : undefined;
    return { key, cached, lifecycle, details: this.tools.cachedDetail(messageId, toolId, lifecycle) ?? embedded ?? cached?.result };
  }

  /** Reads previously resolved details for this lifecycle without starting I/O. */
  getCachedToolDetails(messageId: string, toolId: string, summaryStatus?: CaltraToolCall["status"]): CaltraToolCall | undefined {
    return this.toolDetailState(messageId, toolId, summaryStatus).details;
  }

  /** Deduplicates expansions and caches per lifecycle state; a finished tool gets fresh details. */
  async getToolDetails(messageId: string, toolId: string, summaryStatus?: CaltraToolCall["status"]): Promise<CaltraToolCall> {
    const { key, cached, details } = this.toolDetailState(messageId, toolId, summaryStatus);
    if (!key) throw new Error("The tool call is not available.");
    if (details) return details;
    if (cached) return cached.pending;
    if (!this.client.getSessionToolDetails) throw new Error("This transport does not support tool details.");
    const entry: ToolDetailCacheEntry = { pending: this.client.getSessionToolDetails(this.sessionId, messageId, toolId, undefined, { includeImages: true }) };
    this.toolDetails.set(key, entry);
    try {
      const details = await entry.pending;
      // Image previews and their receipt-only fallbacks require a new authorization check on each open.
      if (toolMedia(details.result, details)) {
        if (this.toolDetails.get(key) === entry) this.toolDetails.delete(key);
      } else {
        entry.result = details;
      }
      return details;
    } catch (error) {
      if (this.toolDetails.get(key) === entry) this.toolDetails.delete(key);
      throw error;
    }
  }

  async refreshMetadata(): Promise<void> {
    await this.readMetadata(true);
  }

  private async readMetadata(includeAttachments: boolean): Promise<void> {
    const generation = this.generation;
    const signal = this.attemptController?.signal;
    const request = ++this.metadataRequest;
    try {
      const [session, attachments] = await Promise.all([
        this.client.getSessionById(this.sessionId, signal).then(session => {
          if (generation === this.generation && !signal?.aborted) this.validateSessionAccess(session);
          return session;
        }),
        includeAttachments && this.client.getAttachmentSettings?.(this.sessionId, signal).catch(error => {
          if (error instanceof CaltraApiError && error.status === 404) return { enabled: false, photo_location_enabled: undefined };
          throw error;
        }),
      ]);
      if (generation === this.generation && !signal?.aborted && request === this.metadataRequest) {
        this.appliedMetadataRequest = request;
        this.durableSession = session;
        this.update({ session, ...(attachments ? {
          attachmentsEnabled: attachments.enabled, photoLocationEnabled: attachments.photo_location_enabled,
        } : {}) });
      }
    } catch (error) {
      if (generation === this.generation && !signal?.aborted) this.handleHistoryDenial(error);
      throw error;
    }
  }

  /** Restarts transport without throwing away a transcript already loaded for this session. */
  async reconnect(): Promise<void> {
    await this.stop();
    this.update({ unconfirmedSend: false });
    await this.start();
  }

  setModelSelection(selection: CaltraModelSelection | undefined): void {
    if (this.snapshot.isRunning) throw new Error("Wait for the current reply before changing the model.");
    this.update({ modelSelection: selection ? { ...selection } : undefined });
  }

  async stageAttachment(file: File, photoLocation?: CaltraPhotoLocation) {
    if (!this.client.stageAttachment) throw new Error("Attachments are not supported by this transport.");
    return this.client.stageAttachment(this.sessionId, { name: file.name, media_type: file.type || "application/octet-stream", size_bytes: file.size,
      ...(photoLocation && this.snapshot.photoLocationEnabled && file.type.startsWith("image/") ? { photo_location: photoLocation } : {}) });
  }
  async downloadAttachment(id: string): Promise<{ url: string }> {
    if (!this.client.downloadAttachment) throw new Error("Attachment downloads are not supported by this transport.");
    return this.client.downloadAttachment(this.sessionId, id);
  }
  async finalizeAttachment(id: string) {
    if (!this.client.finalizeAttachment) throw new Error("Attachments are not supported by this transport.");
    return this.client.finalizeAttachment(this.sessionId, id);
  }
  async removeAttachment(id: string) {
    if (!this.client.removeAttachment) throw new Error("Attachments are not supported by this transport.");
    return this.client.removeAttachment(this.sessionId, id);
  }

  async send(text: string, options: {
    context?: CaltraMessageContext;
    modelSelection?: CaltraModelSelection;
    attachments?: CaltraAttachment[];
    shouldSteer?: boolean;
  } = {}): Promise<void> {
    const shouldSteer = options.shouldSteer === true;
    if (shouldSteer && options.modelSelection) throw new Error("A steering message cannot specify a model selection.");
    // Take a copy before connection/authentication awaits. The stored selection only applies to ordinary sends.
    const context = options.context === undefined ? undefined : structuredClone(options.context);
    const selection = shouldSteer ? undefined : options.modelSelection ?? this.snapshot.modelSelection;
    const modelSelection = selection ? { ...selection } : undefined;
    const attachments = options.attachments?.map(attachment => ({ ...attachment }));
    // The post-subscription read covers writes accepted before stream admission.
    if (!this.readyPromise) void this.start().catch(() => undefined);
    const generation = this.generation;
    const canDispatch = () => this.getSnapshot().sendReady && generation === this.generation
      && (!this.historyCache || this.cachedEntry?.isCurrent() === true);
    if (!canDispatch()) throw new CaltraMessageNotSentError(this.snapshot.error);
    const temporaryId = `pending-${crypto.randomUUID()}`;
    const optimistic: CaltraSessionMessage = {
      created_at: new Date().toISOString(),
      id: temporaryId,
      role: "user",
      status: "completed",
      text,
      ...(attachments?.length ? { attachments } : {}),
    };
    let accepted = false;
    this.pendingSends.add(temporaryId);
    this.update({ unconfirmedSend: false, messages: [...this.snapshot.messages, optimistic] });
    try {
      const submitted = await this.client.sendMessage(this.sessionId, {
        text,
        ...(attachments?.length ? { attachmentIds: attachments.map(attachment => attachment.id) } : {}),
        ...(context === undefined ? {} : { context }),
        ...(modelSelection ? { modelSelection } : {}),
        ...(shouldSteer ? { shouldSteer } : {}),
      }, canDispatch);
      if (generation !== this.generation) return;
      accepted = true;
      this.messageKeys.set(submitted.message_id, temporaryId);
      this.update({
        ...(!submitted.turn_id || this.snapshot.session?.is_running === undefined ? {} : {
          session: { ...this.snapshot.session, is_running: true },
        }),
        messages: this.snapshot.messages.some(message => message.id === submitted.message_id)
          ? this.snapshot.messages.filter(message => message.id !== temporaryId)
          : this.snapshot.messages.map(message => message.id === temporaryId ? { ...message, id: submitted.message_id } : message),
      });
    } catch (error) {
      if (generation !== this.generation) throw error;
      if (error instanceof CaltraApiError && [401, 403, 404].includes(error.status)) {
        this.purgeHistory(error, true);
        throw error;
      }
      const rejected = error instanceof CaltraMessageNotSentError ||
        (error instanceof CaltraApiError && error.status >= 400 && error.status < 500 && error.status !== 408);
      this.update({
        error: this.toError(error), unconfirmedSend: !rejected,
        messages: this.snapshot.messages.filter((message) => message.id !== temporaryId),
      });
      throw error;
    } finally {
      if (generation === this.generation) {
        // Accepted input can be queued before the first assistant message. Reconcile
        // separately so a metadata failure never turns an accepted send into a retry.
        // An early send can finish before the first session read. Supersede
        // that older snapshot so it cannot clear a queued or running reply.
        if (accepted && (this.snapshot.session === null || this.snapshot.session.is_running !== undefined)) {
          await this.refreshMetadata().catch(error => {
            if (generation === this.generation) this.update({ error: this.toError(error) });
          });
        }
        if (generation === this.generation) {
          this.pendingSends.delete(temporaryId);
          this.update({});
        }
      }
    }
  }

  /** Cancellation uses HTTP even while SSE reconnects; history remains authoritative. */
  async cancel(): Promise<void> {
    const generation = this.generation;
    try {
      await this.client.cancelSession(this.sessionId);
      if (generation !== this.generation) return;
      const [loaded] = await Promise.all([this.refreshHistory(), this.refreshMetadata(), this.live?.refresh(this.attemptController?.signal)]);
      if (generation !== this.generation) return;
      this.update({ error: null });
      if (loaded && generation === this.generation) this.saveHistory();
    } catch (error) {
      if (generation === this.generation && !this.handleHistoryDenial(error)) this.update({ error: this.toError(error) });
      throw error;
    }
  }

  private async hydrate(signal: AbortSignal, subscribed: Promise<unknown>) {
    if (this.client.getSessionBootstrap) {
      const historyRequest = ++this.historyRequest;
      const metadataRequest = ++this.metadataRequest;
      const reasoningAtRequest = this.captureReasoning();
      const pending = this.client.getSessionBootstrap(this.sessionId, this.toolHistory, signal).then(bootstrap => {
        if (bootstrap && !signal.aborted) this.validateSessionAccess(bootstrap.session);
        return bootstrap;
      });
      // An owner needs the stream's photo negotiation. A connection seen in
      // bootstrap can also have closed before subscription, leaving no Live
      // revision to announce. The stream announces newly active connections.
      void this.live?.hydrate(pending.then(async bootstrap => {
        if (!bootstrap) return;
        if (!this.live?.owner && bootstrap.live && !bootstrap.live.connection) return bootstrap.live;
        await subscribed;
        return null;
      }), signal);
      const bootstrap = await pending;
      if (signal.aborted) return;
      if (bootstrap) {
        const history = this.reconcileHistory(bootstrap.messages, historyRequest, reasoningAtRequest);
        if (metadataRequest === this.metadataRequest) {
          this.appliedMetadataRequest = metadataRequest;
          this.durableSession = bootstrap.session;
          this.update({ ...history, session: bootstrap.session, attachmentsEnabled: bootstrap.attachments.enabled,
            // Revalidate positive location consent after subscription before staging photos.
            photoLocationEnabled: bootstrap.attachments.photo_location_enabled === false ? false : undefined });
        } else {
          // A stream invalidation can race the bootstrap and carries no authoritative
          // run state. Keep the newer metadata when an event or send raced this read.
          if (history) this.update(history);
          // Wait for one metadata read, never the entire refresh loop of an active turn.
          if (this.appliedMetadataRequest < metadataRequest) await this.metadataPending;
          // A failed invalidation is retried by the post-subscription read.
        }
        return { messages: bootstrap.messages, historyRequest, verifyLocation: bootstrap.attachments.photo_location_enabled === true };
      }
    }
  }

  private async hydrateLegacy(signal: AbortSignal): Promise<void> {
    void this.live?.refresh(signal);
    await Promise.all([this.refreshHistory(), this.refreshMetadata()]);
    // A racing send can supersede the first session read and then fail its
    // best-effort refresh. Never report a cold fallback ready without metadata.
    if (!signal.aborted && !this.snapshot.session) await this.refreshMetadata();
  }

  private async run(signal: AbortSignal): Promise<void> {
    let attempt = 0;
    while (!signal.aborted) {
      const controller = new AbortController();
      this.attemptController = controller;
      const attemptSignal = AbortSignal.any([signal, controller.signal]);
      const interrupted = new Promise<never>((_, reject) => {
        attemptSignal.addEventListener("abort", () => reject(attemptSignal.reason), { once: true });
      });
      void interrupted.catch(() => undefined);
      try {
        if (this.tokenReset) {
          await this.tokenReset;
          this.tokenReset = undefined;
          if (signal.aborted) return;
        }
        this.cachedEntry ??= this.historyCache?.open(this.sessionId, this.toolHistory);
        this.watchHistoryEntry();
        if (attemptSignal.aborted) throw attemptSignal.reason;
        this.update({ connection: attempt === 0 ? "connecting" : "recovering", error: null,
          sendReady: !this.historyCache || this.cachedEntry?.isCurrent() === true });
        if (attemptSignal.aborted) throw attemptSignal.reason;
        const liveOwner = this.live?.owner;
        const opening = this.client.openSessionEvents(this.sessionId, { signal: attemptSignal, liveOwner });
        const subscribed = opening.then(connection => {
          if (attemptSignal.aborted) {
            void connection.close().catch(() => undefined);
            throw attemptSignal.reason;
          }
          this.connection = connection;
          this.tools.negotiate(connection.supportsToolStreams ?? true);
          this.live?.setPhotoCommandStream(liveOwner, connection.supportsPhotoCommands === true);
          const metadataAtAdmission = this.metadataRequest;
          const historyAtAdmission = this.historyRequest;
          const consuming = this.consume(connection, attemptSignal);
          // Keep reading even while the snapshot or post-subscription reads stall.
          void consuming.catch(error => controller.abort(error));
          return { consuming, metadataAtAdmission, historyAtAdmission };
        });
        const [{ consuming, metadataAtAdmission, historyAtAdmission }, bootstrap] = await Promise.race([
          Promise.all([subscribed, this.hydrate(attemptSignal, subscribed)]), interrupted,
        ]);
        if (attemptSignal.aborted) throw attemptSignal.reason;
        // Response order says nothing about snapshot order. A pre-admission
        // send may already have superseded metadata, and a newer full refresh
        // may have replaced the prefix we would have used for the tail.
        const catchUp = bootstrap ? Promise.all([
          this.appliedHistoryRequest <= historyAtAdmission &&
            this.refreshHistory(bootstrap.historyRequest === this.appliedHistoryRequest ? bootstrap.messages : undefined),
          this.appliedMetadataRequest <= metadataAtAdmission && this.readMetadata(bootstrap.verifyLocation),
        ]) : this.hydrateLegacy(attemptSignal);
        await Promise.race([catchUp, interrupted]);
        if (attemptSignal.aborted) throw attemptSignal.reason;
        if (!this.snapshot.session) throw new Error("Session metadata was superseded during startup.");
        this.cachedEntry ??= this.historyCache?.open(this.sessionId, this.toolHistory);
        this.watchHistoryEntry();
        if (attemptSignal.aborted) throw attemptSignal.reason;
        this.update({ connection: "connected", sendReady: !this.historyCache || this.cachedEntry?.isCurrent() === true, error: null });
        if (attemptSignal.aborted) throw attemptSignal.reason;
        this.saveHistory();
        if (attemptSignal.aborted) throw attemptSignal.reason;
        this.resolveReady?.();
        this.resolveReady = undefined;
        this.rejectReady = undefined;
        attempt = 0;
        await Promise.race([consuming, interrupted]);
        if (!signal.aborted) throw new Error("The Caltra event stream closed.");
      } catch (error) {
        if (signal.aborted) return;
        this.handleHistoryDenial(error);
        controller.abort(error);
        if (error instanceof CaltraApiError && !error.retryable) this.update({ sendReady: false });
        await this.connection?.close().catch(() => undefined);
        if (signal.aborted) return;
        this.connection = undefined;
        this.attemptController = undefined;
        this.refreshPending = undefined;
        this.metadataPending = undefined;
        if (this.historyCache) this.olderPromise = undefined;
        const currentError = this.toError(error);
        if (error instanceof CaltraApiError && error.status === 401) {
          await this.client.invalidateToken();
          if (signal.aborted) return;
        } else if (error instanceof CaltraApiError && !error.retryable) {
          this.update({ connection: "failed", sendReady: false, error: currentError, loadingOlder: false });
          this.rejectReady?.(error);
          this.rejectReady = undefined;
          this.resolveReady = undefined;
          return;
        }
        attempt += 1;
        this.update({ connection: "recovering", error: currentError, loadingOlder: false });
        await (this.options.retryDelay ?? this.delay)(attempt);
      }
    }
  }

  private async consume(
    connection: Awaited<ReturnType<CaltraSessionTransport["openSessionEvents"]>>,
    signal: AbortSignal,
  ): Promise<void> {
    for await (const event of connection) {
      if (signal.aborted) return;
      await this.apply(event, signal);
    }
  }

  private async apply(event: CaltraSessionEvent, signal: AbortSignal): Promise<void> {
    // Only an eligible owner can consume a shutter. Capture IDs survive stream reconnects.
    if (event.event === "session.live.photo.requested") {
      this.live?.requestPhoto(event.data);
      return;
    }
    if (event.id) {
      if (this.eventIds.has(event.id)) return;
      this.eventIds.add(event.id);
      // Bound transport deduplication independently from loaded history.
      if (this.eventIds.size > 10_000) this.eventIds.delete(this.eventIds.values().next().value!);
    }
    if(event.event === "session.live.updated") { void this.live?.refresh(signal); return; }
    if (event.event === "reasoning.delta") return; // Text belongs exclusively to a separate resource.
    if (event.event === "reasoning.updated") {
      if (this.canonicalMessages.has(event.data.message_id)) return;
      const existing = this.snapshot.messages.some(message => message.id === event.data.message_id);
      const reasoning = { status: event.data.status };
      this.update({ messages: existing
        ? this.snapshot.messages.map(message => message.id === event.data.message_id ? { ...message, reasoning } : message)
        : [...this.snapshot.messages, { id: event.data.message_id, created_at: new Date().toISOString(), role: "assistant", status: "streaming", text: "", reasoning }] });
      return;
    }
    if (event.event === "session.updated") {
      this.tools.reconcile();
      this.scheduleRefresh();
      return;
    }
    // Message activity is only a hint to refresh persisted turn state. A completed
    // message may be followed by tools or another model request in the same turn.
    if (event.event === "message.started" && (this.snapshot.session?.is_running !== undefined
      || (this.connection?.supportsBootstrap && this.client.getSessionBootstrap))) this.scheduleRefresh();
    if (event.event === "tool.started") {
      const tool = { id: event.data.tool_call_id, name: event.data.tool_name, status: "running" as const };
      const existing = this.snapshot.messages.find(message => message.id === event.data.message_id);
      if (existing?.tool_calls?.some(call => call.id === tool.id)) return;
      const message: CaltraSessionMessage = existing ?? {
        id: event.data.message_id, role: "assistant", status: "streaming", text: "", created_at: new Date().toISOString(),
        turn_activity: { id: event.data.turn_id, started_at: null, completed_at: null, commentary: "" },
      };
      const updated = { ...message, tool_calls: [...(message.tool_calls ?? []), tool] };
      this.update({ isRunning: true, messages: existing
        ? this.snapshot.messages.map(row => row === existing ? updated : row) : [...this.snapshot.messages, updated] });
      return;
    }
    if (event.event === "message.started" || event.event === "message.delta") {
      if (this.canonicalMessages.has(event.data.message_id)) return;
      this.applyMessageActivity(event);
      return;
    }
    this.update({
      isRunning: false,
      messages: this.snapshot.messages.map((message) => message.id === event.data.message_id
        ? { ...message, status: "completed", ...(message.reasoning ? { reasoning: { status: "completed" } } : {}) }
        : message),
    });
    this.scheduleRefresh();
  }

  private applyMessageActivity(event: CaltraMessageStartedEvent | CaltraMessageDeltaEvent): void {
    const { message_id, turn_id } = event.data;
    const existing = this.snapshot.messages.find(message => message.id === message_id);
    const delta = event.event === "message.delta" ? event.data.delta : "";
    const commentary = event.event === "message.delta" && event.data.phase === "commentary";
    const activitySignaled = event.event === "message.started" ? event.data.turn_activity : commentary;
    if (existing && event.event === "message.started" && !activitySignaled) {
      this.update({ isRunning: true });
      return;
    }

    const message: CaltraSessionMessage = existing ?? {
      created_at: new Date().toISOString(), id: message_id, role: "assistant", status: "streaming", text: "",
    };
    const turnActivity = activitySignaled
      ? message.turn_activity?.id === turn_id
        ? message.turn_activity
        : { id: turn_id, started_at: null, completed_at: null, commentary: "" }
      : message.turn_activity;
    const updated: CaltraSessionMessage = {
      ...message,
      ...(event.event === "message.delta" ? { status: "streaming" as const } : {}),
      text: message.text + (commentary ? "" : delta),
      ...(turnActivity ? { turn_activity: {
        ...turnActivity, commentary: turnActivity.commentary + (commentary ? delta : ""),
      } } : {}),
    };
    this.update({ isRunning: true, messages: existing
      ? this.snapshot.messages.map(current => current.id === message_id ? updated : current)
      : [...this.snapshot.messages, updated] });
  }

  /** Slow HTTP reconciliation must never prevent consumption of later events. */
  private scheduleRefresh(): void {
    if (this.refreshPending) { this.refreshAgain = true; return; }
    const generation = this.generation;
    const signal = this.attemptController?.signal ?? this.abortController?.signal;
    const pending = (async () => {
      do {
        this.refreshAgain = false;
        if (!this.connection?.supportsPhotoCommands) void this.live?.refresh(signal);
        const metadata = this.refreshMetadata();
        this.metadataPending = metadata;
        try {
          const [loaded] = await Promise.all([this.refreshHistory(), metadata]);
          if (loaded && generation === this.generation && !signal?.aborted) this.saveHistory();
        }
        catch (error) {
          if (generation === this.generation && !signal?.aborted) this.update({ error: this.toError(error) });
        } finally {
          if (this.metadataPending === metadata) this.metadataPending = undefined;
        }
      } while (this.refreshAgain && generation === this.generation && !signal?.aborted);
    })();
    this.refreshPending = pending;
    void pending.finally(() => { if (this.refreshPending === pending) this.refreshPending = undefined; });
  }

  private update(update: Partial<CaltraSessionSnapshot>): void {
    if (update.isRunning !== undefined) this.legacyIsRunning = update.isRunning;
    const session = update.session === undefined ? this.snapshot.session : update.session;
    this.snapshot = { ...this.snapshot, ...update,
      isRunning: this.pendingSends.size > 0 || (session?.is_running ?? this.legacyIsRunning),
    };
    for (const listener of this.listeners) listener();
  }

  private toError(error: unknown): Error {
    return error instanceof Error ? error : new Error("Unknown Caltra session error.");
  }

  private readonly delay = async (attempt: number): Promise<void> => {
    await new Promise((resolve) => setTimeout(resolve, Math.min(250 * 2 ** (attempt - 1), 5_000)));
  };
}
