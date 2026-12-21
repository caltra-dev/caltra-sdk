import type { CaltraPhotoLocation } from "@caltra/client";

/** Reads the source photo locally before JPEG conversion removes its embedded metadata. */
export class GalleryPhotoLocation {
  static async read(file: File): Promise<CaltraPhotoLocation | undefined> {
    let cancelDeadline: (() => void) | undefined;
    const timeout = new Promise<undefined>(resolve => {
      const deadline = setTimeout(resolve, 1500);
      cancelDeadline = () => clearTimeout(deadline);
    });
    try {
      return await Promise.race([this.parse(file), timeout]);
    } finally {
      cancelDeadline?.();
    }
  }

  private static async parse(file: File): Promise<CaltraPhotoLocation | undefined> {
    try {
      // Native Node resolution exposes the CommonJS build through default,
      // while browser bundlers can select the package's ES module.
      const reader = await import("exifreader");
      const { load } = reader.default ?? reader;
      const { gps, exif } = await load(file, { expanded: true, async: true });
      const latitude = gps?.Latitude;
      const longitude = gps?.Longitude;
      if (typeof latitude !== "number" || !Number.isFinite(latitude) || Math.abs(latitude) > 90 ||
          typeof longitude !== "number" || !Number.isFinite(longitude) || Math.abs(longitude) > 180) return;

      const accuracy = exif?.GPSHPositioningError?.value;
      // EXIF describes the horizontal error as a fraction in meters.
      const meters = Array.isArray(accuracy) ? Number(accuracy[0]) / Number(accuracy[1]) : NaN;
      return {
        latitude, longitude, accuracy_meters: Number.isFinite(meters) && meters >= 0 ? meters : null,
        captured_at: this.captureTime(exif?.DateTimeOriginal?.value[0], exif?.OffsetTimeOriginal?.value[0]),
        source: "exif",
      };
    } catch {
      // Missing or malformed GPS tags must not fail the photo upload.
      return undefined;
    }
  }

  private static captureTime(date?: string, offset?: string): string | null {
    if (!date || !offset || !/^[+-](?:0\d|1\d|2[0-3]):[0-5]\d$/.test(offset)) return null;
    const match = /^(\d{4}):(\d{2}):(\d{2}) (\d{2}:\d{2}:\d{2})$/.exec(date);
    if (!match) return null;
    const timestamp = `${match[1]}-${match[2]}-${match[3]}T${match[4]}${offset}`;
    const parsed = Date.parse(timestamp);
    if (!Number.isFinite(parsed)) return null;
    const utc = timestamp.slice(0, -6);
    // Date.parse can roll a malformed EXIF day into the next month.
    const localClock = new Date(`${utc}Z`);
    if (localClock.toISOString().slice(0, 19) !== utc) return null;
    return new Date(parsed).toISOString();
  }
}
