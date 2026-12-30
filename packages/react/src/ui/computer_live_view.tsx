"use client";
import { CaltraApiError, type CaltraClient } from "@caltra/client";
import { ClipboardCopyIcon, ClipboardPasteIcon, LoaderCircleIcon, RefreshCwIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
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
  interactive: "Close this view to let the agent use the desktop again.",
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
  labels?: Partial<ComputerLiveViewLabels>;
}

type Phase = "busy" | "unavailable" | "failed" | "connecting" | "interactive" | "releasing"
  | "draining" | "paused" | "signedOut" | "controlLost" | "releaseFailed";

/** Mount only while the user is viewing the session desktop. Closing the view releases exclusive input. */
export function ComputerLiveView(props: ComputerLiveViewProps) {
  const identity = useRef({ client: props.client, revision: 0 });
  if (identity.current.client !== props.client) identity.current = { client: props.client, revision: identity.current.revision + 1 };
  return <SessionComputer key={identity.current.revision + ":" + props.sessionId} {...props} />;
}

function SessionComputer({ client, sessionId, className, labels: overrides }: ComputerLiveViewProps) {
  const labels = { ...defaults, ...overrides };
  const display = useRef<HTMLDivElement>(null);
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
        if (current === generation.current) setPhase("interactive");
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

  const transfer = async (direction: "send" | "copy") => {
    const viewer = control.current;
    if (!viewer || transferring) return;
    setTransferring(true);
    const message = await viewer.transfer(direction);
    if (control.current !== viewer) return;
    setFeedback(message);
    setTransferring(false);
  };

  const live = phase === "interactive";
  const pending = phase === "connecting" || phase === "releasing" || phase === "draining";
  return <div className={`caltra-chat caltra-computer-live-view${className ? " " + className : ""}`}
    role="region" aria-label={labels.title} data-color-mode="system">
    {live && <div className="caltra-computer-actions">
      <p className="caltra-chat__connection" role="status">{feedback ? labels[feedback] : labels.interactive}</p>
      <Button size="icon" variant="ghost" type="button" aria-label={labels.sendClipboard} title={labels.sendClipboard}
        disabled={transferring} onClick={() => void transfer("send")}>
        <ClipboardPasteIcon aria-hidden="true" />
      </Button>
      <Button size="icon" variant="ghost" type="button" aria-label={labels.copyClipboard} title={labels.copyClipboard}
        disabled={!canCopy || transferring} onClick={() => void transfer("copy")}>
        <ClipboardCopyIcon aria-hidden="true" />
      </Button>
    </div>}
    <div className="relative min-h-0 w-full flex-1 overflow-hidden" aria-busy={pending}>
      <div className="absolute inset-0" ref={display} hidden={!live && phase !== "connecting"} />
      {!live && <div className="caltra-computer-notice">
        <p role={phase === "failed" || phase === "controlLost" || phase === "releaseFailed" ? "alert" : "status"}>
          {pending && <LoaderCircleIcon className="mr-2 inline size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />}
          {labels[phase]}
        </p>
        {!pending && <Button size="sm" variant="outline" onClick={() => void connect()}>
          <RefreshCwIcon aria-hidden="true" />{labels.refresh}
        </Button>}
      </div>}
    </div>
  </div>;
}
