import type { CaltraLive } from "@caltra/client";
import type { CaltraChatLiveOptions } from "@caltra/react/ui";
import type { CaltraLiveModel, CaltraLiveSpeechEagerness } from "@caltra/server";
import { useEffect, useState, useSyncExternalStore } from "react";

interface LiveSettings {
  enabled: boolean;
  liveModel: string | null;
  videoEnabled: boolean;
  speechEagerness?: CaltraLiveSpeechEagerness;
  availableLiveModels: { model: string; name: string; available: boolean }[];
  stub: boolean;
}
const fallbackModels = [{ model: "gpt-live-1.2", name: "GPT Live 1.2", available: true }, { model: "gemini-live-1", name: "Gemini Live 1", available: true }, { model: "gemini-live-duplex-1", name: "Gemini Live Duplex 1", available: true }];
const noSnapshot = () => undefined;
const noSubscription = () => () => undefined;
const readSettings = async (response: Response): Promise<LiveSettings> => {
  const body = await response.json() as LiveSettings & { error?: string };
  if (!response.ok) throw new Error(body.error ?? `Live settings failed with HTTP ${response.status}.`);
  return body;
};

/**
 * Demo settings for Live: shows the model the runtime reports, switches the hosted assistant
 * between GPT Live and Gemini Live (or the stub's simulated equivalents) through the demo
 * server. The layout and camera startup preferences are local CaltraChat props.
 */
export function LiveControls({ live, settingsUrl, options, onOptionsChange }: {
  live?: CaltraLive; settingsUrl: string; options: CaltraChatLiveOptions;
  onOptionsChange(value: CaltraChatLiveOptions): void;
}) {
  const snapshot = useSyncExternalStore(live?.subscribe ?? noSubscription, live?.getSnapshot ?? noSnapshot, live?.getSnapshot ?? noSnapshot);
  const [settings, setSettings] = useState<LiveSettings>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => {
    let active = true;
    void fetch(settingsUrl).then(readSettings).then(result => { if (active) setSettings(result); })
      .catch((reason: unknown) => { if (active) setError(reason instanceof Error ? reason.message : "Live settings are unavailable."); });
    return () => { active = false; };
  }, [settingsUrl]);
  const update = async (change: { liveModel?: CaltraLiveModel; videoEnabled?: boolean; speechEagerness?: CaltraLiveSpeechEagerness }) => {
    setSaving(true);setError(undefined);
    try {
      setSettings(await readSettings(await fetch(settingsUrl, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(change) })));
      // The SDK reads the runtime's transport and video on refresh; the next call uses them.
      await live?.refresh();
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Live settings could not be saved."); }
    finally { setSaving(false); }
  };
  const models = settings?.availableLiveModels.length ? settings.availableLiveModels : fallbackModels;
  const busy = saving || !settings || (snapshot !== undefined && snapshot.status !== "idle");
  return <div className="demo-live-settings">
    <label className="demo-appearance">Live model
      <select aria-label="Live model" value={settings?.liveModel ?? ""} disabled={busy} aria-describedby="demo-live-help"
        onChange={event => { void update({ liveModel: event.target.value as CaltraLiveModel }); }}>
        {!settings?.liveModel && <option value="">Not set</option>}
        {models.map(model => <option key={model.model} value={model.model} disabled={!model.available}>{model.name}{model.available ? "" : " (not configured)"}</option>)}
      </select>
    </label>
    <label className="demo-toggle"><input type="checkbox" checked={settings?.videoEnabled ?? false} disabled={busy}
      onChange={event => { void update({ videoEnabled: event.target.checked }); }} /> Allow camera</label>
    {settings?.liveModel === "gpt-live-1.2" && <label className="demo-appearance">Speech eagerness
      <select value={settings.speechEagerness ?? "medium"} disabled={busy}
        onChange={event => { void update({ speechEagerness: event.target.value as CaltraLiveSpeechEagerness }); }}>
        <option value="low">Low</option>
        <option value="medium">Medium</option>
        <option value="high">High</option>
      </select>
    </label>}
    <div className="demo-controls">
      <label className="demo-appearance">Initial Live view
        <select value={options.initialView ?? "expanded"} onChange={event =>
          onOptionsChange({ ...options, initialView: event.target.value as CaltraChatLiveOptions["initialView"] })}>
          <option value="embedded">Embedded</option>
          <option value="expanded">Expanded</option>
          <option value="fullscreen">Full screen</option>
        </select>
      </label>
      <label className="demo-appearance">Expand to
        <select value={options.expandTo ?? ""} onChange={event =>
          onOptionsChange({ ...options, expandTo: (event.target.value || undefined) as CaltraChatLiveOptions["expandTo"] })}>
          <option value="">Last used</option>
          <option value="expanded">Expanded</option>
          <option value="fullscreen">Full screen</option>
        </select>
      </label>
    </div>
    <p className="demo-settings-hint">Expanded fills the chat. Full screen covers the whole page.</p>
    <label className="demo-toggle"><input type="checkbox" checked={options.startWithVideo ?? false}
      onChange={event => onOptionsChange({ ...options, startWithVideo: event.target.checked })} /> Start with video</label>
    {settings?.liveModel && !settings.stub && <label className="demo-toggle">
      <input type="checkbox" checked={options.decisionPhotos ?? false} disabled={busy}
        onChange={event => onOptionsChange({ ...options, decisionPhotos: event.target.checked })} />
      Capture requested photos
    </label>}
    {settings?.liveModel === "gpt-live-1.2" && <label className="demo-toggle">
      <input type="checkbox" checked={options.photoOnFirstSilentDelegation ?? false} disabled={busy || !settings.videoEnabled}
        onChange={event => onOptionsChange({ ...options, photoOnFirstSilentDelegation: event.target.checked })} />
      Allow one silent photo on visual cue
    </label>}
    <p id="demo-live-help" className="demo-settings-hint" role="status">
      Runtime reports: <strong>{snapshot?.model ?? "no Live model"}</strong>{snapshot?.transport ? ` over ${snapshot.transport === "relay" ? "the Caltra relay" : "WebRTC"}` : ""}
      {snapshot && snapshot.video !== "unavailable" ? ", camera available" : ", voice only"}.
      {settings?.stub && " Local stub: Live is simulated. Gemini Live answers each few seconds of speech with a tone and counts camera frames; GPT Live (WebRTC) is not simulated."}
      {snapshot && snapshot.status !== "idle" && " End the call to change the model."}
    </p>
    {error && <p className="demo-settings-hint" role="alert">{error}</p>}
  </div>;
}
