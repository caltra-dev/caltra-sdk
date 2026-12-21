import { ModelControls, ModelControlsProvider } from "../demo/model-controls.js";
import { italian, type ThreadLocale } from "@caltra/react/ui/thread";
import type { CaltraClient, CaltraSession } from "@caltra/client";
import { CaltraChat, CaltraDictation, type CaltraChatLiveOptions, type CaltraReasoningDisplay } from "@caltra/react/ui";
import { createCaltraTheme, type CaltraColorMode, type CaltraThemeName } from "@caltra/react/themes";
import { type ReactNode, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { DemoSettingsDialog } from "./ui/demo_settings.js";
import { LiveControls } from "../demo/live-controls.js";

const brandTheme = createCaltraTheme({
  name: "brand", radius: "0.75rem",
  light: { background: "#fffaf5", muted: "#ffedd5", accent: "#9a3412", accentForeground: "#ffffff", border: "#fed7aa" },
  dark: { background: "#1c1410", muted: "#352319", accent: "#fdba74", accentForeground: "#431407", border: "#6b4530" },
});

/** Adds the demo controls through the SDK slot while preserving Thread defaults. */
const nativeComponents = { ComposerControls: () => <><ModelControls /><CaltraDictation.Control /></> };
const codexComponents = { ComposerControls: CaltraDictation.Control };

/** The demo consumes the packaged chat unchanged; customization is a live prop update. */
export function Chat({ client, session, localStub, codex, connectionSettings }: {
  client: CaltraClient; session: CaltraSession; localStub: boolean; codex: boolean; connectionSettings: ReactNode;
}) {
  const runtime = useMemo(() => client.createSessionRuntime({ sessionId: session.id, toolHistory: "count" }), [client, session.id]);
  useEffect(() => {
    // Older servers only receive a summary via the demo. Avoid duplicating native API reports.
    const unsubscribe = runtime.live?.onDisconnect(report => {
      if (runtime.live?.reportsDisconnect) return;
      console.warn("caltra.live.disconnect", report);
      if (import.meta.env.DEV) void fetch(`${import.meta.env.BASE_URL}api/live-diagnostics`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(report), keepalive: true, mode: "same-origin", referrerPolicy: "origin",
      }).catch(() => undefined);
    });
    void runtime.start().catch(() => undefined);
    return () => { unsubscribe?.(); void runtime.stop(); };
  }, [runtime]);
  const snapshot = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot, runtime.getSnapshot);
  const [reasoningDisplay, setReasoningDisplay] = useState<CaltraReasoningDisplay>("auto");
  const [theme, setTheme] = useState<CaltraThemeName | "brand">("assistant-ui");
  const [colorMode, setColorMode] = useState<CaltraColorMode>("system");
  const [language, setLanguage] = useState<ThreadLocale>("en");
  const [startWithVideo, setStartWithVideo] = useState(false);
  const [initialView, setInitialView] = useState<CaltraChatLiveOptions["initialView"]>();
  const live = useMemo(() => ({ startWithVideo, initialView }), [startWithVideo, initialView]);
  const streamThinking = () => {
    if (localStub) void runtime.send("/think Thinking demo complete").catch(() => undefined);
  };
  const renderChat = (initializing: boolean) => <>
    <DemoSettingsDialog>
      {connectionSettings}
      <label className="demo-appearance">Thinking display
        <select aria-label="Thinking display" value={reasoningDisplay} onChange={event => setReasoningDisplay(event.target.value as CaltraReasoningDisplay)}>
          <option value="hidden">Hidden</option><option value="auto">Auto</option><option value="collapsed">Collapsed</option><option value="expanded">Expanded</option>
        </select>
      </label>
      <label className="demo-appearance">Theme
        <select aria-label="Theme" value={theme} onChange={(event) => setTheme(event.target.value as CaltraThemeName | "brand")}>
          <option value="assistant-ui">Assistant UI</option><option value="ocean">Ocean</option><option value="brand">Custom brand</option>
        </select>
      </label>
      <label className="demo-appearance">Color mode
        <select aria-label="Color mode" value={colorMode} onChange={(event) => setColorMode(event.target.value as CaltraColorMode)}>
          <option value="system">System</option><option value="light">Light</option><option value="dark">Dark</option>
        </select>
      </label>
      <label className="demo-appearance">Language
        <select aria-label="Language" value={language} onChange={(event) => setLanguage(event.target.value as ThreadLocale)}>
          <option value="en">English</option><option value="it">Italiano</option>
        </select>
      </label>
      {!codex && <LiveControls live={runtime.live} startWithVideo={startWithVideo} onStartWithVideoChange={setStartWithVideo}
        initialView={initialView} onInitialViewChange={setInitialView}
        settingsUrl={localStub ? `${window.location.origin}/demo/stub/api/live-settings` : `${import.meta.env.BASE_URL}api/live-settings`} />}
      {localStub && <div className="demo-thinking-settings">
        <button className="demo-thinking-button" type="button"
          disabled={snapshot.isRunning || snapshot.connection !== "connected"}
          aria-describedby="thinking-demo-help"
          onClick={streamThinking}>Stream thinking</button>
        <p id="thinking-demo-help" className="demo-settings-hint">Streams a simulated reasoning summary.</p>
      </div>}
    </DemoSettingsDialog>
    <main className="chat-shell">
      <h1 className="demo-screen-reader-title">{session.agent.name}</h1>
      <CaltraDictation.Access.Provider value={{ client, sessionId: session.id, locale: language }}>
      <CaltraChat runtime={runtime} initializing={initializing} autoFocus={false} reasoningDisplay={reasoningDisplay} locale={language}
        components={codex ? codexComponents : nativeComponents} labels={language === "it" ? italian : undefined}
        theme={theme === "brand" ? brandTheme : theme} colorMode={colorMode} live={live} />
      </CaltraDictation.Access.Provider>
    </main>
  </>;
  // Codex reads its saved model settings from the runtime snapshot instead of the hosted model policy.
  return codex ? renderChat(false) :
    <ModelControlsProvider key={session.id} client={client} runtime={runtime} snapshot={snapshot}>{renderChat}</ModelControlsProvider>;
}
