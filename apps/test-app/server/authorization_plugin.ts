import { TestAppApiProxy } from "./api_proxy.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Plugin } from "vite";
import type { TestAppAuthorizationProxy } from "./authorization_proxy.js";

/** Adds the local authenticated client-authorization endpoint to Vite's development server. */
export class TestAppAuthorizationPlugin {
  constructor(private readonly proxy: TestAppAuthorizationProxy, private readonly previewHost?: string) {}

  toVitePlugin(): Plugin {
    return {
      name: "caltra-test-app-client-authorization",
      configureServer: (server) => {
        server.middlewares.use("/api/client-authorization", async (request, response, next) => {
          if (request.method !== "POST") {
            next();
            return;
          }
          await this.respond(request, response);
        });
        // The combined Sprite routes demo-only controls through the Vite base path.
        server.middlewares.use(`${server.config.base}api/codex-agent`, async (request, response) => {
          await this.codexAgent(request, response);
        });
        server.middlewares.use(`${server.config.base}api/agent-capabilities`, async (request, response) => {
          await this.capabilities(request, response);
        });
      },
    };
  }

  /** Provisions only the server-configured demo owner's Codex runtime on a same-origin POST. */
  private async codexAgent(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.setHeader("cache-control", "no-store");
    response.setHeader("content-type", "application/json");
    if (request.method !== "POST") {
      response.statusCode = 405;
      response.setHeader("allow", "POST");
      response.end(JSON.stringify({ error: "Use POST." }));
      return;
    }
    try {
      TestAppApiProxy.browserOrigin(request, this.previewHost);
    } catch {
      response.statusCode = 403;
      response.end(JSON.stringify({ error: "Codex setup requires a same-origin demo request." }));
      return;
    }
    try {
      const agent = await this.proxy.resolveCodexAgent();
      response.end(JSON.stringify(agent));
    } catch {
      response.statusCode = 502;
      response.end(JSON.stringify({ error: "Could not set up the Codex demo assistant." }));
    }
  }

  /** GET reports the Browser tools state; PUT {"browser": boolean} re-syncs the demo agent. */
  private async capabilities(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const send = (status: number, body: unknown) => {
      response.statusCode = status;
      response.setHeader("cache-control", "no-store");
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(body));
    };
    if (request.method === "GET") return send(200, { browser: this.proxy.browserToolsState() });
    if (request.method !== "PUT") return send(405, { error: "Use GET or PUT." });
    try {
      // Same-origin only: rejects requests without an Origin/Referer or from another host.
      TestAppApiProxy.browserOrigin(request, this.previewHost);
    } catch (error) {
      return send(403, { error: error instanceof Error ? error.message : "Cross-origin demo access is not allowed." });
    }
    let body: unknown;
    try {
      body = JSON.parse(await TestAppAuthorizationPlugin.readBody(request));
    } catch {
      return send(400, { error: "Send JSON like {\"browser\": true}." });
    }
    if (!body || typeof body !== "object" || typeof (body as { browser?: unknown }).browser !== "boolean") {
      return send(400, { error: "Send JSON like {\"browser\": true}." });
    }
    try {
      await this.proxy.setBrowserTools((body as { browser: boolean }).browser);
      send(200, { browser: this.proxy.browserToolsState() });
    } catch (error) {
      send(502, { error: error instanceof Error ? error.message : "Updating the agent's capabilities failed." });
    }
  }

  private static async readBody(request: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      size += (chunk as Buffer).length;
      if (size > 4096) throw new Error("Request body is too large.");
      chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  private async respond(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const origin = TestAppApiProxy.browserOrigin(request, this.previewHost);
      if (!origin) {
        response.statusCode = 400;
        response.end(JSON.stringify({ error: "Browser Origin header is required." }));
        return;
      }
      const authorization = await this.proxy.create(TestAppApiProxy.upstreamOrigin(origin));
      response.statusCode = 201;
      response.setHeader("cache-control", "no-store");
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(authorization));
    } catch (error) {
      response.statusCode = 502;
      response.setHeader("cache-control", "no-store");
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({
        error: error instanceof Error ? error.message : "Client authorization creation failed.",
      }));
    }
  }
}
