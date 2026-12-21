import { defineConfig, type RsbuildConfig } from "@rsbuild/core";
import { pluginReact } from "@rsbuild/plugin-react";
import { TestAppApiProxy } from "./server/api_proxy.js";
import { TestAppAuthorizationPlugin } from "./server/authorization_plugin.js";
import { TestAppAuthorizationProxy } from "./server/authorization_proxy.js";
import { TestAppServerConfig } from "./server/config.js";
import { demoConnectionSettings } from "./server/connections.js";
import { demoDevelopmentEnvironment } from "./server/development_env.js";
import { TestAppLiveDiagnosticsPlugin } from "./server/live_diagnostics_plugin.js";
import { TestAppLiveSettingsPlugin } from "./server/live_settings_plugin.js";
import { LocalStub } from "./server/local_stub.js";

export default defineConfig(({ command }): RsbuildConfig => {
  const isDev = command === "dev";
  const environment = isDev ? demoDevelopmentEnvironment() : {};
  const connections = demoConnectionSettings(environment);
  const config = connections.realApiAvailable ? new TestAppServerConfig(environment) : undefined;
  const allowedHost = process.env.CALTRA_DEMO_ALLOWED_HOST;
  const previewHost = allowedHost?.endsWith(".sprites.app") ? allowedHost : undefined;
  const apiProxy = config && new TestAppApiProxy(config.apiUrl, previewHost);
  const base = (process.env.CALTRA_DEMO_BASE || "/").replace(/\/?$/, "/");

  return {
    plugins: [pluginReact()],
    source: {
      entry: { index: "./src/main.tsx" },
      define: {
        __CALTRA_REAL_API_AVAILABLE__: JSON.stringify(connections.realApiAvailable),
        __CALTRA_DEFAULT_CONNECTION__: JSON.stringify(connections.defaultConnection),
      },
    },
    html: { template: "./index.html" },
    dev: {
      // Rspack's lazy compiler requests /_rspack/lazy/trigger at the origin root.
      // Subpath demos serve only their own prefix. Build async chunks up front
      // and let browsers fetch them on demand, including the EXIF reader.
      ...(base !== "/" ? { lazyCompilation: false } : {}),
      client: { path: `${base}rsbuild-hmr`, ...(previewHost ? { protocol: "wss" } : {}) },
      ...(previewHost ? {} : { watchFiles: { paths: "./server", type: "restart" } }),
    },
    server: {
      base,
      host: "127.0.0.1",
      port: 5173,
      strictPort: true,
      allowedHosts: [...(allowedHost ? [allowedHost] : []), ...(previewHost ? ["relay.sprites.dev"] : [])],
      historyApiFallback: true,
      compress: false,
      proxy: apiProxy?.options(),
      setup({ action, server }) {
        if (action !== "dev") return;
        new LocalStub().register(server, "/demo/stub");
        new TestAppLiveDiagnosticsPlugin(previewHost).register(server, base);
        apiProxy?.register(server);
        if (config) {
          const authorization = new TestAppAuthorizationProxy(config);
          new TestAppAuthorizationPlugin(authorization, previewHost).register(server, base);
          new TestAppLiveSettingsPlugin(authorization, previewHost).register(server, base);
        }
      },
    },
    output: {
      assetPrefix: base,
      ...(previewHost ? { sourceMap: { js: false, css: false } } : {}),
    },
    performance: { buildCache: true },
    tools: {
      rspack: {
        resolve: { extensionAlias: { ".js": [".ts", ".tsx", ".js", ".jsx"] } },
        ...(previewHost ? { watchOptions: { poll: 250 } } : {}),
      },
    },
  };
});
