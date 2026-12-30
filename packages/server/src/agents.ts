import type { CaltraCapabilitySettingsChange } from "./capability_settings.js";
import { CaltraAgentLiveSettingsClient, type CaltraAgentLiveSettingsTarget, type CaltraAgentLiveSettingsUpdate } from "./agent_live_settings.js";
import { z } from "zod";
import { CaltraServerError } from "./error.js";
import { CaltraAgentModelPolicyClient, type CaltraAgentModelPolicy, type CaltraAgentModelPolicyTarget, type CaltraAgentModelPolicyUpdate } from "./agent_model_policy.js";

/** Hosted agent capabilities a server can synchronize. `browser` gives the agent browser tools. */
export type CaltraAgentCapability = "attachments" | "browser" | "sandbox" | "session_questions" | "web_search" | "background_execution" | "display_artifacts" | "interactive_approval" | "receive_external_events";

export interface CaltraAgentLookup {
  workspaceId: string;
  owner: { tenantUserExternalId: string; agentIdentityExternalId?: never }
    | { agentIdentityExternalId: string; tenantUserExternalId?: never };
  syncName?: string;
  instructions?: string;
  /** Synchronizes capabilities when provided; omit to preserve UI settings, or pass [] to disable all. */
  capabilities?: CaltraAgentCapability[];
  /** Patch only Browser tools. Mutually exclusive with a full capabilities replacement. */
  browserEnabled?: boolean;
  /** Patch saved loading/enablement; omission preserves settings and null is not accepted. */
  capabilityLoading?: CaltraCapabilitySettingsChange[];
  externalId?: string;
}
export interface CaltraAgentCreateIfMissing extends CaltraAgentLookup {
  createIfMissing: { name: string };
}
export interface CaltraServerAgent { id: string; name: string }

/** Resolves hosted agents owned by a tenant user or a workspace agent identity. */
export class CaltraAgentsClient {
  constructor(private readonly apiKey: string, private readonly apiUrl: string, private readonly fetchImplementation: typeof fetch) {}
  /** Requires agents:provision; returns eligible public models without provider credentials. */
  async getLiveSettings(input:CaltraAgentLiveSettingsTarget) {
    return new CaltraAgentLiveSettingsClient(this.apiKey,this.apiUrl,this.fetchImplementation).request(input);
  }
  /** Replaces only Live fields; disable with enabled:false while retaining model and voice. */
  async updateLiveSettings(input:CaltraAgentLiveSettingsUpdate) {
    return new CaltraAgentLiveSettingsClient(this.apiKey,this.apiUrl,this.fetchImplementation).request(input,input.settings);
  }
  /** Requires an environment server key with agents:provision authority over the target workspace. */
  async getModelPolicy(input: CaltraAgentModelPolicyTarget): Promise<CaltraAgentModelPolicy> {
    return new CaltraAgentModelPolicyClient(this.apiKey, this.apiUrl, this.fetchImplementation).request(input);
  }
  /** Atomically updates agent policy; existing session defaults and recorded turns are preserved. */
  async updateModelPolicy(input: CaltraAgentModelPolicyUpdate): Promise<CaltraAgentModelPolicy> {
    return new CaltraAgentModelPolicyClient(this.apiKey, this.apiUrl, this.fetchImplementation).request(input, input);
  }
  async get(input: CaltraAgentCreateIfMissing): Promise<CaltraServerAgent>;
  async get(input: CaltraAgentLookup): Promise<CaltraServerAgent | null>;
  async get(input: CaltraAgentLookup | CaltraAgentCreateIfMissing): Promise<CaltraServerAgent | null> {
    if (input.capabilities !== undefined && input.browserEnabled !== undefined) {
      throw new TypeError("Specify either capabilities or browserEnabled.");
    }
    const createIfMissing = "createIfMissing" in input ? input.createIfMissing : undefined;
    if (input.owner.agentIdentityExternalId !== undefined && input.owner.tenantUserExternalId !== undefined) {
      throw new TypeError("Choose either a tenant user or an agent identity as the agent owner.");
    }
    const response = await this.fetchImplementation(`${this.apiUrl}/server/v1/workspaces/${encodeURIComponent(input.workspaceId)}/agents/get`, {
      method: "POST", headers: { authorization: `Bearer ${this.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        capability_loading: input.capabilityLoading,
        capabilities: input.capabilities,
        browser_enabled: input.browserEnabled,
        external_id: input.externalId,
        instructions: input.instructions,
        owner: input.owner.agentIdentityExternalId !== undefined
          ? { agent_identity_external_id: input.owner.agentIdentityExternalId }
          : { tenant_user_external_id: input.owner.tenantUserExternalId },
        create_if_missing: createIfMissing ? { name: createIfMissing.name } : undefined,
        ...(input.syncName ? { sync_name: input.syncName } : {}),
      }),
    });
    if (!response.ok) {
      const error = await CaltraServerError.fromResponse(response);
      if (!createIfMissing && error.status === 404 && error.code === "resource_not_found") return null;
      throw error;
    }
    return z.object({ id: z.string().uuid(), name: z.string().min(1).max(160) }).strict().parse(await response.json());
  }
}
