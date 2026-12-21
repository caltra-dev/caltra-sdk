"use client";

import type { CaltraLiveSnapshot } from "@caltra/client";
import { useState } from "react";
import { Button } from "./upstream/components/ui/button.js";
import { useThreadText } from "./upstream/lib/thread-i18n.js";

/** The camera owns the capture and its lifetime. This overlay adds local feedback to the self-view. */
export function CameraPhotoFeedback({ capture, onCancel, layout }: {
  capture: CaltraLiveSnapshot["photoCapture"];
  onCancel: () => void;
  layout: "compact" | "fullscreen" | "minimized";
}) {
  const t = useThreadText();
  const countdown = capture?.status === "countdown";
  const message = capture ? {
    countdown: t("Taking photo in {count}", { count: capture.remaining }),
    saving: t("Saving photo…"),
    saved: t("Photo saved"),
    failed: t("Could not save photo"),
  }[capture.status] : "";

  return <div className="caltra-camera-photo" data-layout={layout}>
    {countdown && <div className="caltra-camera-photo__countdown">
      <span className="caltra-camera-photo__count" aria-hidden="true">{capture.remaining}</span>
      <Button type="button" size="sm" variant="secondary" className="caltra-camera-photo__cancel"
        aria-label={t("Cancel photo")} onClick={onCancel}>{t("Cancel")}</Button>
    </div>}
    {capture?.previewUrl && <CapturedPhoto key={capture.id} url={capture.previewUrl} />}
    <span role="status" aria-live="polite" aria-atomic="true"
      className={capture && !countdown ? "caltra-camera-photo__status" : "sr-only"}>{message}</span>
  </div>;
}

/** Wait until the still is drawable so the flash and shrinking photo begin together. */
function CapturedPhoto({ url }: { url: string }) {
  const [loaded, setLoaded] = useState(false);
  return <div className="caltra-camera-photo__shutter" data-loaded={loaded || undefined} aria-hidden="true">
    <img className="caltra-camera-photo__still" src={url} alt="" onLoad={() => setLoaded(true)} />
    {loaded && <span className="caltra-camera-photo__flash" />}
  </div>;
}
