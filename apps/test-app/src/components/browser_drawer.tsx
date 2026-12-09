import type { CaltraClient } from "@caltra/client";
import { useRef, useState } from "react";
import { BrowserPanel } from "./browser_panel.js";
import { SuccessToastProvider } from "./success_toast.js";
import { BrowserDialog } from "./ui/browser_dialog.js";

/** Remembers profile selection while the closed drawer unmounts the viewer and releases control. */
export function BrowserDrawer({ client, fetch }: { client: CaltraClient; fetch?: typeof globalThis.fetch }) {
  const [selectedId, setSelectedId] = useState<string>();
  const headerRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);

  return <BrowserDialog closeRef={closeRef} popupRef={popupRef}>
    <SuccessToastProvider anchorRef={headerRef}>
      <BrowserPanel
        client={client}
        fetch={fetch}
        selectedId={selectedId}
        setSelectedId={setSelectedId}
        headerRef={headerRef}
        closeRef={closeRef}
        popupRef={popupRef}
      />
    </SuccessToastProvider>
  </BrowserDialog>;
}
