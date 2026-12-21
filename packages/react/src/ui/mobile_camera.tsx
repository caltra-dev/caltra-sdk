"use client";
import { memo, useEffect, useId, useLayoutEffect, useRef, useState, type TouchEvent } from "react";
import { CaltraLive, type CaltraLiveSnapshot } from "@caltra/client";
import { Maximize2Icon, MicIcon, MicOffIcon, Minimize2Icon, PhoneOffIcon, SwitchCameraIcon, VideoOffIcon, ZoomInIcon } from "lucide-react";
import { CameraPhotoFeedback } from "./camera_photo_feedback.js";
import { Button } from "./upstream/components/ui/button.js";
import { useThreadText } from "./upstream/lib/thread-i18n.js";

/** Keep the compact preview on desktops and in hosts without native modal support. */
export function useMobileCamera() {
  const [mobile, setMobile] = useState(false);
  useEffect(() => {
    if (!window.matchMedia || !window.HTMLDialogElement?.prototype.showModal) return;
    const media = window.matchMedia(CaltraLive.mobileCameraQuery);
    const update = () => setMobile(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  return mobile;
}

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

/** Only re-render for camera and control changes. The call's audio meter updates every frame. */
export const MobileCamera = memo(function MobileCamera({
  live, stream, notice, muted, cameraZoom: zoom, canSwitchCamera, playbackBlocked, photoCapture, claimPhotoAnimation,
}: Pick<CaltraLiveSnapshot, "muted" | "cameraZoom" | "canSwitchCamera" | "playbackBlocked" | "photoCapture"> & {
  live: CaltraLive; stream: MediaStream; notice: string | null; claimPhotoAnimation: (captureId: string) => boolean;
}) {
  const t = useThreadText();
  const [minimized, setMinimized] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const pinch = useRef<Pinch | undefined>(undefined);
  const [pinching, setPinching] = useState(false);
  const zoomId = useId();

  useLayoutEffect(() => {
    const modal = dialog.current;
    if (!modal) return;
    // The top layer escapes transformed or clipped chat containers while retaining scoped styles.
    modal.showModal();
    return () => modal.close();
  }, [minimized]);

  useEffect(() => {
    const element = video.current!;
    element.srcObject = stream;
    setPinching(false);
    return () => { element.srcObject = null; pinch.current = undefined; };
  }, [stream, minimized]);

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

  if (minimized) return (
    <div className="relative mx-auto h-24 w-20 rounded-xl">
      <Button autoFocus type="button" aria-label={t("Expand video")} onClick={() => setMinimized(false)}
        className="relative flex size-full overflow-hidden rounded-xl bg-black p-0 hover:bg-black">
        <video ref={video} muted playsInline autoPlay aria-label={t("Your camera")} className="size-full object-contain" />
        <Maximize2Icon className="absolute right-1 bottom-1 size-6 rounded-full bg-black/65 p-1 text-white" />
      </Button>
      <CameraPhotoFeedback layout="minimized" capture={photoCapture}
        onCancel={() => live.cancelPhotoCapture()} claimAnimation={claimPhotoAnimation} />
    </div>
  );

  const canReset = zoom && zoom.value !== 1 && zoom.min <= 1 && zoom.max >= 1;
  return (
    <dialog ref={dialog} aria-label={t("Live camera")}
      className="fixed inset-0 m-0 h-dvh max-h-none w-screen max-w-none overflow-hidden overscroll-none border-0 bg-black p-0 text-white"
      onCancel={event => {
        event.preventDefault();
        if (photoCapture?.status === "countdown") live.cancelPhotoCapture();
        else setMinimized(true);
      }}>
      <video ref={video} muted playsInline autoPlay aria-label={t("Your camera")}
        className="absolute inset-0 size-full object-contain" style={{ touchAction: zoom ? "none" : "auto" }}
        onTouchStart={start} onTouchMove={move} onTouchEnd={reset} onTouchCancel={reset} />
      <CameraPhotoFeedback layout="fullscreen" capture={photoCapture}
        onCancel={() => live.cancelPhotoCapture()} claimAnimation={claimPhotoAnimation} />
      <div className="caltra-camera-overlay">
        <div className="flex items-center justify-between gap-2">
          <Button type="button" size="icon" aria-label={t("Minimize video")} className={control}
            onClick={() => setMinimized(true)}><Minimize2Icon className="size-6" /></Button>
          {zoom && (pinching || zoom.value !== 1) && <div className="relative">
            <output id={zoomId} aria-label={t("Camera zoom")} aria-live="off"
              className="flex min-h-11 min-w-20 items-center justify-center gap-1.5 rounded-full bg-black/65 px-3 py-2 text-sm font-medium tabular-nums">
              <ZoomInIcon className="size-4" />{Math.round(zoom.value * 10) / 10}×
            </output>
            {canReset && <Button type="button" aria-label={t("Reset camera zoom")} aria-describedby={zoomId}
              onClick={() => live.setCameraZoom(1)}
              className="absolute inset-0 size-full rounded-full bg-transparent hover:bg-white/10 focus-visible:ring-2 focus-visible:ring-white" />}
          </div>}
        </div>
        <div className="flex flex-col items-center gap-4">
          {notice && <span role="alert" className="rounded-xl bg-black/75 px-4 py-2 text-center">{notice}</span>}
          {playbackBlocked && <Button type="button" className="min-h-11" onClick={() => void live.play()}>{t("Enable voice playback")}</Button>}
          <div className="flex flex-wrap justify-center gap-3">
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
          </div>
        </div>
      </div>
    </dialog>
  );
});
