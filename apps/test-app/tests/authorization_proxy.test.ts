import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { createServer } from "vite";
import { TestAppAuthorizationPlugin } from "../server/authorization_plugin.js";
import { TestAppAuthorizationProxy } from "../server/authorization_proxy.js";
import { TestAppServerConfig } from "../server/config.js";

describe("TestAppAuthorizationProxy", () => {
  it("keeps the API key server-side while returning only a one-time authorization code", async () => {
    const apiKey = "csk_test_server_secret";
    const fetchImplementation = vi.fn(async () => Response.json({
      authorization_code: "cac_single_use",
      expires_at: "2026-08-26T17:41:00.000Z",
    }, { status: 201 }));
    const config = new TestAppServerConfig({
      CALTRA_API_KEY: apiKey,
      CALTRA_API_URL: "http://api.caltra/",
      CALTRA_BROWSER_API_URL: "https://preview.sprites.app",
      CALTRA_TENANT_USER_EXTERNAL_ID: "sdk-user",
      CALTRA_WORKSPACE_ID: "20000000-0000-4000-8000-000000000001",
    });
    const proxy = new TestAppAuthorizationProxy(config, fetchImplementation as typeof fetch);
    expect(config.browserApiUrl).toBe("https://preview.sprites.app");

    const response = await proxy.create("http://localhost:5173");

    expect(response).toEqual({
      authorization_code: "cac_single_use",
      expires_at: "2026-08-26T17:41:00.000Z",
    });
    expect(JSON.stringify(response)).not.toContain(apiKey);
    expect(fetchImplementation).toHaveBeenCalledWith(
      "http://api.caltra/server/v1/workspaces/20000000-0000-4000-8000-000000000001/client-authorizations",
      expect.objectContaining({
        body: JSON.stringify({
          origin: "http://localhost:5173",
          tenant_user: { external_id: "sdk-user" },
        }),
        headers: expect.objectContaining({ authorization: `Bearer ${apiKey}` }),
        method: "POST",
      }),
    );
  });

  it("rejects missing server secrets before the development server starts", () => {
    expect(() => new TestAppServerConfig({
      CALTRA_API_URL: "http://api.caltra",
      CALTRA_WORKSPACE_ID: "20000000-0000-4000-8000-000000000001",
    })).toThrow();
  });

  it("provisions the configured demo owner’s Codex runtime without touching hosted capabilities", async () => {
    const workspaceId = "20000000-0000-4000-8000-000000000001";
    const agent = { id: "30000000-0000-4000-8000-000000000003", name: "SDK demo Codex" };
    const fetchImplementation = vi.fn(async () => Response.json({ ...agent, internal: "server-only" }));
    const proxy = new TestAppAuthorizationProxy(new TestAppServerConfig({
      CALTRA_API_KEY: "csk_test",
      CALTRA_API_URL: "http://api.caltra",
      CALTRA_TENANT_USER_EXTERNAL_ID: "sdk-user",
      CALTRA_WORKSPACE_ID: workspaceId,
    }), fetchImplementation);

    await expect(proxy.resolveCodexAgent()).resolves.toEqual(agent);
    expect(fetchImplementation).toHaveBeenCalledExactlyOnceWith(
      `http://api.caltra/server/v1/workspaces/${workspaceId}/agents/get`,
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ authorization: "Bearer csk_test" }),
        body: JSON.stringify({
          kind: "openai_agents_api",
          external_id: "sdk-demo-codex",
          owner: { tenant_user_external_id: "sdk-user" },
          create_if_missing: { name: agent.name },
        }),
      }),
    );
  });

  it("uses npm command-line options ahead of matching environment values", () => {
    const config = new TestAppServerConfig({
      CALTRA_API_KEY: "csk_from_env",
      CALTRA_API_URL: "https://env-api.caltra.dev",
      CALTRA_TENANT_USER_EXTERNAL_ID: "env-user",
      CALTRA_WORKSPACE_ID: "20000000-0000-4000-8000-000000000001",
      npm_config_api_key: "csk_from_cli",
      npm_config_caltra_url: "https://cli-api.caltra.dev",
      npm_config_tenant_user_external_id: "cli-user",
      npm_config_workspace_id: "30000000-0000-4000-8000-000000000002",
    });

    expect(config.apiKey).toBe("csk_from_cli");
    expect(config.apiUrl).toBe("https://cli-api.caltra.dev");
    expect(config.tenantUserExternalId).toBe("cli-user");
    expect(config.workspaceId).toBe("30000000-0000-4000-8000-000000000002");
  });

  it("falls back to environment values for omitted npm command-line options", () => {
    const config = new TestAppServerConfig({
      CALTRA_API_KEY: "csk_from_env",
      CALTRA_API_URL: "https://env-api.caltra.dev",
      CALTRA_TENANT_USER_EXTERNAL_ID: "env-user",
      CALTRA_WORKSPACE_ID: "20000000-0000-4000-8000-000000000001",
      npm_config_caltra_url: "https://cli-api.caltra.dev",
    });

    expect(config.apiKey).toBe("csk_from_env");
    expect(config.apiUrl).toBe("https://cli-api.caltra.dev");
    expect(config.tenantUserExternalId).toBe("env-user");
    expect(config.workspaceId).toBe("20000000-0000-4000-8000-000000000001");
  });
});

it("does not reflect upstream error bodies into the browser", async () => {
  const proxy = new TestAppAuthorizationProxy(new TestAppServerConfig({ CALTRA_API_KEY: "secret", CALTRA_WORKSPACE_ID: "20000000-0000-4000-8000-000000000001" }),
    async () => new Response("sensitive upstream diagnostics", { status: 403 }));
  await expect(proxy.create("https://demo.example")).rejects.toThrow("HTTP 403.");
});

describe("Browser tools switch", () => {
  const workspaceId = "20000000-0000-4000-8000-000000000001";
  const agentResponse = () => Response.json({ id: "30000000-0000-4000-8000-000000000003", name: "SDK demo assistant" });

  it.each(["/", "/sdk-demo/"])("serves the controls under the demo base %s", async (base) => {
    const proxy = new TestAppAuthorizationProxy(new TestAppServerConfig({
      CALTRA_API_KEY: "csk_test", CALTRA_WORKSPACE_ID: workspaceId,
    }), async () => agentResponse());
    const server = await createServer({
      appType: "custom",
      base,
      configFile: false,
      optimizeDeps: { noDiscovery: true },
      plugins: [new TestAppAuthorizationPlugin(proxy).toVitePlugin()],
      server: { host: "127.0.0.1", port: 0 },
    });
    try {
      await server.listen();
      const origin = `http://127.0.0.1:${(server.httpServer?.address() as AddressInfo).port}`;
      const endpoint = new URL(`${base}api/agent-capabilities`, origin);
      const response = await fetch(endpoint, {
        method: "PUT",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ browser: true }),
      });
      expect(response.status).toBe(200);
      expect(await (await fetch(endpoint)).json()).toEqual({ browser: true });
      const codex = new URL(`${base}api/codex-agent`, origin);
      expect((await fetch(codex)).status).toBe(405);
      expect((await fetch(codex, { method: "POST", headers: { origin: "https://different.example" } })).status).toBe(403);
      const codexResponse = await fetch(codex, { method: "POST", headers: { origin } });
      expect(codexResponse.status).toBe(200);
      expect(await codexResponse.json()).toEqual(await agentResponse().json());
    } finally {
      await server.close();
    }
  });

  it("re-syncs the demo capability list with browser added or removed", async () => {
    const bodies: unknown[] = [];
    const fetchImplementation = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return agentResponse();
    });
    const proxy = new TestAppAuthorizationProxy(new TestAppServerConfig({
      CALTRA_API_KEY: "csk_test", CALTRA_API_URL: "http://api.caltra", CALTRA_WORKSPACE_ID: workspaceId,
      CALTRA_TENANT_USER_EXTERNAL_ID: "sdk-user", CALTRA_DEMO_CAPABILITIES: "web_search, attachments",
    }), fetchImplementation as typeof fetch);
    expect(proxy.browserToolsState()).toBeNull();

    await proxy.setBrowserTools(true);
    expect(proxy.browserToolsState()).toBe(true);
    await proxy.setBrowserTools(false);
    expect(proxy.browserToolsState()).toBe(false);

    expect(fetchImplementation.mock.calls.map(([url]) => String(url))).toEqual([
      `http://api.caltra/server/v1/workspaces/${workspaceId}/agents/get`,
      `http://api.caltra/server/v1/workspaces/${workspaceId}/agents/get`,
    ]);
    expect(bodies).toEqual([
      expect.objectContaining({ capabilities: ["web_search", "attachments", "browser"], owner: { tenant_user_external_id: "sdk-user" } }),
      expect.objectContaining({ capabilities: ["web_search", "attachments"] }),
    ]);
  });

  it("keeps the previous state when the sync fails", async () => {
    const proxy = new TestAppAuthorizationProxy(new TestAppServerConfig({ CALTRA_API_KEY: "csk_test", CALTRA_WORKSPACE_ID: workspaceId }),
      async () => Response.json({ type: "about:blank", title: "Forbidden", status: 403, code: "forbidden", detail: "no" }, { status: 403 }));
    await expect(proxy.setBrowserTools(true)).rejects.toThrow();
    expect(proxy.browserToolsState()).toBeNull();
  });

  it("rejects unknown demo capabilities", () => {
    expect(() => new TestAppServerConfig({ CALTRA_API_KEY: "csk_test", CALTRA_DEMO_CAPABILITIES: "web_search,teleport" })).toThrow();
  });
});
