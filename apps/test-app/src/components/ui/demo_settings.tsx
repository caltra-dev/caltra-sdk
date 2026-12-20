import { Dialog } from "@base-ui/react/dialog";
import { Settings, X } from "lucide-react";
import type { ReactNode, Ref } from "react";

export const DemoSettingsRoot = Dialog.Root;

export function DemoSettingsBar({ children, settingsTriggerRef }: { children: ReactNode; settingsTriggerRef: Ref<HTMLButtonElement> }) {
  return <header className="demo-toolbar" data-success-toast-anchor>
    {children}
    <Dialog.Trigger ref={settingsTriggerRef} className="demo-icon-button" aria-label="Settings" data-success-toast-avoid>
      <Settings size={20} aria-hidden="true" />
    </Dialog.Trigger>
  </header>;
}

export function DemoSettingsDialog({ children }: { children: ReactNode }) {
  return <Dialog.Portal>
    <Dialog.Backdrop className="demo-settings-backdrop" />
    <Dialog.Popup className="demo-settings-popup">
      <div className="demo-settings-heading">
        <Dialog.Title>Settings</Dialog.Title>
        <Dialog.Close className="demo-icon-button" aria-label="Close settings">
          <X size={20} aria-hidden="true" />
        </Dialog.Close>
      </div>
      <div className="demo-controls">{children}</div>
    </Dialog.Popup>
  </Dialog.Portal>;
}
