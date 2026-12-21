"use client";

import type { CaltraLiveSnapshot } from "@caltra/client";
import { memo, useState } from "react";
import { Button } from "./upstream/components/ui/button.js";
import { useThreadText } from "./upstream/lib/thread-i18n.js";

const captureLabels = {
  countdown: "Taking photo in {count}",
  saving: "Saving photo…",
  saved: "Photo saved",
  failed: "Could not save photo",
  unconfirmed: "Photo save unconfirmed",
} as const;

/** The camera owns the capture and its lifetime. This overlay adds local feedback to the self-view. */
export const CameraPhotoFeedback = memo(function CameraPhotoFeedback({ capture, onCancel, claimAnimation, layout }: {
  capture: CaltraLiveSnapshot["photoCapture"];
  onCancel: () => void;
  claimAnimation: (captureId: string) => boolean;
  layout: "compact" | "fullscreen" | "minimized";
}) {
  const t = useThreadText();
  const countdown = capture?.status === "countdown";
  const message = capture ? t(captureLabels[capture.status], { count: capture.remaining }) : "";

  return <div className="caltra-camera-photo" data-layout={layout}>
    {countdown && <div className="caltra-camera-photo__countdown">
      <span className="caltra-camera-photo__count" aria-hidden="true">{capture.remaining}</span>
      <Button type="button" size="sm" variant="secondary" className="caltra-camera-photo__cancel"
        aria-label={t("Cancel photo")} onClick={onCancel}>{t("Cancel")}</Button>
    </div>}
    {capture?.previewUrl && <CapturedPhoto key={capture.id} url={capture.previewUrl}
      claimAnimation={() => claimAnimation(capture.id)} />}
    <span role="status" aria-live="polite" aria-atomic="true"
      className={capture && !countdown ? "caltra-camera-photo__status" : "sr-only"}>{message}</span>
  </div>;
});

/** Wait until the still is drawable so the flash and shrinking photo begin together. */
function CapturedPhoto({ url, claimAnimation }: { url: string; claimAnimation: () => boolean }) {
  const [appearance, setAppearance] = useState<"loading" | "animated" | "still">("loading");
  return <div className="caltra-camera-photo__shutter" data-loaded={appearance !== "loading" || undefined}
    data-animate={appearance === "animated" || undefined} aria-hidden="true">
    <img className="caltra-camera-photo__still" src={url} alt=""
      onLoad={() => setAppearance(claimAnimation() ? "animated" : "still")} />
    {appearance === "animated" && <span className="caltra-camera-photo__flash" />}
  </div>;
}
