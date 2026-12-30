"use client";
import { CaltraApiError, type CaltraClient } from "@caltra/client";
import { ClipboardCopyIcon, ClipboardPasteIcon, LoaderCircleIcon, RefreshCwIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal, flushSync } from "react-dom";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "./upstream/components/ui/dialog.js";
import { ThreadPortalContainer } from "./upstream/lib/portal-container.js";
import { ComputerControl, type ClipboardFeedback } from "./computer_control.js";
import { Button } from "./upstream/components/ui/button.js";

const defaults = {
  title: "Session desktop",
  unavailable: "Computer use is unavailable for this chat. Select a chat you own with Sandbox / VM enabled.",
  busy: "The desktop is busy. Refresh when control becomes available.",
  draining: "Waiting for the previous connection to close…",
  paused: "Desktop disconnected. Refresh to reconnect.",
  refresh: "Refresh",
  signedOut: "Desktop access was reset. Refresh to check access again.",
  connecting: "Connecting to the desktop…",
  interactive: "You control the desktop.",
  watching: "Watching the desktop",
  agentBusy: "The agent is using the desktop. Try again when it finishes.",
  takeControl: "Take control",
  handBack: "Hand back",
  confirmTitle: "Take control of this desktop?",
  confirmDescription: "Agent desktop actions will pause until you hand back control or close this view.",
  cancel: "Cancel",
  taking: "Taking control…",
  returning: "Handing back…",
  releasing: "Disconnecting…",
  failed: "The desktop could not be loaded.",
  controlLost: "Desktop control ended. Refresh to reconnect.",
  releaseFailed: "Could not confirm disconnection. Control expires automatically within a minute.",
  sendClipboard: "Send clipboard to desktop",
  copyClipboard: "Copy from desktop",
  clipboardSent: "Clipboard sent. Press Ctrl+V on the desktop to paste.",
  clipboardCopied: "Desktop text copied.",
  clipboardUnavailable: "Clipboard access is unavailable in this browser.",
  clipboardFailed: "Clipboard access failed. Check your browser permissions.",
  clipboardTooLarge: "Clipboard text must be 64 KiB or less.",
  emptyClipboard: "No text is available to send.",
  unsupportedText: "This desktop supports Latin-1 text only.",
};

export type ComputerLiveViewLabels = { [K in keyof typeof defaults]: string };
export interface ComputerLiveViewProps {
  client: CaltraClient;
  sessionId: string;
  className?: string;
  /** Optional host element for the same control button in a custom header. */
  actionContainer?: HTMLElement | null;
  labels?: Partial<ComputerLiveViewLabels>;
}

type Phase = "busy" | "unavailable" | "failed" | "connecting" | "interactive" | "watching" | "taking" | "returning" | "releasing"
  | "draining" | "paused" | "signedOut" | "controlLost" | "releaseFailed";

/** Mount only while the user is viewing the session desktop. The default connection watches without blocking the agent. */
export function ComputerLiveView(props: ComputerLiveViewProps) {
  const identity = useRef({ client: props.client, revision: 0 });
  if (identity.current.client !== props.client) identity.current = { client: props.client, revision: identity.current.revision + 1 };
  return <SessionComputer key={identity.current.revision + ":" + props.sessionId} {...props} />;
}

function SessionComputer({ client, sessionId, className, actionContainer, labels: overrides }: ComputerLiveViewProps) {
  const labels = { ...defaults, ...overrides };
  const [portal, setPortal] = useState<HTMLDivElement | null>(null);
  const display = useRef<HTMLDivElement>(null);
  const [confirming, setConfirming] = useState(false);
  const [agentBusy, setAgentBusy] = useState(false);
  const switching = useRef(false);
  const control = useRef<ComputerControl | null>(null);
  const [phase, setPhase] = useState<Phase>("connecting");
  const [canCopy, setCanCopy] = useState(false);
  const [feedback, setFeedback] = useState<ClipboardFeedback>();
  const [transferring, setTransferring] = useState(false);
  const generation = useRef(0);
  const title = useRef(labels.title);
  title.current = labels.title;
  const requiresRefresh = useRef(false);
  const drain = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const disconnect = useCallback((release = true) => {
    generation.current++;
    clearTimeout(drain.current);
    const connection = control.current;
    control.current = null;
    switching.current = false;
    setConfirming(false);
    setAgentBusy(false);
    setCanCopy(false);
    setFeedback(undefined);
    setTransferring(false);
    const pending = connection?.stop(release);
    display.current?.replaceChildren();
    return pending;
  }, []);

  const connect = useCallback(async () => {
    if (!display.current || control.current) return;
    requiresRefresh.current = false;
    const current = ++generation.current;
    setPhase("connecting");

    const fail = async (reason: "controlLost" | "failed" | "busy" | "unavailable") => {
      if (current !== generation.current) return;
      const release = disconnect();
      const closing = generation.current;
      setPhase("releasing");
      const released = await release;
      if (closing === generation.current) setPhase(released === false ? "releaseFailed" : reason);
    };

    try {
      // Defer the first request past Strict Mode’s mount/cleanup pair. Neither a stale status nor a
      // closed drawer may start a new VM. A ready=false desktop starts on the same connection path.
      await Promise.resolve();
      if (current !== generation.current) return;
      const status = await client.desktops.status(sessionId);
      if (current !== generation.current) return;
      if (!status.enabled) return setPhase("unavailable");
      if (status.controlled) {
        // A recent close has a five-second drain window. Retry once, preserving exclusive access.
        setPhase("draining");
        await new Promise<void>(resolve => { drain.current = setTimeout(resolve, 5_200); });
        if (current !== generation.current) return;
        const next = await client.desktops.status(sessionId);
        if (current !== generation.current) return;
        if (!next.enabled) return setPhase("unavailable");
        if (next.controlled) return setPhase("busy");
        setPhase("connecting");
      }
      if (!display.current) return;
      const viewer = new ComputerControl(client, sessionId, () => void fail("controlLost"), (available, message) => {
        if (current !== generation.current) return;
        setCanCopy(available);
        setFeedback(message);
      });
      control.current = viewer;
      await viewer.connect(display.current, () => {
        if (current === generation.current) setPhase("watching");
      }, title.current);
    } catch (error) {
      if (error instanceof CaltraApiError) {
        if (error.status === 403 || error.status === 404) return void fail("unavailable");
        if (error.status === 409) return void fail("busy");
      }
      void fail("failed");
    }
  }, [client, disconnect, sessionId]);

  useEffect(() => {
    const unsubscribe = client.onTokenInvalidated(() => {
      // A server release after logout could acquire another credential. Let the server expire this lease.
      requiresRefresh.current = true;
      void disconnect(false);
      flushSync(() => setPhase("signedOut"));
    });
    if (!requiresRefresh.current) void connect();
    const hide = () => {
      if (requiresRefresh.current) return;
      requiresRefresh.current = true;
      void disconnect();
      setPhase("paused");
    };
    window.addEventListener("pagehide", hide);
    return () => {
      unsubscribe();
      window.removeEventListener("pagehide", hide);
      void disconnect();
    };
  }, [client, connect, disconnect]);

  const changeControl = async (enable: boolean) => {
    const viewer = control.current;
    if (!viewer || switching.current) return;
    switching.current = true;
    setConfirming(false);
    setAgentBusy(false);
    setFeedback(undefined);
    setCanCopy(false);
    setTransferring(false);
    setPhase(enable ? "taking" : "returning");
    try {
      await viewer.setControl(enable);
      if (viewer !== control.current) return;
      switching.current = false;
      setPhase(enable ? "interactive" : "watching");
    } catch (error) {
      if (viewer !== control.current) return;
      if (enable && error instanceof CaltraApiError && error.status === 409) {
        switching.current = false;
        setAgentBusy(true);
        setPhase("watching");
        return;
      }
      // A transport failure may conceal a successful mode change. Close both legs and require a fresh watch.
      const pending = disconnect();
      const closing = generation.current;
      setPhase("releasing");
      const released = await pending;
      if (closing === generation.current) setPhase(released === false ? "releaseFailed" : "controlLost");
    }
  };

  const transfer = async (direction: "send" | "copy") => {
    const viewer = control.current;
    if (!viewer || transferring || switching.current) return;
    const epoch = viewer.inputEpoch;
    setTransferring(true);
    const message = await viewer.transfer(direction);
    if (control.current !== viewer || viewer.inputEpoch !== epoch) return;
    setFeedback(message);
    setTransferring(false);
  };

  const live = phase === "interactive";
  const changing = phase === "taking" || phase === "returning";
  const viewing = live || phase === "watching" || changing;
  const action = viewing && <Button size="sm" type="button" className="caltra-computer-control"
    disabled={changing || confirming} aria-busy={changing || undefined}
    onClick={() => void changeControl(!live)}>
    {phase === "taking" ? labels.taking : phase === "returning" ? labels.returning : live ? labels.handBack : labels.takeControl}
  </Button>;
  const pending = phase === "connecting" || phase === "releasing" || phase === "draining";
  return <div className={`caltra-chat caltra-computer-live-view${className ? " " + className : ""}`}
    role="region" aria-label={labels.title} data-color-mode="system">
    {action && (actionContainer ? createPortal(action, actionContainer) :
      <div className="caltra-computer-header">{action}</div>)}
    {viewing && <div className="caltra-computer-actions">
      <p className="caltra-chat__connection" role="status">{agentBusy ? labels.agentBusy : live && feedback ? labels[feedback] : labels[phase]}</p>
      <Button size="icon" variant="ghost" type="button" aria-label={labels.sendClipboard} title={labels.sendClipboard}
        disabled={!live || transferring} onClick={() => { if (live) void transfer("send"); }}>
        <ClipboardPasteIcon aria-hidden="true" />
      </Button>
      <Button size="icon" variant="ghost" type="button" aria-label={labels.copyClipboard} title={labels.copyClipboard}
        disabled={!live || !canCopy || transferring} onClick={() => { if (live) void transfer("copy"); }}>
        <ClipboardCopyIcon aria-hidden="true" />
      </Button>
    </div>}
    <div className="relative min-h-0 w-full flex-1 overflow-hidden" aria-busy={pending}>
      <div className="absolute inset-0" ref={display} hidden={!viewing && phase !== "connecting"} aria-hidden={live ? undefined : true} />
      {viewing && !live && <Button type="button" variant="ghost" className="caltra-computer-shield"
        aria-label={labels.watching} aria-disabled={changing || confirming} aria-haspopup="dialog"
        onClick={() => { if (!changing && !confirming) setConfirming(true); }} />}
      {!viewing && <div className="caltra-computer-notice">
        <p role={phase === "failed" || phase === "controlLost" || phase === "releaseFailed" ? "alert" : "status"}>
          {pending && <LoaderCircleIcon className="mr-2 inline size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />}
          {labels[phase]}
        </p>
        {!pending && <Button size="sm" variant="outline" onClick={() => void connect()}>
          <RefreshCwIcon aria-hidden="true" />{labels.refresh}
        </Button>}
      </div>}
    </div>
    <div ref={setPortal} />
    {confirming && <ThreadPortalContainer.Provider value={portal}>
      <Dialog open={confirming} onOpenChange={setConfirming}>
        <DialogContent showCloseButton={false} finalFocus={false} className="caltra-computer-confirm">
          <DialogTitle>{labels.confirmTitle}</DialogTitle>
          <DialogDescription>{labels.confirmDescription}</DialogDescription>
          <DialogFooter>
            <DialogClose render={<Button type="button" variant="outline" />}>{labels.cancel}</DialogClose>
            <Button type="button" onClick={() => void changeControl(true)}>{labels.takeControl}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </ThreadPortalContainer.Provider>}
  </div>;
}
