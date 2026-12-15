import { CaltraServerClient, type CaltraAgentLiveConfiguration, type CaltraLiveModel } from "@caltra/server";
import type { TestAppServerConfig } from "./config.js";

export interface TestAppClientAuthorizationResponse {
  authorization_code: string;
  expires_at: string;
}

/** Creates a client authorization while keeping the Caltra server API key outside browser code. */
export class TestAppAuthorizationProxy {
  constructor(
    private readonly config: TestAppServerConfig,
    private readonly fetchImplementation: typeof fetch = globalThis.fetch,
  ) {}

  private workspace?: Promise<string>;
  /** The Browser tools state this demo run last applied; null until the switch is first used. */
  private browserTools: boolean | null = null;

  browserToolsState(): boolean | null {
    return this.browserTools;
  }

  /**
   * Re-syncs the demo agent's capabilities to the configured demo list, plus `browser` when
   * enabled. The server API replaces the whole list, so the demo owns it while the switch is used.
   */
  async setBrowserTools(enabled: boolean): Promise<void> {
    const server = new CaltraServerClient({ apiKey: this.config.apiKey, apiUrl: this.config.apiUrl, fetch: this.fetchImplementation });
    const capabilities = this.config.demoCapabilities.filter((capability) => capability !== "browser");
    await server.agents.get({
      workspaceId: await this.resolveWorkspace(),
      owner: { tenantUserExternalId: this.config.tenantUserExternalId },
      createIfMissing: { name: "SDK demo assistant" },
      capabilities: enabled ? [...capabilities, "browser"] : capabilities,
    });
    this.browserTools = enabled;
  }

  /** Reads the demo agent's Live model, video setting and the models this API offers. */
  async liveSettings(): Promise<CaltraAgentLiveConfiguration> {
    const server = this.server();
    return await server.agents.getLiveSettings(await this.liveTarget(server));
  }

  /**
   * Switches the demo agent between GPT Live and Gemini Live, or turns camera input on or off.
   * The server API needs explicit enabled, model and voice fields, so the current values are
   * kept; a model switch also picks that model's demo voice (voices are not part of this API).
   */
  async updateLiveSettings(update: { liveModel?: CaltraLiveModel; videoEnabled?: boolean }): Promise<CaltraAgentLiveConfiguration> {
    const server = this.server();
    const target = await this.liveTarget(server);
    const current = await server.agents.getLiveSettings(target);
    return await server.agents.updateLiveSettings({ ...target, settings: {
      enabled: true,
      platformModelId: current.platformModelId ?? current.models[0]?.id ?? null,
      voice: update.liveModel ? TestAppAuthorizationProxy.voices[update.liveModel] : current.voice,
      ...(update.liveModel ? { liveModel: update.liveModel } : {}),
      ...(update.videoEnabled !== undefined ? { videoEnabled: update.videoEnabled } : {}),
    } });
  }

  private static readonly voices: Record<CaltraLiveModel, string> = { "gpt-live-1.1": "marin", "gemini-4-live": "Kore" };

  private server(): CaltraServerClient {
    return new CaltraServerClient({ apiKey: this.config.apiKey, apiUrl: this.config.apiUrl, fetch: this.fetchImplementation });
  }

  private async liveTarget(server: CaltraServerClient): Promise<{ workspaceId: string; agentId: string }> {
    const workspaceId = await this.resolveWorkspace();
    const agent = await server.agents.get({ workspaceId, owner: { tenantUserExternalId: this.config.tenantUserExternalId }, createIfMissing: { name: "SDK demo assistant" } });
    return { workspaceId, agentId: agent.id };
  }

  private resolveWorkspace(): Promise<string> {
    if (this.config.workspaceId) return Promise.resolve(this.config.workspaceId);
    this.workspace ??= this.provision().catch(() => { this.workspace = undefined; throw new Error("Demo workspace setup failed. The key needs agents:provision and client_tokens:create."); });
    return this.workspace;
  }
  private async provision(): Promise<string> {
    const server = new CaltraServerClient({ apiKey: this.config.apiKey, apiUrl: this.config.apiUrl, fetch: this.fetchImplementation });
    const workspace = await server.workspaces.get({ externalId: "sdk-demo", createIfMissing: { name: "SDK demo" } });
    await server.agents.get({ workspaceId: workspace.id, owner: { tenantUserExternalId: this.config.tenantUserExternalId }, createIfMissing: { name: "SDK demo assistant" } });
    return workspace.id;
  }

  async create(origin: string): Promise<TestAppClientAuthorizationResponse> {
    const response = await this.fetchImplementation(
      `${this.config.apiUrl}/server/v1/workspaces/${encodeURIComponent(await this.resolveWorkspace())}/client-authorizations`,
      {
        body: JSON.stringify({
          origin,
          tenant_user: { external_id: this.config.tenantUserExternalId },
        }),
        headers: {
          authorization: `Bearer ${this.config.apiKey}`,
          "content-type": "application/json",
        },
        method: "POST",
      },
    );
    if (!response.ok) {
      throw new Error(`Caltra authorization creation failed with HTTP ${response.status}.`);
    }
    return await response.json() as TestAppClientAuthorizationResponse;
  }
}
