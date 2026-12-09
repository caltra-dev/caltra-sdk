import { Dialog } from "@base-ui/react/dialog";
import { MessageSquare, Radio, X } from "lucide-react";
import type { ReactNode } from "react";

export const DemoChatsRoot = Dialog.Root;

export function DemoChatsButton() {
  return <Dialog.Trigger className="demo-toolbar-button" data-success-toast-avoid>
    <MessageSquare size={18} aria-hidden="true" />
    Chats
  </Dialog.Trigger>;
}

/** Keeps chat navigation modal without changing the layout or lifetime of the underlying Thread. */
export function DemoChatsDialog({ children, localStub }: { children: ReactNode; localStub: boolean }) {
  return <Dialog.Portal>
    {/* The toolbar dialogs share an ancestor root, so Base UI treats this backdrop as nested. */}
    <Dialog.Backdrop className="demo-chats-backdrop" forceRender />
    <Dialog.Popup className="demo-chats-drawer">
      <div className="demo-chats-header">
        <div className="brand-lockup">
          <span className="brand-mark"><Radio size={15} strokeWidth={2.5} aria-hidden="true" /></span>
          <div>
            <strong>CALTRA</strong>
            <span>SDK SIGNAL ROOM</span>
            <span>{localStub ? "LOCAL API STUB" : "REAL CALTRA API"}</span>
          </div>
        </div>
        <Dialog.Close className="demo-icon-button" aria-label="Close chats">
          <X size={20} aria-hidden="true" />
        </Dialog.Close>
      </div>
      <Dialog.Title>Chats</Dialog.Title>
      {children}
    </Dialog.Popup>
  </Dialog.Portal>;
}
