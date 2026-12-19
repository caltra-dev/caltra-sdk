import type { IncomingMessage } from "node:http";
import type { Logger, Plugin } from "vite";
import { CaltraLiveDisconnectSchema } from "@caltra/client";
import { TestAppApiProxy } from "./api_proxy.js";
import { TestAppAuthorizationPlugin } from "./authorization_plugin.js";

/**
 * Accepts a small, strictly typed disconnect report from a phone on the private demo.
 * Reports stay in the preview logs and never pass through the authenticated API proxy.
 */
export class TestAppLiveDiagnosticsPlugin {
  private windowStart = Date.now();
  private reports = 0;

  constructor(private readonly previewHost?: string) {}

  toVitePlugin(): Plugin {
    return {
      name: "caltra-test-app-live-diagnostics",
      configureServer: (server) => {
        server.middlewares.use(`${server.config.base}api/live-diagnostics`, async (request, response) => {
          response.setHeader("cache-control", "no-store");
          response.statusCode = await this.report(request, server.config.logger);
          response.end();
        });
      },
    };
  }

  private async report(request: IncomingMessage, logger: Logger): Promise<number> {
    if (request.method !== "POST") return 405;
    try {
      TestAppApiProxy.browserOrigin(request, this.previewHost);
    } catch {
      return 403;
    }
    if (!/^application\/json(?:\s*;|$)/iu.test(request.headers["content-type"] ?? "")) return 415;
    let body: unknown;
    try {
      // The shared reader enforces 4 KiB even for chunked requests.
      body = JSON.parse(await TestAppAuthorizationPlugin.readBody(request));
    } catch {
      // Neither the raw body nor parser exceptions are safe to echo or log.
      return 400;
    }
    try {
      const report = CaltraLiveDisconnectSchema.safeParse(body);
      if (!report.success) return 400;

      // Bound log volume for the whole preview without storing addresses or browser IDs.
      const now = Date.now();
      if (now - this.windowStart >= 60_000) {
        this.windowStart = now;
        this.reports = 0;
      }
      if (this.reports >= 30) return 429;
      this.reports++;
      logger.warn(JSON.stringify({ event: "caltra.live.disconnect", receivedAt: new Date(now).toISOString(), ...report.data }));
      return 204;
    } catch {
      return 500;
    }
  }
}
