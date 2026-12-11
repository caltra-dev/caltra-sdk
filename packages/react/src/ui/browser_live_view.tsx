"use client";
import { CaltraApiError, type CaltraClient } from "@caltra/client";
import { LoaderCircleIcon } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useBrowserActivity } from "./browser_activity.js";
import { Button } from "./upstream/components/ui/button.js";

/** How often the interactive lease is renewed; comfortably inside the server's lease window. */
const HEARTBEAT_INTERVAL_MS = 20_000;
const VIEWER_CONNECTION_TIMEOUT_MS = 25_000;
const ANCHOR_VIEWER_ORIGIN = "https://live.anchorbrowser.io";
/** Anchor's noVNC inspector uses a 2.5 second first-frame fallback followed by an overlay fade. */
const ANCHOR_INSPECTOR_STARTUP_MS = 3_000;
/**
 * Heartbeat answers that mean the lease is definitively gone: another holder, an ended session, or
 * a profile this user can no longer reach (revoked or deleted). Anything else is retried.
 */
const CONTROL_ENDED_CODES = new Set(["not_controller", "no_active_session", "resource_not_found"]);

export interface BrowserLiveViewLabels {
  title: string;
  loading: string;
  noActiveSession: string;
  refresh: string;
  takeOver: string;
  handBack: string;
  failed: string;
  controlFailed: string;
  controlLost: string;
}

const defaultLabels: BrowserLiveViewLabels = {
  title: "Live browser",
  loading: "Loading live view...",
  noActiveSession: "No browser session is running right now.",
  refresh: "Refresh",
  takeOver: "Take over",
  handBack: "Hand back",
  failed: "The live view could not be loaded.",
  controlFailed: "Could not take over the browser.",
  controlLost: "Control of the browser was lost.",
};

export interface BrowserLiveViewProps {
  client: CaltraClient;
  browserProfileId: string;
  className?: string;
  labels?: Partial<BrowserLiveViewLabels>;
}

type ReadOnlyView = { kind: "read_only"; url: string; sessionId: string };
type Grant = { url: string };
type View =
  | { kind: "loading" }
  | { kind: "empty" }
  | { kind: "failed" }
  | ReadOnlyView;
type Control =
  | { kind: "idle" }
  | { kind: "taking_over" }
  | { kind: "loading_interactive"; grant: Grant }
  | { kind: "interactive"; grant: Grant }
  | { kind: "handing_back" }
  | { kind: "loading_read_only"; view: ReadOnlyView };

function anchorViewerStatus(event: MessageEvent<unknown>, frame: HTMLIFrameElement, url: URL): "connected" | "disconnected" | undefined {
  if (event.source !== frame.contentWindow || event.origin !== url.origin) return;
  const data = event.data;
  if (!data || typeof data !== "object" || !("anchorbrowser" in data)) return;
  const status = data.anchorbrowser;
  if (!status || typeof status !== "object" || !("status" in status)) return;
  // Scoped Anchor links omit the session id. The sending frame and origin still bind the event to this handoff.
  const sessionId = url.searchParams.get("sessionId");
  if (sessionId !== null && (!("sessionId" in status) || status.sessionId !== sessionId)) return;
  if (status.status === "connected" || status.status === "disconnected") return status.status;
}

/**
 * Keeps the read-only viewer connected while the interactive iframe loads and while the human
 * controls the browser. Hand back detaches the interactive iframe immediately because revoking
 * its token does not close the provider's existing connection. The next read-only token also
 * tells us whether the retained viewer still points to the current browser session.
 */
export function BrowserLiveView(props: BrowserLiveViewProps) {
  // Each (client, profile) pair gets its own instance, so a change releases the old lease against
  // the old id and discards its late responses (they resolve against the unmounted instance).
  const clientVersion = useRef({ client: props.client, version: 0 });
  if (clientVersion.current.client !== props.client) clientVersion.current = { client: props.client, version: clientVersion.current.version + 1 };
  return <BrowserLiveViewInstance key={`${clientVersion.current.version}:${props.browserProfileId}`} {...props} />;
}

function BrowserLiveViewInstance({ client, browserProfileId, className, labels: labelOverrides }: BrowserLiveViewProps) {
  const labels = { ...defaultLabels, ...labelOverrides };
  const [view, setView] = useState<View>({ kind: "loading" });
  const [notice, setNotice] = useState<string | null>(null);
  const [control, setControl] = useState<Control>({ kind: "idle" });
  // Heartbeat responses and cleanup must act on the grant that is still held.
  const heldGrant = useRef<Grant | null>(null);
  const mounted = useRef(true);
  const viewer = useRef<HTMLDivElement>(null);
  const pendingFrame = useRef<HTMLIFrameElement>(null);
  useBrowserActivity(client, browserProfileId, viewer, view.kind === "read_only");

  const loadReadOnly = useCallback(async (current?: ReadOnlyView) => {
    try {
      const live = await client.browserProfiles.liveView(browserProfileId);
      if (!mounted.current) return;
      const next: ReadOnlyView = { kind: "read_only", url: live.url, sessionId: live.sessionId };
      if (current && current.sessionId !== next.sessionId) {
        setControl({ kind: "loading_read_only", view: next });
        return;
      }
      setView(current ?? next);
      setControl({ kind: "idle" });
    } catch (error) {
      if (!mounted.current) return;
      setView(error instanceof CaltraApiError && error.code === "no_active_session" ? { kind: "empty" } : { kind: "failed" });
      setControl({ kind: "idle" });
    }
  }, [client, browserProfileId]);

  const releaseNow = useCallback(() => {
    if (!heldGrant.current) return;
    heldGrant.current = null;
    // Best effort: the lease also lapses on its own if this request never lands.
    void client.browserProfiles.releaseControl(browserProfileId, { keepalive: true }).catch(() => undefined);
  }, [client, browserProfileId]);

  useEffect(() => {
    mounted.current = true;
    void loadReadOnly();
    window.addEventListener("pagehide", releaseNow);
    return () => {
      mounted.current = false;
      window.removeEventListener("pagehide", releaseNow);
      releaseNow();
    };
  }, [loadReadOnly, releaseNow]);

  const handBack = useCallback(async (current: ReadOnlyView, notice: string | null = null) => {
    setControl({ kind: "handing_back" });
    setNotice(notice);
    try {
      await client.browserProfiles.releaseControl(browserProfileId);
    } catch (error) {
      // not_controller means the lease is already gone, which is the state we want.
      if (mounted.current && !(error instanceof CaltraApiError && error.code === "not_controller")) setNotice(labels.controlFailed);
    }
    if (!mounted.current) return;
    heldGrant.current = null;
    await loadReadOnly(current);
  }, [browserProfileId, client, labels.controlFailed, loadReadOnly]);

  const interactive = control.kind === "interactive";
  const interactiveGrant = control.kind === "loading_interactive" || control.kind === "interactive" ? control.grant : null;
  const takingOver = control.kind === "taking_over" || control.kind === "loading_interactive";
  const handingBack = control.kind === "handing_back" || control.kind === "loading_read_only";
  const busy = takingOver || handingBack;
  const pendingView = control.kind === "loading_interactive" ? control.grant
    : control.kind === "loading_read_only" ? control.view : null;
  const anchorPending = pendingView?.url.startsWith(`${ANCHOR_VIEWER_ORIGIN}/`) === true;

  const finishHandoff = useCallback(() => {
    if (control.kind === "loading_interactive") {
      setControl((current) => current === control ? { kind: "interactive", grant: control.grant } : current);
    } else if (control.kind === "loading_read_only") {
      setView(control.view);
      setControl({ kind: "idle" });
    }
  }, [control]);

  useLayoutEffect(() => {
    const frame = pendingFrame.current;
    if (!pendingView || !frame) return;
    const url = new URL(frame.src);
    let reveal: ReturnType<typeof setTimeout> | undefined;
    const receive = (event: MessageEvent<unknown>) => {
      // Loading Anchor's iframe document does not mean its browser stream has connected.
      const status = anchorViewerStatus(event, frame, url);
      if (status === "disconnected") {
        clearTimeout(reveal);
        reveal = undefined;
        return;
      }
      if (status !== "connected" || reveal !== undefined) return;
      // The inspector only sends transport connection events to its host. Keep the current view
      // through its first-frame grace period so the takeover doesn't reveal the startup overlay.
      if (url.pathname === "/inspector.html") reveal = setTimeout(finishHandoff, ANCHOR_INSPECTOR_STARTUP_MS);
      else finishHandoff();
    };
    if (anchorPending) window.addEventListener("message", receive);
    const timeout = setTimeout(() => {
      if (control.kind === "loading_interactive" && view.kind === "read_only") {
        void handBack(view, labels.controlFailed);
        return;
      }
      setView({ kind: "failed" });
      setControl({ kind: "idle" });
    }, VIEWER_CONNECTION_TIMEOUT_MS);
    return () => {
      window.removeEventListener("message", receive);
      clearTimeout(timeout);
      clearTimeout(reveal);
    };
  }, [anchorPending, control, finishHandoff, handBack, labels.controlFailed, pendingView, view]);

  useEffect(() => {
    if (!interactiveGrant) return;
    const timer = setInterval(() => {
      void client.browserProfiles.heartbeat(browserProfileId).catch((error: unknown) => {
        // Only a definitive loss ends control; a network blip is retried at the next tick.
        if (!(error instanceof CaltraApiError) || !CONTROL_ENDED_CODES.has(error.code)
          || !mounted.current || heldGrant.current !== interactiveGrant) return;
        heldGrant.current = null;
        setNotice(labels.controlLost);
        setControl({ kind: "idle" });
        if (error.code === "not_controller") return;
        setView({ kind: "loading" });
        void loadReadOnly();
      });
    }, HEARTBEAT_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [interactiveGrant, client, browserProfileId, loadReadOnly, labels.controlLost]);

  const takeOver = async () => {
    setControl({ kind: "taking_over" });
    setNotice(null);
    try {
      const grant = await client.browserProfiles.takeControl(browserProfileId);
      heldGrant.current = grant;
      if (!mounted.current) return releaseNow();
      setControl({ kind: "loading_interactive", grant });
    } catch (error) {
      if (!mounted.current) return;
      if (error instanceof CaltraApiError && error.code === "no_active_session") setView({ kind: "empty" });
      else setNotice(labels.controlFailed);
      setControl({ kind: "idle" });
    }
  };

  const refresh = () => {
    setView({ kind: "loading" });
    setNotice(null);
    void loadReadOnly();
  };

  return <div className={`caltra-chat caltra-browser-live-view${className ? ` ${className}` : ""}`} data-color-mode="system" aria-label={labels.title}>
    {notice && <div className="caltra-chat__connection" role="alert">{notice}</div>}
    {view.kind === "loading" && <div className="caltra-chat__connection" role="status">{labels.loading}</div>}
    {(view.kind === "empty" || view.kind === "failed") && <div className="caltra-chat__connection" role={view.kind === "failed" ? "alert" : "status"}>
      {view.kind === "empty" ? labels.noActiveSession : labels.failed}
      <Button variant="ghost" size="sm" onClick={refresh}>{labels.refresh}</Button>
    </div>}
    {view.kind === "read_only" && <>
      <div className="flex justify-end px-4 pb-2">
        <Button size="sm" variant={interactive || handingBack ? "secondary" : "default"}
          disabled={busy} aria-busy={busy || undefined}
          onClick={() => { if (interactive) void handBack(view); else void takeOver(); }}>
          <LoaderCircleIcon className={busy ? "size-3.5 animate-spin motion-reduce:animate-none" : "invisible size-3.5"} aria-hidden="true" />
          {interactive || handingBack ? labels.handBack : labels.takeOver}
        </Button>
      </div>
      <div ref={viewer} className="relative min-h-0 w-full flex-1">
        {(control.kind === "loading_read_only" ? [view, control.view] : [view]).map((readOnly) => {
          const incoming = readOnly !== view;
          const hidden = incoming || interactive;
          return <iframe key={readOnly.sessionId} ref={incoming ? pendingFrame : undefined} title={labels.title} src={readOnly.url}
            sandbox="allow-same-origin allow-scripts" aria-hidden={hidden || undefined} inert={hidden}
            className={`absolute inset-0 size-full border-0${hidden ? " invisible" : ""}`}
            onLoad={incoming && !anchorPending ? finishHandoff : undefined} />;
        })}
        {interactiveGrant && <iframe ref={interactive ? undefined : pendingFrame} title={labels.title} src={interactiveGrant.url}
          sandbox="allow-same-origin allow-scripts" aria-hidden={!interactive || undefined} inert={!interactive}
          className={`absolute inset-0 size-full border-0${interactive ? "" : " invisible"}`}
          onLoad={!interactive && !anchorPending ? finishHandoff : undefined} />}
      </div>
    </>}
  </div>;
}
