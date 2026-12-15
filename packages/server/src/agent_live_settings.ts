import { z } from "zod";
import { CaltraServerError } from "./error.js";

/** Live models a runtime can use. GPT Live is voice only; Gemini Live can also accept the caller's camera. */
export type CaltraLiveModel = "gpt-live-1.1" | "gemini-4-live";
export interface CaltraAgentLiveSettingsTarget { workspaceId:string;agentId:string }
export interface CaltraAgentLiveSettings {
  enabled:boolean;platformModelId:string|null;voice:string|null;
  /** Omit to keep the runtime's current Live model. */
  liveModel?:CaltraLiveModel;
  /** Omit to keep the current setting. Only Gemini Live calls use the camera. */
  videoEnabled?:boolean;
}
export interface CaltraAgentLiveConfiguration {
  enabled:boolean;platformModelId:string|null;voice:string|null;
  models:Array<{id:string;name:string}>;
  /** Null when the API predates Live model selection. */
  liveModel:string|null;
  videoEnabled:boolean;
  /** Live models this environment offers; `available` is false when the provider is not configured. */
  availableLiveModels:Array<{model:string;name:string;available:boolean}>;
}
export interface CaltraAgentLiveSettingsUpdate extends CaltraAgentLiveSettingsTarget { settings:CaltraAgentLiveSettings }

/** Manages server-only voice configuration while leaving the reasoning model independent. */
export class CaltraAgentLiveSettingsClient {
  constructor(private readonly apiKey:string,private readonly apiUrl:string,private readonly fetchImplementation:typeof fetch) {}
  async request(target:CaltraAgentLiveSettingsTarget,settings?:CaltraAgentLiveSettings):Promise<CaltraAgentLiveConfiguration> {
    const response=await this.fetchImplementation(`${this.apiUrl}/server/v1/workspaces/${encodeURIComponent(target.workspaceId)}/agents/${encodeURIComponent(target.agentId)}/live-settings`,{
      method:settings?"PATCH":"GET",headers:{authorization:`Bearer ${this.apiKey}`,...(settings?{"content-type":"application/json"}:{})},
      ...(settings?{body:JSON.stringify({enabled:settings.enabled,platform_model_id:settings.platformModelId,voice:settings.voice,
        // Older APIs validate the body strictly, so the new fields are sent only when set.
        ...(settings.liveModel!==undefined?{live_model:settings.liveModel}:{}),...(settings.videoEnabled!==undefined?{video_enabled:settings.videoEnabled}:{})})}:{}),
    });
    if(!response.ok)throw await CaltraServerError.fromResponse(response);
    // Strict so an unexpected (possibly credential-bearing) field is rejected; Live model fields are optional for older APIs.
    const result=z.object({enabled:z.boolean(),platform_model_id:z.uuid().nullable(),voice:z.string().nullable(),models:z.array(z.object({id:z.uuid(),name:z.string()}).strict()),
      // The API has always also reported these two; they are accepted but not exposed.
      recording_enabled:z.boolean().optional(),configured_provider_model:z.string().optional(),
      live_model:z.string().nullable().optional(),video_enabled:z.boolean().optional(),
      available_live_models:z.array(z.object({model:z.string(),name:z.string(),available:z.boolean()}).strict()).optional()}).strict().parse(await response.json());
    return {enabled:result.enabled,platformModelId:result.platform_model_id,voice:result.voice,models:result.models,
      liveModel:result.live_model??null,videoEnabled:result.video_enabled??false,availableLiveModels:result.available_live_models??[]};
  }
}
