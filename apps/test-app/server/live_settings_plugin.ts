import type { IncomingMessage, ServerResponse } from "node:http";
import type { Plugin } from "vite";
import { TestAppApiProxy } from "./api_proxy.js";
import { TestAppAuthorizationPlugin } from "./authorization_plugin.js";
import type { TestAppAuthorizationProxy } from "./authorization_proxy.js";
import { LocalStubLive } from "./local_stub_live.js";

/**
 * Demo-only control for the hosted assistant's Live model: GET reports it, PUT
 * {"liveModel"?: "gpt-live-1.1" | "gemini-4-live", "videoEnabled"?: boolean} changes it through
 * the server API. The environment key stays in this server; the browser only sees the result.
 */
export class TestAppLiveSettingsPlugin {
  constructor(private readonly proxy: TestAppAuthorizationProxy, private readonly previewHost?: string) {}

  toVitePlugin(): Plugin {
    return {
      name: "caltra-test-app-live-settings",
      configureServer: (server) => {
        server.middlewares.use(`${server.config.base}api/live-settings`, async (request, response) => {
          await this.respond(request, response);
        });
      },
    };
  }

  private async respond(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const send = (status: number, body: unknown) => {
      response.statusCode = status;
      response.setHeader("cache-control", "no-store");
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(body));
    };
    if (request.method !== "GET" && request.method !== "PUT") return send(405, { error: "Use GET or PUT." });
    try {
      TestAppApiProxy.browserOrigin(request, this.previewHost);
    } catch (error) {
      return send(403, { error: error instanceof Error ? error.message : "Cross-origin demo access is not allowed." });
    }
    try {
      if (request.method === "GET") return send(200, TestAppLiveSettingsPlugin.view(await this.proxy.liveSettings()));
      const update = LocalStubLive.UpdateSchema.safeParse(TestAppLiveSettingsPlugin.parse(await TestAppAuthorizationPlugin.readBody(request)));
      if (!update.success) return send(400, { error: "Send JSON like {\"liveModel\": \"gemini-4-live\", \"videoEnabled\": true}." });
      send(200, TestAppLiveSettingsPlugin.view(await this.proxy.updateLiveSettings(update.data)));
    } catch (error) {
      send(502, { error: error instanceof Error ? error.message : "Updating the Live settings failed." });
    }
  }

  private static view(settings: Awaited<ReturnType<TestAppAuthorizationProxy["liveSettings"]>>) {
    return { enabled: settings.enabled, liveModel: settings.liveModel, videoEnabled: settings.videoEnabled, availableLiveModels: settings.availableLiveModels, stub: false };
  }

  private static parse(body: string): unknown {
    try { return JSON.parse(body); } catch { return undefined; }
  }
}
