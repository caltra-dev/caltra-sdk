import type { CaltraClient } from "@caltra/client";
import { ComputerLiveView, type ComputerLiveViewProps } from "@caltra/react/ui";
import { useRef, useState } from "react";
import { BrowserDialog, BrowserDialogClose, BrowserDialogTitle } from "./ui/browser_dialog.js";

/** Only an open drawer mounts the viewer. Changing the selected session releases any old input lease. */
export function ComputerDrawer({ client, sessionId, theme, colorMode }: Pick<ComputerLiveViewProps, "theme" | "colorMode"> & { client: CaltraClient; sessionId?: string }) {
  const [open, setOpen] = useState(false);
  const closeRef = useRef<HTMLButtonElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  return <BrowserDialog title="Computer use" onOpenChange={setOpen} closeRef={closeRef} popupRef={popupRef}>
    <BrowserDialogTitle title="Computer use" />
    <div className="computer-stage" onKeyDownCapture={event => {
      // The focused remote canvas consumes keydown before the dialog's normal Escape handler.
      if (event.key !== "Escape" || !(event.target instanceof HTMLCanvasElement)) return;
      event.stopPropagation();
      closeRef.current?.click();
    }}>
      {!open ? null : sessionId ? <ComputerLiveView client={client} sessionId={sessionId}
        labels={{ title: "Computer use" }} theme={theme} colorMode={colorMode}
        headerEnd={<BrowserDialogClose buttonRef={closeRef} label="Close computer use" plain />} /> :
        <div className="browser-stage-note">
          <BrowserDialogClose buttonRef={closeRef} label="Close computer use" /><p role="status">Open a chat to view its desktop.</p></div>}
    </div>
  </BrowserDialog>;
}
