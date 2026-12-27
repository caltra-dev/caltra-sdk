"use client";
import { useLayoutEffect, useRef, type RefObject } from "react";

/** Keep one local viewfinder frame through stream replacement and layout changes.
 * The call owns its lifetime. Neither photo capture nor transmission reads this canvas. */
export function CameraConnection({ label, freeze, frozen, stream }: {
  label: string; freeze: boolean; frozen: RefObject<HTMLCanvasElement | null>; stream: MediaStream | null;
}) {
  const overlay = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const layer = overlay.current;
    if (!freeze || !layer) return;
    // Both the dialog and the floating self-view render this overlay beside the local video.
    const preview = layer.parentElement?.querySelector("video");
    const draw = () => {
      if (!frozen.current) {
        if (!preview || preview.readyState < preview.HAVE_CURRENT_DATA || !preview.videoWidth) return;
        const frame = layer.ownerDocument.createElement("canvas");
        frame.width = preview.videoWidth;
        frame.height = preview.videoHeight;
        const context = frame.getContext("2d");
        if (!context) return;
        try {
          context.drawImage(preview, 0, 0);
        } catch {
          // Devices can close between the ready-state check and the draw. Keep the dark fallback.
          return;
        }
        frozen.current = frame;
      }
      layer.prepend(frozen.current);
    };
    draw();
    if (!frozen.current) preview?.addEventListener("loadeddata", draw, { once: true });
    return () => {
      preview?.removeEventListener("loadeddata", draw);
      frozen.current?.remove();
    };
  }, [freeze, frozen, stream]);

  return <div className="caltra-camera-connection" ref={overlay} role="status">
    <span>{label}</span>
  </div>;
}
