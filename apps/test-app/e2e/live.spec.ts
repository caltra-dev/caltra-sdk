import { expect, test, type Locator, type Page } from "@playwright/test";
import type { CaltraLiveResponse } from "@caltra/client";

// Chromium's fake devices give a real microphone (a beep) and camera, so the SDK's AudioWorklet,
// relay WebSocket and JPEG capture run for real against the local stub relay.
test.use({
  launchOptions: { args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "--autoplay-policy=no-user-gesture-required"] },
  permissions: ["microphone", "camera"],
});

const session = "/?session=70000000-0000-4000-8000-000000000001";

async function selectView(page: Page, initial: "embedded" | "fullscreen", expandTo?: "expanded" | "fullscreen") {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const view = page.getByRole("combobox", { name: "Initial Live view" });
  await expect(view).toHaveValue("expanded");
  await view.selectOption(initial);
  const destination = page.getByRole("combobox", { name: "Expand to" });
  await expect(destination).toHaveValue("");
  if (expandTo) await destination.selectOption(expandTo);
  await page.getByRole("button", { name: "Close settings" }).click();
}

// A failed interaction must not leave the stub's single call running for the next test.
test.afterEach(async ({ page }, testInfo) => {
  if (testInfo.status !== "failed" && testInfo.status !== "timedOut") return;
  const end = page.getByRole("button", { name: "End the call" });
  if (await end.isVisible().catch(() => false)) await end.press("Enter", { timeout: 2_000 }).catch(() => undefined);
});

test("runs a stub Gemini Live call with camera and keeps voice controls independent", async ({ page }) => {
  test.skip(process.env.CALTRA_DEMO_MODE === "real", "Uses the local stub relay.");
  const relayFrames: number[] = [];
  const grantId = crypto.randomUUID();
  await page.route("**/sessions/*/live", async route => {
    if (route.request().method() !== "POST") return route.continue();
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), diagnostics: {
      enhanced_until: new Date(Date.now() + 60_000).toISOString(), grant_id: grantId, startup: true,
    } } });
  });
  await page.route("**/live/*/diagnostics", route => route.fulfill({ status: 204 }));
  page.on("websocket", socket => {
    if (!socket.url().endsWith("/relay")) return;
    socket.on("framesent", frame => { if (typeof frame.payload !== "string") relayFrames.push(frame.payload[0]!); });
  });
  await page.goto(session);
  await selectView(page, "embedded");
  const composer = page.locator(".aui-composer-root");
  const startup = page.waitForRequest("**/live/*/diagnostics");
  await composer.getByRole("button", { name: "Start Live", exact: true }).click();
  const video = page.getByRole("button", { name: "Start video" });
  await expect(video).toBeEnabled({ timeout: 15_000 });
  await expect(page.getByRole("button", { name: "Turn the microphone off" })).toBeEnabled();
  await video.click();
  await expect(page.getByLabel("Your camera")).toBeVisible();
  await expect(page.getByRole("checkbox", { name: /include location with live photos/i })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Stop video" })).toHaveAttribute("aria-pressed", "true");
  // Audio (0x01) and at least one camera frame (0x02) reach the relay.
  await expect.poll(() => relayFrames.includes(0x02), { timeout: 5_000 }).toBe(true);
  expect(relayFrames).toContain(0x01);
  const report = (await startup).postDataJSON();
  expect(report).toMatchObject({
    signal: "startup", grantId, transport: "relay", outcome: "ready",
    timings: { audioGraphMs: expect.any(Number), relayOpenMs: expect.any(Number), relayAcceptedMs: expect.any(Number),
      readyMs: expect.any(Number), firstOutboundMs: expect.any(Number), playbackMs: expect.any(Number) },
  });
  expect(report.timings.firstOutboundMs).toBeGreaterThanOrEqual(report.timings.readyMs);
  await page.getByRole("button", { name: "Turn the microphone off" }).click();
  await expect(page.getByRole("button", { name: "Stop video" })).toBeVisible();
  await page.getByRole("button", { name: "Stop video" }).click();
  await expect(page.getByLabel("Your camera")).toBeHidden();
  await page.getByRole("button", { name: "End the call" }).click();
  await expect(composer.getByRole("button", { name: "Start Live", exact: true })).toBeEnabled();
  await expect(page.locator(".caltra-live-network-toast > span")).toHaveCount(0);
  await expect(page.locator('.caltra-chat__connection[role="alert"]')).toHaveCount(0);
});

for (const view of ["embedded", "expanded", "fullscreen"] as const) test(`captures a Live photo in the ${view} camera`, async ({ page, context }) => {
  test.skip(process.env.CALTRA_DEMO_MODE === "real", "Uses the local stub relay.");
  const phone = view === "fullscreen";
  const floating = view === "embedded";
  await page.setViewportSize(phone ? { width: 390, height: 844 } : { width: 1280, height: 800 });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await context.grantPermissions(["camera", "microphone", "geolocation"]);
  await context.setGeolocation({ latitude: 46.06, longitude: 13.23, accuracy: 10 });
  const sessionId = session.split("=")[1]!;
  const attachmentId = crypto.randomUUID();
  const browserErrors: string[] = [];
  page.on("pageerror", error => browserErrors.push(error.message));
  let photo: { id: string; expires_at: string; countdown_seconds: number; filename: string } | undefined;
  let stages = 0;
  const geolocationReads = () => page.evaluate(() => (window as Window & { photoGeoReads: number }).photoGeoReads);

  // Simulate the server's photo hint while leaving Live startup, relay, and the camera on their normal path.
  await page.addInitScript(() => {
    const state = window as Window & { photoGeoReads: number };
    const getCurrentPosition = navigator.geolocation.getCurrentPosition.bind(navigator.geolocation);
    state.photoGeoReads = 0;
    navigator.geolocation.getCurrentPosition = (...args) => { state.photoGeoReads++; getCurrentPosition(...args); };
    const fetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input), location.href);
      if (!/\/sessions\/[^/]+\/events$/u.test(url.pathname)) return fetch(input, init);
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      if (signal?.aborted) return Promise.reject(signal.reason);
      let unsubscribe: () => void;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const encoder = new TextEncoder();
          const send = (event: Event) => controller.enqueue(encoder.encode((event as CustomEvent<string>).detail));
          const abort = () => { unsubscribe(); controller.close(); };
          unsubscribe = () => {
            window.removeEventListener("test-live-photo-event", send);
            signal?.removeEventListener("abort", abort);
          };
          controller.enqueue(encoder.encode(": connected\n\n"));
          window.addEventListener("test-live-photo-event", send);
          signal?.addEventListener("abort", abort, { once: true });
        },
        cancel() { unsubscribe(); },
      });
      return Promise.resolve(new Response(stream, { headers: {
        "content-type": "text/event-stream", "x-caltra-session-bootstrap": "1",
      } }));
    };
  });
  const attachments = { enabled: true, photo_location_enabled: true };
  await page.route("**/sessions/*/bootstrap?*", async route => {
    const response = await route.fetch();
    const bootstrap = await response.json();
    expect(route.request().headers().accept).toContain("application/vnd.caltra.photo-location.v1+json");
    await route.fulfill({ response, json: { ...bootstrap, attachments } });
  });
  await page.route("**/live", async route => {
    if (route.request().method() !== "GET" || !photo) return route.continue();
    const pending = photo;
    const response = await route.fetch();
    const view = await response.json();
    if (!view.connection) return route.fulfill({ response });
    expect(route.request().headers()["x-caltra-live-connection-id"]).toBe(view.connection.id);
    return route.fulfill({ response, json: { ...view, connection: { ...view.connection, photo_capture: pending } } });
  });
  await page.route("**/sessions/*/attachments", async route => {
    if (route.request().method() === "GET") {
      // Confirm location support on the same contract after stream admission.
      expect(route.request().headers().accept).toContain("application/vnd.caltra.photo-location.v1+json");
      return route.fulfill({ json: attachments });
    }
    if (route.request().method() !== "POST") return route.continue();
    stages++;
    const { photo_location, ...input } = route.request().postDataJSON();
    expect(input).toMatchObject({ name: "Live photo.jpg", media_type: "image/jpeg", size_bytes: expect.any(Number) });
    if (stages === 1) expect(photo_location).toBeUndefined();
    else expect(photo_location).toEqual({ latitude: 46.06, longitude: 13.23, accuracy_meters: 10,
      source: "device", captured_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/) });
    await route.fulfill({ status: 201, json: {
      attachment: { id: attachmentId, ...input },
      url: new URL("/test-live-photo-upload", route.request().url()).href,
      headers: [{ name: "content-type", value: "image/jpeg" }],
    } });
  });
  await page.route("**/test-live-photo-upload", async route => {
    expect(route.request().method()).toBe("PUT");
    expect(route.request().postDataBuffer()?.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    await route.fulfill({ status: 204 });
  });
  await page.route("**/attachments/*/finalize", route => route.fulfill({ json: { id: attachmentId } }));
  await page.route("**/live/*/photo-captures/*", route => route.fulfill({ status: 204 }));

  await page.goto(session);
  if (view !== "expanded") await selectView(page, view);
  const started = page.waitForRequest(request => request.method() === "POST" && request.url().endsWith("/live"));
  await page.getByRole("button", { name: "Start Live", exact: true }).click();
  const connectionId = (await started).postDataJSON().connection_id;
  await page.getByRole("button", { name: "Start video" }).click({ timeout: 15_000 });
  const preview = page.getByLabel("Your camera");
  await expect(preview).toBeVisible();
  await expect.poll(() => preview.evaluate((element: HTMLVideoElement) => element.videoWidth)).toBeGreaterThan(0);
  const camera = floating ? page.locator('[data-slot="voice-conversation-preview"]') : page.getByRole("dialog", { name: "Live camera" });
  const count = camera.locator(".caltra-camera-photo__count");
  const cancel = camera.getByRole("button", { name: "Cancel photo" });
  const announce = camera.getByRole("status");
  const still = camera.locator(".caltra-camera-photo__still");
  const locationName = "Include location with Live photos for this call";
  const location = (floating ? page : camera).getByRole("checkbox", { name: locationName });
  await expect(location).toBeVisible();
  await expect(location).not.toBeChecked();
  await location.check();
  expect(await geolocationReads()).toBe(0);

  let revision = 1;
  const requestPhoto = async (seconds: number) => {
    photo = { id: crypto.randomUUID(), countdown_seconds: seconds, filename: "Live photo.jpg",
      expires_at: new Date(Date.now() + 15_000).toISOString() };
    const data = { session_id: sessionId, connection_id: connectionId, state_revision: ++revision };
    const completed = page.waitForRequest(`**/photo-captures/${photo.id}`);
    await page.evaluate(detail => window.dispatchEvent(new CustomEvent("test-live-photo-event", { detail })),
      `event: session.live.updated\nid: ${photo.id}\ndata: ${JSON.stringify(data)}\n\n`);
    return { completed };
  };

  const declined = await requestPhoto(3);
  await expect(count).toHaveText("3");
  await shot(page, `photo-countdown-${view}`);
  if (phone) await cancel.click();
  else await cancel.press("Enter");
  expect((await declined.completed).postDataJSON()).toEqual({ error: "cancelled" });
  await expect(cancel).toBeHidden();
  await expect(still).toBeHidden();
  expect(stages).toBe(0);
  expect(await geolocationReads()).toBe(0);
  await location.uncheck();

  const delayed = await requestPhoto(3);
  // The countdown tracks the shutter deadline and may skip a rendered tick under browser load.
  await expect(count).toHaveText("3");
  expect((await delayed.completed).postDataJSON()).toEqual({ attachment_id: attachmentId });
  await expect(count).toBeHidden();
  await expect(announce).toHaveText("Photo saved");
  expect(await geolocationReads()).toBe(0);
  await expect(still).toBeVisible();
  await expect(still).toHaveCSS("animation-name", "caltra-photo-dock");
  await expect.poll(async () => (await still.boundingBox())!.width).toBeLessThan(floating ? 65 : phone ? 100 : 190);
  if (phone) {
    await expect.poll(() => still.evaluate((image: HTMLImageElement) =>
      Math.abs(image.clientWidth / image.clientHeight - image.naturalWidth / image.naturalHeight))).toBeLessThan(.02);
  }
  await shot(page, `photo-thumbnail-${view}`);
  if (phone) {
    // Minimize immediately while the three-second thumbnail is still visible.
    await page.keyboard.press("Escape");
    const docked = page.locator('[data-layout="minimized"] .caltra-camera-photo__still');
    await expect(docked).toBeVisible();
    await expect(docked).toHaveCSS("animation-name", "none");
    const floatingLocation = page.getByRole("checkbox", { name: locationName });
    await expect(floatingLocation).not.toBeChecked();
    await floatingLocation.check();
    await page.getByRole("button", { name: "Expand video" }).click();
    await expect(location).toBeChecked();
    expect(await geolocationReads()).toBe(0);
  }
  await expect(still).toBeHidden({ timeout: 5_000 });

  await page.emulateMedia({ reducedMotion: "reduce" });
  if (phone) await location.check();
  else {
    await location.press("Space");
    await expect(location).toBeChecked();
  }
  expect(await geolocationReads()).toBe(0);
  const instant = await requestPhoto(0);
  expect((await instant.completed).postDataJSON()).toEqual({ attachment_id: attachmentId });
  await expect(announce).toHaveText("Photo saved");
  await expect(cancel).toBeHidden();
  await expect(still).toBeVisible();
  await expect(still).toHaveCSS("animation-name", "none");
  expect(stages).toBe(2);
  expect(await geolocationReads()).toBe(1);
  // Let the final Live state refresh reach the stub and drain any in-flight fixtures before teardown.
  photo = undefined;
  await (floating ? page : camera).getByRole("button", { name: "End the call" }).click();
  await expect(page.getByRole("button", { name: "Start Live", exact: true })).toBeEnabled();
  await page.unrouteAll({ behavior: "wait" });
  expect(browserErrors).toEqual([]);
});

for (const { source, native, userStop } of [
  { source: "bootstrap", native: true, userStop: false },
  { source: "standalone", native: true, userStop: false },
  { source: "standalone", native: false, userStop: false },
  { source: "bootstrap", native: true, userStop: true },
] as const) test(userStop ? "keeps the WebRTC channel open for the provider to acknowledge stop"
  : `uses ${source} Live settings and reports a provider disconnect via ${native ? "the Live API" : "the preview fallback"}`, async ({ page }) => {
  test.skip(process.env.CALTRA_DEMO_MODE === "real", "Uses a loopback WebRTC peer.");
  await page.setViewportSize({ width: 375, height: 812 });
  let connectionId = "";
  let stopRequested = false;
  const grantId = crypto.randomUUID();
  let reports = 0;
  let standaloneReads = 0;
  const settings = { enabled: true, model: "gpt-live-1.2", transport: "webrtc", video: true };
  const stopResponse = () => ({ ...settings, connection: {
    id: connectionId, session_id: session.split("=")[1], status: userStop ? "ending" : "ended", state_revision: 2,
    created_at: new Date().toISOString(), connected_at: new Date().toISOString(),
    ended_at: userStop ? null : new Date().toISOString(), end_code: "user_stopped",
  } });
  page.on("request", request => { if (/\/(?:api\/live-diagnostics|live\/[^/]+\/diagnostics)$/u.test(request.url())) reports++; });
  // The stub only implements the relay. Answer the SDK's offer in this browser so
  // the actual WebRTC data channel and camera track exercise the GPT Live path.
  await page.route("**/sessions/*/bootstrap?*", async route => {
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    const bootstrap = await response.json();
    expect(route.request().headers()["x-caltra-live-transports"]).toBe("webrtc, relay, webrtc-dcid-4");
    const live = source === "bootstrap" ? {
      ...settings, connection: userStop && stopRequested ? stopResponse().connection : null, webrtc_data_channel_id: 4,
    } : null;
    await route.fulfill({ json: { ...bootstrap, live } });
  });
  await page.route("**/sessions/*/live", async route => {
    if (route.request().method() === "GET") {
      standaloneReads++;
      expect(route.request().headers()["x-caltra-live-transports"]).toBe("webrtc, relay");
      if (userStop && stopRequested) return route.fulfill({ json: stopResponse() });
      return route.fulfill({ json: { ...settings, connection: null,
        ...(native ? { webrtc_data_channel_id: 4 } : {}) } });
    }
    expect(standaloneReads).toBe(source === "bootstrap" ? 0 : 1);
    const { connection_id, sdp_offer } = route.request().postDataJSON();
    connectionId = connection_id;
    // The provider receives dcid independently from the browser's original SDP.
    const mapping = 'a=dcmap:4 label="oai-events"\r\n';
    expect(sdp_offer.endsWith(mapping)).toBe(native);
    const answer = await peer.evaluate(async (remote, sdp: string) => {
      await remote.pc.setRemoteDescription({ type: "offer", sdp });
      await remote.pc.setLocalDescription(await remote.pc.createAnswer());
      if (remote.pc.iceGatheringState !== "complete") await new Promise<void>(resolve => {
        remote.pc.onicegatheringstatechange = () => { if (remote.pc.iceGatheringState === "complete") resolve(); };
      });
      return remote.pc.localDescription!.sdp;
    }, native ? sdp_offer.slice(0, -mapping.length) : sdp_offer);
    const diagnostics = native ? { enhanced_until: new Date(Date.now() + 60_000).toISOString(), grant_id: grantId, startup: true, webrtc_startup: true } : undefined;
    await route.fulfill({ json: { ...settings, diagnostics, sdp_answer: answer, connection: {
      id: connectionId, session_id: session.split("=")[1], status: "active", state_revision: 1,
      created_at: new Date().toISOString(), connected_at: new Date().toISOString(), ended_at: null, end_code: null,
    } } });
  });
  await page.route("**/live/*/stop", route => {
    stopRequested = true;
    return route.fulfill({ json: stopResponse() });
  });
  await page.route("**/live/*/diagnostics", route => route.fulfill({ status: 204 }));
  await page.route("**/live/*/video-usage", route => route.fulfill({ status: 204 }));
  await page.goto(session);
  const providerDelayMs = native ? 500 : 0;
  const peer = await page.evaluateHandle(({delayMs, negotiated}) => {
    const remote = { pc: new RTCPeerConnection(), channel: null as RTCDataChannel | null, audio: new Audio() };
    // Chromium only decodes the received samples when a sink consumes the stream.
    remote.pc.ontrack = ({ track }) => {
      if (track.kind !== "audio") return;
      remote.audio.srcObject = new MediaStream([track]);
      void remote.audio.play();
    };
    const ready = (channel: RTCDataChannel) => {
      remote.channel = channel;
      // Separate a known provider wait from the actual loopback transport handshake.
      window.setTimeout(() => channel.send(JSON.stringify({ type: "session.started" })), delayMs);
    };
    if (negotiated) {
      const channel = remote.pc.createDataChannel("oai-events", { negotiated: true, id: 4 });
      channel.onopen = () => ready(channel);
    } else remote.pc.ondatachannel = ({ channel }) => ready(channel);
    return remote;
  }, {delayMs: providerDelayMs, negotiated: native});
  const start = page.locator(".aui-composer-root").getByRole("button", { name: "Start Live", exact: true });
  const startup = native ? page.waitForRequest("**/live/*/diagnostics") : undefined;
  await start.click();
  if (startup) {
    const report = (await startup).postDataJSON();
    expect(report).toMatchObject({
      signal: "startup", connectionId, grantId, transport: "webrtc", outcome: "ready",
      timings: { microphoneMs: expect.any(Number), offerMs: expect.any(Number), iceMs: expect.any(Number),
        fetchMs: expect.any(Number), responseMs: expect.any(Number), remoteDescriptionMs: expect.any(Number),
        iceConnectedMs: expect.any(Number), dtlsConnectedMs: expect.any(Number),
        dataChannelOpenMs: expect.any(Number), firstMessageMs: expect.any(Number),
        readyMs: expect.any(Number), firstOutboundMs: expect.any(Number) },
    });
    expect(report.timings.firstMessageMs - report.timings.dataChannelOpenMs).toBeGreaterThanOrEqual(providerDelayMs - 100);
    expect(report.timings.readyMs).toBeGreaterThanOrEqual(report.timings.firstMessageMs);
    expect(report.timings.readyMs).toBeGreaterThanOrEqual(report.timings.responseMs);
    expect(report.timings.fetchMs).toBeGreaterThanOrEqual(Math.max(report.timings.microphoneMs, report.timings.iceMs));
  }
  // A trackless offer can negotiate successfully even if the microphone was never
  // attached. Check that the other peer actually receives the fake microphone tone.
  await expect.poll(() => peer.evaluate(async remote => {
    const audio = remote.pc.getReceivers().find(receiver => receiver.track.kind === "audio");
    if (!audio) return false;
    const stats = await audio.getStats();
    let heard = false;
    stats.forEach(sample => {
      if (sample.type === "inbound-rtp" && sample.packetsReceived > 0 && sample.totalAudioEnergy > 0) heard = true;
    });
    return heard;
  }), { timeout: 5000 }).toBe(true);
  await page.getByRole("button", { name: "Start video" }).click({ timeout: 15_000 });
  const camera = page.getByRole("dialog", { name: "Live camera" });
  await expect(camera).toBeVisible();
  if (userStop) {
    const stopping = page.waitForResponse("**/live/*/stop");
    await camera.getByRole("button", { name: "End the call" }).click();
    expect((await stopping).ok()).toBe(true);
    await expect(camera).toBeHidden();
    const ending = page.getByRole("button", { name: "Ending Live call" });
    await expect(ending).toBeDisabled();
    await expect(ending).toHaveAttribute("aria-busy", "true");
    await expect(page.getByText("The previous Live call is still closing.", { exact: false })).toHaveCount(0);
    await peer.evaluate(remote => {
      remote.channel!.send(JSON.stringify({ type: "session.closed", event_id: "close-1", session: { id: "provider-session" } }));
    });
    const toast = page.getByText("Couldn’t confirm the call ended", { exact: true });
    await expect(toast).toBeVisible({ timeout: 20_000 });
    const retry = page.getByRole("button", { name: "Retry Live", exact: true });
    await expect(retry).toBeEnabled();
    await expect(retry).toHaveAttribute("aria-busy", "false");
    await expect(toast).toBeHidden({ timeout: 6_000 });
    await expect(page.getByText("The previous Live call is still closing.", { exact: false })).toHaveCount(0);
    await expect(page.locator('.caltra-chat__connection[role="alert"]')).toHaveCount(0);
    await expect(page.getByText("Live is active in another tab.")).toHaveCount(0);
    expect(reports).toBe(1);
    await peer.evaluate(remote => { remote.audio.pause(); remote.audio.srcObject = null; remote.pc.close(); });
    return;
  }
  const logged = page.waitForResponse(native ? "**/live/*/diagnostics" : "**/api/live-diagnostics", { timeout: 10_000 });
  await peer.evaluate(remote => remote.channel!.send(JSON.stringify({ type: "session.closed", detail: "private" })));
  const response = await logged;
  expect(response.status()).toBe(204);
  expect(response.request().postDataJSON()).toMatchObject({
    connectionId, signal: "provider-closed", video: "on", transport: "webrtc", channel: "open",
  });
  expect(response.request().postData()).not.toContain("private");
  if (native) {
    expect(response.request().postDataJSON().grantId).toBe(grantId);
    expect(response.request().postDataJSON().events).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "active" }), expect.objectContaining({ kind: "camera", video: "on" }),
      expect.objectContaining({ kind: "disconnect", peer: "connected" }),
    ]));
  } else expect(response.request().postDataJSON()).not.toHaveProperty("events");
  await expect(camera).toBeHidden();
  await expect(start).toBeEnabled();
  const alert = page.getByRole("alert");
  await expect(alert).toBeInViewport({ ratio: 1 });
  await expect(alert).toContainText(connectionId.slice(0, 8));
  expect(reports).toBe(native ? 2 : 1);
  await peer.evaluate(remote => { remote.audio.pause(); remote.audio.srcObject = null; remote.pc.close(); });
});

test("a Live call left ending in bootstrap shows a temporary notice and permits a manual recheck", async ({ page }) => {
  test.skip(process.env.CALTRA_DEMO_MODE === "real", "Supplies a stale close state through the local stub.");
  await page.setViewportSize({ width: 360, height: 700 });
  await page.clock.install();
  const settings = { enabled: true, model: "gpt-live-1.2", transport: "webrtc", video: false };
  const time = new Date().toISOString();
  const closing = {
    id: crypto.randomUUID(), session_id: session.split("=")[1]!, status: "ending", state_revision: 2,
    created_at: time, connected_at: time, ended_at: null, end_code: "user_stopped",
  } satisfies NonNullable<CaltraLiveResponse["connection"]>;
  let connection: CaltraLiveResponse["connection"] = closing;
  let reads = 0;
  let starts = 0;
  await page.route("**/sessions/*/bootstrap?*", async route => {
    const response = await route.fetch();
    const bootstrap = await response.json();
    await route.fulfill({ json: { ...bootstrap, live: { ...settings, connection } } });
  });
  await page.route("**/sessions/*/live", async route => {
    if (route.request().method() === "GET") {
      reads++;
      return route.fulfill({ json: { ...settings, connection } });
    }
    starts++;
    return route.fulfill({ status: 409, json: { code: "live_conflict" } });
  });

  await page.goto(session);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("combobox", { name: "Language" }).selectOption("it");
  await page.getByRole("combobox", { name: "Color mode" }).selectOption("dark");
  await page.getByRole("button", { name: "Close settings" }).click();
  const ending = page.getByRole("button", { name: "Chiusura della chiamata Live", exact: true });
  const retry = page.getByRole("button", { name: "Riprova Live", exact: true });
  const toast = page.locator(".caltra-live-network-toast");
  const notice = toast.getByText("Chiusura della chiamata non confermata", { exact: true });
  await expect(ending).toBeDisabled();
  await expect(ending).toHaveAttribute("aria-busy", "true");
  await expect(notice).toBeHidden();
  await page.clock.fastForward(15_000);
  await expect(notice).toBeInViewport({ ratio: 1, timeout: 20_000 });
  await expect(toast).toHaveAttribute("aria-live", "polite");
  await expect(notice).toHaveCSS("pointer-events", "none");
  await expect(retry).toBeEnabled();
  await expect(retry).toHaveAttribute("aria-busy", "false");
  await page.clock.fastForward(4_000);
  await expect(notice).toBeHidden({ timeout: 6_000 });

  const readsBeforeRecheck = reads;
  await retry.click();
  await expect.poll(() => reads).toBeGreaterThan(readsBeforeRecheck);
  await expect(retry).toBeEnabled();
  await expect(notice).toBeHidden();
  await expect(page.locator('.caltra-chat__connection[role="alert"]')).toHaveCount(0);
  expect(starts).toBe(0);

  connection = { ...closing, id: crypto.randomUUID(), status: "active", end_code: null };
  await retry.press("Enter");
  await expect(page.getByText("Live is active in another tab.", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Start Live", exact: true })).toBeDisabled();
  expect(starts).toBe(0);
});

async function expectCenteredVoiceSignal(call: Locator, end: Locator) {
  const signal = call.locator(".caltra-voice-signal");
  await expect(signal).toBeVisible();
  const [surface, orb, button] = await Promise.all([call.boundingBox(), signal.boundingBox(), end.boundingBox()]);
  expect(orb!.width).toBeGreaterThan(surface!.width * 0.3);
  expect(orb!.height).toBeCloseTo(orb!.width, 0);
  expect(orb!.x + orb!.width / 2).toBeCloseTo(surface!.x + surface!.width / 2, 0);
  expect(orb!.y + orb!.height / 2).toBeCloseTo(surface!.y + surface!.height / 2, 0);
  expect(orb!.y + orb!.height).toBeLessThan(button!.y);
}

for (const camera of [false, true]) test(`shows Live ${camera ? "camera" : "voice"} connection feedback through WebRTC handoff`, async ({ page }) => {
  test.skip(process.env.CALTRA_DEMO_MODE === "real", "Uses two loopback WebRTC peers.");
  await page.setViewportSize(camera ? { width: 390, height: 844 } : { width: 1024, height: 768 });
  if (!camera) await page.emulateMedia({ reducedMotion: "reduce" });
  const settings = { enabled: true, model: "gpt-live-1.2", transport: "webrtc", video: true, webrtc_data_channel_id: 4 };
  await page.route("**/sessions/*/bootstrap?*", async route => {
    const response = await route.fetch();
    await route.fulfill({ json: { ...await response.json(), live: { ...settings, connection: null } } });
  });
  await page.goto(session);
  // Save the actual SDK peer. Override only its reported connectivity so the browser
  // still negotiates media tracks and renders changing frames on the real screens.
  const loopback = await page.evaluateHandle(() => {
    const peers: RTCPeerConnection[] = [];
    const channels: RTCDataChannel[] = [];
    const original = RTCPeerConnection.prototype.setLocalDescription;
    RTCPeerConnection.prototype.setLocalDescription = function (description) {
      if (description?.type === "offer") peers.push(this);
      return original.call(this, description);
    };
    return { peers, channels };
  });
  let attempts = 0;
  let revision = 0;
  let stoppedId = "";
  const ended = (id: string) => ({
    id, session_id: session.split("=")[1], status: "ended", state_revision: ++revision,
    created_at: new Date().toISOString(), connected_at: new Date().toISOString(),
    ended_at: new Date().toISOString(), end_code: "user_stopped",
  });
  await page.route("**/sessions/*/live", async route => {
    if (route.request().method() === "GET") return route.fulfill({ json: { ...settings, connection: stoppedId ? ended(stoppedId) : null } });
    const { sdp_offer, connection_id } = route.request().postDataJSON();
    stoppedId = "";
    attempts++;
    const answer = await loopback.evaluate(async ({ channels }, offer: string) => {
      const remote = new RTCPeerConnection();
      channels.push(remote.createDataChannel("oai-events", { negotiated: true, id: 4 }));
      await remote.setRemoteDescription({ type: "offer", sdp: offer });
      await remote.setLocalDescription(await remote.createAnswer());
      if (remote.iceGatheringState !== "complete") await new Promise<void>(resolve => {
        remote.onicegatheringstatechange = () => { if (remote.iceGatheringState === "complete") resolve(); };
      });
      return remote.localDescription!.sdp;
    }, sdp_offer.replace(/a=dcmap:4 label="oai-events"\r\n$/u, ""));
    await route.fulfill({ json: { ...settings, sdp_answer: answer, connection: {
      ...ended(connection_id), status: "active", ended_at: null, end_code: null,
    } } });
  });
  await page.route("**/live/*/stop", route => {
    stoppedId = route.request().url().split("/").at(-2)!;
    return route.fulfill({ json: { stopped_by_request: true, connection: ended(stoppedId) } });
  });
  await page.route("**/live/*/diagnostics", route => route.fulfill({ status: 204 }));
  await page.route("**/live/*/video-usage", route => route.fulfill({ status: 204 }));

  const ready = async (index: number) => {
    await expect.poll(() => loopback.evaluate(({ channels }, i) => channels[i]?.readyState, index)).toBe("open");
    await loopback.evaluate(({ channels }, i) => channels[i]!.send(JSON.stringify({ type: "session.started" })), index);
  };
  const interrupt = (state: RTCPeerConnectionState) => loopback.evaluate(({ peers }, value) => {
    const peer = peers.at(-1)!;
    Object.defineProperty(peer, "connectionState", { configurable: true, value });
    peer.dispatchEvent(new Event("connectionstatechange"));
  }, state);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  if (camera) {
    await page.getByLabel("Start with video").check();
    await page.getByLabel("Initial Live view").selectOption("fullscreen");
  }
  await page.getByRole("button", { name: "Close settings" }).click();
  const start = page.locator(".aui-composer-root").getByRole("button", { name: "Start Live", exact: true });
  await start.click();
  const pending = page.locator(".caltra-voice-connection, .caltra-camera-connection");
  const canvas = pending.locator("canvas");
  const frame = () => canvas.evaluate((node: HTMLCanvasElement) => {
    const context = node.getContext("2d")!;
    const pixels = context.getImageData(0, 0, node.width, node.height).data;
    // A blank canvas or black video fallback is not a retained camera frame.
    let sum = 0;
    for (let i = 0; i < pixels.length; i += 64) sum += pixels[i]! + pixels[i + 1]! + pixels[i + 2]!;
    return sum;
  });
  const end = page.getByRole("button", { name: "End the call" });
  const signal = page.locator(".caltra-voice-signal");
  const voiceDot = signal.locator(".caltra-voice-signal__body");
  const hasRing = () => signal.evaluate(element => parseFloat(getComputedStyle(element, "::before").borderTopWidth) > 0);
  const dotBackground = () => voiceDot.evaluate(element => getComputedStyle(element).backgroundImage);
  const expectPendingDot = async () => {
    await expect(voiceDot.locator("svg")).toBeVisible();
    await expect(voiceDot).toHaveCSS("filter", "grayscale(1)");
    // The ring belongs to the outer signal and keeps its full color.
    await expect(signal).toHaveCSS("filter", "none");
    expect(await hasRing()).toBe(true);
  };
  await expect(pending).toHaveText("Connecting…");
  const initialBackground = camera ? undefined : await dotBackground();
  await page.getByRole("button", { name: "Turn the microphone off" }).click();
  await page.getByRole("button", { name: "Turn the microphone on" }).click();
  await expect(pending).toHaveAttribute("role", "status");
  await expect(end).toBeEnabled();
  if (camera) {
    await expect(page.getByRole("button", { name: "Stop video" })).toBeEnabled();
    await expect(pending).toHaveCSS("pointer-events", "none");
    await expect(pending).toBeInViewport({ ratio: 1 });
  } else {
    await expect(signal).toHaveAttribute("data-mode", "connecting");
    await expectPendingDot();
    expect(await signal.evaluate(element => getComputedStyle(element, "::before").animationName)).toBe("none");
    const [orb, caption, hangup] = await Promise.all([signal.boundingBox(), pending.boundingBox(), end.boundingBox()]);
    expect(caption!.y).toBeGreaterThanOrEqual(orb!.y + orb!.height * .9);
    expect(caption!.y + caption!.height).toBeLessThan(hangup!.y);
  }
  await ready(0);
  await expect(pending).toHaveCount(0);
  const preview = page.getByLabel("Your camera");
  if (camera) await expect.poll(() => preview.evaluate((video: HTMLVideoElement) => video.currentTime)).toBeGreaterThan(0);
  if (!camera) {
    expect(await dotBackground()).toBe(initialBackground);
    await expect(voiceDot).toHaveCSS("filter", "none");
    expect(await hasRing()).toBe(false);
    await interrupt("disconnected");
    await expect(pending).toHaveText("Reconnecting…");
    await expectPendingDot();
    expect(await dotBackground()).toBe(initialBackground);
    await interrupt("connected");
    await expect(pending).toHaveCount(0);
    await expect(voiceDot).toHaveCSS("filter", "none");
    expect(await hasRing()).toBe(false);
    expect(attempts).toBe(1);
  }
  await interrupt("disconnected");
  await expect(pending).toHaveText("Reconnecting…");
  await expect(page.locator(".caltra-live-network-toast > span")).toHaveCount(0);
  await page.getByRole("button", { name: "Turn the microphone off" }).click();
  const snapshot = camera ? await frame() : 0;
  if (camera) {
    expect(snapshot).toBeGreaterThan(0);
    const before = await preview.evaluate((video: HTMLVideoElement) => video.currentTime);
    await expect.poll(() => preview.evaluate((video: HTMLVideoElement) => video.currentTime)).toBeGreaterThan(before);
    expect(await frame()).toBe(snapshot);
  }
  await page.getByRole("button", { name: camera ? "Minimize video" : "Minimize call" }).click();
  await expect(pending).toBeInViewport({ ratio: 1 });
  if (camera) expect(await frame()).toBe(snapshot);
  await interrupt("failed");
  await expect.poll(() => attempts).toBe(2);
  await expect(pending).toHaveText("Reconnecting…");
  if (camera) expect(await frame()).toBe(snapshot);
  await page.getByRole("button", { name: camera ? "Expand video" : "Expand call" }).click();
  await expect(page.getByRole("button", { name: "Turn the microphone on" })).toBeEnabled();
  await ready(1);
  await expect(pending).toHaveCount(0);
  if (camera) await expect.poll(() => preview.evaluate((video: HTMLVideoElement) => video.currentTime)).toBeGreaterThan(0);
  await interrupt("disconnected");
  await expect(pending).toHaveText("Reconnecting…");
  if (camera) {
    await expect(canvas).toBeVisible();
    await page.getByRole("button", { name: "Stop video" }).click();
    await expect(page.locator(".caltra-camera-connection, video, canvas")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Start video" })).toBeDisabled();
  }
  await expect(page.locator(".caltra-voice-connection")).toHaveText("Reconnecting…");
  await end.press("Enter");
  await expect(pending).toHaveCount(0);
  await expect(start).toBeEnabled();
});

const recoveryScenarios = [
  { view: "expanded", brief: true },
  { view: "expanded", brief: false },
  { view: "fullscreen", brief: false },
] as const;

for (const { view, brief } of recoveryScenarios) test(`Live recovers from ${brief ? "a short offline switch without a notice" : "an offline startup with one transient notice"} in ${view} view`, async ({ page, context }) => {
  test.skip(process.env.CALTRA_DEMO_MODE === "real", "Uses a loopback WebRTC peer.");
  await page.setViewportSize({ width: 360, height: 700 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  const settings = { enabled: true, model: "gpt-live-1.2", transport: "webrtc", video: false, webrtc_data_channel_id: 4 };
  let connection: {
    id: string; session_id: string; status: string; state_revision: number; created_at: string; connected_at: string;
    ended_at: string | null; end_code: string | null;
  } | null = null;
  await page.route("**/sessions/*/bootstrap?*", async route => {
    const response = await route.fetch();
    const bootstrap = await response.json();
    await route.fulfill({ json: { ...bootstrap, live: { ...settings, connection } } });
  });
  await page.goto(session);
  const peer = await page.evaluateHandle(() => {
    const pc = new RTCPeerConnection();
    const channel = pc.createDataChannel("oai-events", { negotiated: true, id: 4 });
    channel.onopen = () => channel.send(JSON.stringify({ type: "session.started" }));
    return pc;
  });
  let posts = 0;
  await page.route("**/sessions/*/live", async route => {
    if (route.request().method() === "GET") return route.fulfill({ json: { ...settings, connection } });
    posts++;
    const { connection_id, sdp_offer } = route.request().postDataJSON();
    const answer = await peer.evaluate(async (pc, sdp: string) => {
      await pc.setRemoteDescription({ type: "offer", sdp });
      await pc.setLocalDescription(await pc.createAnswer());
      if (pc.iceGatheringState !== "complete") await new Promise<void>(resolve => {
        pc.onicegatheringstatechange = () => { if (pc.iceGatheringState === "complete") resolve(); };
      });
      return pc.localDescription!.sdp;
    }, sdp_offer.replace(/a=dcmap:4 label="oai-events"\r\n$/u, ""));
    const now = new Date().toISOString();
    connection = { id: connection_id, session_id: session.split("=")[1]!, status: "active", state_revision: 1,
      created_at: now, connected_at: now, ended_at: null, end_code: null };
    await route.fulfill({ json: { ...settings, connection, sdp_answer: answer } });
  });
  await page.route("**/live/*/stop", route => {
    connection = { ...connection!, status: "ended", state_revision: 2, ended_at: new Date().toISOString(), end_code: "user_stopped" };
    return route.fulfill({ json: { ...settings, connection } });
  });
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("combobox", { name: "Initial Live view" }).selectOption(view);
  await page.getByRole("combobox", { name: "Language" }).selectOption("it");
  await page.getByRole("combobox", { name: "Color mode" }).selectOption("dark");
  await page.getByRole("button", { name: "Close settings" }).click();
  const start = page.getByRole("button", { name: "Start Live", exact: true });
  await expect(start).toBeEnabled();
  const toastAppearances = await page.evaluateHandle(() => {
    const result: string[] = [];
    let previous: string | null | undefined;
    const observer = new MutationObserver(() => {
      const message = document.querySelector(".caltra-live-network-toast > span")?.textContent;
      if (message && message !== previous) result.push(message);
      previous = message;
    });
    observer.observe(document.body, { childList: true, subtree: true });
    return { result, observer };
  });
  await context.setOffline(true);
  try {
    await start.click();
    const call = page.getByRole("dialog", { name: "Chiamata in diretta" });
    await expect(call).toHaveAttribute("data-live-view", view);
    await expect(call.getByText("Connessione in corso…", { exact: true })).toBeVisible();
    const signal = call.locator(".caltra-voice-signal");
    const end = call.getByRole("button", { name: "Termina chiamata" });
    const notice = call.getByText("Sei offline", { exact: true });
    if (!brief) {
      await expect(notice).toBeInViewport({ ratio: 1 });
      await expect(notice).toHaveCSS("pointer-events", "none");
      const box = await notice.boundingBox();
      const endBox = await end.boundingBox();
      expect(box!.y + box!.height).toBeLessThan(endBox!.y);
      await expect(signal).toHaveAttribute("data-mode", "connecting");
      await expectCenteredVoiceSignal(call, end);
      expect(posts).toBe(0);
      await expect(notice).toBeHidden({ timeout: 6_000 });
      await expectCenteredVoiceSignal(call, end);
      expect(await end.boundingBox()).toEqual(endBox);
    }
    await context.setOffline(false);
    await expect(call.getByRole("button", { name: "Disattiva microfono" })).toBeEnabled({ timeout: 15_000 });
    await expect.poll(() => peer.evaluate(pc => pc.sctp?.state)).toBe("connected");
    await expect(signal).toHaveAttribute("data-mode", "listening");
    await expect(notice).toBeHidden();
    await expectCenteredVoiceSignal(call, end);
    expect(posts).toBe(1);
    expect(await toastAppearances.evaluate(({ result }) => result)).toEqual(brief ? [] : ["Sei offline"]);
    await expect(page.locator('.caltra-chat__connection[role="alert"]')).toHaveCount(0);
    await end.click();
    await expect(call).toBeHidden();
    await expect(page.getByText("Sei offline", { exact: true })).toHaveCount(0);
  } finally {
    await context.setOffline(false);
    await toastAppearances.evaluate(({ observer }) => observer.disconnect());
    await peer.evaluate(pc => pc.close());
    // Ending the call refreshes bootstrap. Let its route finish before Playwright closes the page.
    await page.unrouteAll({ behavior: "wait" });
  }
});

test("updates camera and speech settings for GPT Live in the demo", async ({ page }) => {
  test.skip(process.env.CALTRA_DEMO_MODE === "real", "Uses the local stub relay.");
  try {
    await page.goto(session);
    await page.getByRole("button", { name: "Settings" }).click();
    const model = page.getByRole("combobox", { name: "Live model" });
    await expect(model).toHaveValue("gemini-live-1");
    const runtime = page.getByText("Runtime reports:");
    await expect(runtime).toContainText("gemini-live-1");
    await model.selectOption("gemini-live-duplex-1");
    await expect(runtime).toContainText("gemini-live-duplex-1");
    await expect(page.getByRole("combobox", { name: "Speech eagerness" })).toHaveCount(0);
    await model.selectOption("gpt-live-1.2");
    await expect(runtime).toContainText("gpt-live-1.2");
    const camera = page.getByRole("checkbox", { name: "Allow camera" });
    // The checkbox reflects the server's acknowledgement of each settings update.
    await camera.click();
    await expect(camera).not.toBeChecked();
    await expect(runtime).toContainText("voice only");
    await camera.click();
    await expect(camera).toBeChecked();
    await expect(runtime).toContainText("camera available");
    const eagerness = page.getByRole("combobox", { name: "Speech eagerness" });
    await eagerness.selectOption("low");
    await expect(eagerness).toHaveValue("low");
    await expect(eagerness).toBeEnabled();
    await page.getByRole("button", { name: "Close settings" }).click();
    await page.locator(".aui-composer-root").getByRole("button", { name: "Start Live", exact: true }).click();
    // The stub refuses WebRTC; WebRTC's own close handling may replace the stub's message with "connection was lost".
    await expect(page.getByRole("alert")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole("button", { name: "Start video" })).toHaveCount(0);
    await page.getByRole("button", { name: "Settings" }).click();
    await model.selectOption("gemini-live-1");
    await expect(runtime).toContainText("gemini-live-1");
    await expect(camera).toBeEnabled();
  } finally {
    const reset = await page.request.put("/demo/stub/api/live-settings", {
      data: { liveModel: "gemini-live-1", videoEnabled: true, speechEagerness: "medium" },
    });
    expect(reset.ok()).toBe(true);
  }
});

for (const viewport of [{ width: 1280, height: 800 }, { width: 768, height: 1024 }, { width: 360, height: 800 }, { width: 430, height: 932 }, { width: 320, height: 568 }]) {
  test(`floats the camera and call controls over the transcript at ${viewport.width} px`, async ({ page }) => {
    test.skip(process.env.CALTRA_DEMO_MODE === "real", "Uses the local stub relay.");
    await page.setViewportSize(viewport);
    await page.goto(session);
    const composer = page.locator(".aui-composer-root");
    const start = composer.getByRole("button", { name: "Start Live", exact: true });
    await expect(start).toBeVisible();
    const footer = page.locator(".aui-thread-viewport-footer");
    const before = await footer.boundingBox();
    await start.click();
    const voice = page.getByRole("dialog", { name: "Live call" });
    await expect(voice).toBeVisible();
    const host = page.locator(".caltra-chat");
    await expect(voice).toHaveAttribute("data-live-view", "expanded");
    expect(await voice.boundingBox()).toEqual(await host.boundingBox());
    const video = page.getByRole("button", { name: "Start video" });
    await expect(video).toBeEnabled({ timeout: 15_000 });
    if (viewport.width === 1280) await shot(page, "expanded-audio");
    await video.click();
    const dialog = page.getByRole("dialog", { name: "Live camera" });
    await expect(dialog.getByLabel("Your camera")).toBeVisible();
    expect(await dialog.boundingBox()).toEqual(await host.boundingBox());
    await dialog.getByRole("button", { name: "Enter full screen" }).click();
    await expect(dialog).toHaveAttribute("data-live-view", "fullscreen");
    expect(await dialog.boundingBox()).toEqual({ x: 0, y: 0, ...viewport });
    expect((await dialog.getByRole("button", { name: "End the call" }).boundingBox())!.y).toBeGreaterThan(viewport.height * 0.7);
    await shot(page, `fullscreen-${viewport.width}`);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: "Expand video" })).toBeFocused();
    await expect(dialog).toBeHidden();
    if (viewport.width === 1280) {
      // Without an explicit target, restore the last view used during this call.
      await page.getByRole("button", { name: "Expand video" }).click();
      await expect(dialog).toHaveAttribute("data-live-view", "fullscreen");
      await dialog.getByRole("button", { name: "Minimize video" }).click();
    }
    const preview = page.getByLabel("Your camera");
    await expect(preview).toBeVisible();
    const camera = page.locator(".caltra-live-position");
    const box = (await camera.boundingBox())!;
    const controls = page.locator('[data-slot="voice-conversation"]');
    const bar = (await controls.boundingBox())!;
    const transcript = page.locator('[data-slot="aui_thread-viewport"]');
    const bounds = (await transcript.boundingBox())!;
    expect(await footer.boundingBox()).toEqual(before);
    expect(box.y).toBeCloseTo(bounds.y + 8, 0);
    expect(box.x + box.width).toBeCloseTo(bounds.x + bounds.width - 16, 0);
    const feed = (await preview.boundingBox())!;
    expect(feed.y + feed.height).toBeLessThan(bar.y);
    expect(bar.x + bar.width / 2).toBeCloseTo(feed.x + feed.width / 2, 0);
    expect(bar.y + bar.height).toBeLessThan(before!.y);
    expect(await transcript.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    await shot(page, `preview-${viewport.width}`);

    // An uncovered point should still scroll the transcript. Both overlays stay put.
    await page.mouse.move(bounds.x + 30, bounds.y + bounds.height / 2);
    await page.mouse.wheel(0, -320);
    const jump = page.getByRole("button", { name: "Scroll to bottom" });
    await expect(jump).toBeVisible();
    expect((await jump.boundingBox())!.y).toBeGreaterThan(bar.y + bar.height);
    expect(await controls.boundingBox()).toEqual(bar);
    expect(await camera.boundingBox()).toEqual(box);
    await jump.click();
    await expect(jump).toBeHidden();
    await page.getByRole("button", { name: "End the call" }).click();
    await expect(camera).toHaveCount(0);
    await expect(controls).toHaveCount(0);
  });
}

test("expands inside the chat independently of fullscreen startup and leaves the host interactive", async ({ page }) => {
  test.skip(process.env.CALTRA_DEMO_MODE === "real", "Uses the local stub relay.");
  const viewport = { width: 1120, height: 800 };
  await page.setViewportSize(viewport);
  await page.goto(session);
  await page.addStyleTag({ content: ".chat-shell { width: 480px; justify-self: end; zoom: 1.25; }" });
  await selectView(page, "fullscreen", "expanded");
  const host = page.locator(".caltra-chat");
  const input = page.getByRole("textbox", { name: "Message input" });
  await input.fill("Keep this draft");
  await page.getByRole("button", { name: "Start Live", exact: true }).click();
  const call = page.getByRole("dialog", { name: "Live call" });
  await expect(call).toHaveAttribute("data-live-view", "fullscreen");
  expect(await call.boundingBox()).toEqual({ x: 0, y: 0, ...viewport });
  await call.getByRole("button", { name: "Turn the microphone off" }).click();
  await call.getByRole("button", { name: "Minimize call" }).click();
  await page.getByRole("button", { name: "Expand call" }).click();
  await expect(call).toHaveAttribute("data-live-view", "expanded");
  expect(await call.boundingBox()).toEqual(await host.boundingBox());
  // The draft stays mounted, but the covered input cannot take keyboard focus.
  const draft = host.locator(".aui-composer-input");
  await draft.evaluate(el => el.focus());
  await expect(draft).not.toBeFocused();
  await expect(call.getByRole("button", { name: "Turn the microphone on" })).toBeVisible();
  await shot(page, "expanded-panel");

  // Host shortcuts and dialogs must work without dismissing a call in the chat.
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
  await page.getByRole("button", { name: "Close settings" }).hover();
  await page.keyboard.press("Escape");
  await expect(call).toBeVisible();
  await call.getByRole("button", { name: "Start video" }).click();
  const camera = page.getByRole("dialog", { name: "Live camera" });
  await expect(camera).toHaveAttribute("data-live-view", "expanded");
  expect(await camera.boundingBox()).toEqual(await host.boundingBox());
  await shot(page, "expanded-camera");
  await camera.getByRole("button", { name: "Enter full screen" }).click();
  await expect(camera).toHaveAttribute("data-live-view", "fullscreen");
  expect(await camera.boundingBox()).toEqual({ x: 0, y: 0, ...viewport });
  await camera.getByRole("button", { name: "Exit full screen" }).click();
  await expect(camera).toHaveAttribute("data-live-view", "expanded");
  expect(await camera.boundingBox()).toEqual(await host.boundingBox());
  await expect(camera.getByRole("button", { name: "Turn the microphone on" })).toBeVisible();

  // A chat occupying the viewport needs no duplicate full screen action.
  const fill = await page.addStyleTag({ content: ".chat-shell { position: fixed; inset: 0; width: auto; justify-self: stretch; zoom: 1; }" });
  await expect.poll(() => host.boundingBox()).toEqual({ x: 0, y: 0, ...viewport });
  const toggle = camera.getByRole("button", { name: "Enter full screen" });
  await expect(toggle).toHaveCount(0);
  await fill.evaluate(element => element.remove());
  await expect(toggle).toBeVisible();
  await toggle.press("Escape");
  await expect(input).toHaveValue("Keep this draft");
  await page.getByRole("button", { name: "End the call" }).click();
});

test("snaps video and controls together at all nine positions inside a scaled assistant panel", async ({ page }) => {
  test.skip(process.env.CALTRA_DEMO_MODE === "real", "Uses the local stub relay.");
  await page.setViewportSize({ width: 1120, height: 800 });
  await page.goto(session);
  // Reproduce an embedded assistant panel with host-provided UI scaling.
  await page.addStyleTag({ content: ".chat-shell { width: 480px; justify-self: end; zoom: 1.25; }" });
  await selectView(page, "embedded", "fullscreen");
  await page.getByRole("button", { name: "Start Live", exact: true }).click();
  await expect(page.getByRole("button", { name: "Expand call" })).toBeVisible();
  await page.getByRole("button", { name: "Start video" }).click({ timeout: 15_000 });
  const camera = page.locator(".caltra-live-position");
  await expect(page.getByLabel("Your camera")).toBeVisible();
  const area = page.locator(".caltra-live-overlay");
  const controls = page.locator('[data-slot="voice-conversation"]');
  await expect(page.getByRole("button", { name: "Expand video" })).toBeInViewport({ ratio: 1 });
  await camera.evaluate(el => Promise.all(el.getAnimations().map(animation => animation.finished)));
  const region = (await area.boundingBox())!;
  const transcript = page.locator('[data-slot="aui_thread-viewport"]');
  await shot(page, "scaled-panel");
  // Measure from an intentional reading position after the initial scroll has settled.
  await transcript.evaluate(el => el.scrollBy({ top: -256, behavior: "instant" }));
  await expect(page.getByRole("button", { name: "Scroll to bottom" })).toBeVisible();
  const scroll = await transcript.evaluate(el => el.scrollTop);
  for (const y of [0, 0.5, 1]) for (const x of [0, 0.5, 1]) {
    const box = (await camera.boundingBox())!;
    const left = region.x + x * (region.width - box.width);
    const top = region.y + y * (region.height - box.height);
    const grabY = 48;
    await page.mouse.move(box.x + box.width / 2, box.y + grabY);
    await page.mouse.down();
    // Release off the exact target to distinguish snapping from free positioning.
    const dx = x === 1 ? -17 : 17;
    const dy = y === 1 ? -11 : 11;
    await page.mouse.move(left + box.width / 2 + dx, top + grabY + dy, { steps: 4 });
    const moving = (await camera.boundingBox())!;
    expect(Math.hypot(moving.x - left - dx, moving.y - top - dy)).toBeLessThan(2);
    await page.mouse.up();
    await expect.poll(async () => {
      const current = (await camera.boundingBox())!;
      return Math.hypot(current.x - left, current.y - top);
    }).toBeLessThan(1);
    const bar = (await controls.boundingBox())!;
    const feed = (await page.getByLabel("Your camera").boundingBox())!;
    expect(Math.abs(feed.x + feed.width / 2 - bar.x - bar.width / 2)).toBeLessThan(1);
    expect(bar.y - (feed.y + feed.height)).toBeCloseTo(7.5, 0);
    expect(await transcript.evaluate(el => el.scrollTop), `scroll after snap to ${x},${y}`).toBe(scroll);
  }
  await camera.press("ArrowLeft");
  await camera.press("ArrowUp");
  await page.setViewportSize({ width: 840, height: 520 });
  await expect.poll(async () => {
    const resized = (await area.boundingBox())!;
    const box = (await camera.boundingBox())!;
    return Math.hypot(box.x + box.width / 2 - resized.x - resized.width / 2,
      box.y + box.height / 2 - resized.y - resized.height / 2);
  }).toBeLessThan(1);
  await page.getByRole("button", { name: "Stop video" }).click();
  await expect(page.getByRole("button", { name: "Expand call" })).toBeVisible();
  const orb = (await page.locator(".caltra-voice-signal").boundingBox())!;
  const resized = (await area.boundingBox())!;
  await page.mouse.move(orb.x + orb.width / 2, orb.y + orb.height / 2);
  await page.mouse.down();
  await page.mouse.move(resized.x + 16, resized.y + 16, { steps: 5 });
  await page.mouse.up();
  await expect.poll(async () => (await camera.boundingBox())!.x).toBeCloseTo((await area.boundingBox())!.x, 0);
  await page.getByRole("button", { name: "Expand call" }).click();
  const fullscreen = page.getByRole("dialog", { name: "Live call" });
  await expect(fullscreen).toBeVisible();
  expect(await fullscreen.boundingBox()).toEqual({ x: 0, y: 0, width: 840, height: 520 });
  await expect(fullscreen.getByRole("button", { name: "End the call" })).toBeInViewport({ ratio: 1 });
  await page.getByRole("button", { name: "End the call" }).click();
});

test.describe("phone camera", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test("prefers an ultrawide-capable rear input and pinches past 1× when the browser exposes it", async ({ page }) => {
    test.skip(process.env.CALTRA_DEMO_MODE === "real", "Uses the local stub relay.");
    await page.addInitScript(() => {
      const devices = navigator.mediaDevices;
      const original = devices.getUserMedia.bind(devices);
      const camera = (deviceId: string, facing: string, min: number) => ({
        kind: "videoinput", deviceId,
        getCapabilities: () => ({ facingMode: [facing], zoom: { min, max: 4, step: 0.1 } }),
      });
      const inputs = [camera("front", "user", 0.5), camera("back", "environment", 1), camera("wide", "environment", 0.5)];
      devices.enumerateDevices = async () => inputs as unknown as MediaDeviceInfo[];
      devices.getUserMedia = async constraints => {
        if (!constraints?.video) return original(constraints);
        const id = typeof constraints.video === "object" ? constraints.video.deviceId : undefined;
        const selected = typeof id === "object" && !Array.isArray(id) && id.ideal === "wide" ? inputs[2]! : inputs[1]!;
        const stream = await original({ video: true, audio: false });
        const track = stream.getVideoTracks()[0]!;
        let zoom = 1;
        track.getCapabilities = selected.getCapabilities;
        track.getSettings = () => ({ zoom, facingMode: "environment" });
        track.applyConstraints = async constraints => {
          const value = (constraints?.advanced?.[0] as { zoom?: number })?.zoom;
          if (value !== undefined && value >= selected.getCapabilities().zoom.min) zoom = value;
        };
        return stream;
      };
    });
    await page.goto(session);
    await selectView(page, "fullscreen");
    await page.locator(".aui-composer-root").getByRole("button", { name: "Start Live", exact: true }).tap();
    await page.getByRole("button", { name: "Start video" }).tap();
    const dialog = page.getByRole("dialog", { name: "Live camera" });
    await expect(dialog).toBeVisible();
    const cdp = await page.context().newCDPSession(page);
    const fingers = (offset: number) => [195 - offset, 195 + offset].map((x, id) => ({ x, y: 380, id }));
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: fingers(100) });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: fingers(50) });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await cdp.detach();
    await expect(dialog.getByLabel("Camera zoom", { exact: true })).toHaveText("0.5×");
    await dialog.getByRole("button", { name: "Reset camera zoom" }).tap();
    await expect(dialog.getByLabel("Camera zoom", { exact: true })).toBeHidden();
    await dialog.getByRole("button", { name: "End the call" }).tap();
  });

  test("zooms the transmitted picture, preserves zoom in chat and resets on flip", async ({ page }) => {
    test.skip(process.env.CALTRA_DEMO_MODE === "real", "Uses the local stub relay.");
    // Two cameras without native zoom. The rear has a blue border over a green field.
    // At 2× the border must disappear from the actual relay JPEG, as well as the preview.
    await page.addInitScript(() => {
      const devices = navigator.mediaDevices;
      const original = devices.getUserMedia.bind(devices);
      devices.enumerateDevices = async () => ["rear", "front"].map(deviceId => ({ kind: "videoinput", deviceId } as MediaDeviceInfo));
      devices.getUserMedia = async constraints => {
        if (!constraints?.video) return original(constraints);
        const facing = typeof constraints.video === "object" ? constraints.video.facingMode : undefined;
        const rear = facing === "environment" || (typeof facing === "object" && !Array.isArray(facing)
          && (facing.exact ?? facing.ideal) === "environment");
        const source = document.createElement("canvas");
        source.width = innerWidth; source.height = innerHeight;
        const context = source.getContext("2d")!;
        const stream = source.captureStream(15);
        const draw = () => {
          if (!stream.active) return;
          context.fillStyle = rear ? "blue" : "red";
          context.fillRect(0, 0, source.width, source.height);
          if (rear) {
            context.fillStyle = "lime";
            context.fillRect(0, source.height / 5, source.width, source.height * 3 / 5);
          }
          requestAnimationFrame(draw);
        };
        draw();
        return stream;
      };
    });

    let jpeg: string | undefined;
    page.on("websocket", socket => {
      if (!socket.url().endsWith("/relay")) return;
      socket.on("framesent", ({ payload }) => {
        if (typeof payload !== "string" && payload[0] === 0x02) jpeg = payload.subarray(1).toString("base64");
      });
    });
    const dialog = page.getByRole("dialog", { name: "Live camera" });
    const feed = dialog.getByLabel("Your camera");
    const zoom = dialog.locator('output[aria-label="Camera zoom"]');
    const button = (name: string) => dialog.getByRole("button", { name, exact: true });
    const expectFraming = async (color: string) => {
      jpeg = undefined;
      await expect.poll(async () => jpeg && feed.evaluate(async (element, encoded) => {
        const frame = await createImageBitmap(new Blob([Uint8Array.from(atob(encoded), ch => ch.charCodeAt(0))], { type: "image/jpeg" }));
        const context = document.createElement("canvas").getContext("2d")!;
        // Sampling inside the outer fifth distinguishes a real crop from a CSS transform.
        const sample = (image: CanvasImageSource) => {
          context.drawImage(image, 0, 0, 10, 10);
          const pixel = context.getImageData(5, 1, 1, 1).data;
          return ["red", "green", "blue"].find((_, i) => pixel[i]! > 200);
        };
        const result = [sample(element as HTMLVideoElement), sample(frame), frame.width < frame.height && frame.height <= 640];
        frame.close();
        return result;
      }, jpeg)).toEqual([color, color, true]);
    };

    await page.goto(session);
    await selectView(page, "fullscreen");
    const start = page.locator(".aui-composer-root").getByRole("button", { name: "Start Live", exact: true });
    await start.tap();
    const video = page.getByRole("button", { name: "Start video" });
    await expect(video).toBeEnabled({ timeout: 15_000 });
    await video.tap();
    await expect(dialog).toBeVisible();
    await expect(zoom).toBeHidden();
    await expect(dialog.getByRole("button", { name: /Zoom to/ })).toHaveCount(0);
    const controls = ["Turn the microphone off", "Switch camera", "Stop video", "End the call"];
    for (const name of controls) {
      const control = button(name);
      await expect(control).toBeInViewport({ ratio: 1 });
      const box = (await control.boundingBox())!;
      expect(box.y).toBeGreaterThan(844 * 0.7);
      expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
    }
    await expectFraming("blue");
    await button("Turn the microphone off").tap();
    const cdp = await page.context().newCDPSession(page);
    const fingers = (offset: number) => [195 - offset, 195 + offset].map((x, id) => ({ x, y: 380, id }));
    const pinch = async (from: number, to: number) => {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: fingers(from) });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: fingers(to) });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    };
    await pinch(50, 75);
    await expect(zoom).toHaveText("1.5×");
    expect(await page.evaluate(() => visualViewport?.scale)).toBe(1);
    await pinch(50, 150);
    await expect(zoom).toHaveText("4×");
    await expectFraming("green");
    await shot(page, "mobile-zoom");
    await button("Minimize video").tap();
    await expect(dialog).toBeHidden();
    const expand = page.getByRole("button", { name: "Expand video" });
    const thumbnail = (await expand.boundingBox())!;
    const touch = (x: number, y: number) => [{ x, y, id: 0 }];
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: touch(thumbnail.x + 30, thumbnail.y + 30) });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: touch(42, 350) });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect.poll(async () => (await expand.boundingBox())?.x).toBeLessThan(30);
    await expect.poll(async () => (await page.getByRole("button", { name: "Turn the microphone on" }).boundingBox())!.x).toBeLessThan(100);
    await expect(dialog).toBeHidden();
    await expand.tap();
    await expect(zoom).toHaveText("4×");
    await pinch(100, 25);
    await expect(zoom).toBeHidden();
    await expectFraming("blue");
    await pinch(50, 100);
    await expect(zoom).toHaveText("2×");
    await button("Reset camera zoom").tap();
    await expect(zoom).toBeHidden();
    await pinch(50, 100);
    await expect(zoom).toHaveText("2×");
    await cdp.detach();
    await button("Switch camera").tap();
    await expect(zoom).toBeHidden();
    await expectFraming("red");
    await button("Stop video").tap();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole("button", { name: "Turn the microphone on" })).toBeEnabled();
    await video.tap();
    await button("End the call").tap();
    await expect(start).toBeEnabled();
  });
});

/** Makes getUserMedia find no camera until `window.__camera` is set, like a laptop without one. */
async function withoutCamera(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { __camera: boolean; __videoRequests: number };
    w.__camera = false; w.__videoRequests = 0;
    const devices = navigator.mediaDevices;
    const getUserMedia = devices.getUserMedia.bind(devices);
    const enumerate = devices.enumerateDevices.bind(devices);
    devices.getUserMedia = async constraints => {
      if (constraints?.video) {
        w.__videoRequests++;
        if (!w.__camera) throw new DOMException("Requested device not found", "NotFoundError");
      }
      return getUserMedia(constraints);
    };
    devices.enumerateDevices = async () => (await enumerate()).filter(device => w.__camera || device.kind !== "videoinput");
  });
}
const videoRequests = (page: Page) => page.evaluate(() => (window as unknown as { __videoRequests: number }).__videoRequests);
const tooltip = (page: Page) => page.locator('[data-slot="tooltip-content"][data-open]');
const shots = process.env.CAMERA_SHOTS;
/** Waits until a closing tooltip has finished its exit animation and left the page. */
const tooltipGone = (page: Page) => expect(page.locator('[data-slot="tooltip-content"]')).toHaveCount(0, { timeout: 6_000 });
const shot = (page: Page, name: string) => page.screenshot({ path: shots ? `${shots}/${name}.png` : test.info().outputPath(`${name}.png`) });

/** The tooltip sits fully inside the viewport and nothing, such as the composer, covers it. */
async function expectFullyVisible(page: Page) {
  const box = (await tooltip(page).boundingBox())!;
  const viewport = page.viewportSize()!;
  expect(box.x).toBeGreaterThanOrEqual(0); expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width); expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
  const covered = await tooltip(page).evaluate(async element => {
    await Promise.all(element.getAnimations().map(animation => animation.finished));
    const rect = element.getBoundingClientRect();
    // Edge midpoints and the centre; the rounded corners are not hit-testable.
    const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
    return [[rect.left + 3, y], [rect.right - 3, y], [x, rect.top + 3], [x, rect.bottom - 3], [x, y]]
      .some(([px, py]) => { const hit = document.elementFromPoint(px!, py!); return !hit || !element.contains(hit); });
  });
  expect(covered).toBe(false);
}

test.describe("no camera", () => {
  test.skip(process.env.CALTRA_DEMO_MODE === "real", "Uses the local stub relay.");
  for (const colorScheme of ["light", "dark"] as const) {
    test(`greys the video button with a hover tooltip at 1280 px (${colorScheme})`, async ({ page }) => {
      await page.emulateMedia({ colorScheme });
      await page.setViewportSize({ width: 1280, height: 800 });
      await withoutCamera(page);
      await page.goto(session);
      await page.locator(".aui-composer-root").getByRole("button", { name: "Start Live", exact: true }).click();
      const video = page.getByRole("button", { name: "Start video" });
      await expect(video).toBeEnabled({ timeout: 15_000 });
      await video.click();
      // The click that finds no camera gets visible feedback, then the tooltip goes away.
      await expect(tooltip(page)).toHaveText("No camera found");
      await expect(video).toHaveAttribute("aria-disabled", "true");
      await expect(page.getByText(/No camera was found/)).toHaveCount(0);
      await expect(page.locator(".caltra-chat__connection")).toHaveCount(0);
      await page.mouse.move(640, 200);
      await tooltipGone(page);
      await shot(page, `desktop-${colorScheme}-closed`);
      // Hover explains it; leaving hides it. A press does not ask for the camera again.
      await video.hover();
      await expect(tooltip(page)).toBeVisible();
      await expectFullyVisible(page);
      await shot(page, `desktop-${colorScheme}-open`);
      // Playwright treats aria-disabled as not actionable; a person can still press it.
      await video.click({ force: true });
      expect(await videoRequests(page)).toBe(1);
      await page.mouse.move(640, 200);
      await expect(tooltip(page)).toBeHidden();
      // Keyboard focus shows it too, with the button's focus ring.
      await page.getByRole("button", { name: "Turn the microphone off" }).focus();
      await page.keyboard.press("Tab");
      await expect(video).toBeFocused();
      await expect(tooltip(page)).toBeVisible();
      await tooltip(page).evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));
      await shot(page, `desktop-${colorScheme}-focus`);
      await page.keyboard.press("Escape");
      await expect(tooltip(page)).toBeHidden();
      await expect(page.getByRole("dialog", { name: "Live call" })).toBeVisible();
      // Voice is untouched.
      await expect(page.getByRole("button", { name: "End the call" })).toBeEnabled();
      // Plugging a camera in re-enables the button without restarting the call.
      await page.evaluate(() => { (window as unknown as { __camera: boolean }).__camera = true; navigator.mediaDevices.dispatchEvent(new Event("devicechange")); });
      await expect(video).not.toHaveAttribute("aria-disabled");
      await video.click();
      await expect(page.getByLabel("Your camera")).toBeVisible();
      await page.getByRole("button", { name: "End the call" }).click();
    });
  }

  test.describe("on a phone", () => {
    test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });
    for (const colorScheme of ["light", "dark"] as const) {
      test(`start with video connects voice and a tap explains the greyed button (${colorScheme})`, async ({ page }) => {
        await page.emulateMedia({ colorScheme });
        await withoutCamera(page);
        await page.goto(session);
        await page.getByRole("button", { name: "Settings" }).click();
        await page.getByLabel("Start with video").check();
        await page.getByRole("button", { name: "Close settings" }).click();
        await page.locator(".aui-composer-root").getByRole("button", { name: "Start Live", exact: true }).tap();
        await expect(page.getByRole("button", { name: "Turn the microphone off" })).toBeEnabled({ timeout: 15_000 });
        const video = page.getByRole("button", { name: "Start video" });
        await expect(video).toHaveAttribute("aria-disabled", "true");
        await expect(page.locator(".caltra-chat__connection")).toHaveCount(0);
        await tooltipGone(page);
        await shot(page, `mobile-${colorScheme}-closed`);
        await video.tap({ force: true });
        await expect(tooltip(page)).toHaveText("No camera found");
        await expectFullyVisible(page);
        await shot(page, `mobile-${colorScheme}-open`);
        expect(await videoRequests(page)).toBe(1);
        // It goes away by itself after a few seconds.
        await expect(tooltip(page)).toBeHidden({ timeout: 6_000 });
        // And on a tap elsewhere.
        await video.tap({ force: true });
        await expect(tooltip(page)).toBeVisible();
        await page.touchscreen.tap(187, 120);
        await expect(tooltip(page)).toBeHidden({ timeout: 1_000 });
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await page.getByRole("button", { name: "End the call" }).tap();
        await expect(page.locator(".aui-composer-root").getByRole("button", { name: "Start Live", exact: true })).toBeEnabled();
      });
    }
  });
});
