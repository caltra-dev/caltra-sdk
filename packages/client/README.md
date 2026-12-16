# `@caltra/client`

Framework-neutral TypeScript client for agent-owned Caltra sessions in browser applications.

## Install

```bash
npm install @caltra/client
```

## Use

```ts
import { CaltraClient } from "@caltra/client";

const client = new CaltraClient({
  // Optional. Production defaults to https://api.caltra.dev.
  apiUrl: "https://api.caltra.dev",
  workspaceExternalId: piriaOrganization.id,
});

const agent = await client.agents.get();
const session = await agent.sessions.get({
  externalId: "primary",
  createIfMissing: {},
});
const events = await client.openSessionEvents(session.id);
```

By default the SDK requests authorization from the same-origin `/api/caltra/authorize` route. Set
`authorizationRoute` to override it, or provide `authorizationCodeProvider` for a custom transport.
The server route authenticates the current user, uses `@caltra/server` to create a client
authorization with the stable external user ID and exact browser origin, and returns only
`authorization_code`. The SDK authenticates each code once at `/caltra/v1/auth/authenticate`,
caches only the resulting short-lived client token in memory, and requests a new authorization at
the server-provided refresh time. Never embed a Caltra server API key in a browser bundle.

For an existing Clerk session, use `new ClerkAuthProvider({ providerId, workspace: { id },
getSessionId, getToken })` as the client's `auth`. Caltra must already know the workspace and
the tenant user's Clerk link. Bind one client to the provider and workspace. Return Clerk's stable
session ID from `getSessionId`, or null during sign-out. The SDK keeps the Caltra token in memory
through Clerk JWT rotation, shares concurrent exchanges, and refreshes on use at Caltra's
`refresh_after`. Recreate the client when the workspace changes.

The package is ESM-only. See the [Caltra SDK repository](https://github.com/caltra-dev/caltra-sdk) for development and integration-app instructions.

Provision the user’s hosted agent through the server SDK before opening the browser. External session IDs are unique within that agent. Use `agent.sessions.create()` for a new independent conversation. Session documents include `agent`; their optional `agentIdentity` execution profile may be `null`.

### Cancellation

`await client.cancelSession(sessionId)` cancels the active turn in an owned active session and returns `{ turn_id: string | null }`; null means already idle. It uses the browser token's `messages:create` permission. Callers should refetch messages after success. API errors propagate normally. Requires the server's `POST /client/v1/sessions/:session_id/cancel` endpoint.

## Framework-neutral session runtime (0.10.0)

`CaltraClient` owns authentication and transport. `CaltraSessionRuntime` owns the in-memory state of one session and has no React or UI-framework dependencies. Creating it performs no I/O:

```ts
const runtime = client.createSessionRuntime({ sessionId });
const unsubscribe = runtime.subscribe(() => {
  const { messages, connection, historyLoaded, error, isRunning } = runtime.getSnapshot();
  // Update your UI. Do not mutate the snapshot or its messages.
});
await runtime.start();
await runtime.send("Hello");
// await runtime.cancel();
unsubscribe();
await runtime.stop();
```

Create one runtime per active client/session scope. Start is idempotent; multiple consumers share the same event stream. Retain the instance across renders. The owner calls stop when done; UI adapters only subscribe/unsubscribe. `refresh()` reconciles history; `reconnect()` restores transport while retaining loaded messages. A runtime's session ID is immutable. Use a new runtime when switching authenticated identities or sessions, and reset the UI's presentation state at that boundary.

The runtime reconciles optimistic user IDs with persisted history and exposes connection, error, loading and turn state. On current Caltra servers, `isRunning` stays true while input is being submitted or a persisted turn is queued/running, including tool execution and gaps between messages. Session updates and reconnects reconcile this state; message completion alone never clears it. Older servers that omit `is_running` retain the legacy message-activity fallback. Turn completion is distinct from completion of any larger application workflow.

Supported servers return context-compaction notices as transcript entries with an optional `compaction_status` of `in_progress`, `completed`, or `failed`. An attempt has one stable message ID, which updates in place on session events and reconciles with persisted history on reconnect. Its lifecycle is independent of `isRunning`. CaltraClient negotiates this field with the standard `Accept` header when it loads the transcript.

`@caltra/assistant-ui` translates the runtime to assistant-ui. Other UI adapters can consume the same subscription/action contract without duplicating transport or session reconciliation. CopilotKit/AG-UI integration is not implemented.

Browser deployment prerequisite: activate the Caltra API/worker capability release before upgrading consumers. Client 0.10.0 sends `x-caltra-session-run-state`, which must be allowed by the API’s CORS policy. The runtime’s missing-field fallback applies only after transport succeeds.

## Live calls (unreleased)

`runtime.live` (a `CaltraLive`) owns one tab's voice call. Its snapshot reports `model` (`gpt-live-1.1`, `gemini-4-live` or `null`), `transport` (`webrtc` or `relay`) and video state. The client tells the API it supports both transports with `X-Caltra-Live-Transports: webrtc, relay`. Browsers send that header cross-origin only when the API's CORS policy allows it, which APIs with the Live relay do; against an older API every Live request fails its preflight. Deploy the API before releasing this SDK version.

```ts
await live.start({ video: true }); // video is ignored on GPT Live or when the runtime has video off
await live.startVideo();           // camera on during a Gemini Live call
live.stopVideo();
await live.switchCamera();         // when snapshot.canSwitchCamera
live.setMuted(true);               // independent of video
await live.stop();
```

GPT Live keeps its WebRTC behavior. Gemini Live connects to the relay WebSocket path the API returns, sends the current client access token and the tab's control token as its first message (never in the URL), streams 16 kHz PCM16 microphone audio, plays 24 kHz PCM16 replies (stopping immediately when the caller interrupts) and, with video on, sends one JPEG of at most 640 px a second. A dropped relay reconnects with the same call after 0.5, 1, 2 and 4 second waits and ends the call after about 20 seconds; the camera keeps running, so video resumes without a new permission prompt. `snapshot.video` is `unavailable`, `off`, `starting` or `on`; `videoError` is a typed reason the camera is not running while voice continues: `not-found` (no camera; it clears by itself when the browser reports a new camera through `devicechange`, and the device list alone never sets it), `denied`, `stopped`, `failed`, `switch-failed` or `rejected` (the runtime no longer accepts video), and `videoStream` is the self-preview. Pages need microphone and camera permission (see the React README for Permissions-Policy and iframe `allow`).

## Model selection for the next message (unreleased)

Requires a Caltra server with the session model choices API. The catalog contains
only public model names/IDs and allowed reasoning levels for the hosted agent;
provider credentials and routing details stay on the server.

```ts
const { choices } = await client.getSessionModelChoices(sessionId);
const choice = choices.find(item => !item.is_default);
if (choice) {
  runtime.setModelSelection({
    platformModelId: choice.platform_model_id,
    reasoningLevel: choice.reasoning_level,
  });
}
await runtime.send("Use these settings for this message");
runtime.setModelSelection(undefined); // Restore the session default.
```

The runtime retains this selection while mounted and exposes it in its snapshot.
It applies to subsequent sends in the same conversation without replacing the
runtime, history, or composer. Changes are rejected while a turn is running.
Direct callers may pass the same `modelSelection` to `client.sendMessage`.
The HTTP body uses `model_selection: { platform_model_id, reasoning_level }`;
`reasoning_level: null` explicitly requests the provider default. Omitting
`model_selection` keeps the existing session default behavior.

Caltra revalidates each selected pair on submission and pins it on the new turn.
Invalid choices return `invalid_model_selection`; an explicit selection while a
turn is queued/running returns `turn_in_progress`. Retry the same request ID with
the same selection. Agent policy edits apply to later submissions, and do not
rewrite accepted turns. External executor agents do not expose hosted choices.
Reasoning effort controls generation; thinking-display controls only visibility
of reasoning actually returned by the provider.

For a single-send override, use `runtime.send(text, { modelSelection, context })`. It snapshots both values before awaiting transport and does not modify the runtime's saved selection. When `modelSelection` is omitted, the value set by `runtime.setModelSelection()` remains the fallback. The assistant-ui adapter uses this override to translate its registered ModelContext.
