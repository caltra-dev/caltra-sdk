import type { CaltraBrowserProfile, CaltraClient } from "@caltra/client";
import { BrowserLiveView } from "@caltra/react/ui";
import { Plus, RefreshCw } from "lucide-react";
import { type Dispatch, type RefObject, type SetStateAction, useCallback, useEffect, useRef, useState } from "react";
import { useSuccessToast } from "./success_toast.js";
import { BrowserDialogClose, BrowserDialogTitle, BrowserOptions } from "./ui/browser_dialog.js";

interface BrowserPanelProps {
  client: CaltraClient;
  fetch?: typeof globalThis.fetch;
  selectedId?: string;
  setSelectedId: Dispatch<SetStateAction<string | undefined>>;
  headerRef: RefObject<HTMLElement | null>;
  closeRef: RefObject<HTMLButtonElement | null>;
  popupRef: RefObject<HTMLDivElement | null>;
}

const capabilitiesPath = `${import.meta.env.BASE_URL}api/agent-capabilities`;
/** Module-level so the default stays the same function across renders. */
const defaultFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);

type ToolsState = { kind: "loading" } | { kind: "ready"; browser: boolean | null } | { kind: "saving"; browser: boolean | null };

/**
 * Manages the user's browser profiles and the assistant tool switch while the Browser drawer is
 * open. The SDK viewer owns the live connection and returns any manual control on unmount.
 */
export function BrowserPanel({ client, fetch: fetchImplementation = defaultFetch, selectedId, setSelectedId, headerRef, closeRef, popupRef }: BrowserPanelProps) {
  const [profiles, setProfiles] = useState<CaltraBrowserProfile[] | null>(null);
  const [profilesError, setProfilesError] = useState<string>();
  const [name, setName] = useState("");
  const [creating, setCreating] = useState(false);
  const [tools, setTools] = useState<ToolsState>({ kind: "loading" });
  const [error, setError] = useState<string>();
  const { success } = useSuccessToast();
  const mounted = useRef(true);
  const listSequence = useRef(0);
  const toggleSequence = useRef(0);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const loadProfiles = useCallback(async () => {
    // A slow poll must not overwrite a newer manual refresh or a newly created profile.
    const sequence = ++listSequence.current;
    try {
      const list = await client.browserProfiles.list();
      if (!mounted.current || sequence !== listSequence.current) return;
      setProfilesError(undefined);
      setProfiles(list);
      setSelectedId((current) => list.some((profile) => profile.id === current) ? current : list[0]?.id);
    } catch (reason) {
      if (mounted.current && sequence === listSequence.current) {
        setProfilesError(reason instanceof Error ? reason.message : "Browser profiles could not be loaded.");
      }
    }
  }, [client, setSelectedId]);

  useEffect(() => {
    void loadProfiles();
    // A browser started by the assistant appears automatically while the drawer is open.
    const timer = setInterval(() => { void loadProfiles(); }, 10_000);
    return () => clearInterval(timer);
  }, [loadProfiles]);

  useEffect(() => {
    let active = true;
    void fetchImplementation(capabilitiesPath)
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const body = await response.json() as { browser: boolean | null };
        if (active) setTools({ kind: "ready", browser: body.browser });
      })
      .catch(() => { if (active) setTools({ kind: "ready", browser: null }); });
    return () => { active = false; };
  }, [fetchImplementation]);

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
      setProfiles((current) => [...(current ?? []).filter((item) => item.id !== profile.id), profile]);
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

  return <>
    <header className="browser-toolbar" ref={headerRef}>
      <BrowserDialogTitle />
      <select
        className="browser-profile-select"
        aria-label="Browser profile"
        data-success-toast-avoid
        disabled={!profiles?.length}
        value={selectedId ?? ""}
        onChange={(event) => setSelectedId(event.target.value)}
      >
        {!profiles?.length && <option value="">{profilesError ? "Profiles unavailable" : profiles ? "No profiles" : "Loading profiles…"}</option>}
        {profiles?.map((profile) => <option key={profile.id} value={profile.id}>{profile.name}</option>)}
      </select>
      <BrowserOptions portalContainer={popupRef}>
        {selected && <p className="browser-profile-status">
          {selected.role ?? "owner"} · {selected.activeSession
            ? `running, ${selected.activeSession.controlledBy === "user" ? "you control it" : "assistant controls it"}` : "idle"}
        </p>}
        <button className="browser-refresh-profiles" type="button" onClick={() => void loadProfiles()}>
          <RefreshCw size={14} aria-hidden="true" /> Refresh profiles
        </button>
        {profiles && profilesError && <p className="browser-error" role="alert">{profilesError}</p>}

        <label className="browser-tools-switch">
          <input type="checkbox" checked={browserOn} disabled={tools.kind !== "ready"} onChange={(event) => void setBrowserTools(event.target.checked)} />
          <span>
            <strong>Assistant can use browser tools</strong>
            <small>{tools.kind === "loading" ? "Checking…" : tools.kind === "saving" ? "Saving…"
              : tools.browser === null ? "Not set in this demo run. Applies from the next message."
                : "Applies from the next message."}</small>
          </span>
        </label>

        <form className="browser-new-profile" onSubmit={(event) => { event.preventDefault(); void createProfile(); }}>
          <label htmlFor="browser-profile-name">New browser profile</label>
          <div>
            <input id="browser-profile-name" maxLength={120} placeholder="e.g. Supplier portal" value={name} onChange={(event) => setName(event.target.value)} />
            <button disabled={creating || !name.trim()} type="submit" aria-label="Create browser profile"><Plus size={18} aria-hidden="true" /></button>
          </div>
        </form>
        {error && <p className="browser-error" role="alert">{error}</p>}
      </BrowserOptions>
      <BrowserDialogClose buttonRef={closeRef} />
    </header>

    <div className="browser-stage">
      {selected ? (
        // Keyed by session so the view reloads when a browser starts or ends.
        <BrowserLiveView key={`${selected.id}:${selected.activeSession?.id ?? "none"}`} client={client} browserProfileId={selected.id} labels={{ title: selected.name }} />
      ) : <div className="browser-stage-note">
        {profilesError ? <>
          <p className="browser-error" role="alert">{profilesError}</p>
          <button className="browser-refresh-profiles" type="button" onClick={() => void loadProfiles()}>Retry</button>
        </> : <p role="status">{profiles ? "No browser profiles yet. Create one in Browser settings, then ask the assistant to open it." : "Loading profiles…"}</p>}
      </div>}
    </div>
  </>;
}
