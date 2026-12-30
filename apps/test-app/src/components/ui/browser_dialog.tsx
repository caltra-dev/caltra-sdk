import { Dialog } from "@base-ui/react/dialog";
import { Popover } from "@base-ui/react/popover";
import { Globe, Monitor, SlidersHorizontal, X } from "lucide-react";
import type { ReactNode, Ref, RefObject } from "react";
import "./browser_dialog.css";

/** Both desktop viewers share the fullscreen modal, focus restoration and close affordance. */
export function BrowserDialog({ children, closeRef, popupRef, title = "Browser", onOpenChange }: {
  children: ReactNode;
  title?: "Browser" | "Computer use";
  onOpenChange?: (open: boolean) => void;
  closeRef: RefObject<HTMLButtonElement | null>;
  popupRef: RefObject<HTMLDivElement | null>;
}) {
  return <Dialog.Root onOpenChange={onOpenChange}>
    <Dialog.Trigger className="demo-icon-button" aria-label={title} title={title} data-success-toast-avoid>
      {title === "Browser" ? <Globe size={20} aria-hidden="true" /> : <Monitor size={20} aria-hidden="true" />}
    </Dialog.Trigger>
    <Dialog.Portal>
      <Dialog.Backdrop className="browser-dialog-backdrop" forceRender />
      <Dialog.Popup className={title === "Browser" ? "browser-dialog" : "browser-dialog computer-dialog"} initialFocus={closeRef} ref={popupRef}>
        {children}
      </Dialog.Popup>
    </Dialog.Portal>
  </Dialog.Root>;
}

export function BrowserDialogTitle({ title = "Browser" }: { title?: string } = {}) {
  return <Dialog.Title className="browser-dialog-title">{title}</Dialog.Title>;
}

export function BrowserDialogClose({ buttonRef, label = "Close browser", plain }: { buttonRef: Ref<HTMLButtonElement>; label?: string; plain?: boolean }) {
  return <Dialog.Close ref={buttonRef} className={plain ? "computer-close" : "demo-icon-button"} aria-label={label} title={label} data-success-toast-avoid>
    <X size={20} aria-hidden="true" />
  </Dialog.Close>;
}

/** Keeps profile management available without taking space from the live browser. */
export function BrowserOptions({ children, portalContainer }: { children: ReactNode; portalContainer: RefObject<HTMLDivElement | null> }) {
  return <Popover.Root>
    <Popover.Trigger className="demo-icon-button" aria-label="Browser settings" title="Browser settings" data-success-toast-avoid>
      <SlidersHorizontal size={18} aria-hidden="true" />
    </Popover.Trigger>
    <Popover.Portal container={portalContainer}>
      <Popover.Positioner className="browser-options-positioner" positionMethod="fixed" sideOffset={8} align="end" collisionPadding={12}>
        <Popover.Popup className="browser-options">
          <Popover.Title className="browser-options-title">Browser settings</Popover.Title>
          {children}
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>;
}
