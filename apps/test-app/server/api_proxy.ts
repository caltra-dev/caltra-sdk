import type { ProxyOptions, RsbuildDevServer } from "@rsbuild/core";
import type { IncomingMessage } from "node:http";

/** Loopback/private-preview BFF: validates the browser origin before forwarding client API traffic. */
export class TestAppApiProxy {
  constructor(private readonly apiUrl: string, private readonly previewHost?: string) {}

  static browserOrigin(request: IncomingMessage, previewHost?: string): string {
    const source = request.headers.origin ?? request.headers.referer;
    if (!source) throw new Error("Browser origin is required.");
    const url = new URL(source);
    // The private Sprite relay can replace Host. Trust only the configured public HTTPS origin.
    const relayed = request.headers.host === "relay.sprites.dev" && url.protocol === "https:" && url.host === previewHost;
    if (url.host !== request.headers.host && !relayed) throw new Error("Cross-origin demo access is not allowed.");
    return url.origin;
  }

  static upstreamOrigin(origin: string): string {
    const url = new URL(origin);
    // Production accepts HTTPS client origins. A loopback-only BFF represents the local
    // browser with an HTTPS origin upstream; it enforces the real HTTP origin locally.
    if (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) url.protocol = "https:";
    return url.origin;
  }

  private static routes = /^\/(?:client\/v1|caltra\/v1\/auth\/authenticate)(?:[/?]|$)/u;

  register(server: RsbuildDevServer): void {
    server.middlewares.use((request, response, next) => {
      if (!TestAppApiProxy.routes.test(request.url ?? "")) return next();
      try {
        TestAppApiProxy.browserOrigin(request, this.previewHost);
      } catch {
        response.statusCode = 403;
        response.end("Demo requests must come from this browser origin.");
        return;
      }
      next();
    });
  }

  options(): ProxyOptions[] {
    return [{
      target: this.apiUrl,
      changeOrigin: true,
      pathFilter: (path, request) => {
        if (!TestAppApiProxy.routes.test(path)) return false;
        // Rsbuild dispatches upgrades separately from HTTP middleware.
        if (request.headers.upgrade) {
          try {
            TestAppApiProxy.browserOrigin(request, this.previewHost);
          } catch {
            request.socket.destroy();
            return false;
          }
        }
        return true;
      },
      ws: true,
      on: {
        proxyReqWs: (upstream, request) => {
          const origin = TestAppApiProxy.browserOrigin(request, this.previewHost);
          upstream.setHeader("origin", TestAppApiProxy.upstreamOrigin(origin));
          for (const header of ["authorization", "x-preview-authorization", "cookie", "referer"]) upstream.removeHeader(header);
        },
        proxyReq: (upstream, request) => {
          const origin = TestAppApiProxy.browserOrigin(request, this.previewHost);
          upstream.setHeader("origin", TestAppApiProxy.upstreamOrigin(origin));
          // The private Sprite edge reserves Authorization for its own authentication.
          const authorization = request.headers["x-preview-authorization"];
          if (request.url?.startsWith("/caltra/v1/auth/authenticate")) upstream.removeHeader("authorization");
          else if (authorization) upstream.setHeader("authorization", authorization);
          else if (new URL(origin).hostname.endsWith(".sprites.app")) upstream.removeHeader("authorization");
          upstream.removeHeader("x-preview-authorization");
          upstream.removeHeader("cookie");
          upstream.removeHeader("referer");
        },
      },
    }];
  }
}
