import type { CaltraBrowserProfile, CaltraClient } from "@caltra/client";
import { BrowserLiveView } from "@caltra/react/ui";
import { Globe, Plus, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useSuccessToast } from "./success_toast.js";

interface BrowserPanelProps {
  client: CaltraClient;
  /** Same-origin demo endpoint that reports and changes the assistant's Browser tools. */
  capabilitiesPath?: string;
  fetch?: typeof fetch;
}

/** Module-level so the default stays the same function across renders (effects depend on it). */
const defaultFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);

type ToolsState = { kind: "loading" } | { kind: "ready"; browser: boolean | null } | { kind: "saving"; browser: boolean | null };

/**
 * The demo user's browser profiles, a live view of the selected one, and the switch that gives the
 * assistant browser tools. Profiles belong to the signed-in tenant user; the assistant browses as
 * that user, so a profile the user owns or operates is one the assistant can open.
 */
export function BrowserPanel({ client, capabilitiesPath = "/api/agent-capabilities", fetch: fetchImplementation = defaultFetch }: BrowserPanelProps) {
  const [profiles, setProfiles] = useState<CaltraBrowserProfile[] | null>(null);
  const [selectedId, setSelectedId] = useState<string>();
  const [name, setName] = useState("");
  const [creating, setCreating] = useState(false);
  const [tools, setTools] = useState<ToolsState>({ kind: "loading" });
  const [error, setError] = useState<string>();
  const { success } = useSuccessToast();
  const mounted = useRef(true);
  const toggleSequence = useRef(0);
  // Set on every mount: StrictMode mounts, unmounts and remounts in development.
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const loadProfiles = useCallback(async () => {
    try {
      const list = await client.browserProfiles.list();
      if (!mounted.current) return;
      setProfiles(list);
      setSelectedId((current) => list.some((profile) => profile.id === current) ? current : list[0]?.id);
    } catch (reason) {
      if (mounted.current) setError(reason instanceof Error ? reason.message : "Browser profiles could not be loaded.");
    }
  }, [client]);

  // Profiles are re-read every 10 seconds so a browser the assistant starts shows up on its own.
  useEffect(() => {
    const timer = setInterval(() => { void loadProfiles(); }, 10_000);
    return () => clearInterval(timer);
  }, [loadProfiles]);

  useEffect(() => {
    void loadProfiles();
    void fetchImplementation(capabilitiesPath)
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const body = await response.json() as { browser: boolean | null };
        if (mounted.current) setTools({ kind: "ready", browser: body.browser });
      })
      .catch(() => { if (mounted.current) setTools({ kind: "ready", browser: null }); });
  }, [loadProfiles, capabilitiesPath, fetchImplementation]);

  const setBrowserTools = async (browser: boolean) => {
    const previous = tools.kind === "loading" ? null : tools.browser;
    setTools({ kind: "saving", browser: previous });
    setError(undefined);
    try {
      const response = await fetchImplementation(capabilitiesPath, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ browser }),
      });
      const body = await response.json() as { browser?: boolean | null; error?: string };
      if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
      if (!mounted.current) return;
      setTools({ kind: "ready", browser: body.browser ?? browser });
      toggleSequence.current += 1;
      success({ message: browser ? "Assistant browser tools on." : "Assistant browser tools off.", operationId: `browser-tools:${toggleSequence.current}` });
    } catch (reason) {
      if (!mounted.current) return;
      setTools({ kind: "ready", browser: previous });
      setError(reason instanceof Error ? reason.message : "Browser tools could not be changed.");
    }
  };

  const createProfile = async () => {
    const trimmed = name.trim();
    if (!trimmed) return;
    setCreating(true);
    setError(undefined);
    try {
      const profile = await client.browserProfiles.create({ name: trimmed });
      if (!mounted.current) return;
      setName("");
      setSelectedId(profile.id);
      success({ message: `Browser profile ${profile.name} created.`, operationId: `create-browser-profile:${profile.id}` });
      await loadProfiles();
    } catch (reason) {
      if (mounted.current) setError(reason instanceof Error ? reason.message : "The profile could not be created.");
    } finally {
      if (mounted.current) setCreating(false);
    }
  };

  const browserOn = tools.kind !== "loading" && tools.browser === true;
  const selected = profiles?.find((profile) => profile.id === selectedId);

  return (
    <aside className="browser-rail" aria-label="Browser">
      <div className="rail-label"><span><Globe size={11} /> Browser</span>
        <button className="icon-button" type="button" aria-label="Refresh profiles" onClick={() => void loadProfiles()}><RefreshCw size={12} /></button>
      </div>

      <label className="tools-switch">
        <input
          type="checkbox"
          checked={browserOn}
          disabled={tools.kind !== "ready"}
          onChange={(event) => void setBrowserTools(event.target.checked)}
        />
        <span>
          <strong>Assistant can use browser tools</strong>
          <small>{tools.kind === "loading" ? "Checking…" : tools.kind === "saving" ? "Saving…"
            : tools.browser === null ? "Not set in this demo run. Applies from the next message."
              : "Applies from the next message."}</small>
        </span>
      </label>

      <form className="new-session" onSubmit={(event) => { event.preventDefault(); void createProfile(); }}>
        <label htmlFor="browser-profile-name">New browser profile</label>
        <div className="agent-picker">
          <input id="browser-profile-name" maxLength={120} placeholder="e.g. Supplier portal" value={name} onChange={(event) => setName(event.target.value)} />
          <button disabled={creating || !name.trim()} type="submit" aria-label="Create browser profile"><Plus size={18} /></button>
        </div>
      </form>

      <div className="profile-list" role="list" aria-label="Browser profiles">
        {profiles === null ? <p className="rail-note">Loading profiles…</p>
          : profiles.length === 0 ? <p className="rail-note">No browser profiles yet. Create one, then ask the assistant to open it.</p>
            : profiles.map((profile) => (
              <button
                key={profile.id}
                role="listitem"
                type="button"
                className={`session-item${profile.id === selectedId ? " active" : ""}`}
                aria-current={profile.id === selectedId}
                onClick={() => setSelectedId(profile.id)}
              >
                <span className="session-agent">{profile.name}</span>
                <span className="session-meta">{profile.role ?? "owner"} · {profile.activeSession
                  ? `running, ${profile.activeSession.controlledBy === "user" ? "you control it" : "assistant controls it"}` : "idle"}</span>
              </button>
            ))}
      </div>

      {error && <p className="rail-error" role="alert">{error}</p>}

      {selected && (
        <div className="live-view-frame">
          {/* Keyed by session so the view reloads when a browser starts or ends. */}
          <BrowserLiveView key={`${selected.id}:${selected.activeSession?.id ?? "none"}`} client={client} browserProfileId={selected.id} labels={{ title: selected.name }} />
        </div>
      )}
    </aside>
  );
}
