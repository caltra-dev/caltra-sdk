import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import { z } from "zod";

import type { CaltraLiveModel, CaltraLiveSpeechEagerness } from "@caltra/server";

interface StubCall { id: string; sessionId: string; controlToken: string; status: "active" | "ended"; endCode: string | null; createdAt: string; socket?: WebSocket; attached: boolean; video: boolean }

/**
 * Local stub of Caltra Live for UI work. It is not a voice model: GPT Live (WebRTC) is refused
 * with an explanatory error, and the Gemini Live relay answers each spoken turn with a short tone
 * and a transcript that reports how much audio and how many camera frames it received. It follows
 * the relay protocol (auth first, 0x01 audio, 0x02 JPEG, mute and video messages, ended) so the
 * SDK's real relay code runs unchanged against it.
 */
export class LocalStubLive {
  private static readonly relayPath = /^\/client\/v1\/sessions\/([^/]+)\/live\/([^/]+)\/relay$/;
  static readonly UpdateSchema = z.object({
    liveModel: z.enum(["gpt-live-1.2", "gemini-live-1", "gemini-live-duplex-1"]).optional(),
    videoEnabled: z.boolean().optional(),
    speechEagerness: z.enum(["low", "medium", "high"]).optional(),
  }).strict().refine(update=>Object.keys(update).length>0);
  private settings: { liveModel: CaltraLiveModel; videoEnabled: boolean; speechEagerness: CaltraLiveSpeechEagerness } =
    { liveModel: "gemini-live-1", videoEnabled: true, speechEagerness: "medium" };
  private readonly calls = new Map<string, StubCall>();
  private readonly server = new WebSocketServer({ noServer: true, maxPayload: 300 * 1024 });

  /** Shape shared with the real demo server's /api/live-settings endpoint. */
  liveSettings() {
    return { enabled: true, ...this.settings, stub: true, availableLiveModels: [
      { model: "gpt-live-1.2", name: "GPT Live 1.2", available: true },
      { model: "gemini-live-1", name: "Gemini Live 1", available: true },
      { model: "gemini-live-duplex-1", name: "Gemini Live Duplex 1", available: true },
    ] };
  }

  updateLiveSettings(update: z.infer<typeof LocalStubLive.UpdateSchema>) {
    this.settings = {
      liveModel: update.liveModel ?? this.settings.liveModel,
      videoEnabled: update.videoEnabled ?? this.settings.videoEnabled,
      speechEagerness: update.speechEagerness ?? this.settings.speechEagerness,
    };
    return this.liveSettings();
  }

  /** Reads the current call and applies the same transport negotiation as the Client API. */
  liveStatus(sessionId: string, headers: IncomingMessage["headers"]) {
    const view = this.view(this.current(sessionId));
    const header = headers["x-caltra-live-transports"];
    const transports = (Array.isArray(header) ? header.join(",") : header ?? "").split(",").map(value => value.trim().toLowerCase());
    return view.transport === "relay" && !transports.includes("relay") ? { ...view, enabled: false, video: false } : view;
  }

  /** Handles GET/POST /live and POST /live/:id/stop; returns undefined for other routes. */
  respond(sessionId: string, suffix: string, method: string, headers: IncomingMessage["headers"], body: Record<string, unknown>): { status: number; body: unknown } | undefined {
    if (suffix === "/live" && method === "GET") return { status: 200, body: this.liveStatus(sessionId, headers) };
    if (suffix === "/live" && method === "POST") {
      if (this.settings.liveModel === "gpt-live-1.2") return LocalStubLive.problem(409, "live_unavailable", "Local stub: GPT Live (WebRTC) is not simulated. Choose Gemini Live to try the relay.");
      if (body.transport !== "relay") return LocalStubLive.problem(409, "live_transport_mismatch", "This runtime uses the relay transport.");
      const controlToken = headers["x-caltra-live-control-token"];
      const parsed = z.object({ connection_id: z.uuid() }).safeParse(body);
      if (!parsed.success || typeof controlToken !== "string" || !/^[a-f0-9]{64}$/u.test(controlToken)) return LocalStubLive.problem(400, "invalid_request", "connection_id and a control token are required.");
      if (this.current(sessionId)) return LocalStubLive.problem(409, "live_active", "Live is already active in another tab.");
      const call: StubCall = { id: parsed.data.connection_id, sessionId, controlToken, status: "active", endCode: null,
        createdAt: new Date().toISOString(), attached: false, video: this.settings.videoEnabled };
      this.calls.set(call.id, call);
      return { status: 201, body: { ...this.view(call), relay_path: `/client/v1/sessions/${sessionId}/live/${call.id}/relay` } };
    }
    const stop = /^\/live\/([^/]+)\/stop$/.exec(suffix);
    if (stop && method === "POST") {
      const call = this.calls.get(stop[1]!);
      if (!call || call.sessionId !== sessionId || call.controlToken !== headers["x-caltra-live-control-token"]) return LocalStubLive.problem(404, "live_not_found", "Unknown Live connection.");
      this.end(call, "user_stopped");
      return { status: 200, body: this.view(call) };
    }
    return undefined;
  }

  private current(sessionId: string) {
    return [...this.calls.values()].find(call => call.sessionId === sessionId && call.status === "active");
  }

  private view(call?: StubCall) {
    const transport = this.settings.liveModel === "gpt-live-1.2" ? "webrtc" : "relay";
    return { enabled: true, transport, video: call?.video ?? this.settings.videoEnabled, model: this.settings.liveModel,
      connection: call ? { id: call.id, session_id: call.sessionId, status: call.status, state_revision: 1, created_at: call.createdAt, connected_at: call.createdAt, ended_at: call.status === "ended" ? new Date().toISOString() : null, end_code: call.endCode } : null };
  }

  /** Accepts relay upgrades under the stub's mount path and leaves every other upgrade (Rsbuild HMR) alone. */
  upgrade(mountPath: string, request: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const path = new URL(request.url ?? "/", "http://stub.local").pathname;
    if (!path.startsWith(`${mountPath}/`)) return false;
    const match = LocalStubLive.relayPath.exec(path.slice(mountPath.length));
    if (!match) return false;
    this.server.handleUpgrade(request, socket, head, ws => this.attach(ws, match[1]!, match[2]!));
    return true;
  }

  private attach(ws: WebSocket, sessionId: string, connectionId: string): void {
    let call: StubCall | undefined;
    let heardBytes = 0, frames = 0, muted = false, replied = false;
    const authTimer = setTimeout(() => ws.close(4401, "auth timeout"), 5000);
    ws.on("message", (data: RawData, binary: boolean) => {
      if (!call) {
        clearTimeout(authTimer);
        const auth = binary ? undefined : z.object({ type: z.literal("auth"), token: z.string(), control_token: z.string() }).safeParse(LocalStubLive.json(data)).data;
        if (!auth || auth.token !== "local-stub-token") return ws.close(4401, "unauthenticated");
        const found = this.calls.get(connectionId);
        if (!found || found.sessionId !== sessionId) return ws.close(4404, "unknown connection");
        if (found.controlToken !== auth.control_token) return ws.close(4403, "not owner");
        if (found.status !== "active") return ws.close(4409, "not active");
        // A newer relay replaces the previous one for the same call.
        if (found.socket && found.socket !== ws) found.socket.close(4000, "replaced");
        const resumed = found.attached;
        call = found;call.socket = ws;call.attached = true;
        // The real relay acknowledges authenticated ownership before opening the model.
        ws.send(JSON.stringify({ type: "accepted" }));
        ws.send(JSON.stringify({ type: "ready", video: found.video ? "available" : "unavailable", resumed }));
        return;
      }
      if (binary) {
        const bytes = data as Buffer;
        if (bytes[0] === 0x01 && !muted) heardBytes += bytes.length - 1;
        if (bytes[0] === 0x02 && call.video) frames++;
        // Roughly every three seconds of audio, answer like a model turn would.
        if (heardBytes >= 96_000 && !replied) { replied = true;heardBytes = 0;this.reply(ws, frames); setTimeout(() => { replied = false; }, 3000); }
        return;
      }
      const message = z.object({ type: z.string(), muted: z.boolean().optional(), enabled: z.boolean().optional() }).safeParse(LocalStubLive.json(data)).data;
      if (message?.type === "mute") muted = message.muted === true;
      if (message?.type === "video") {
        if (!call.video) ws.send(JSON.stringify({ type: "video_rejected", reason: "not_allowed" }));
        else ws.send(JSON.stringify({ type: "video", state: message.enabled ? "on" : "off" }));
      }
    });
    ws.on("close", () => { clearTimeout(authTimer); if (call?.socket === ws) call.socket = undefined; });
  }

  private reply(ws: WebSocket, frames: number): void {
    ws.send(JSON.stringify({ type: "transcript", role: "user", text: "(audio received by the local stub) " }));
    ws.send(JSON.stringify({ type: "transcript", role: "assistant", text: `Local stub reply: I heard about three seconds of audio and ${frames} camera frame${frames === 1 ? "" : "s"} so far. ` }));
    ws.send(LocalStubLive.tone());
    ws.send(JSON.stringify({ type: "turn_complete" }));
  }

  private end(call: StubCall, endCode: string): void {
    call.status = "ended";call.endCode = endCode;
    if (call.socket) { call.socket.send(JSON.stringify({ type: "ended", end_code: endCode }));call.socket.close(1000); }
    call.socket = undefined;
  }

  /** 0.4 s of a quiet 440 Hz tone as a 0x01-tagged 24 kHz PCM16 frame, so playback can be heard. */
  private static tone(): Buffer {
    const samples = 9600, frame = Buffer.alloc(1 + samples * 2);
    frame[0] = 0x01;
    for (let index = 0; index < samples; index++) frame.writeInt16LE(Math.round(Math.sin(2 * Math.PI * 440 * index / 24_000) * 3000), 1 + index * 2);
    return frame;
  }

  private static json(data: RawData): unknown {
    try { return JSON.parse(String(data)); } catch { return undefined; }
  }

  private static problem(status: number, code: string, detail: string) {
    return { status, body: { type: "about:blank", title: "Live unavailable", status, code, detail, request_id: "local-stub", retryable: false } };
  }
}
