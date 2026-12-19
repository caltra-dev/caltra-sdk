import {
  CaltraClient,
  type CaltraSession,
} from "@caltra/client";
import { LoaderCircle } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { BrowserDrawer } from "./components/browser_drawer.js";
import { Chat } from "./components/chat.js";
import { SessionList } from "./components/session_list.js";
import { useSuccessToast } from "./components/success_toast.js";
import { TestAppAuthorizationCodeProvider } from "./authorization_code_provider.js";
import { DemoChatsButton, DemoChatsDialog, DemoChatsRoot } from "./components/ui/demo_chats.js";
import { DemoSettingsBar, DemoSettingsDialog, DemoSettingsRoot } from "./components/ui/demo_settings.js";

import { TestAppPreviewFetch } from "./preview_fetch.js";

declare const __CALTRA_REAL_API_AVAILABLE__: boolean;
declare const __CALTRA_DEFAULT_CONNECTION__: "stub" | "real";
type Connection = "stub" | "real";

export function App() {
  const [connection, setConnection] = useState<Connection>(__CALTRA_DEFAULT_CONNECTION__);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const connectionSettings = <div className="demo-connection-settings">
    <label className="demo-appearance">Connection
      <select value={connection} aria-describedby="demo-connection-help" onChange={event => {
        const url = new URL(window.location.href);
        url.searchParams.delete("session");
        window.history.replaceState(null, "", url);
        setSettingsOpen(false);
        setConnection(event.target.value as Connection);
      }}>
        <option value="stub">Local stub</option>
        {__CALTRA_REAL_API_AVAILABLE__ && <option value="real">Real Caltra API</option>}
      </select>
    </label>
    <p id="demo-connection-help" className="demo-settings-hint">{__CALTRA_REAL_API_AVAILABLE__ ? "Switching connection clears the current draft and opens that connection’s sessions."
      : "Launch with CALTRA_API_KEY or --caltra-api-key to enable Real Caltra API."}</p>
  </div>;
  // Reset the dialog together with its portal and trigger when switching connections.
  // Otherwise the old close transition can leave a new popup covering the Live controls.
  return <DemoSettingsRoot key={connection} open={settingsOpen} onOpenChange={setSettingsOpen}>
    <div className="demo-app">
      <ConnectedApp connection={connection} connectionSettings={connectionSettings} />
    </div>
  </DemoSettingsRoot>;
}

function ConnectedApp({ connection, connectionSettings }: { connection: Connection; connectionSettings: ReactNode }) {
  const { success } = useSuccessToast();
  const sdkClient = useMemo(() => {
    const authorizationCodeProvider = new TestAppAuthorizationCodeProvider(undefined, connection === "stub" ? "/demo/stub" : "");
    return new CaltraClient({
      apiUrl: window.location.origin + (connection === "stub" ? "/demo/stub" : ""),
      fetch: TestAppPreviewFetch.fetch,
      authorizationCodeProvider: async () => await authorizationCodeProvider.create(),
    });
  }, [connection]);
  const mounted = useRef(false);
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
        const [hostedAgent, sessionPage] = await Promise.all([
          sdkClient.agents.get(),
          sdkClient.listSessions({ limit: 100 }),
        ]);
        if (!active) return;
        setClient(sdkClient);
        setAgent(hostedAgent);
        setSessions(sessionPage.data);
        const requested = new URLSearchParams(window.location.search).get("session");
        // Resolve deep links only within the sessions authorized for this client.
        setSelected(sessionPage.data.find((session) => session.id === requested) ?? sessionPage.data[0]);
      })
      .catch((reason: unknown) => { if (active) setConnectionError(
        reason instanceof Error ? reason : new Error("SDK initialization failed."),
      ); });
    return () => { active = false; mounted.current = false; };
  }, [sdkClient]);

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

  const localStub = connection === "stub";

  return (
    <>
      <DemoSettingsBar>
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
        {/* Browser endpoints are available on the real API. */}
        {!localStub && client && <BrowserDrawer client={client} />}
      </DemoSettingsBar>

      <div className="app-frame">
        {client && selected
          ? <Chat client={client} key={selected.id} session={selected} localStub={localStub} connectionSettings={connectionSettings} />
          : <>
              <DemoSettingsDialog>{connectionSettings}</DemoSettingsDialog>
              {connectionError
                ? <main className="boot-state failure">
                    <h1>Signal room unavailable.</h1>
                    <p>{connectionError.message}</p>
                    <p>Check the demo server’s API key and workspace configuration.</p>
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
