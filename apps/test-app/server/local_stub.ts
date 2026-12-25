import { demoQuestionMessageId, demoQuestionSessionId } from "../src/demo/questions.js";
import { z } from "zod";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { CaltraSessionHistoryInput } from "@caltra/client";
import type { RsbuildDevServer } from "@rsbuild/core";
import { DemoClient, demoSessionId } from "../src/demo/client.js";
import { LocalStubLive } from "./local_stub_live.js";

/** In-process HTTP API simulator. The browser still uses the unmodified Caltra SDK transport. */
export class LocalStub {
  private static readonly BootstrapQuery = z.object({ include_tools: z.enum(["count", "summary"]).default("count") }).strict();
  private static readonly attachmentSettings = { enabled: false };
  private readonly sessions = new Map([[demoQuestionSessionId, new DemoClient(demoQuestionSessionId)], [demoSessionId, new DemoClient()]]);
  private readonly live = new LocalStubLive();
  register(server: RsbuildDevServer, mountPath = "/"): void {
    server.httpServer?.once("close", () => { for (const client of this.sessions.values()) client.disposeTimers(); });
    server.httpServer?.on("upgrade", (request, socket, head) => { this.live.upgrade(mountPath, request, socket, head); });
    server.middlewares.use(mountPath, (request, response, next) => {
      const path = new URL(request.url ?? "/", "http://stub.local").pathname;
      if (!["/client/v1/", "/caltra/v1/", "/api/client-authorization", "/api/live-settings"].some(prefix => path.startsWith(prefix))) return next();
      void this.respond(request, response).catch(() => {
        if (!response.headersSent) { response.statusCode = 400; response.end(JSON.stringify({ error: "Invalid local stub request." })); }
        else response.end();
      });
    });
  }
  private async respond(request: IncomingMessage, response: ServerResponse) {
    const url = new URL(request.url ?? "/", "http://stub.local");
    const path = url.pathname;
    const match = /^\/client\/v1\/sessions\/([^/]+)(.*)$/.exec(path);
    response.setHeader("cache-control", "no-store");
    const json = (body: unknown, status = 200) => { response.statusCode = status; response.setHeader("content-type", "application/json"); response.end(JSON.stringify(body)); };
    if (path === "/api/client-authorization" && request.method === "POST") return json({ authorization_code: "local-stub-code", expires_at: new Date(Date.now() + 60_000).toISOString() }, 201);
    const body = (request.method === "POST" || request.method === "PUT") && match?.[2] !== "/dictation" ? await this.body(request) : {};
    if (path === "/caltra/v1/auth/authenticate" && request.method === "POST") {
      if (body.authorization_code !== "local-stub-code") return json({ error: "Invalid stub code" }, 401);
      return json({ client_token: "local-stub-token", refresh_after: new Date(Date.now() + 1800_000).toISOString(), expires_at: new Date(Date.now() + 3600_000).toISOString() });
    }
    // Demo-server control, like the real demo's /api/live-settings: no client token involved.
    if (path === "/api/live-settings" && request.method === "GET") return json(this.live.liveSettings());
    if (path === "/api/live-settings" && request.method === "PUT") return json(this.live.updateLiveSettings(LocalStubLive.UpdateSchema.parse(body)));
    if ((request.headers.authorization ?? request.headers["x-preview-authorization"]) !== "Bearer local-stub-token") return json({ error: "Missing stub token" }, 401);
    if (path === "/client/v1/agents/get" && request.method === "POST") return json({ id: demoSessionId, name: "Local demo assistant" });
    if (path === "/client/v1/sessions" && request.method === "GET") return json({ data: await Promise.all([...this.sessions].reverse().map(([id, client]) => client.getSessionById(id))), next_cursor: null });
    if (path === `/client/v1/agents/${demoSessionId}/sessions` && request.method === "POST") {
      const id = crypto.randomUUID(); const client = new DemoClient(id); client.messages = []; this.sessions.set(id, client);
      return json(await client.getSessionById(id), 201);
    }
    const client = match && this.sessions.get(match[1]!);
    if (!match || !client) return json({ error: "Unknown stub route or session" }, 404);
    const id = match[1]!; const suffix = match[2];
    const live = this.live.respond(id, suffix!, request.method ?? "GET", request.headers, body);
    if (live) return json(live.body, live.status);
    if (suffix === "/dictation" && request.method === "GET") return json({ enabled: true });
    if (suffix === "/dictation" && request.method === "POST") {
      // The local demo consumes audio without storing it or requesting a transcription.
      request.resume();
      return json({ text: "" });
    }
    if (suffix === "/attachments" && request.method === "GET") return json(LocalStub.attachmentSettings);
    if (suffix === "/model-choices" && request.method === "GET") return json(await client.getSessionModelChoices(id));
    if (!suffix && request.method === "GET") return json(await client.getSessionById(id));
    if (suffix === "/bootstrap" && request.method === "GET") {
      const { include_tools: tools } = LocalStub.BootstrapQuery.parse(Object.fromEntries(url.searchParams));
      const [session, messages] = await Promise.all([
        client.getSessionById(id),
        this.historyPage(client, id, { tools, limit: 20 }, request.headers.accept),
      ]);
      return json({ session, messages, attachments: LocalStub.attachmentSettings, live: this.live.liveStatus(id, request.headers) });
    }
    if (suffix === "/messages" && request.method === "GET") {
      return json(await this.historyPage(client, id, {
        ...(url.searchParams.has("limit") ? { limit: Number(url.searchParams.get("limit")) } : {}),
        ...(url.searchParams.has("cursor") ? { cursor: url.searchParams.get("cursor")! } : {}),
        ...(url.searchParams.get("include_tools") === "count" ? { tools: "count" as const } : {}),
      }, request.headers.accept));
    }
    if (suffix === "/messages" && request.method === "POST") {
      const queued = request.headers.accept?.split(",").some(value => value.trim() === "application/vnd.caltra.queued-message+json");
      const input = z.object({
        text: z.string().min(1),
        request_id: z.string().uuid().optional(),
        model_selection: z.object({ platform_model_id: z.string().uuid(), reasoning_level: z.string().nullable() }).strict().optional(),
        ...(queued ? { should_steer: z.boolean().optional() } : {}),
      }).strict().refine(input => input.should_steer !== true || input.model_selection === undefined).parse(body);
      const submitted = await client.sendMessage(id, {
        text: input.text,
        ...(input.model_selection ? { modelSelection: {
          platformModelId: input.model_selection.platform_model_id,
          reasoningLevel: input.model_selection.reasoning_level,
        } } : {}),
      });
      return json(queued ? { message_id: submitted.message_id } : submitted, 202);
    }
    if (suffix === "/cancel" && request.method === "POST") return json(await client.cancelSession());
    if (suffix === "/question-batches/open" && request.method === "GET") {
      const batch = client.questions?.batch;
      return json(batch && !batch.submitted_at ? { can_answer: true, batches: [{ id: batch.id, questions: batch.questions }] }
        : { can_answer: false, batches: [] });
    }
    if (client.questions && suffix === "/question-batches/submit" && request.method === "POST") {
      const batch = client.questions.submit(body.answers);
      if (!batch.submission_message_id) {
        batch.submission_message_id = crypto.randomUUID();
        client.messages.push({ id: batch.submission_message_id, role: "user", status: "completed",
          text: "", created_at: batch.submitted_at!, parts: [{ type: "question_answers", batch_id: batch.id,
            answers: batch.questions.flatMap(question => question.disposition ? [{ question_id: question.id,
              prompt: question.prompt, disposition: question.disposition, text: question.answer_text,
              selected_labels: question.options.filter(option => question.answer_option_ids?.includes(option.id)).map(option => option.label),
            }] : []),
          }] });
      }
      return json({ submission_message_id: batch.submission_message_id });
    }
    if (client.questions && suffix === `/messages/${demoQuestionMessageId}/question-batch/${client.questions.batch.tool_call_id}` && request.method === "GET") {
      return json(client.questions.batch);
    }
    if (client.questions && suffix === `/question-batches/${client.questions.batch.id}/submit` && request.method === "POST") {
      return json(client.questions.submit(body.answers));
    }
    if (suffix === "/tools/list" && request.method === "POST") {
      const { message_ids } = z.object({ message_ids: z.array(z.uuid()).min(1).max(20) }).strict().parse(body);
      return json(await client.listSessionToolSummaries(id, message_ids));
    }
    const tool = /^\/messages\/([^/]+)\/tools\/([^/]+)$/.exec(suffix!);
    if (tool && request.method === "GET") return json(await client.getSessionToolDetails(id, tool[1]!, tool[2]!));
    const reasoning = /^\/messages\/([^/]+)\/reasoning(\/events)?$/.exec(suffix!);
    if (reasoning && request.method === "GET" && !reasoning[2]) return json(await client.getSessionReasoning(id, reasoning[1]!));
    if ((suffix === "/events" || reasoning?.[2]) && request.method === "GET") {
      const controller = new AbortController();
      const stream = client.eventResponse({ signal: controller.signal, reasoning: Boolean(reasoning) });
      response.setHeader("content-type", "text/event-stream");
      response.setHeader("x-accel-buffering", "no");
      if (suffix === "/events") response.setHeader("x-caltra-session-bootstrap", "1");
      response.flushHeaders();
      response.write(": connected\n\n");
      response.on("close", () => controller.abort());
      Readable.fromWeb(stream.body as import("node:stream/web").ReadableStream<Uint8Array>).pipe(response);
      return;
    }
    return json({ error: "Unsupported stub operation" }, 404);
  }

  /** Applies the same transcript negotiation whether history loads alone or in bootstrap. */
  private async historyPage(client: DemoClient, id: string, input: CaltraSessionHistoryInput, accept = "") {
    const mediaTypes = accept.split(",").map(value => value.trim());
    const page = await client.listSessionMessages(id, input, mediaTypes.includes("application/vnd.caltra.compaction-status+json"));
    if (!mediaTypes.includes("application/vnd.caltra.message-parts+json")) {
      for (const message of page.data) delete message.parts;
    }
    return page;
  }

  private async body(request: IncomingMessage): Promise<Record<string, unknown>> {
    let content = "";
    for await (const chunk of request) { content += chunk; if (content.length > 65_536) throw new Error("Request too large"); }
    return content ? JSON.parse(content) : {};
  }
}
