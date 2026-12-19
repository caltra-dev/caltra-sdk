/// <reference types="vitest/config" />
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";
import { TestAppApiProxy } from "./server/api_proxy.js";
import { demoConnectionSettings } from "./server/connections.js";
import { LocalStub } from "./server/local_stub.js";
import { TestAppServerConfig } from "./server/config.js";
import { TestAppAuthorizationPlugin } from "./server/authorization_plugin.js";
import { TestAppAuthorizationProxy } from "./server/authorization_proxy.js";
import { TestAppLiveDiagnosticsPlugin } from "./server/live_diagnostics_plugin.js";
import { TestAppLiveSettingsPlugin } from "./server/live_settings_plugin.js";

export default defineConfig(({ command, mode }) => {
  const plugins = [...react()];
  let apiUrl = mode === "test" ? "http://caltra.test" : "https://api.caltra.dev";
  const environment = loadEnv(mode, process.cwd(), "");
  const connections = demoConnectionSettings(environment);
  const configuredHost = environment.__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS;
  const previewHost = configuredHost?.endsWith(".sprites.app") ? configuredHost : undefined;
  if (command === "serve" && mode !== "test") {
    plugins.push(new LocalStub().toVitePlugin("/demo/stub"));
    plugins.push(new TestAppLiveDiagnosticsPlugin(previewHost).toVitePlugin());
  }
  if (command === "serve" && mode !== "test" && connections.realApiAvailable) {
    const config = new TestAppServerConfig(environment);
    apiUrl = config.browserApiUrl;
    plugins.push(new TestAppApiProxy(config.apiUrl, previewHost).toVitePlugin());
    const authorization = new TestAppAuthorizationProxy(config);
    plugins.push(new TestAppAuthorizationPlugin(authorization, previewHost).toVitePlugin());
    plugins.push(new TestAppLiveSettingsPlugin(authorization, previewHost).toVitePlugin());
  }
  return {
    define: { __CALTRA_API_URL__: JSON.stringify(apiUrl), __CALTRA_REAL_API_AVAILABLE__: JSON.stringify(connections.realApiAvailable), __CALTRA_DEFAULT_CONNECTION__: JSON.stringify(connections.defaultConnection) },
    plugins,
    server: { allowedHosts: [".sprites.app", ...(previewHost ? ["relay.sprites.dev"] : [])] },
    // @caltra/react's UI entry imports CSS. A workspace link is inlined automatically, but an
    // installed package (the full suite tests the packed tarballs) must be inlined explicitly.
    test: { server: { deps: { inline: [/[\\/]@caltra[\\/]/u] } } },
  };
});
