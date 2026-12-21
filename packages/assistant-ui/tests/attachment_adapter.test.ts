import { afterEach, describe, expect, it, vi } from "vitest";
import { CaltraAttachmentAdapter } from "../src/attachment_adapter.js";

// A synthetic JPEG EXIF block with north/west coordinates, horizontal error and an explicit time zone.
const gpsJpeg = "ffd8ffe100e145786966000049492a0008000000020069870400010000002600000025880400010000004400000000000000020003900200140000008600000011900200070000009a00000000000000050001000200020000004e0000000200050003000000a10000000300020002000000570000000400050003000000b90000001f00050001000000d100000000000000323032353a31303a31392031353a31303a3030002b30323a3030002e00000001000000030000000100000024000000010000000d000000010000000d0000000100000030000000010000000800000001000000ffd9";

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
describe("native attachment staging", () => {
  it("stages and uploads only the converted JPEG when photo conversion is enabled", async () => {
    const source = new File(["heic input"], "IMG_0175.HEIC", { type: "image/heic" });
    const jpeg = new Blob(["jpeg output"], { type: "image/jpeg" });
    const terminate = vi.fn();
    const postMessage = vi.fn();
    const nativeDecoder = vi.fn().mockRejectedValue(new Error("Codec unavailable"));
    vi.stubGlobal("createImageBitmap", nativeDecoder);
    vi.stubGlobal("Worker", class {
      onmessage?: (event: MessageEvent<{ jpeg: Blob }>) => void;
      terminate = terminate;
      postMessage(request: unknown) {
        postMessage(request);
        queueMicrotask(() => this.onmessage?.(new MessageEvent("message", { data: { jpeg } })));
      }
    });
    const session = {
      stageAttachment: vi.fn().mockResolvedValue({ attachment: { id: "photo", media_type: "image/jpeg" }, url: "https://storage.test/upload", headers: [] }),
      finalizeAttachment: vi.fn().mockResolvedValue({ id: "photo" }),
    };
    const upload = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", upload);
    const adapter = new CaltraAttachmentAdapter(session as never, 2048);
    const additions = adapter.add({ file: source });
    const pending = (await additions.next()).value!;
    const converted = pending.file!;
    expect(nativeDecoder).toHaveBeenCalledWith(source, { imageOrientation: "from-image" });
    expect(postMessage).toHaveBeenCalledWith({ file: source, maxLongEdge: 2048 });
    expect(terminate).toHaveBeenCalledOnce();
    expect(converted).toMatchObject({ name: "IMG_0175.jpg", type: "image/jpeg", size: jpeg.size });
    expect(session.stageAttachment).toHaveBeenCalledWith(converted);
    expect(pending).toMatchObject({ name: converted.name, contentType: converted.type });
    await additions.next();
    await additions.next();
    expect(upload).toHaveBeenCalledWith("https://storage.test/upload", expect.objectContaining({ body: converted }));
    expect(session.finalizeAttachment).toHaveBeenCalledWith("photo");
  });

  it("blocks send until upload and finalization, and sends only a reference", async () => {
    const file = new File(["secret answer"], "proof.txt", { type: "text/plain" });
    const session = { stageAttachment: vi.fn().mockResolvedValue({ attachment: { id: "file-id", media_type: "text/plain" }, url: "https://storage.test/upload", headers: [{ name: "Content-Type", value: "text/plain" }] }), finalizeAttachment: vi.fn().mockResolvedValue({ id: "file-id" }), removeAttachment: vi.fn() };
    const upload = vi.fn().mockResolvedValue({ ok: true }); vi.stubGlobal("fetch", upload);
    const adapter = new CaltraAttachmentAdapter(session as never);
    const additions = adapter.add({ file });
    const pending = (await additions.next()).value!;
    expect(adapter.isSendBlocked()).toBe(true);
    await expect(adapter.send(pending)).rejects.toThrow("Wait for the upload");
    const complete = (await additions.next()).value!;
    await additions.next();
    expect(session.finalizeAttachment).toHaveBeenCalledWith("file-id");
    expect(upload).toHaveBeenCalledWith("https://storage.test/upload", expect.objectContaining({ method: "PUT", body: file }));
    expect(adapter.isSendBlocked()).toBe(false);
    expect(await adapter.send(complete)).toMatchObject({ id: "file-id", content: [], status: { type: "complete" } });
  });

  it("uses only the explicitly approved source photo's EXIF and uploads the converted JPEG", async () => {
    const source = new File([Buffer.from(gpsJpeg, "hex")], "gallery.jpg", { type: "image/jpeg" });
    const jpeg = new Blob(["new jpeg"], { type: "image/jpeg" });
    vi.stubGlobal("createImageBitmap", async () => ({ width: 10, height: 10, close: vi.fn() }));
    vi.stubGlobal("document", { createElement: () => ({
      getContext: () => ({ drawImage: vi.fn() }), toBlob: (callback: BlobCallback) => callback(jpeg),
    }) });
    const fetchPhoto = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetchPhoto);
    const stageAttachment = vi.fn().mockResolvedValue({ attachment: { id: "image", media_type: "image/jpeg" },
      url: "https://storage.test/photo", headers: [] });
    const session = { stageAttachment, finalizeAttachment: vi.fn().mockResolvedValue({ id: "image" }) };
    const consent = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    const adapter = new CaltraAttachmentAdapter(session as never, 2048, consent);
    for (let upload = 0; upload < 2; upload++) {
      for await (const pending of adapter.add({ file: source })) expect(pending.file?.size).toBe(jpeg.size);
    }

    expect(stageAttachment.mock.calls[0]).toHaveLength(1);
    expect(stageAttachment.mock.calls[1]?.[1]).toEqual({
      latitude: expect.closeTo(46.06), longitude: expect.closeTo(-13.23), accuracy_meters: 8,
      source: "exif", captured_at: "2025-10-19T13:10:00.000Z",
    });
    const uploaded = fetchPhoto.mock.calls[1]?.[1].body as File;
    expect(await uploaded.text()).toBe(await jpeg.text());
  });

  it.each(["granted", "denied", "prompt", "missing", "unsupported", "timeout", "disabled"] as const)(
    "uploads a converted gallery JPEG and uses only already granted EXIF permission (%s)", async state => {
      const source = new File([Buffer.from(gpsJpeg, "hex")], "gallery.jpg", { type: "image/jpeg" });
      const jpeg = new Blob(["converted JPEG"], { type: "image/jpeg" });
      vi.stubGlobal("createImageBitmap", async () => ({ width: 10, height: 10, close: vi.fn() }));
      vi.stubGlobal("document", { createElement: () => ({
        getContext: () => ({ drawImage: vi.fn() }), toBlob: (callback: BlobCallback) => callback(jpeg),
      }) });
      const upload = vi.fn().mockResolvedValue({ ok: true });
      vi.stubGlobal("fetch", upload);
      const getCurrentPosition = vi.fn();
      let grant!: (permission: { state: PermissionState }) => void;
      const query = vi.fn(async () => {
        if (state === "unsupported") throw new TypeError("Unsupported permission name");
        if (state === "timeout" || state === "disabled") return await new Promise(resolve => { grant = resolve; });
        return { state };
      });
      vi.stubGlobal("navigator", { permissions: state === "missing" ? undefined : { query }, geolocation: { getCurrentPosition } });
      const stageAttachment = vi.fn().mockResolvedValue({ attachment: { id: "photo", media_type: "image/jpeg" },
        url: "https://storage.test/photo", headers: [] });
      const session = { stageAttachment, finalizeAttachment: vi.fn().mockResolvedValue({ id: "photo" }) };
      const adapter = new CaltraAttachmentAdapter(session as never);
      const enabled = new AbortController();
      adapter.configurePhotos(2048, undefined, enabled.signal);
      if (state === "timeout") vi.useFakeTimers();
      const uploadPhoto = async () => {
        for await (const pending of adapter.add({ file: source })) expect(pending.file?.size).toBe(jpeg.size);
      };
      const uploading = uploadPhoto();
      if (state === "timeout" || state === "disabled") {
        await vi.waitFor(() => expect(query).toHaveBeenCalledOnce());
        if (state === "timeout") await vi.advanceTimersByTimeAsync(1500);
        else enabled.abort();
        await uploading;
        grant({ state: "granted" });
      } else {
        await uploading;
      }

      if (state !== "missing") expect(query).toHaveBeenCalledExactlyOnceWith({ name: "geolocation" });
      expect(getCurrentPosition).not.toHaveBeenCalled();
      const converted = upload.mock.calls[0]?.[1].body as File;
      expect(await converted.text()).toBe(await jpeg.text());
      if (state === "granted") {
        expect(stageAttachment).toHaveBeenCalledExactlyOnceWith(converted, {
          latitude: expect.closeTo(46.06), longitude: expect.closeTo(-13.23), accuracy_meters: 8,
          source: "exif", captured_at: "2025-10-19T13:10:00.000Z",
        });
      } else {
        expect(stageAttachment).toHaveBeenCalledExactlyOnceWith(converted);
      }
    },
  );

  it("keeps failed uploads unsendable until removed", async () => {
    const session = { stageAttachment: vi.fn().mockResolvedValue({ attachment: { id: "failed", media_type: "text/plain" }, url: "https://storage.test/upload", headers: [] }), finalizeAttachment: vi.fn(), removeAttachment: vi.fn().mockResolvedValue({ id: "failed" }) };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false }));
    const adapter = new CaltraAttachmentAdapter(session as never);
    const additions = adapter.add({ file: new File(["a"], "a.txt") });
    const pending = (await additions.next()).value!;
    await expect(additions.next()).rejects.toThrow("Upload failed");
    expect(adapter.isSendBlocked()).toBe(true);
    expect(session.finalizeAttachment).not.toHaveBeenCalled();
    await adapter.remove(pending);
    expect(adapter.isSendBlocked()).toBe(false);
  });
});
