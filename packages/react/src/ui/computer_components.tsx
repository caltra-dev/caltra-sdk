"use client";
import { ClipboardCopyIcon, ClipboardPasteIcon, LoaderCircleIcon, RefreshCwIcon } from "lucide-react";
import type { ComponentType, ReactNode } from "react";
import type { ComputerLiveViewLabels } from "./computer_live_view.js";
import { Button } from "./upstream/components/ui/button.js";
import { DialogDescription, DialogFooter, DialogTitle } from "./upstream/components/ui/dialog.js";

export interface ComputerAction {
  label: string;
  disabled: boolean;
  onClick(): void;
}

export interface ComputerHeaderProps {
  labels: ComputerLiveViewLabels;
  status?: string;
  control?: ComputerAction;
  changing: boolean;
  interactive: boolean;
  send: ComputerAction;
  copy: ComputerAction;
  headerEnd?: ReactNode;
  unstyled: boolean;
}

export interface ComputerNoticeProps {
  message: string;
  alert: boolean;
  refresh?: ComputerAction;
  unstyled: boolean;
}

export interface ComputerConfirmationProps {
  labels: ComputerLiveViewLabels;
  confirm(): void;
  cancel(): void;
  unstyled: boolean;
}

/** Presentation slots receive guarded actions. The SDK still owns the stream and input permissions. */
export interface ComputerLiveViewComponents {
  Header?: ComponentType<ComputerHeaderProps>;
  Notice?: ComponentType<ComputerNoticeProps>;
  Confirmation?: ComponentType<ComputerConfirmationProps>;
}

/** The same toolbar remains mounted during input handoff and before the first frame arrives. */
export function ComputerHeader({ labels, status, control, changing, send, copy, headerEnd, unstyled }: ComputerHeaderProps) {
  return <header className={unstyled ? undefined : "caltra-computer-header"}>
    <div>
      <strong>{labels.title}</strong>
      {status && <p role="status" title={status}>{status}</p>}
    </div>
    {control && (unstyled
      ? <button type="button" disabled={control.disabled} aria-busy={changing || undefined} onClick={control.onClick}>{control.label}</button>
      : <Button size="sm" type="button" className="caltra-computer-control"
          disabled={control.disabled} aria-busy={changing || undefined} onClick={control.onClick}>{control.label}</Button>)}
    <div className={unstyled ? undefined : "caltra-computer-actions"}>
      {control && [send, copy].map((action, index) => {
        const Icon = index === 0 ? ClipboardPasteIcon : ClipboardCopyIcon;
        return unstyled
          ? <button key={index} type="button" disabled={action.disabled} onClick={action.onClick}>{action.label}</button>
          : <Button key={index} size="icon" variant="ghost" type="button" aria-label={action.label} title={action.label}
              disabled={action.disabled} onClick={action.onClick}><Icon aria-hidden="true" /></Button>;
      })}
      {headerEnd}
    </div>
  </header>;
}

/** Non-interactive states share one announcement and an optional explicit retry. */
export function ComputerNotice({ message, alert, refresh, unstyled }: ComputerNoticeProps) {
  return <div className={unstyled ? undefined : "caltra-computer-notice"}>
    <p role={alert ? "alert" : "status"}>
      {!refresh && !unstyled && <LoaderCircleIcon className="mr-2 inline size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />}
      {message}
    </p>
    {refresh && (unstyled ? <button type="button" onClick={refresh.onClick}>{refresh.label}</button> :
      <Button size="sm" variant="outline" type="button" onClick={refresh.onClick}>
        <RefreshCwIcon aria-hidden="true" />{refresh.label}
      </Button>)}
  </div>;
}

/** Render the contents inside the viewer-owned focus trap and dismissal boundary. */
export function ComputerConfirmation({ labels, confirm, cancel, unstyled }: ComputerConfirmationProps) {
  if (unstyled) return <>
    <h2>{labels.confirmTitle}</h2>
    <p>{labels.confirmDescription}</p>
    <button type="button" onClick={cancel}>{labels.cancel}</button>
    <button type="button" onClick={confirm}>{labels.takeControl}</button>
  </>;
  return <>
    <DialogTitle>{labels.confirmTitle}</DialogTitle>
    <DialogDescription>{labels.confirmDescription}</DialogDescription>
    <DialogFooter>
      <Button type="button" variant="outline" onClick={cancel}>{labels.cancel}</Button>
      <Button type="button" onClick={confirm}>{labels.takeControl}</Button>
    </DialogFooter>
  </>;
}
