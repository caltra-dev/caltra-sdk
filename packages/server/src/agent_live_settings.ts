import { z } from "zod";
import { CaltraServerError } from "./error.js";

const speechEagerness = z.enum(["low", "medium", "high"]);
export type CaltraLiveSpeechEagerness = z.infer<typeof speechEagerness>;
export interface CaltraAgentLiveSettingsTarget { workspaceId: string; agentId: string }
export interface CaltraAgentLiveSettings {
  enabled: boolean;
  platformModelId: string | null;
  voice: string | null;
  speechEagerness?: CaltraLiveSpeechEagerness;
}
export interface CaltraAgentLiveConfiguration extends CaltraAgentLiveSettings {
  models: Array<{ id: string; name: string }>;
  recordingEnabled?: boolean;
  configuredProviderModel?: string;
}

type TimingUpdate = { speechEagerness: CaltraLiveSpeechEagerness; enabled?: never; platformModelId?: never; voice?: never };
export interface CaltraAgentLiveSettingsUpdate extends CaltraAgentLiveSettingsTarget {
  settings: CaltraAgentLiveSettings | TimingUpdate;
}

/** Manages server-only voice configuration while leaving the reasoning model independent. */
export class CaltraAgentLiveSettingsClient {
  private static readonly response = z.object({
    enabled: z.boolean(),
    platform_model_id: z.uuid().nullable(),
    voice: z.string().nullable(),
    models: z.array(z.object({ id: z.uuid(), name: z.string() }).strict()),
    // Older servers omit newer Live fields. Reject unknown fields, including provider secrets.
    speech_eagerness: speechEagerness.optional(),
    recording_enabled: z.boolean().optional(),
    configured_provider_model: z.string().optional(),
  }).strict();

  constructor(private readonly apiKey: string, private readonly apiUrl: string, private readonly fetchImplementation: typeof fetch) {}

  async request(target: CaltraAgentLiveSettingsTarget, settings?: CaltraAgentLiveSettingsUpdate["settings"]): Promise<CaltraAgentLiveConfiguration> {
    const response = await this.fetchImplementation(`${this.apiUrl}/server/v1/workspaces/${encodeURIComponent(target.workspaceId)}/agents/${encodeURIComponent(target.agentId)}/live-settings`, {
      method: settings ? "PATCH" : "GET",
      headers: { authorization: `Bearer ${this.apiKey}`, ...(settings ? { "content-type": "application/json" } : {}) },
      ...(settings ? { body: JSON.stringify({
        enabled: settings.enabled, platform_model_id: settings.platformModelId,
        voice: settings.voice, speech_eagerness: settings.speechEagerness,
      }) } : {}),
    });
    if (!response.ok) throw await CaltraServerError.fromResponse(response);
    const result = CaltraAgentLiveSettingsClient.response.parse(await response.json());
    return {
      enabled: result.enabled, platformModelId: result.platform_model_id, voice: result.voice, models: result.models,
      ...(result.speech_eagerness !== undefined ? { speechEagerness: result.speech_eagerness } : {}),
      ...(result.recording_enabled !== undefined ? { recordingEnabled: result.recording_enabled } : {}),
      ...(result.configured_provider_model !== undefined ? { configuredProviderModel: result.configured_provider_model } : {}),
    };
  }
}
