import type { CaltraPhotoLocation } from "./types.js";

/** Reads a single fresh position after the shutter, within the photo's save budget. */
export class LivePhotoLocation {
  static read(capturedAt: string, budgetMs: number, signal: AbortSignal): Promise<CaltraPhotoLocation | undefined> {
    if (signal.aborted) return Promise.resolve(undefined);
    return new Promise(resolve => {
      const finish = (location?: CaltraPhotoLocation) => {
        clearTimeout(deadline);
        signal.removeEventListener("abort", onAbort);
        resolve(location);
      };
      const onAbort = () => finish();
      // The browser timeout excludes time waiting on its own permission dialog.
      const deadline = setTimeout(onAbort, budgetMs);
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        if (!navigator.geolocation) { finish(); return; }
        navigator.geolocation.getCurrentPosition(({ coords }) => {
          const { latitude, longitude, accuracy } = coords;
          if (!Number.isFinite(latitude) || Math.abs(latitude) > 90 ||
              !Number.isFinite(longitude) || Math.abs(longitude) > 180) { finish(); return; }
          finish({ latitude, longitude, accuracy_meters: Number.isFinite(accuracy) && accuracy >= 0 ? accuracy : null,
            captured_at: capturedAt, source: "device" });
        }, onAbort, { maximumAge: 0, timeout: budgetMs });
      } catch {
        finish();
      }
    });
  }
}
