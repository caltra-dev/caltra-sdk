import {
  CaltraClient,
  type CaltraSession,
} from "@caltra/client";
import { LoaderCircle } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ComputerDrawer } from "./components/computer_drawer.js";
import { BrowserDrawer } from "./components/browser_drawer.js";
import { useAppearance } from "./components/appearance.js";
import { Chat } from "./components/chat.js";
import { SessionList } from "./components/session_list.js";
import { useSuccessToast } from "./components/success_toast.js";
import { TestAppAuthorizationCodeProvider } from "./authorization_code_provider.js";
import { DemoChatsButton, DemoChatsDialog, DemoChatsRoot } from "./components/ui/demo_chats.js";
import { DemoSettingsBar, DemoSettingsDialog, DemoSettingsRoot } from "./components/ui/demo_settings.js";
import { DemoAgent, type DemoRuntime } from "./demo/agent.js";
import { TestAppPreviewFetch } from "./preview_fetch.js";

type Connection = "stub" | "real";

export function App({ realApiAvailable, defaultConnection }: { realApiAvailable: boolean; defaultConnection: Connection }) {
  const [connection, setConnection] = useState<Connection>(defaultConnection);
  const [runtime, setRuntime] = useState<DemoRuntime>(() => realApiAvailable
    && new URLSearchParams(window.location.search).get("runtime") === "codex" ? "codex" : "hosted");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const restoreSettingsFocus = useRef(false);
  const settingsTriggerRef = useCallback((element: HTMLButtonElement | null) => {
    if (element && restoreSettingsFocus.current) {
      restoreSettingsFocus.current = false;
      element.focus();
    }
  }, []);
  const changeScope = (nextConnection: Connection, nextRuntime: DemoRuntime) => {
    const url = new URL(window.location.href);
    url.searchParams.delete("session");
    if (nextConnection === "real" && nextRuntime === "codex") url.searchParams.set("runtime", "codex");
    else url.searchParams.delete("runtime");
    window.history.replaceState(null, "", url);
    // Changing scope remounts the chat and Settings portal. Focus the new trigger after closing.
    restoreSettingsFocus.current = true;
    setSettingsOpen(false);
    setConnection(nextConnection);
    setRuntime(nextRuntime);
  };
  const connectionSettings = <>
    <div className="demo-connection-settings">
      <label className="demo-appearance">Connection
        <select value={connection} aria-describedby="demo-connection-help" onChange={event => {
          changeScope(event.target.value as Connection, runtime);
        }}>
          <option value="stub">Local stub</option>
          {realApiAvailable && <option value="real">Real Caltra API</option>}
        </select>
      </label>
      <p id="demo-connection-help" className="demo-settings-hint">{realApiAvailable ? "Switching connection clears the current draft and opens that connection’s sessions."
        : "Launch with CALTRA_API_KEY or --caltra-api-key to enable Real Caltra API."}</p>
    </div>
    {connection === "real" && <label className="demo-appearance demo-runtime-setting">Runtime
      <select value={runtime} onChange={event => changeScope("real", event.target.value as DemoRuntime)}>
        <option value="hosted">Hosted by Caltra</option>
        <option value="codex">Codex</option>
      </select>
    </label>}
  </>;
  const activeRuntime = connection === "real" ? runtime : "hosted";
  return <DemoSettingsRoot key={`${connection}:${activeRuntime}`} open={settingsOpen} onOpenChange={setSettingsOpen}>
    <div className="demo-app">
      <ConnectedApp connection={connection} runtime={activeRuntime} connectionSettings={connectionSettings}
        settingsTriggerRef={settingsTriggerRef} />
    </div>
  </DemoSettingsRoot>;
}

function ConnectedApp({ connection, runtime, connectionSettings, settingsTriggerRef }: {
  connection: Connection;
  runtime: DemoRuntime;
  connectionSettings: ReactNode;
  settingsTriggerRef: (element: HTMLButtonElement | null) => void;
}) {
  const { success } = useSuccessToast();
  const localStub = connection === "stub";
  const sdkClient = useMemo(() => {
    const authorizationCodeProvider = new TestAppAuthorizationCodeProvider(undefined, connection === "stub" ? "/demo/stub" : "");
    return new CaltraClient({
      apiUrl: window.location.origin + (connection === "stub" ? "/demo/stub" : ""),
      fetch: TestAppPreviewFetch.fetch,
      authorizationCodeProvider: async () => await authorizationCodeProvider.create(),
    });
  }, [connection]);
  const mounted = useRef(false);
  const appearance = useAppearance();
  const [client, setClient] = useState<CaltraClient>();
  const [agent, setAgent] = useState<{ id: string; name: string }>();
  const [sessions, setSessions] = useState<CaltraSession[]>([]);
  const [selected, setSelected] = useState<CaltraSession>();
  const [chatsOpen, setChatsOpen] = useState(false);
  const selectCreatedChat = useRef(false);
  const [creating, setCreating] = useState(false);
  const [creationFailed, setCreationFailed] = useState(false);
  const [connectionError, setConnectionError] = useState<Error>();

  useEffect(() => {
    let active = true;
    mounted.current = true;
    void Promise.resolve()
      .then(async () => {
        if (!active) return;
        const currentAgent = await DemoAgent.resolve(sdkClient, runtime);
        if (!active) return;
        const runtimeSessions = await DemoAgent.sessions(sdkClient, localStub ? undefined : currentAgent.id);
        if (!active) return;
        setClient(sdkClient);
        setAgent(currentAgent);
        setSessions(runtimeSessions);
        const requested = new URLSearchParams(window.location.search).get("session");
        // Deep links must belong to the active runtime as well as the authenticated client.
        setSelected(runtimeSessions.find((session) => session.id === requested) ?? runtimeSessions[0]);
      })
      .catch((reason: unknown) => { if (active) setConnectionError(
        reason instanceof Error ? reason : new Error("SDK initialization failed."),
      ); });
    return () => { active = false; mounted.current = false; };
  }, [sdkClient, localStub, runtime]);

  const changeChatsOpen = (open: boolean) => {
    // A late creation can add to history after dismissal without changing the visible chat.
    if (!open) selectCreatedChat.current = false;
    setChatsOpen(open);
  };

  const selectSession = (session: CaltraSession) => {
    setSelected(session);
    const url = new URL(window.location.href);
    url.searchParams.set("session", session.id);
    window.history.replaceState(null, "", url);
    changeChatsOpen(false);
  };

  const createSession = async () => {
    if (!client || !agent || creating) return;
    selectCreatedChat.current = true;
    setCreating(true);
    setCreationFailed(false);
    try {
      const session = await client.agents.sessions(agent.id).create();
      if (!mounted.current) return;
      if (!localStub && session.agent.id !== agent.id) throw new Error("The chat belongs to a different runtime.");
      setSessions((current) => [session, ...current.filter((item) => item.id !== session.id)]);
      if (selectCreatedChat.current) selectSession(session);
      success({
        message: `Session opened for ${session.agent.name}.`,
        operationId: `create-session:${session.id}`,
      });
    } catch {
      if (mounted.current) setCreationFailed(true);
    } finally {
      if (mounted.current) setCreating(false);
    }
  };

  return (
    <>
      <DemoSettingsBar settingsTriggerRef={settingsTriggerRef}>
        <DemoChatsRoot open={chatsOpen} onOpenChange={changeChatsOpen}>
          <DemoChatsButton />
          <DemoChatsDialog localStub={localStub}>
            <SessionList
              ready={Boolean(client && agent)}
              loading={!client && !connectionError}
              creating={creating}
              creationFailed={creationFailed}
              onCreate={createSession}
              onSelect={selectSession}
              selectedSessionId={selected?.id}
              sessions={sessions}
            />
          </DemoChatsDialog>
        </DemoChatsRoot>
        {!localStub && runtime === "hosted" && client && <>
          <BrowserDrawer client={client} />
          <ComputerDrawer theme={appearance.resolvedTheme} colorMode={appearance.colorMode} client={client} sessionId={selected?.id} />
        </>}
      </DemoSettingsBar>

      <div className="app-frame">
        {client && selected
          ? <Chat appearance={appearance} client={client} key={selected.id} session={selected} localStub={localStub} codex={runtime === "codex"}
              connectionSettings={connectionSettings} />
          : <>
              <DemoSettingsDialog>{connectionSettings}</DemoSettingsDialog>
              {connectionError
                ? <main className="boot-state failure">
                    <h1>Signal room unavailable.</h1>
                    <p>{connectionError.message}</p>
                    <p>{runtime === "codex" ? "Select Hosted by Caltra to return to your hosted chats." : "Check the demo server’s API key and workspace configuration."}</p>
                  </main>
                : client
                  ? <main className="no-session">
                      <h1>No chat selected</h1>
                      <p>Open Chats to start a new conversation.</p>
                    </main>
                  : <main className="boot-state">
                      <LoaderCircle className="spinner" aria-hidden="true" />
                      <span role="status">Authenticating client</span>
                    </main>}
            </>}
      </div>
    </>
  );
}
