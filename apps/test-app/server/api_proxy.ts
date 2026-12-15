import type { Plugin, ProxyOptions } from "vite";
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

  toVitePlugin(): Plugin {
    // ws carries the Live relay WebSocket; it authenticates with its first message, not headers.
    const proxy: ProxyOptions = { target: this.apiUrl, changeOrigin: true, ws: true,
      bypass: (request, response) => {
        try { TestAppApiProxy.browserOrigin(request, this.previewHost); }
        catch {
          // WebSocket upgrades have no response object; returning false makes Vite answer 404 and close the socket.
          if (response) { response.statusCode = 403; response.end("Demo requests must come from this browser origin."); }
          return false;
        }
      },
      configure: proxy => { proxy.on("proxyReqWs", (upstream, request, socket) => {
        // bypass already refused foreign origins; this keeps the upstream headers in line with HTTP requests.
        let origin: string;
        try { origin = TestAppApiProxy.browserOrigin(request, this.previewHost); }
        catch { upstream.destroy();socket.destroy();return; }
        upstream.setHeader("origin", TestAppApiProxy.upstreamOrigin(origin));
        for (const header of ["authorization", "x-preview-authorization", "cookie", "referer"]) upstream.removeHeader(header);
      });
      proxy.on("proxyReq", (upstream, request) => {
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
      }); },
    };
    return { name: "caltra-demo-api-proxy", config: () => ({ server: { proxy: { "/client/v1": proxy, "/caltra/v1/auth/authenticate": proxy } } }) };
  }
}
