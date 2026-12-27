"use client";
import { memo, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type TouchEvent } from "react";
import type { CaltraLive, CaltraLiveSnapshot } from "@caltra/client";
import { MaximizeIcon, MicIcon, MicOffIcon, Minimize2Icon, MinimizeIcon, PhoneOffIcon, SwitchCameraIcon, VideoOffIcon, ZoomInIcon } from "lucide-react";
import { CameraPhotoFeedback } from "./camera_photo_feedback.js";
import { ThreadPortalContainer } from "./upstream/lib/portal-container.js";
import { Button } from "./upstream/components/ui/button.js";
import { useThreadText } from "./upstream/lib/thread-i18n.js";

const control = "size-14 rounded-full bg-black/65 text-white hover:bg-black/80 focus-visible:ring-2 focus-visible:ring-white motion-reduce:transition-none";

function distance({ targetTouches }: TouchEvent<HTMLVideoElement>) {
  const [first, second] = [targetTouches[0], targetTouches[1]];
  return targetTouches.length === 2 && first && second
    ? Math.hypot(first.clientX - second.clientX, first.clientY - second.clientY) : 0;
}

type Pinch = { span: number; value: number };

function magnification(start: Pinch, span: number, min: number, max: number) {
  // Keep the normal distance ratio unless reaching the minimum would require
  // fingertips to overlap. Leave enough room to zoom all the way out in one motion.
  const gap = Math.min(40, start.span / 2);
  const value = span < start.span && start.span * min / start.value < gap
    ? min + (start.value - min) * (span - gap) / (start.span - gap)
    : start.value * span / start.span;
  return Math.max(min, Math.min(max, value));
}

/** Keep the same viewfinder and controls while moving between the chat and
 * the browser's top layer. The native modal is opened only for full screen. */
export const CallSurface = memo(function CallSurface({
  live, stream, notice, muted, cameraZoom: zoom, canSwitchCamera, playbackBlocked, photoCapture, claimPhotoAnimation,
  locationControl, networkToast, cameraConnection, host, view, fullscreenSupported, onMinimize, onViewChange, children,
}: Pick<CaltraLiveSnapshot, "muted" | "cameraZoom" | "canSwitchCamera" | "playbackBlocked" | "photoCapture"> & {
  live: CaltraLive; stream: MediaStream | null; notice: string | null; claimPhotoAnimation: (captureId: string) => boolean;
  locationControl?: ReactNode;
  networkToast?: ReactNode;
  cameraConnection?: ReactNode;
  host: HTMLElement | null; view: "expanded" | "fullscreen"; fullscreenSupported: boolean;
  onMinimize(): void; onViewChange(view: "expanded" | "fullscreen"): void; children: ReactNode;
}) {
  const t = useThreadText();
  const [dialog, setDialog] = useState<HTMLDialogElement | null>(null);
  const video = useRef<HTMLVideoElement>(null);
  const pinch = useRef<Pinch | undefined>(undefined);
  const [pinching, setPinching] = useState(false);
  const zoomId = useId();
  const minimizeButton = useRef<HTMLButtonElement>(null);
  const fullscreenButton = useRef<HTMLButtonElement>(null);
  const focusFullscreenButton = useRef(false);
  const lastFocused = useRef<Element | null>(null);
  const [fillsViewport, setFillsViewport] = useState(false);
  const hasVideo = !!stream || !!cameraConnection;
  const fullscreen = view === "fullscreen";

  useLayoutEffect(() => {
    if (!dialog) return;
    if (fullscreen) {
      // The top layer escapes transformed or clipped chat containers and retains scoped styles.
      try {
        dialog.showModal();
      } catch {
        onViewChange("expanded");
        return;
      }
    } else {
      dialog.open = true;
    }

    const focusTarget = focusFullscreenButton.current ? fullscreenButton.current : null;
    (focusTarget ?? minimizeButton.current)?.focus({ preventScroll: true });
    focusFullscreenButton.current = false;

    // The dialog is a sibling of the mounted conversation, which keeps its
    // scroll position and draft while the chat's own controls are unavailable.
    const content = fullscreen ? null : host?.querySelector(":scope > .caltra-chat__content");
    content?.setAttribute("inert", "");
    return () => {
      content?.removeAttribute("inert");
      if (fullscreen) dialog.close();
      else dialog.open = false;
    };
  }, [dialog, fullscreen, host, onViewChange]);

  useLayoutEffect(() => {
    const viewport = host?.ownerDocument.defaultView;
    if (!host || !viewport) return;
    const update = () => {
      const { left, top, right, bottom } = host.getBoundingClientRect();
      const width = host.ownerDocument.documentElement.clientWidth || viewport.innerWidth;
      const height = host.ownerDocument.documentElement.clientHeight || viewport.innerHeight;
      // Fractional pixels from layout or zoom should not expose an identical view.
      setFillsViewport([left, top, right - width, bottom - height].every(edge => Math.abs(edge) <= 1));
    };
    update();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(update);
    observer?.observe(host);
    viewport.addEventListener("resize", update);
    return () => {
      observer?.disconnect();
      viewport.removeEventListener("resize", update);
    };
  }, [host]);

  useLayoutEffect(() => {
    // Changes to the camera or viewport can remove a focused control. Keep
    // Escape available inside the dialog without stealing focus from the host.
    const document = dialog?.ownerDocument;
    if (document?.activeElement === document?.body && lastFocused.current?.isConnected === false) {
      minimizeButton.current?.focus({ preventScroll: true });
    }
  }, [dialog, hasVideo, fillsViewport]);

  useEffect(() => {
    const element = video.current;
    if (!element) return;
    element.srcObject = stream;
    setPinching(false);
    return () => { element.srcObject = null; pinch.current = undefined; };
  }, [stream]);

  const reset = () => { pinch.current = undefined; setPinching(false); };
  const start = (event: TouchEvent<HTMLVideoElement>) => {
    const span = distance(event);
    if (!span || !zoom) return reset();
    pinch.current = { span, value: zoom.value };
    setPinching(true);
  };
  const move = (event: TouchEvent<HTMLVideoElement>) => {
    const span = distance(event);
    const anchor = pinch.current;
    if (!zoom || !span || !anchor) return;
    const value = magnification(anchor, span, zoom.min, zoom.max);
    // Discard overshoot so reversing direction moves immediately. The 1× detent
    // does not change the anchor, allowing the same pinch to continue to 0.5×.
    if (value === zoom.min || value === zoom.max) pinch.current = { span, value };
    const snap = anchor.value !== 1 && value >= 0.95 && value <= 1.05 && zoom.min <= 1 && zoom.max >= 1;
    live.setCameraZoom(snap ? 1 : value);
  };

  const canReset = zoom && zoom.value !== 1 && zoom.min <= 1 && zoom.max >= 1;
  const escape = () => {
    if (photoCapture?.status === "countdown") live.cancelPhotoCapture();
    else onMinimize();
  };
  return (
    <dialog ref={setDialog} aria-label={hasVideo ? t("Live camera") : t("Live call")} aria-modal={fullscreen || undefined}
      data-live-view={view}
      className="caltra-live-call m-0 w-full max-w-full overflow-hidden overscroll-none border-0 bg-black p-0 text-white"
      onFocusCapture={event => { lastFocused.current = event.target; }}
      onKeyDown={event => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        // A portaled dialog still bubbles through the owning React tree.
        event.stopPropagation();
        if (fullscreen) return;
        event.preventDefault();
        escape();
      }}
      onCancel={event => {
        event.preventDefault();
        escape();
      }}>
      {stream && <video ref={video} muted playsInline autoPlay aria-label={t("Your camera")}
        className="absolute inset-0 size-full object-contain" style={{ touchAction: zoom ? "none" : "auto" }}
        onTouchStart={start} onTouchMove={move} onTouchEnd={reset} onTouchCancel={reset} />}
      {cameraConnection}
      {stream && <CameraPhotoFeedback layout="fullscreen" capture={photoCapture}
        onCancel={() => live.cancelPhotoCapture()} claimAnimation={claimPhotoAnimation} />}
      <div className="caltra-camera-overlay">
        <div className="flex flex-col items-center gap-2">
          <div className="flex w-full flex-wrap items-center justify-between gap-2">
            <Button ref={minimizeButton} type="button" size="icon" aria-label={hasVideo ? t("Minimize video") : t("Minimize call")} className={control}
              onClick={onMinimize}><Minimize2Icon className="size-6" /></Button>
            {zoom && (pinching || zoom.value !== 1) && <div className="relative">
              <output id={zoomId} aria-label={t("Camera zoom")} aria-live="off"
                className="flex min-h-11 min-w-20 items-center justify-center gap-1.5 rounded-full bg-black/65 px-3 py-2 text-sm font-medium tabular-nums">
                <ZoomInIcon className="size-4" />{Math.round(zoom.value * 10) / 10}×
              </output>
              {canReset && <Button type="button" aria-label={t("Reset camera zoom")} aria-describedby={zoomId}
                onClick={() => live.setCameraZoom(1)}
                className="absolute inset-0 size-full rounded-full bg-transparent hover:bg-white/10 focus-visible:ring-2 focus-visible:ring-white" />}
            </div>}
            {fullscreenSupported && !fillsViewport &&
              <Button ref={fullscreenButton} type="button" size="icon"
                aria-label={fullscreen ? t("Exit full screen") : t("Enter full screen")} className={`${control} ms-auto`}
                onClick={() => { focusFullscreenButton.current = true; onViewChange(fullscreen ? "expanded" : "fullscreen"); }}>
                {fullscreen ? <MinimizeIcon className="size-6" /> : <MaximizeIcon className="size-6" />}
              </Button>}
          </div>
          {locationControl}
        </div>
        <div>
          {/* The toast anchors above the controls while the voice signal is positioned by the full overlay. */}
          <div className="relative">{networkToast}</div>
          <div className="flex flex-col items-center gap-4">
            {notice && <span role="alert" className="rounded-xl bg-black/75 px-4 py-2 text-center">{notice}</span>}
            {playbackBlocked && <Button type="button" className="min-h-11" onClick={() => void live.play()}>{t("Enable voice playback")}</Button>}
            {hasVideo ? <div className="flex flex-wrap justify-center gap-3">
              <Button type="button" size="icon" aria-pressed={muted}
                aria-label={muted ? t("Turn the microphone on") : t("Turn the microphone off")}
                onClick={() => live.setMuted(!muted)} className={control + " aria-pressed:bg-white aria-pressed:text-black"}>
                {muted ? <MicOffIcon className="size-6" /> : <MicIcon className="size-6" />}
              </Button>
              {canSwitchCamera && <Button type="button" size="icon" aria-label={t("Switch camera")}
                onClick={() => void live.switchCamera()} className={control}><SwitchCameraIcon className="size-6" /></Button>}
              <Button type="button" size="icon" aria-label={t("Stop video")}
                onClick={() => live.stopVideo()} className={control}><VideoOffIcon className="size-6" /></Button>
              <Button type="button" size="icon" aria-label={t("End the call")}
                onClick={() => void live.stop()} className={control + " bg-red-600 hover:bg-red-700"}><PhoneOffIcon className="size-6" /></Button>
            </div> : <ThreadPortalContainer.Provider value={dialog}>{children}</ThreadPortalContainer.Provider>}
          </div>
        </div>
      </div>
    </dialog>
  );
});
