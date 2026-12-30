import type { CaltraClient } from "@caltra/client";
import { ComputerLiveView } from "@caltra/react/ui";
import { useRef, useState } from "react";
import { BrowserDialog, BrowserDialogClose, BrowserDialogTitle } from "./ui/browser_dialog.js";

/** Only an open drawer mounts the viewer. Changing the selected session releases any old input lease. */
export function ComputerDrawer({ client, sessionId }: { client: CaltraClient; sessionId?: string }) {
  const [open, setOpen] = useState(false);
  const [action, setAction] = useState<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  return <BrowserDialog title="Computer use" onOpenChange={setOpen} closeRef={closeRef} popupRef={popupRef}>
    <header className="browser-toolbar computer-toolbar">
      <BrowserDialogTitle title="Computer use" />
      <div className="computer-action" ref={setAction} />
      <BrowserDialogClose buttonRef={closeRef} label="Close computer use" />
    </header>
    <div className="browser-stage" onKeyDownCapture={event => {
      // The focused remote canvas consumes keydown before the dialog's normal Escape handler.
      if (event.key !== "Escape" || !(event.target instanceof HTMLCanvasElement)) return;
      event.stopPropagation();
      closeRef.current?.click();
    }}>
      {!open ? null : sessionId ? <ComputerLiveView client={client} sessionId={sessionId} actionContainer={action} /> :
        <div className="browser-stage-note"><p role="status">Open a chat to view its desktop.</p></div>}
    </div>
  </BrowserDialog>;
}
