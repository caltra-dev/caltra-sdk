import {expect,it,vi} from 'vitest';
import {CaltraServerClient} from '../src/client.js';
const id='10000000-0000-4000-8000-000000000001';
const wire={enabled:true,platform_model_id:id,voice:'marin',models:[{id,name:'Live'}]};
const target={workspaceId:'workspace/id',agentId:'agent/id'};
it('encodes scope and reads public Live settings without changing the runtime',async()=>{
 const fetch=vi.fn(async()=>Response.json(wire));const client=new CaltraServerClient({apiKey:'test',apiUrl:'https://caltra.example',fetch});
 expect(await client.agents.getLiveSettings(target)).toEqual({enabled:true,platformModelId:id,voice:'marin',models:wire.models,
   liveModel:null,videoEnabled:false,availableLiveModels:[]});
 expect(fetch).toHaveBeenCalledWith('https://caltra.example/server/v1/workspaces/workspace%2Fid/agents/agent%2Fid/live-settings',{method:'GET',headers:{authorization:'Bearer test'}});
});
it.each([true,false])('writes only explicit Live fields, enabled=%s',async enabled=>{
 const fetch=vi.fn(async()=>Response.json({...wire,enabled}));const client=new CaltraServerClient({apiKey:'test',fetch});
 await client.agents.updateLiveSettings({...target,settings:{enabled,platformModelId:id,voice:'marin'}});
 const init=fetch.mock.calls[0] as unknown as [unknown,RequestInit];
 expect(init[1].method).toBe('PATCH');expect(JSON.parse(String(init[1].body))).toEqual({enabled,platform_model_id:id,voice:'marin'});
});
it.each([400,401,403,404])('propagates authorization and eligibility errors (%s)',async status=>{
 const client=new CaltraServerClient({apiKey:'test',fetch:async()=>Response.json({code:'invalid_live_settings',detail:'Unavailable',request_id:'test',retryable:false,status,title:'Unavailable',type:'about:blank'},{status})});
 await expect(client.agents.updateLiveSettings({...target,settings:{enabled:true,platformModelId:id,voice:'marin'}})).rejects.toMatchObject({status});
});
it('rejects credential-bearing or malformed configuration responses',async()=>{
 const client=new CaltraServerClient({apiKey:'test',fetch:async()=>Response.json({...wire,secret:'must-not-be-accepted'})});
 await expect(client.agents.getLiveSettings(target)).rejects.toThrow();
});

it.each(["low", "medium", "high"] as const)("changes only speech eagerness to %s on a configured project", async speechEagerness => {
  const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json({
    ...wire, platform_model_id: null, models: [], speech_eagerness: speechEagerness,
    configured_provider_model: "gpt-live-1.2", recording_enabled: false,
  }));
  const client = new CaltraServerClient({ apiKey: "test", fetch });
  const result = await client.agents.updateLiveSettings({ ...target, settings: { speechEagerness } });
  expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body))).toEqual({ speech_eagerness: speechEagerness });
  expect(result).toEqual({ enabled: true, voice: "marin", platformModelId: null, models: [], speechEagerness,
    recordingEnabled: false, configuredProviderModel: "gpt-live-1.2", liveModel: null, videoEnabled: false, availableLiveModels: [] });
  expect(await client.agents.getLiveSettings(target)).toEqual(result);
});

it("rejects unknown reply timing from the server", async () => {
  const client = new CaltraServerClient({ apiKey: "test", fetch: async () => Response.json({ ...wire, speech_eagerness: "fast" }) });
  await expect(client.agents.getLiveSettings(target)).rejects.toThrow();
});

it.each(["gpt-live-1.2", "gemini-live-1", "gemini-live-duplex-1"] as const)("selects %s with camera sharing", async liveModel => {
  const voice = liveModel === "gpt-live-1.2" ? "marin" : "Kore";
  const models = [{model: liveModel, name: "Live", available: true}];
  const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json({
    ...wire, voice, live_model: liveModel, video_enabled: true, available_live_models: models,
  }));
  const client = new CaltraServerClient({ apiKey: "test", fetch });
  const result = await client.agents.updateLiveSettings({
    ...target, settings: { enabled: true, platformModelId: id, voice, liveModel, videoEnabled: true },
  });
  expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body))).toEqual({
    enabled: true, platform_model_id: id, voice, live_model: liveModel, video_enabled: true,
  });
  expect(result).toMatchObject({ liveModel, videoEnabled: true, availableLiveModels: models });
});

it("patches video alone or alongside reply timing", async () => {
  const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json(wire));
  const client = new CaltraServerClient({ apiKey: "test", fetch });
  await client.agents.updateLiveSettings({ ...target, settings: { videoEnabled: true } });
  await client.agents.updateLiveSettings({ ...target, settings: { videoEnabled: false, speechEagerness: "high" } });
  expect(fetch.mock.calls.map(([,init]) => JSON.parse(String(init?.body)))).toEqual([
    { video_enabled: true }, { video_enabled: false, speech_eagerness: "high" },
  ]);
});
