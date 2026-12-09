import { Dialog } from "@base-ui/react/dialog";
import { Popover } from "@base-ui/react/popover";
import { Monitor, SlidersHorizontal, X } from "lucide-react";
import type { ReactNode, Ref, RefObject } from "react";
import "./browser_dialog.css";

/** The fullscreen Browser surface owns the modal, trigger focus return, and nested controls. */
export function BrowserDialog({ children, closeRef, popupRef }: {
  children: ReactNode;
  closeRef: RefObject<HTMLButtonElement | null>;
  popupRef: RefObject<HTMLDivElement | null>;
}) {
  return <Dialog.Root>
    <Dialog.Trigger className="demo-icon-button" aria-label="Browser" title="Browser" data-success-toast-avoid>
      <Monitor size={20} aria-hidden="true" />
    </Dialog.Trigger>
    <Dialog.Portal>
      <Dialog.Backdrop className="browser-dialog-backdrop" forceRender />
      <Dialog.Popup className="browser-dialog" initialFocus={closeRef} ref={popupRef}>
        {children}
      </Dialog.Popup>
    </Dialog.Portal>
  </Dialog.Root>;
}

export function BrowserDialogTitle() {
  return <Dialog.Title className="browser-dialog-title">Browser</Dialog.Title>;
}

export function BrowserDialogClose({ buttonRef }: { buttonRef: Ref<HTMLButtonElement> }) {
  return <Dialog.Close ref={buttonRef} className="demo-icon-button" aria-label="Close browser" title="Close browser" data-success-toast-avoid>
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
