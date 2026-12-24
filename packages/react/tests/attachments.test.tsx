// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CaltraSessionRuntime } from "@caltra/client";
import { CaltraChat } from "../src/ui/chat.js";
import { AttachmentSession, useAttachmentContent } from "../src/ui/attachment_content.js";

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollTo = vi.fn();
  URL.createObjectURL = vi.fn(() => "blob:preview");
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function fixture(mediaType: string, name: string, role: "user" | "assistant" = "user", text = "Read this") {
  return {
    getAttachmentSettings: vi.fn(async (): Promise<{ enabled: boolean; photo_location_enabled?: boolean }> => ({ enabled: true })),
    getSessionById: vi.fn(async () => ({ id: "session" })),
    openSessionEvents: vi.fn(async () => ({ async *[Symbol.asyncIterator]() { await new Promise(() => undefined); }, close: vi.fn(async () => undefined) })),
    listSessionMessages: vi.fn(async () => ({ data: [{ id: "sent", role, text, status: "completed", created_at: "2026-11-07T00:00:00Z",
      attachments: [{ id: "attachment", name, media_type: mediaType, size_bytes: 12 }] }], next_cursor: null })),
    downloadAttachment: vi.fn(async () => ({ url: "https://storage.test/initial" })),
  };
}

describe("sent attachment access", () => {
  it("uses native assistant image presentation and reauthorizes generated image downloads even with uploads disabled", async () => {
    const client = fixture("image/png", "generated.png", "assistant");
    client.getAttachmentSettings.mockResolvedValue({ enabled: false });
    const bytes = Promise.withResolvers<Response>();
    vi.stubGlobal("fetch", vi.fn(() => bytes.promise));
    const view = render(<CaltraChat client={client as never} sessionId="session" />);

    await screen.findByText("Loading attachment…");
    expect(view.container.querySelector('[data-slot="caltra-image-skeleton"]')).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Download generated.png" })).toBeNull();
    await act(async () => bytes.resolve(new Response(new Blob(["pixels"], { type: "image/png" }))));
    fireEvent.load(await screen.findByAltText("generated.png"));
    expect(await screen.findByRole("button", { name: "Click to zoom image" })).toBeTruthy();
    expect(screen.getByAltText("generated.png").getAttribute("src")).toBe("blob:preview");
    expect(view.container.querySelector('[data-role="assistant"] [data-slot="image-root"]')).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add Attachment" })).toBeNull();
    expect(client.downloadAttachment).toHaveBeenCalledExactlyOnceWith("session", "attachment");

    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    client.downloadAttachment.mockResolvedValueOnce({ url: "https://storage.test/reauthorized" });
    const download = await screen.findByRole("link", { name: "Download generated.png" });
    expect(download.closest('[data-slot="image-root"]')).toBeTruthy();
    expect(view.container.querySelector('[data-role="assistant"] [data-slot="file-root"]')).toBeNull();
    fireEvent.click(download);
    await waitFor(() => expect(click).toHaveBeenCalledOnce());
    expect(screen.queryByRole("dialog", { name: "Zoomed image" })).toBeNull();
    expect(client.downloadAttachment).toHaveBeenCalledTimes(2);
    view.unmount();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:preview");
  });

  it("retries authorization and decoding after an assistant image fails to load", async () => {
    const client = fixture("image/png", "generated.png", "assistant");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Blob(["pixels"], { type: "image/png" }))));
    render(<CaltraChat client={client as never} sessionId="session" />);
    fireEvent.error(await screen.findByAltText("generated.png"));
    expect(await screen.findByRole("alert")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(client.downloadAttachment).toHaveBeenCalledTimes(2));
    fireEvent.load(await screen.findByAltText("generated.png"));
    expect(await screen.findByRole("link", { name: "Download generated.png" })).toBeTruthy();
  });

  it("only offers gallery location when the host and server enable it", async () => {
    const client = fixture("text/plain", "saved.txt");
    const session = new CaltraSessionRuntime(client as never, "session");
    const label = "Include saved location with the next JPEG or HEIC photo";
    const view = render(<CaltraChat runtime={session} photoLocation />);
    await act(async () => { await session.refresh(); await session.refreshMetadata(); });
    expect(screen.queryByRole("checkbox", { name: label })).toBeNull();
    client.getAttachmentSettings.mockResolvedValue({ enabled: true, photo_location_enabled: true });
    await act(() => session.refreshMetadata());
    const checkbox = await screen.findByRole<HTMLInputElement>("checkbox", { name: label });
    expect(checkbox.checked).toBe(false);
    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(true);
    view.rerender(<CaltraChat runtime={session} />);
    expect(screen.queryByRole("checkbox", { name: label })).toBeNull();
    view.rerender(<CaltraChat runtime={session} photoLocation />);
    expect(screen.getByRole<HTMLInputElement>("checkbox", { name: label }).checked).toBe(false);
  });

  it("enables browser-managed Live location only in a visible and supported chat", async () => {
    const client = {
      ...fixture("text/plain", "saved.txt"),
      getLiveConnection: vi.fn(async () => ({ enabled: false })),
      startLiveConnection: vi.fn(), stopLiveConnection: vi.fn(),
    };
    const session = new CaltraSessionRuntime(client as never, "session");
    const automatic = vi.spyOn(session.live!, "setAutomaticPhotoLocation");
    const view = render(<CaltraChat runtime={session} photoLocation="automatic" />);
    await act(async () => { await session.refresh(); await session.refreshMetadata(); });
    expect(automatic).not.toHaveBeenCalled();
    client.getAttachmentSettings.mockResolvedValue({ enabled: true, photo_location_enabled: true });
    await act(() => session.refreshMetadata());
    expect(automatic).toHaveBeenLastCalledWith(true);
    expect(screen.getByRole("button", { name: "Add Attachment" })).toBeTruthy();
    expect(screen.queryByRole("checkbox", { name: /include saved location/i })).toBeNull();

    view.rerender(<CaltraChat runtime={session} photoLocation="automatic" hidden />);
    expect(automatic).toHaveBeenLastCalledWith(false);
    view.rerender(<CaltraChat runtime={session} photoLocation="automatic" />);
    expect(automatic).toHaveBeenLastCalledWith(true);
    client.getAttachmentSettings.mockResolvedValue({ enabled: false, photo_location_enabled: true });
    await act(() => session.refreshMetadata());
    expect(automatic).toHaveBeenLastCalledWith(false);
  });

  it("keeps an attachment upload and its draft intact when location is disabled and the chat reopened", async () => {
    const client = {
      ...fixture("text/plain", "saved.txt"),
      stageAttachment: vi.fn(async () => ({ attachment: { id: "draft", media_type: "text/plain" },
        url: "https://storage.test/draft", headers: [] })),
      finalizeAttachment: vi.fn(async () => ({ id: "draft" })),
      sendMessage: vi.fn(async () => ({ message_id: "sent", turn_id: "turn" })),
    };
    client.getAttachmentSettings.mockResolvedValue({ enabled: true, photo_location_enabled: true });
    const session = new CaltraSessionRuntime(client as never, "session");
    let finish!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(resolve => { finish = resolve; })));
    const view = render(<CaltraChat runtime={session} photoLocation />);
    try {
      await act(() => session.start());
      const file = new File(["draft"], "draft.txt", { type: "text/plain" });
      const composer = view.container.querySelector('[data-slot="aui_composer-shell"]')!;
      fireEvent.drop(composer, { dataTransfer: { files: [file], types: ["Files"] } });
      await waitFor(() => expect(finish).toBeTypeOf("function"));
      view.rerender(<CaltraChat runtime={session} hidden />);
      view.rerender(<CaltraChat runtime={session} />);
      fireEvent.change(screen.getByRole("textbox", { name: "Message input" }), { target: { value: "Read this" } });
      const send = screen.getByRole<HTMLButtonElement>("button", { name: "Send message" });
      expect(send.disabled).toBe(true);
      await act(async () => finish(new Response(null, { status: 204 })));
      await waitFor(() => expect(send.disabled).toBe(false));
      fireEvent.click(send);
      await waitFor(() => expect(client.sendMessage).toHaveBeenCalledWith("session", {
        text: "Read this", attachmentIds: ["draft"],
      }, expect.any(Function)));
      expect(client.finalizeAttachment).toHaveBeenCalledExactlyOnceWith("session", "draft");
    } finally {
      await session.stop();
    }
  });

  it("hides uploading until enabled and after disabling, preserving sent file downloads", async () => {
    const client = fixture("text/plain", "saved.txt");
    client.getAttachmentSettings.mockResolvedValue({ enabled: false });
    const session = new CaltraSessionRuntime(client as never, "session");
    render(<CaltraChat runtime={session} />);
    expect(session.getSnapshot().attachmentsEnabled).toBeUndefined();
    expect(screen.queryByRole("button", { name: "Add Attachment" })).toBeNull();
    await act(async () => { await session.refresh(); await session.refreshMetadata(); });
    expect(session.getSnapshot().attachmentsEnabled).toBe(false);
    expect(screen.queryByRole("button", { name: "Add Attachment" })).toBeNull();
    expect(await screen.findByRole("link", { name: "Download saved.txt" })).toBeTruthy();
    client.getAttachmentSettings.mockResolvedValue({ enabled: true });
    await act(() => session.refreshMetadata());
    expect(await screen.findByRole("button", { name: "Add Attachment" })).toBeTruthy();
    client.getAttachmentSettings.mockResolvedValue({ enabled: false });
    await act(() => session.refreshMetadata());
    expect(screen.queryByRole("button", { name: "Add Attachment" })).toBeNull();
    expect(screen.getByRole("link", { name: "Download saved.txt" })).toBeTruthy();
  });

  it.each([
    { url: new URL("/caltra-attachments/photo.jpg", window.location.href).href, credentials: "same-origin" },
    { url: "https://storage.test/initial", credentials: "omit" },
  ])("restores the image preview with credentials set to $credentials and releases its object URL", async ({ url, credentials }) => {
    const client = fixture("image/png", "diagram.png");
    client.downloadAttachment.mockResolvedValue({ url });
    client.getAttachmentSettings.mockResolvedValue({ enabled: false });
    const fetchImage = vi.fn(async () => ({ ok: true, blob: async () => new Blob(["pixels"]) }));
    vi.stubGlobal("fetch", fetchImage);
    const view = render(<CaltraChat client={client as never} sessionId="session" />);
    const preview = await screen.findByRole("button", { name: "Preview diagram.png" });
    expect(screen.queryByRole("button", { name: "Add Attachment" })).toBeNull();
    expect(client.downloadAttachment).toHaveBeenCalledWith("session", "attachment");
    expect(fetchImage).toHaveBeenCalledWith(url, expect.objectContaining({ credentials, cache: "no-store" }));
    fireEvent.click(preview);
    expect(await screen.findByRole("dialog", { name: "Preview diagram.png" })).toBeTruthy();
    expect(screen.getByAltText("Preview of diagram.png").getAttribute("src")).toBe("blob:preview");
    view.unmount();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:preview");
  });

  it("uses the native file downloader, reauthorizes clicks and recovers from revoked access", async () => {
    const client = fixture("application/pdf", "report.pdf");
    render(<CaltraChat client={client as never} sessionId="session" />);
    const link = await screen.findByRole("link", { name: "Download report.pdf" });
    expect(link.getAttribute("data-slot")).toBe("file-download");
    const downloads: { href: string; name: string }[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function () { downloads.push({ href: this.href, name: this.download }); });
    client.downloadAttachment.mockResolvedValueOnce({ url: "https://storage.test/fresh" });
    fireEvent.click(link);
    await waitFor(() => expect(downloads).toEqual([{ href: "https://storage.test/fresh", name: "report.pdf" }]));
    client.downloadAttachment.mockRejectedValueOnce(new Error("Revoked"));
    fireEvent.click(link);
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(downloads).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("link", { name: "Download report.pdf" })).toBeTruthy();
  });

  it("renders a saved Live photo as a user message with only an image attachment", async () => {
    const client = fixture("image/jpeg", "live-photo.jpg", "user", "");
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, blob: async () => new Blob(["pixels"]) })));
    render(<CaltraChat client={client as never} sessionId="session" />);
    const preview = await screen.findByRole("button", { name: "Preview live-photo.jpg" });
    expect(preview.closest('[data-slot="aui_user-message-root"]')).toBeTruthy();
    expect(client.downloadAttachment).toHaveBeenCalledWith("session", "attachment");
  });

  it("waits for publication and discards image responses after identity changes", async () => {
    let release!: (value: { url: string }) => void;
    const session = { downloadAttachment: vi.fn(() => new Promise<{ url: string }>(resolve => { release = resolve; })) } as unknown as CaltraSessionRuntime;
    const fetchImage = vi.fn(); vi.stubGlobal("fetch", fetchImage);
    const wrapper = ({ children }: { children: React.ReactNode }) => <AttachmentSession.Provider value={session}>{children}</AttachmentSession.Provider>;
    const hook = renderHook(({ pending }) => useAttachmentContent("id", "image/png", pending), { wrapper, initialProps: { pending: true } });
    expect(session.downloadAttachment).not.toHaveBeenCalled();
    hook.rerender({ pending: false });
    await waitFor(() => expect(session.downloadAttachment).toHaveBeenCalledOnce());
    hook.unmount();
    await act(async () => release({ url: "https://storage.test/late" }));
    expect(fetchImage).not.toHaveBeenCalled();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it("does not preview active file formats or download after the chat is closed", async () => {
    let release!: (value: { url: string }) => void;
    const session = { downloadAttachment: vi.fn().mockResolvedValueOnce({ url: "https://storage.test/svg" }).mockImplementationOnce(() => new Promise(resolve => { release = resolve; })) } as unknown as CaltraSessionRuntime;
    const fetchImage = vi.fn(); vi.stubGlobal("fetch", fetchImage);
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    const wrapper = ({ children }: { children: React.ReactNode }) => <AttachmentSession.Provider value={session}>{children}</AttachmentSession.Provider>;
    const hook = renderHook(() => useAttachmentContent("id", "image/svg+xml"), { wrapper });
    await waitFor(() => expect(hook.result.current.url).toBe("https://storage.test/svg"));
    expect(fetchImage).not.toHaveBeenCalled();
    let download!: Promise<void>;
    act(() => { download = hook.result.current.download("drawing.svg"); });
    hook.unmount();
    await act(async () => { release({ url: "https://storage.test/new" }); await download; });
    expect(click).not.toHaveBeenCalled();
  });
});
