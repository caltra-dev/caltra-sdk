import { VaultPasswordRequestPartSchema, VaultPasswordRequestSchema, VaultPasswordReceiptSchema, type CaltraVaultPasswordReply } from "./vault_password_requests.js";
import { OpenSessionQuestionsSchema, QuestionAnswersPartSchema, SessionQuestionBatchSchema, SessionQuestionHistorySchema, type CaltraSessionQuestionAnswer } from "./session_questions.js";
import { LiveResponseSchema, type CaltraLiveOwner, type CaltraLiveStartOptions } from "./live.js";
import type { CaltraLivePhotoCaptureResult } from "./live_photo_capture.js";
import { LiveDiagnosticReportSchema, type CaltraLiveDiagnosticReport } from "./live_diagnostics.js";
import { LiveStartupReportSchema, type CaltraLiveStartupReport } from "./live_startup.js";
import type { CaltraModelChoice } from "./types.js";
import { CaltraSessionRuntime, type CaltraSessionRuntimeOptions } from "./session_runtime.js";
import { CaltraAgentsClient } from "./agents.js";
import { z } from "zod";
import { CaltraApiError, CaltraMessageNotSentError } from "./error.js";
import { ToolEvents, ToolSchema, type CaltraToolConnection, type CaltraToolSummaryEvent, type CaltraToolDetailEvent } from "./tool_events.js";
import { CaltraSessionEventConnection } from "./event_connection.js";
import { CaltraClientTokenProvider } from "./token_provider.js";
import { SessionHistoryCache } from "./session_history_cache.js";
import { CaltraAuthorizationCodeEndpointProvider } from "./authorization_code_provider.js";
import { CaltraSessionsClient } from "./sessions.js";
import { CaltraBrowserProfilesClient } from "./browser_profiles.js";
import { CaltraDesktopsClient } from "./desktops.js";
import { CaltraVaultsClient } from "./vaults.js";
import { CaltraWebCredentialsClient } from "./web_credentials.js";
import type {
  CaltraMessageInput,
  CaltraClientOptions,
  CaltraMessageSubmission,
  CaltraPage,
  CaltraPageInput,
  CaltraPhotoLocation,
  CaltraSession,
  CaltraSessionLookup,
  CaltraSessionHistoryInput,
  CaltraSessionMessage,
} from "./types.js";

const messagePartsAccept = "application/json, application/vnd.caltra.message-parts+json";
const turnActivityAccept = "application/vnd.caltra.turn-activity+json";
const transcriptAccept = `${messagePartsAccept}, application/vnd.caltra.compaction-status+json, ${turnActivityAccept}, application/vnd.caltra.turn-activity-details+json, application/vnd.caltra.vault-password-requests+json`;
const queuedMessageAccept = "application/vnd.caltra.queued-message+json";
// The server keeps the legacy session shape unless the client opts into the pending input field.
const pendingInputAccept = "application/vnd.caltra.pending-input+json";
const photoLocationAccept = "application/vnd.caltra.photo-location.v1+json";
// Declares the Live transports this SDK supports. Cross-origin, the header is allowed only by
// APIs whose CORS allow-list names it, which is every API that has the relay; an older API fails
// the preflight of every Live request, so the API must be deployed before this SDK is released.
const liveTransportsHeader = "x-caltra-live-transports";
const liveTransports = "webrtc, relay";
const parallelPhotoCommands = "photo-command-v2";
const liveStartCapabilities = `${liveTransports}, photo-capture-v1`;
type LivePhotoOptions = Pick<CaltraLiveStartOptions, "decisionPhotos"> & { parallelPhotoCommands?: boolean };
const liveCapabilities = (options?: LivePhotoOptions) => options?.decisionPhotos === true
  ? `${liveStartCapabilities}, photo-decision-v1${options.parallelPhotoCommands ? `, ${parallelPhotoCommands}` : ""}`
  : liveStartCapabilities;
const PageSchema = <T extends z.ZodType>(item: T) => z.object({
  data: z.array(item),
  next_cursor: z.string().nullable(),
}).strict();

const SessionSchema = z.object({
  is_running: z.boolean().optional(),
  has_pending_input: z.boolean().optional(),
  auto_name: z.boolean(),
  title: z.string().nullable(),
  title_source: z.enum(["generated", "manual"]).nullable(),
  title_updated_at: z.string().nullable(),
  agentIdentity: z.object({ id: z.string().uuid(), name: z.string() }).strict().nullable(),
  agent: z.object({ id: z.string().uuid(), name: z.string() }).strict(),
  created_at: z.string(),
  external_id: z.string().nullable(),
  id: z.string().uuid(),
  status: z.enum(["active", "closed", "expired", "revoked"]),
  updated_at: z.string(),
}).strict();

const MessageSchema = z.object({
  attachments: z.array(z.object({ id: z.string().uuid(), name: z.string(), media_type: z.string(), size_bytes: z.number().int() }).strict()).optional(),
  created_at: z.string(),
  id: z.string().uuid(),
  role: z.enum(["user", "assistant"]),
  status: z.enum(["streaming", "completed", "failed", "cancelled"]),
  text: z.string(),
  compaction_status: z.enum(["in_progress", "completed", "failed"]).optional(),
  parts: z.array(z.discriminatedUnion("type", [QuestionAnswersPartSchema, VaultPasswordRequestPartSchema])).optional(),
  tool_calls: z.array(ToolSchema).optional(),
  tool_call_count: z.number().int().nonnegative().optional(),
  has_question_tool: z.boolean().optional(),
  reasoning: z.object({ status: z.enum(["streaming", "completed"]) }).strict().optional(),
  turn_activity: z.object({ id: z.uuid(), started_at: z.string().nullable(), completed_at: z.string().nullable(),
    commentary: z.string(), details: z.object({
      reasoning: z.array(z.object({ position: z.number().int().nonnegative(), text: z.string() }).strict()),
      tools: z.array(ToolSchema.pick({ id: true, name: true, status: true }).strict()),
    }).strict().optional() }).strict().optional(),
}).strict();

const SubmissionSchema = z.object({
  message_id: z.string().uuid(),
  turn_id: z.string().uuid().optional(),
}).strict();

const AttachmentSettingsSchema = z.object({ enabled: z.boolean(), photo_location_enabled: z.boolean().optional() }).strict();
const SessionBootstrapSchema = z.object({
  session: SessionSchema.required({ is_running: true }),
  messages: PageSchema(MessageSchema),
  attachments: AttachmentSettingsSchema,
  live: LiveResponseSchema.pick({ enabled: true, transport: true, model: true, video: true, connection: true, webrtc_data_channel_id: true })
    .required({ enabled: true, transport: true, model: true, video: true }).strict().nullable().catch(null),
}).strict();

/** Calls the versioned Caltra Client API without coupling applications to a React runtime. */
export class CaltraClient {
  readonly agents: CaltraAgentsClient;
  readonly sessions: CaltraSessionsClient;
  readonly browserProfiles: CaltraBrowserProfilesClient;
  readonly desktops: CaltraDesktopsClient;
  readonly vaults: CaltraVaultsClient;
  readonly webCredentials: CaltraWebCredentialsClient;
  private readonly apiUrl: string;
  private readonly fetchImplementation: typeof fetch;
  private readonly tokenProvider: CaltraClientTokenProvider;
  private readonly tokenEvents = new EventTarget();
  private identityGeneration = 0;
  private countHistoryUnsupported = false;
  private unkeyedAccess?: AbortController;

  /** Unkeyed providers cannot share transcripts, but still revoke an individual runtime's retained reads. */
  get sessionAccessSignal(): AbortSignal | undefined {
    return this.unkeyedAccess?.signal;
  }

  private revokeSessionAccess() {
    SessionHistoryCache.forClient(this)?.clear();
    const previous = this.unkeyedAccess;
    if (!previous) return;
    this.unkeyedAccess = new AbortController();
    previous.abort();
  }

  constructor(options: CaltraClientOptions) {
    this.apiUrl = (options.apiUrl ?? "https://api.caltra.dev").replace(/\/+$/, "");
    this.fetchImplementation = options.fetch ?? globalThis.fetch.bind(globalThis);
    const auth = options.auth;
    const authorizationCodeProvider = auth ?? options.authorizationCodeProvider
      ?? this.endpointAuthorizationCodeProvider(options);
    this.tokenProvider = new CaltraClientTokenProvider(
      this.apiUrl,
      this.fetchImplementation,
      authorizationCodeProvider,
      () => SessionHistoryCache.forClient(this)?.syncIdentity(),
      changed => {
        const history = SessionHistoryCache.forClient(this);
        if (changed) {
          this.notifyTokenInvalidated();
          this.revokeSessionAccess();
        }
        else if (!auth) history?.forgetTranscripts();
      },
      () => this.notifyTokenInvalidated(),
    );
    // An asynchronous upstream token alone cannot identify the user at render time.
    if (!auth || auth.getSessionKey) {
      new SessionHistoryCache(this, auth ? () => auth.getSessionKey!() : undefined,
        identity => this.tokenProvider.hasCurrentToken(identity));
    } else {
      this.unkeyedAccess = new AbortController();
    }
    this.agents = new CaltraAgentsClient(this);
    this.sessions = new CaltraSessionsClient(this);
    this.browserProfiles = new CaltraBrowserProfilesClient(this);
    this.desktops = new CaltraDesktopsClient(this);
    this.vaults = new CaltraVaultsClient(this);
    this.webCredentials = new CaltraWebCredentialsClient(this);
  }

  /** Opens the provider-selected workspace and returns the workspace ID assigned by Caltra. */
  async connectWorkspace(): Promise<{ id: string }> {
    const { workspaceId } = await this.tokenProvider.getConfiguration();
    if (!workspaceId) throw new Error("Workspace discovery requires a workspace authentication provider.");
    return { id: workspaceId };
  }

  /** Creates an inert, caller-owned session runtime. Call start(), then stop() on disposal. */
  createSessionRuntime({ sessionId, ...options }: CaltraSessionRuntimeOptions & { sessionId: string }): CaltraSessionRuntime {
    return new CaltraSessionRuntime(this, sessionId, options);
  }

  async getAgent(): Promise<{ id: string; name: string }> {
    return this.request("/agents/get", z.object({ id: z.string().uuid(), name: z.string() }).strict(), {
      body: "{}", method: "POST", headers: { "content-type": "application/json" },
    });
  }

  async createAgentSession(agentId: string, input: { autoName?: boolean } = {}): Promise<CaltraSession> {
    return this.request(`/agents/${encodeURIComponent(agentId)}/sessions`, SessionSchema, {
      body: JSON.stringify({ auto_name: input.autoName }), method: "POST", headers: { "content-type": "application/json" },
    });
  }

  async getAgentSession(agentId: string, input: { externalId: string; createIfMissing?: { autoName?: boolean } }): Promise<CaltraSession | null> {
    try {
      return await this.request(`/agents/${encodeURIComponent(agentId)}/sessions/get`, SessionSchema, {
        body: JSON.stringify({ external_id: input.externalId, ...(input.createIfMissing ? { create_if_missing: { auto_name: input.createIfMissing.autoName } } : {}) }),
        method: "POST", headers: { "content-type": "application/json" },
      });
    } catch (error) {
      if (!input.createIfMissing && error instanceof CaltraApiError && error.status === 404 && error.code === "resource_not_found") return null;
      throw error;
    }
  }

  async listSessions(input: CaltraPageInput = {}): Promise<CaltraPage<CaltraSession>> {
    return await this.getPage("/sessions", input, PageSchema(SessionSchema));
  }

  /** Looks up a session the signed-in user owns by external ID; returns null when it does not exist. */
  async getSession(input: CaltraSessionLookup): Promise<CaltraSession | null> {
    try {
      return await this.request("/sessions/get", SessionSchema, {
        body: JSON.stringify({ external_id: input.externalId }),
        headers: { "content-type": "application/json" },
        method: "POST",
      });
    } catch (error) {
      if (error instanceof CaltraApiError && error.status === 404 && error.code === "resource_not_found") return null;
      throw error;
    }
  }

  async listSessionMessages(
    sessionId: string,
    input: CaltraSessionHistoryInput = {},
  ): Promise<CaltraPage<CaltraSessionMessage>> {
    const list = (tools: "count" | "summary") => this.sessionRead(sessionId, () => this.getPage(
      `/sessions/${encodeURIComponent(sessionId)}/messages?include_tools=${tools}&include_reasoning_metadata=true&include_attachments=true`,
      input, PageSchema(MessageSchema), { signal: input.signal, headers: { accept: transcriptAccept } }));
    if (input.tools !== "count" || this.countHistoryUnsupported) return await list("summary");
    try { return await list("count"); }
    catch (error) {
      // A web release can outlive an API rollback. Older servers reject the new enum value.
      if (!(error instanceof CaltraApiError && error.status === 400 && error.code === "invalid_request")) throw error;
      this.countHistoryUnsupported = true;
      return await list("summary");
    }
  }

  async listSessionToolSummaries(sessionId: string, messageIds: readonly string[], signal?: AbortSignal) {
    const schema = z.object({ data: z.array(z.object({
      message_id: z.uuid(), tool_calls: z.array(ToolSchema),
    }).strict()) }).strict();
    return await this.request(`/sessions/${encodeURIComponent(sessionId)}/tools/list`, schema, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ message_ids: messageIds }), signal,
    });
  }

  /** Fetch the authorized target before accepting any input, even on a restored transcript. */
  async getVaultPasswordRequest(sessionId: string, requestId: string, signal?: AbortSignal) {
    const request = await this.request(this.vaultPasswordPath(sessionId, requestId), VaultPasswordRequestSchema,
      { cache: "no-store", redirect: "error", signal });
    if (request.id !== requestId) throw new Error("Vault request mismatch.");
    return request;
  }

  /** Only the settlement endpoint receives the secret. Never expose a reflected response or fetch error. */
  async submitVaultPasswordRequest(sessionId: string, requestId: string, reply: CaltraVaultPasswordReply, signal?: AbortSignal) {
    try {
      return await this.request(this.vaultPasswordPath(sessionId, requestId), VaultPasswordReceiptSchema, {
        method: "POST", cache: "no-store", redirect: "error", signal,
        headers: { "content-type": "application/json" },
        body: JSON.stringify("password" in reply ? { password: reply.password } : { cancel: true }),
      });
    } catch {
      throw new Error("Vault password request failed.");
    }
  }

  private vaultPasswordPath(sessionId: string, requestId: string) {
    return `/sessions/${encodeURIComponent(sessionId)}/vault-password-requests/${z.uuid().parse(requestId)}`;
  }

  /** Loads the durable batch attached to an assistant tool call. */
  async getSessionQuestionBatch(sessionId: string, messageId: string, toolCallId: string, signal?: AbortSignal) {
    return await this.request(
      `/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}/question-batch/${encodeURIComponent(toolCallId)}`,
      SessionQuestionBatchSchema, { signal, headers: { accept: messagePartsAccept } },
    );
  }

  /** Submits all remaining outcomes atomically and resumes the conversation. */
  async submitSessionQuestionBatch(sessionId: string, batchId: string, answers: CaltraSessionQuestionAnswer[]) {
    return await this.request(`/sessions/${encodeURIComponent(sessionId)}/question-batches/${encodeURIComponent(batchId)}/submit`,
      SessionQuestionBatchSchema, { method: "POST", headers: { "content-type": "application/json", accept: messagePartsAccept }, body: JSON.stringify({ answers }) });
  }

  async listSessionQuestionAnswers(sessionId: string, input: CaltraPageInput = {}) {
    const url = this.url(`/sessions/${encodeURIComponent(sessionId)}/question-answers`);
    if (input.limit !== undefined) url.searchParams.set("limit", String(input.limit));
    if (input.cursor !== undefined) url.searchParams.set("cursor", input.cursor);
    return await this.request(url, SessionQuestionHistorySchema);
  }

  /** Loads open questions in asking order, independently of the transcript page. */
  async listOpenSessionQuestions(sessionId: string, signal?: AbortSignal) {
    return await this.request(`/sessions/${encodeURIComponent(sessionId)}/question-batches/open`,
      OpenSessionQuestionsSchema, { signal });
  }

  /** Submits the exact set the user reviewed and queues one continuation. */
  async submitOpenSessionQuestions(sessionId: string, batchIds: string[], answers: CaltraSessionQuestionAnswer[]) {
    return await this.request(`/sessions/${encodeURIComponent(sessionId)}/question-batches/submit`,
      z.object({ submission_message_id: z.uuid() }), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ batch_ids: batchIds, answers }),
      });
  }

  /** Loads one call's arguments/result without executing or retrying the tool. */
  async getSessionToolDetails(sessionId: string, messageId: string, toolCallId: string,
    signal?: AbortSignal, options: { includeImages?: boolean } = {}) {
    return await this.request(
      `/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}/tools/${encodeURIComponent(toolCallId)}${options.includeImages ? "?include_images=true" : ""}`,
      ToolSchema.required({ arguments: true }), { method: "GET", signal },
    );
  }

  /** The first snapshot includes all persisted summaries for the requested turn. */
  async openSessionToolSummaryEvents(sessionId: string, turnId: string, options: { signal?: AbortSignal } = {}):
    Promise<CaltraToolConnection<CaltraToolSummaryEvent>> {
    const path = `/sessions/${encodeURIComponent(sessionId)}/turns/${encodeURIComponent(turnId)}/tools/events`;
    return ToolEvents.summaries(await this.openToolEvents(path, options.signal), sessionId, turnId);
  }

  /** Sends full arguments and output only for the inspected call. */
  async openSessionToolDetailEvents(sessionId: string, messageId: string, toolId: string, options: { signal?: AbortSignal } = {}):
    Promise<CaltraToolConnection<CaltraToolDetailEvent>> {
    const path = `/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}/tools/${encodeURIComponent(toolId)}/events`;
    return ToolEvents.details(await this.openToolEvents(path, options.signal), sessionId, messageId, toolId);
  }

  private async openToolEvents(path: string, signal?: AbortSignal) {
    const response = await this.fetchImplementation(this.url(path), {
      method: "GET", signal, headers: await this.headers({ accept: "text/event-stream" }),
    });
    if (!response.ok) throw await CaltraApiError.fromResponse(response);
    if (!response.headers.get("content-type")?.includes("text/event-stream")) {
      await response.body?.cancel();
      throw new Error("Caltra did not return a tool event stream.");
    }
    return response;
  }

  /** Retrieves only displayable reasoning with a stream watermark for race-free reconciliation. */
  async getSessionReasoning(sessionId: string, messageId: string, options: { signal?: AbortSignal } = {}) {
    return await this.request(
      `/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}/reasoning`,
      z.object({ message_id: z.string().uuid(), stream_id: z.string().uuid().nullable(), sequence: z.number().int().min(-1),
        status: z.enum(["streaming", "completed", "failed", "cancelled"]),
        parts: z.array(z.object({ position: z.number().int().nonnegative(), text: z.string(), status: z.enum(["streaming", "completed"]) }).strict()),
      }).strict(), { method: "GET", signal: options.signal },
    );
  }

  /** Opens an independent reasoning subscription; callers must fetch a snapshot after connecting. */
  async openSessionReasoningEvents(sessionId: string, messageId: string, options: { signal?: AbortSignal } = {}) {
    const response = await this.fetchImplementation(this.url(
      `/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}/reasoning/events`,
    ), { method: "GET", signal: options.signal, headers: await this.headers({ accept: "text/event-stream" }) });
    if (!response.ok) throw await CaltraApiError.fromResponse(response);
    if (!response.headers.get("content-type")?.includes("text/event-stream")) throw new Error("Caltra did not return a reasoning event stream.");
    return new CaltraSessionEventConnection(response);
  }

  async getSessionById(sessionId: string, signal?: AbortSignal): Promise<CaltraSession> {
    return await this.sessionRead(sessionId, () => this.request(`/sessions/${encodeURIComponent(sessionId)}`, SessionSchema, {
      method: "GET", signal, headers: { accept: `application/json, ${pendingInputAccept}` },
    }), session => session);
  }

  private async sessionRead<T>(sessionId: string, read: () => Promise<T>, metadata?: (result: T) => CaltraSession | undefined): Promise<T> {
    const deny = SessionHistoryCache.forClient(this)?.onDenied(sessionId);
    try {
      const result = await read();
      const session = metadata?.(result);
      if (session && (session.id !== sessionId || session.status === "expired" || session.status === "revoked")) deny?.();
      return result;
    } catch (error) {
      if (error instanceof CaltraApiError && [401, 403, 404].includes(error.status)) deny?.();
      throw error;
    }
  }

  /** Loads the first transcript page and session capabilities independently of event stream admission. */
  async getSessionBootstrap(sessionId: string, tools: "count" | "summary", signal?: AbortSignal) {
    return await this.sessionRead(sessionId, () => this.loadBootstrap(sessionId, tools, signal), data => data?.session);
  }

  private async loadBootstrap(sessionId: string, tools: "count" | "summary", signal?: AbortSignal) {
    const path = `/sessions/${encodeURIComponent(sessionId)}/bootstrap?include_tools=${tools}`;
    const response = await this.fetchImplementation(this.url(path), {
      // Older SDKs strictly parse the bootstrap Live state. Only opted-in clients can receive the hint here.
      method: "GET", signal, headers: await this.headers({ accept: `${transcriptAccept}, ${pendingInputAccept}, ${photoLocationAccept}`, [liveTransportsHeader]: `${liveTransports}, webrtc-dcid-4` }),
    });
    if (!response.ok) {
      if (response.status === 404) {
        // Startup probes bootstrap in parallel with the stream, including during server rollbacks.
        // Only Fastify's unmatched route response proves the route itself is absent.
        const unmatched = z.object({ statusCode: z.literal(404), error: z.literal("Not Found"),
          message: z.literal(`Route GET:/client/v1${path} not found`) }).strict();
        if (unmatched.safeParse(await response.clone().json().catch(() => undefined)).success) return null;
      }
      throw await CaltraApiError.fromResponse(response);
    }
    return SessionBootstrapSchema.parse(await response.json());
  }

  /** Cancels the session's active turn; an idle session returns a null turn_id. */
  async cancelSession(sessionId: string): Promise<{ turn_id: string | null }> {
    return await this.request(`/sessions/${encodeURIComponent(sessionId)}/cancel`,
      z.object({ turn_id: z.string().uuid().nullable() }).strict(), {
        method: "POST", body: "{}", headers: { "content-type": "application/json" },
      });
  }

  async getLiveConnection(sessionId: string, signal?: AbortSignal, owner?: CaltraLiveOwner) {
    const timeout = AbortSignal.timeout(10000);
    return this.request(`/sessions/${encodeURIComponent(sessionId)}/live`, LiveResponseSchema, {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { [liveTransportsHeader]: liveTransports,
        ...(owner ? { "x-caltra-live-connection-id": owner.connectionId, "x-caltra-live-control-token": owner.controlToken } : {}) },
    });
  }
  async startLiveConnection(sessionId: string, owner: CaltraLiveOwner, sdp: string, signal?: AbortSignal, onRequestSent?: () => void,
    options?: LivePhotoOptions & Pick<CaltraLiveStartOptions, "photoOnFirstSilentDelegation">) {
    const capabilities = liveCapabilities(options);
    const body = JSON.stringify({ connection_id: owner.connectionId, sdp_offer: sdp,
      ...(options?.photoOnFirstSilentDelegation === true ? { photo_on_first_silent_delegation: true } : {}) });
    return this.request(`/sessions/${encodeURIComponent(sessionId)}/live`,LiveResponseSchema,{method:'POST',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(25000)]):AbortSignal.timeout(25000),
      headers:{'content-type':'application/json','x-caltra-live-control-token':owner.controlToken,[liveTransportsHeader]:capabilities},body},onRequestSent);
  }
  /** Reserves a relay call (Gemini Live). The response names the relay WebSocket path to attach to. */
  async startLiveRelay(sessionId: string, owner: CaltraLiveOwner, signal?: AbortSignal, onRequestSent?: () => void, options?: LivePhotoOptions) {
    return this.request(`/sessions/${encodeURIComponent(sessionId)}/live`,LiveResponseSchema,{method:'POST',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(25000)]):AbortSignal.timeout(25000),
      headers:{'content-type':'application/json','x-caltra-live-control-token':owner.controlToken,[liveTransportsHeader]:liveCapabilities(options)},body:JSON.stringify({connection_id:owner.connectionId,transport:'relay'})},onRequestSent);
  }
  /**
   * Resolves the relay WebSocket URL and a current access token for its first (auth) message.
   * Browsers cannot attach headers to a WebSocket, and secrets never go in its URL.
   */
  async getLiveRelayAccess(relayPath: string): Promise<{ url: string; token: string }> {
    if (!/^\/client\/v1\/sessions\/[^/?#]+\/live\/[^/?#]+\/relay$/u.test(relayPath)) throw new Error('Caltra returned an invalid Live relay path.');
    const url = new URL(`${this.apiUrl}${relayPath}`);
    url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:';
    return { url: url.toString(), token: await this.tokenProvider.getToken() };
  }
  async stopLiveConnection(sessionId: string, owner: CaltraLiveOwner) {
    return this.request(`/sessions/${encodeURIComponent(sessionId)}/live/${encodeURIComponent(owner.connectionId)}/stop`,LiveResponseSchema,{method:'POST',signal:AbortSignal.timeout(15000),
      headers:{'content-type':'application/json','x-caltra-live-control-token':owner.controlToken},body:'{}'});
  }
  /** Completes one pending photo request under the Live connection owner's control token. */
  async completeLivePhotoCapture(sessionId: string, owner: CaltraLiveOwner, captureId: string, result: CaltraLivePhotoCaptureResult): Promise<void> {
    await this.requestNoContent(`/sessions/${encodeURIComponent(sessionId)}/live/${encodeURIComponent(owner.connectionId)}/photo-captures/${encodeURIComponent(captureId)}`, {
      method: "POST",
      signal: AbortSignal.timeout(10000),
      headers: { "content-type": "application/json", "x-caltra-live-connection-id": owner.connectionId, "x-caltra-live-control-token": owner.controlToken },
      body: JSON.stringify(result),
    });
  }
  /** Reports the browser's cumulative estimate for video sent on one WebRTC call. */
  async reportLiveVideoUsage(sessionId: string, owner: CaltraLiveOwner, milliseconds: number): Promise<void> {
    await this.requestNoContent(`/sessions/${encodeURIComponent(sessionId)}/live/${encodeURIComponent(owner.connectionId)}/video-usage`, {
      method: "POST",
      signal: AbortSignal.timeout(2000),
      keepalive: true,
      headers: { "content-type": "application/json", "x-caltra-live-control-token": owner.controlToken },
      body: JSON.stringify({ video_milliseconds: milliseconds }),
    });
  }
  /** Authenticated and bound to the owning tab, like final video usage. Never retry a dropped call report. */
  async reportLiveDisconnect(sessionId: string, owner: CaltraLiveOwner, report: CaltraLiveDiagnosticReport): Promise<void> {
    if (owner.connectionId !== report.connectionId) throw new Error("Live connection mismatch.");
    await this.postLiveDiagnostics(sessionId, owner, LiveDiagnosticReportSchema.parse(report));
  }
  /** Sends startup timing data under the grant returned to the owning tab at admission. */
  async reportLiveStartup(sessionId: string, owner: CaltraLiveOwner, report: CaltraLiveStartupReport): Promise<void> {
    if (owner.connectionId !== report.connectionId) throw new Error("Live connection mismatch.");
    await this.postLiveDiagnostics(sessionId, owner, LiveStartupReportSchema.parse(report));
  }
  private async postLiveDiagnostics(sessionId: string, owner: CaltraLiveOwner,
    report: CaltraLiveDiagnosticReport | CaltraLiveStartupReport): Promise<void> {
    await this.requestNoContent(`/sessions/${encodeURIComponent(sessionId)}/live/${encodeURIComponent(owner.connectionId)}/diagnostics`, {
      method: "POST",
      signal: AbortSignal.timeout(2000),
      keepalive: true,
      headers: { "content-type": "application/json", "x-caltra-live-control-token": owner.controlToken },
      body: JSON.stringify(report),
    });
  }

  async openSessionEvents(
    sessionId: string,
    options: { signal?: AbortSignal; liveOwner?: CaltraLiveOwner } = {},
  ): Promise<CaltraSessionEventConnection> {
    return await this.sessionRead(sessionId, () => this.connectEvents(sessionId, options));
  }

  private async connectEvents(sessionId: string, options: { signal?: AbortSignal; liveOwner?: CaltraLiveOwner }) {
    const response = await this.fetchImplementation(this.url(
      `/sessions/${encodeURIComponent(sessionId)}/events?include_metadata=true&include_tools=true&include_reasoning_metadata=true`,
    ), {
      headers: await this.headers({
        accept: `text/event-stream, ${turnActivityAccept}`,
        'x-caltra-live-state':'true',
        ...(options.liveOwner ? {
          [liveTransportsHeader]: `${liveTransports}, photo-command-v1, ${parallelPhotoCommands}`,
          "x-caltra-live-connection-id": options.liveOwner.connectionId,
          "x-caltra-live-control-token": options.liveOwner.controlToken,
        } : {}),
      }),
      method: "GET",
      signal: options.signal,
    });
    if (!response.ok) throw await CaltraApiError.fromResponse(response);
    if (!response.headers.get("content-type")?.includes("text/event-stream")) {
      throw new Error("Caltra did not return an event stream.");
    }
    return new CaltraSessionEventConnection(response);
  }

  async getSessionModelChoices(sessionId: string): Promise<{ choices: CaltraModelChoice[] }> {
    return this.request(`/sessions/${encodeURIComponent(sessionId)}/model-choices`, z.object({ choices: z.array(z.object({
      platform_model_id: z.string().uuid(), model_name: z.string(), reasoning_level: z.string().nullable(), is_default: z.boolean(),
    })) }), { method: "GET" });
  }

  async sendMessage(sessionId: string, input: CaltraMessageInput, canDispatch?: () => boolean): Promise<CaltraMessageSubmission> {
    const { modelSelection, shouldSteer } = input;
    if (shouldSteer === true && modelSelection) throw new Error("A steering message cannot specify a model selection.");
    let dispatched = false;
    return this.request(`/sessions/${encodeURIComponent(sessionId)}/messages`, SubmissionSchema, {
      body: JSON.stringify({
        text: input.text,
        request_id: input.requestId,
        context: input.context,
        attachment_ids: input.attachmentIds,
        ...(modelSelection ? { model_selection: {
          platform_model_id: modelSelection.platformModelId,
          reasoning_level: modelSelection.reasoningLevel,
        } } : {}),
        // Older servers validate the request body strictly.
        ...(shouldSteer === true ? { should_steer: true } : {}),
      }),
      headers: { accept: queuedMessageAccept, "content-type": "application/json" },
      method: "POST",
    }, () => { dispatched = true; }, canDispatch).catch(error => {
      if (!dispatched) throw new CaltraMessageNotSentError(error);
      throw error;
    });
  }

  /** Fence late operations across logout, user changes and workspace changes, even without history caching. */
  get tokenGeneration(): number {
    return this.identityGeneration;
  }

  /** Notify mounted resources synchronously so they can close without acquiring another token. */
  onTokenInvalidated(listener: () => void): () => void {
    this.tokenEvents.addEventListener("invalidate", listener);
    return () => this.tokenEvents.removeEventListener("invalidate", listener);
  }

  private notifyTokenInvalidated(): void {
    this.identityGeneration++;
    this.tokenEvents.dispatchEvent(new Event("invalidate"));
  }

  async invalidateToken(): Promise<void> {
    this.tokenProvider.invalidate();
    this.revokeSessionAccess();
  }

  /** Reads the current runtime's dictation setting for an authorized session. */
  async getDictationSettings(sessionId: string, signal?: AbortSignal): Promise<{ enabled: boolean }> {
    return this.request(`/sessions/${encodeURIComponent(sessionId)}/dictation`, z.object({ enabled: z.boolean() }).strict(), { signal });
  }

  /** Transcribes a recorded clip into draft text without submitting a session message. */
  async transcribeDictation(sessionId: string, audio: Blob, signal?: AbortSignal): Promise<{ text: string }> {
    return this.request(`/sessions/${encodeURIComponent(sessionId)}/dictation`, z.object({ text: z.string() }).strict(),
      { method: "POST", headers: { "content-type": audio.type }, body: audio, signal });
  }

  async getAttachmentSettings(sessionId: string, signal?: AbortSignal) {
    return this.request(`/sessions/${encodeURIComponent(sessionId)}/attachments`, AttachmentSettingsSchema, {
      signal, headers: { accept: `application/json, ${photoLocationAccept}` },
    });
  }

  /** Resolve a fresh, short-lived URL after checking live session and file access. */
  async downloadAttachment(sessionId: string, id: string): Promise<{ url: string }> {
    return this.request(`/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(id)}/download`,
      z.object({ url: z.string().url() }).strict());
  }

  async stageAttachment(sessionId: string, { photo_location, ...input }: {
    name: string; media_type: string; size_bytes: number; photo_location?: CaltraPhotoLocation;
  }) {
    return this.request(`/sessions/${encodeURIComponent(sessionId)}/attachments`, z.object({
      attachment: z.object({ id: z.string().uuid(), name: z.string(), media_type: z.string(), size_bytes: z.number().int() }).strict(),
      url: z.string().url(), headers: z.array(z.object({ name: z.string(), value: z.string() }).strict()),
    }).strict(), { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...input, ...(input.media_type.startsWith("image/") && photo_location ? { photo_location } : {}) }) });
  }

  async finalizeAttachment(sessionId: string, id: string) {
    return this.request(`/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(id)}/finalize`, z.object({ id: z.string().uuid() }).strict(),
      { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  }

  /** Uploads a JPEG with the ordinary attachment flow and releases an abandoned staging record. */
  async uploadLivePhoto(sessionId: string, name: string, blob: Blob, signal: AbortSignal, photoLocation?: CaltraPhotoLocation): Promise<string> {
    signal.throwIfAborted();
    const staged = await this.stageAttachment(sessionId, { name, media_type: "image/jpeg", size_bytes: blob.size,
      ...(photoLocation ? { photo_location: photoLocation } : {}) });
    const id = staged.attachment.id;
    try {
      signal.throwIfAborted();
      const response = await this.fetchImplementation(staged.url, {
        method: "PUT",
        headers: Object.fromEntries(staged.headers.map(header => [header.name, header.value])),
        body: blob,
        signal,
      });
      if (!response.ok) throw new Error("Live photo upload failed.");
      signal.throwIfAborted();
      await this.finalizeAttachment(sessionId, id);
      signal.throwIfAborted();
      return id;
    } catch (error) {
      void this.removeAttachment(sessionId, id).catch(() => undefined);
      throw error;
    }
  }

  async removeAttachment(sessionId: string, id: string) {
    return this.request(`/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(id)}/remove`, z.object({ id: z.string().uuid() }).strict(),
      { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  }

  private async getPage<T>(
    path: string,
    input: CaltraPageInput,
    schema: z.ZodType<CaltraPage<T>>,
    init?: RequestInit,
  ): Promise<CaltraPage<T>> {
    const url = this.url(path);
    if (input.limit !== undefined) url.searchParams.set("limit", String(input.limit));
    if (input.cursor !== undefined) url.searchParams.set("cursor", input.cursor);
    return await this.request(url, schema, init);
  }

  private async request<T>(
    path: string | URL,
    schema: z.ZodType<T>,
    init: RequestInit = {},
    onRequestSent?: () => void,
    canDispatch?: () => boolean,
  ): Promise<T> {
    const url = typeof path === "string" ? this.url(path) : path;
    const headers = await this.headers(init.headers);
    // Authentication can finish after the caller switched sessions or signed out.
    if (canDispatch && !canDispatch()) throw new Error("The Caltra session changed before dispatch.");
    try { onRequestSent?.(); } catch { /* Timing observers must not interrupt the request. */ }
    const response = await this.fetchImplementation(url, { ...init, headers });
    if (!response.ok) throw await CaltraApiError.fromResponse(response);
    return schema.parse(await response.json());
  }

  /** Authenticated JSON call for resource clients; non-2xx responses surface as CaltraApiError. */
  async requestResource<T>(path: string, schema: z.ZodType<T>, init: RequestInit = {}): Promise<T> {
    return await this.request(path, schema, init);
  }

  /** Authenticated call whose success response is 204 No Content. keepalive lets it outlive a closing page. */
  async requestNoContent(path: string, init: RequestInit = {}): Promise<void> {
    const response = await this.fetchImplementation(this.url(path), { ...init, headers: await this.headers(init.headers) });
    if (!response.ok) throw await CaltraApiError.fromResponse(response);
  }

  private async headers(input?: HeadersInit): Promise<Headers> {
    const headers = new Headers(input);
    headers.set("authorization", `Bearer ${await this.tokenProvider.getToken()}`);
    headers.set("x-caltra-session-metadata", "true");
    headers.set("x-caltra-session-run-state", "true");
    return headers;
  }

  private url(path: string): URL {
    return new URL(`${this.apiUrl}/client/v1${path}`);
  }

  private endpointAuthorizationCodeProvider(options: CaltraClientOptions): () => Promise<string> {
    if (!options.workspaceExternalId) {
      throw new Error("workspaceExternalId is required when authorizationCodeProvider is omitted.");
    }
    const provider = new CaltraAuthorizationCodeEndpointProvider(
      this.fetchImplementation,
      options.authorizationRoute ?? "/api/caltra/authorize",
      options.workspaceExternalId,
      options.authorizationHeadersProvider,
    );
    return async () => await provider.get();
  }
}
