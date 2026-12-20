import { expect, test, type Page } from "@playwright/test";

// Chromium's fake devices give a real microphone (a beep) and camera, so the SDK's AudioWorklet,
// relay WebSocket and JPEG capture run for real against the local stub relay.
test.use({
  launchOptions: { args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "--autoplay-policy=no-user-gesture-required"] },
  permissions: ["microphone", "camera"],
});

const session = "/?session=70000000-0000-4000-8000-000000000001";

// A failed interaction must not leave the stub's single call running for the next test.
test.afterEach(async ({ page }, testInfo) => {
  if (testInfo.status !== "failed" && testInfo.status !== "timedOut") return;
  const end = page.getByRole("button", { name: "End the call" });
  if (await end.isVisible().catch(() => false)) await end.click({ timeout: 2_000 }).catch(() => undefined);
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
  const composer = page.locator(".aui-composer-root");
  const startup = page.waitForRequest("**/live/*/diagnostics");
  await composer.getByRole("button", { name: "Start Live", exact: true }).click();
  const video = page.getByRole("button", { name: "Start video" });
  await expect(video).toBeEnabled({ timeout: 15_000 });
  await expect(page.getByRole("button", { name: "Turn the microphone off" })).toBeEnabled();
  await video.click();
  await expect(page.getByLabel("Your camera")).toBeVisible();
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
});

for (const { source, native } of [
  { source: "bootstrap", native: true },
  { source: "standalone", native: true },
  { source: "standalone", native: false },
] as const) test(`uses ${source} Live settings and reports a provider disconnect via ${native ? "the Live API" : "the preview fallback"}`, async ({ page }) => {
  test.skip(process.env.CALTRA_DEMO_MODE === "real", "Uses a loopback WebRTC peer.");
  await page.setViewportSize({ width: 375, height: 812 });
  let connectionId = "";
  const grantId = crypto.randomUUID();
  let reports = 0;
  let standaloneReads = 0;
  const settings = { enabled: true, model: "gpt-live-1.2", transport: "webrtc", video: true };
  page.on("request", request => { if (/\/(?:api\/live-diagnostics|live\/[^/]+\/diagnostics)$/u.test(request.url())) reports++; });
  // The stub only implements the relay. Answer the SDK's offer in this browser so
  // the actual WebRTC data channel and camera track exercise the GPT Live path.
  await page.route("**/sessions/*/bootstrap?*", async route => {
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    const bootstrap = await response.json();
    expect(route.request().headers()["x-caltra-live-transports"]).toBe("webrtc, relay, webrtc-dcid-4");
    const live = source === "bootstrap" ? { ...settings, connection: null, webrtc_data_channel_id: 4 } : null;
    await route.fulfill({ json: { ...bootstrap, live } });
  });
  await page.route("**/sessions/*/live", async route => {
    if (route.request().method() === "GET") {
      standaloneReads++;
      expect(route.request().headers()["x-caltra-live-transports"]).toBe("webrtc, relay");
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
  await page.route("**/live/*/stop", route => route.fulfill({ json: { ...settings, connection: null } }));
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

test("updates camera and speech settings for GPT Live in the demo", async ({ page }) => {
  test.skip(process.env.CALTRA_DEMO_MODE === "real", "Uses the local stub relay.");
  try {
    await page.goto(session);
    await page.getByRole("button", { name: "Settings" }).click();
    const model = page.getByRole("combobox", { name: "Live model" });
    await expect(model).toHaveValue("gemini-4-live");
    const runtime = page.getByText("Runtime reports:");
    await expect(runtime).toContainText("gemini-4-live");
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
    await model.selectOption("gemini-4-live");
    await expect(runtime).toContainText("gemini-4-live");
    await expect(camera).toBeEnabled();
  } finally {
    const reset = await page.request.put("/demo/stub/api/live-settings", {
      data: { liveModel: "gemini-4-live", videoEnabled: true, speechEagerness: "medium" },
    });
    expect(reset.ok()).toBe(true);
  }
});

for (const viewport of [{ width: 1280, height: 800 }, { width: 768, height: 1024 }, { width: 360, height: 800 }, { width: 430, height: 932 }]) {
  test(`keeps the compact preview above the call bar at ${viewport.width} px after minimizing on phones`, async ({ page }) => {
    test.skip(process.env.CALTRA_DEMO_MODE === "real", "Uses the local stub relay.");
    await page.setViewportSize(viewport);
    await page.goto(session);
    await page.locator(".aui-composer-root").getByRole("button", { name: "Start Live", exact: true }).click();
    const video = page.getByRole("button", { name: "Start video" });
    await expect(video).toBeEnabled({ timeout: 15_000 });
    await video.click();
    const dialog = page.getByRole("dialog", { name: "Live camera" });
    if (viewport.width < 768) {
      await expect(dialog).toBeVisible();
      await expect(dialog.getByLabel("Your camera")).toBeVisible();
      expect(await dialog.boundingBox()).toEqual({ x: 0, y: 0, ...viewport });
      await shot(page, `fullscreen-${viewport.width}`);
      await page.keyboard.press("Escape");
      await expect(page.getByRole("button", { name: "Expand video" })).toBeVisible();
    }
    await expect(dialog).toBeHidden();
    const preview = page.getByLabel("Your camera");
    await expect(preview).toBeVisible();
    const box = (await preview.boundingBox())!;
    const bar = await Promise.all(["Turn the microphone off", "Stop video", "End the call"].map(async name => (await page.getByRole("button", { name }).boundingBox())!));
    // Every control sits below the preview, and the preview stays small and centred over them.
    for (const control of bar) expect(control.y).toBeGreaterThanOrEqual(box.y + box.height);
    expect(box.width).toBeLessThanOrEqual(161);
    const barCentre = (Math.min(...bar.map(control => control.x)) + Math.max(...bar.map(control => control.x + control.width))) / 2;
    expect(Math.abs(box.x + box.width / 2 - barCentre)).toBeLessThan(box.width / 2);
    await page.screenshot({ path: test.info().outputPath(`preview-${viewport.width}.png`) });
    await page.getByRole("button", { name: "End the call" }).click();
  });
}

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
    await page.getByRole("button", { name: "Expand video" }).tap();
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
