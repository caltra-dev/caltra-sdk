"use client";
import { CaltraApiError, type CaltraClient } from "@caltra/client";
import { LoaderCircleIcon, RefreshCwIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { ComputerControl } from "./computer_control.js";
import { Button } from "./upstream/components/ui/button.js";

const defaults = {
  title: "Session desktop",
  loading: "Loading desktop…",
  idle: "The agent hasn’t started this desktop. Take over to start it yourself.",
  unavailable: "Computer use is unavailable for this chat. Select a chat you own with Sandbox / VM enabled.",
  busy: "The desktop is busy. Refresh when control becomes available.",
  snapshot: "Desktop snapshot",
  refresh: "Refresh",
  signedOut: "Desktop access was reset. Refresh to check access again.",
  takeOver: "Take over",
  connecting: "Connecting…",
  interactive: "You have control. Agent desktop actions are blocked while you have control.",
  handBack: "Hand back",
  releasing: "Handing back…",
  failed: "The desktop could not be loaded.",
  controlFailed: "Could not take over this desktop. Try again.",
  controlLost: "Desktop control ended. Refresh to reconnect.",
  releaseFailed: "Could not confirm handback. Control expires automatically within a minute.",
  keyboard: "Text to type on the desktop",
  type: "Type",
  enter: "Enter",
  tab: "Tab",
};

export type ComputerLiveViewLabels = { [K in keyof typeof defaults]: string };
export interface ComputerLiveViewProps {
  client: CaltraClient;
  sessionId: string;
  className?: string;
  labels?: Partial<ComputerLiveViewLabels>;
}

type Phase = "loading" | "idle" | "preview" | "busy" | "unavailable" | "failed"
  | "connecting" | "interactive" | "releasing" | "signedOut";

/** Loads a read-only snapshot for the selected session. Only explicit takeover creates an input lease. */
export function ComputerLiveView(props: ComputerLiveViewProps) {
  const identity = useRef({ client: props.client, revision: 0 });
  if (identity.current.client !== props.client) identity.current = { client: props.client, revision: identity.current.revision + 1 };
  return <SessionComputer key={identity.current.revision + ":" + props.sessionId} {...props} />;
}

function SessionComputer({ client, sessionId, className, labels: overrides }: ComputerLiveViewProps) {
  const labels = { ...defaults, ...overrides };
  const display = useRef<HTMLDivElement>(null);
  const control = useRef<ComputerControl | null>(null);
  const [phase, setPhase] = useState<Phase>("loading");
  const [snapshot, setSnapshot] = useState<string>();
  const [notice, setNotice] = useState<"controlFailed" | "controlLost" | "releaseFailed">();
  const generation = useRef(0);
  const requiresRefresh = useRef(false);
  const drain = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const inspect = useCallback(async () => {
    const current = ++generation.current;
    setPhase("loading");
    setSnapshot(undefined);
    try {
      const status = await client.desktops.status(sessionId);
      if (current !== generation.current) return;
      if (!status.enabled) return setPhase("unavailable");
      if (status.controlled) return setPhase("busy");
      if (!status.ready) return setPhase("idle");
      const image = await client.desktops.screenshot(sessionId);
      if (current !== generation.current) return;
      setSnapshot(image.screenshotBase64);
      setPhase("preview");
    } catch (error) {
      if (current !== generation.current) return;
      const denied = error instanceof CaltraApiError && (error.status === 403 || error.status === 404);
      setPhase(denied ? "unavailable" : "failed");
    }
  }, [client, sessionId]);

  const disconnect = useCallback((release = true) => {
    generation.current++;
    clearTimeout(drain.current);
    const connection = control.current;
    control.current = null;
    const pending = connection?.stop(release);
    display.current?.replaceChildren();
    return pending;
  }, []);

  useEffect(() => {
    const unsubscribe = client.onTokenInvalidated(() => {
      // Detach input immediately. Releasing through a signed-out client could mint a fresh token.
      requiresRefresh.current = true;
      void disconnect(false);
      flushSync(() => {
        setSnapshot(undefined);
        setNotice(undefined);
        setPhase("signedOut");
      });
    });
    if (!requiresRefresh.current) void inspect();
    // Closing a page can suspend its React tree in the back-forward cache.
    const hide = () => { if (requiresRefresh.current) return; void disconnect(); setNotice(undefined); setSnapshot(undefined); setPhase("loading"); };
    const show = (event: PageTransitionEvent) => { if (event.persisted && !requiresRefresh.current) void inspect(); };
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", show);
    return () => {
      unsubscribe();
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", show);
      void disconnect();
    };
  }, [client, disconnect, inspect]);

  const handBack = async (reason?: "controlFailed" | "controlLost") => {
    setSnapshot(undefined);
    setPhase("releasing");
    const release = disconnect();
    const current = generation.current;
    const released = await release;
    if (current !== generation.current) return;
    setNotice(released === false ? "releaseFailed" : reason);
    if (!released || reason) return setPhase("failed");
    // A disconnected socket has five seconds to drain before another actor can take over.
    drain.current = setTimeout(() => void inspect(), 5_200);
  };

  const takeOver = async () => {
    if (requiresRefresh.current || !display.current || control.current) return;
    setNotice(undefined);
    setPhase("connecting");
    const current = ++generation.current;
    const viewer = new ComputerControl(client, sessionId, () => {
      if (current === generation.current) void handBack("controlLost");
    });
    control.current = viewer;
    try {
      await viewer.connect(display.current, () => {
        if (current !== generation.current) return;
        setSnapshot(undefined);
        setPhase("interactive");
      }, labels.title);
    } catch {
      if (current === generation.current) void handBack("controlFailed");
    }
  };

  const live = phase === "interactive";
  const controlling = live || phase === "connecting" || phase === "releasing";
  const pending = phase === "loading" || phase === "connecting" || phase === "releasing";
  return <div className={`caltra-chat caltra-computer-live-view${className ? " " + className : ""}`}
    role="region" aria-label={labels.title} data-color-mode="system">
    <div className="caltra-computer-actions flex flex-wrap items-center justify-end gap-2 px-4 pb-2">
      {live && <form className="caltra-computer-keyboard" onSubmit={event => {
        event.preventDefault();
        const field = event.currentTarget.elements.namedItem("text") as HTMLInputElement;
        control.current?.type(field.value);
        field.value = "";
      }}>
        <input aria-label={labels.keyboard} placeholder={labels.keyboard} type="text" name="text" maxLength={256}
          autoComplete="off" autoCapitalize="off" spellCheck={false} />
        <Button size="sm" variant="outline" type="submit">{labels.type}</Button>
        <Button size="sm" variant="outline" type="button" onClick={() => control.current?.key(0xff0d, "Enter")}>{labels.enter}</Button>
        <Button size="sm" variant="outline" type="button" onClick={() => control.current?.key(0xff09, "Tab")}>{labels.tab}</Button>
      </form>}
      {!controlling && <Button size="sm" variant="ghost" disabled={pending}
        onClick={() => { requiresRefresh.current = false; setNotice(undefined); void inspect(); }}>
        <RefreshCwIcon aria-hidden="true" />{labels.refresh}
      </Button>}
      {(controlling || phase === "idle" || phase === "preview") &&
        <Button size="sm" variant={controlling ? "secondary" : "default"} aria-busy={pending || undefined}
          disabled={phase === "releasing"} onClick={() => controlling ? void handBack() : void takeOver()}>
          {pending && <LoaderCircleIcon className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />}
          {controlling ? labels.handBack : labels.takeOver}
        </Button>}
    </div>
    <div className="relative min-h-0 w-full flex-1 overflow-hidden" aria-busy={pending}>
      {snapshot && <img className="absolute inset-0 size-full object-contain" src={`data:image/png;base64,${snapshot}`} alt={labels.snapshot} />}
      <div className="absolute inset-0" ref={display} hidden={!live && phase !== "connecting"} />
      {!live && phase !== "preview" && <div className="caltra-computer-notice"
        role={phase === "failed" ? "alert" : "status"}>{notice ? labels[notice] : labels[phase]}</div>}
    </div>
    {live && <p className="caltra-chat__connection" role="status">{labels.interactive}</p>}
  </div>;
}
