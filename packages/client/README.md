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
keeps the resulting short-lived client token in memory, and requests a new authorization at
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

## Workspace vaults

Use `client.vaults.list()` with the signed-in workspace client to get `data` and
`canCreateCompany`. The vault's derived `owner` manages access, settings and private
notes. Use `listMemberCandidates(vaultId)` to pick a workspace user or an agent by name.

### Upgrading to 0.38.0

Upgrade clients that call `listMembers(vaultId)` alongside the API. Each member now
includes `can_manage_items` on the wire. Earlier strict clients reject nonempty rosters.
The sole grant role is `user`. Remove the former `editor` argument.

Human grants now allow editing items and accessing current and previous passwords.
Show the owner what access the recipient will receive and ask for confirmation.
Only after the owner agrees, call
`client.vaults.grantMember(vaultId, { tenantUserId, confirmPasswordAccess: true })`.
This requires an unrestricted browser token with `vaults:write` and `vaults:reveal`.
The SDK rejects unconfirmed grants before sending a request. Ask for fresh confirmation
when replacing an old fill-only grant.

Use `grantMember(vaultId, { agentIdentityId })` for agent search and fill access.
Pass `{ agentIdentityId, canManageItems: true }` to also allow item management when
the acting user has permission. Omit `confirmPasswordAccess` for agents. `listMembers(vaultId)`
returns `canManageItems` for each grant. It is always false for humans and describes
only the agent-specific permission. Agents cannot reveal passwords, read notes,
restore versions or manage access.

Legacy `webCredentials.addMember` supports agents only. To revoke access, pass
`{ tenantUserId }` or `{ agentIdentityId }` to `vaults.revokeMember` or
`webCredentials.removeMember` with the corresponding vault or credential ID.

### Working with items

`listItems(vaultId)` returns metadata. `getItem(vaultId, itemId)` adds private notes
for the owner. Pass a password to `createItem` and omit it from `updateItem` to keep
the existing password. Both return metadata. `generateVaultPassword()` creates a
24-character password locally with Web Crypto. Keep passwords, drafts and notes out of logs,
query caches and persistent storage. Pass `{ signal }` as the final argument to cancel
an in-flight vault request.

Signed-in owners and human members with `vaults:reveal` can use `listPasswordHistory(vaultId, itemId)` to
get previous versions as `{ id, replacedAt }`, newest first. Call
`revealPassword(vaultId, itemId, historyId)` only when the user requests a reveal or copy. Pass
`undefined` for the current password when supplying cancellation options.
Both operations require `vaults:read`.

With `vaults:write` and `vaults:reveal`, call
`restorePassword(vaultId, itemId, historyId, confirmedOrigins)` to restore by ID.
Pass the unique HTTP(S) origins shown to the user for confirmation, or `[]` for
an item without URLs. On a conflict, reload the item and ask for confirmation again.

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

Reopening a session on the same client can return a transcript synchronously from `getSnapshot()`.
The SDK retains the 20 most recently used chats in memory for up to five minutes after a successful history load.
The cache includes confirmed messages and loaded earlier pages. It excludes drafts, optimistic messages,
streaming text, expanded tool details, Live credentials and attachment URLs. Reloading the page clears it.
Call `start()` when opening a session, including a restored conversation. The runtime exposes
`getSnapshot().sendReady` as soon as it starts. Text submission uses the regular authenticated
HTTP endpoint in parallel with the event stream. The write endpoint checks session access on
every send. The post-subscription check reconciles input and replies accepted before stream
admission. `await runtime.start()` waits for the stream and the initial reconciliation. A preflight
authorization failure throws `CaltraMessageNotSentError`. If `unconfirmedSend` is true, refresh
the conversation to check delivery before sending again.

Use one client per signed-in user and workspace. On logout, stop the old runtime, call
`await client.invalidateToken()` and discard the client. Authorization-code clients rely on this boundary
because the SDK cannot observe changes to the host's login cookie. A new code exchange discards prior transcripts.
For upstream `auth` providers, reuse requires a synchronous `getSessionKey()` that changes with the login.
The SDK skips cache reads once the token needs refreshing. A remote revocation can briefly leave previously
authorized messages visible until revalidation detects the denial and clears them.

The runtime opens the event stream and requests the session bootstrap concurrently. Bootstrap publishes session metadata, the latest 20 messages, and attachment and Live settings as soon as they arrive. Consumers can render the transcript when `historyLoaded` becomes true, including while `connection` is still `"connecting"`. Authenticated HTTP sends continue to use `sendReady`.

After subscription, the runtime checks the latest four messages and session state to catch writes between the snapshot and stream admission. An uncertain page boundary or an earlier streaming row triggers one full latest-page read. Older history remains available through pagination. The server exposes no change cursor. An independent edit to an already settled row outside this window requires a normal page refresh. The server persists final answers at completion, so partial text emitted before subscription becomes available with the saved answer. Custom transports without bootstrap and older servers with an unmatched bootstrap route load separate resources after subscription.

Caltra sends a heartbeat comment every 15 seconds. The SDK closes a silent event stream after 45 seconds without receiving any bytes. Heartbeats and partial events both reset the timer. The session runtime reconnects and reads the saved conversation and run status without resending messages. If you use `openSessionEvents` directly, handle a timeout like any other stream error. Proxies should forward heartbeat comments immediately.

Tool details use the compact receipt by default. Pass `{ includeImages: true }` to
`client.getSessionToolDetails(sessionId, messageId, toolCallId, signal, options)` to request
authorized image blocks when a reader expands a result. The session runtime includes
this flag on expansion and discards image details after resolving the in-flight read.
The server can return a receipt alone if a preview is unavailable.

The runtime reconciles optimistic user IDs with persisted history and exposes connection, error, loading and turn state. On current Caltra servers, `isRunning` stays true while input is being submitted or a persisted turn is queued/running, including tool execution and gaps between messages. Session updates and reconnects reconcile this state; message completion alone never clears it. Older servers that omit `is_running` retain the legacy message-activity fallback. Turn completion is distinct from completion of any larger application workflow.

Supported servers return context-compaction notices as transcript entries with an optional `compaction_status` of `in_progress`, `completed`, or `failed`. An attempt has one stable message ID, which updates in place on session events and reconciles with persisted history on reconnect. Its lifecycle is independent of `isRunning`. CaltraClient negotiates this field with the standard `Accept` header when it loads the transcript.

`@caltra/assistant-ui` translates the runtime to assistant-ui. Other UI adapters can consume the same subscription/action contract without duplicating transport or session reconciliation. CopilotKit/AG-UI integration is not implemented.

Browser deployment prerequisite: activate the Caltra API/worker capability release before upgrading consumers. Client 0.10.0 sends `x-caltra-session-run-state`, which must be allowed by the API’s CORS policy. The runtime’s missing-field fallback applies only after transport succeeds.

## Live calls (unreleased)

`runtime.live` (a `CaltraLive`) owns one tab's voice call. Its snapshot reports `model` (`gpt-live-1.2`, `gemini-live-1`, `gemini-live-duplex-1` or `null`), `transport` (`webrtc` or `relay`) and video state. The SDK advertises both transports with `X-Caltra-Live-Transports: webrtc, relay`. Deploy the API with this header in its CORS allowlist before upgrading browser clients.

```ts
await live.start({ video: true }); // optional camera on a video-enabled call
await live.startVideo();           // share the camera during the call
live.stopVideo();
await live.switchCamera();         // when snapshot.canSwitchCamera
live.setCameraZoom(2);             // when snapshot.cameraZoom includes 2 in its range
live.setMuted(true);               // independent of video
await live.stop();
```

On either provider, camera sharing requires an opt-in when starting the call or turning video on during it. The shared feed is input to the Live model. The SDK adds `photo-capture-v1` to `X-Caltra-Live-Transports` when starting a call to advertise support for JPEG stills as session attachments. On servers that enable `capture_photo`, only the tab that owns the call can capture, and the camera must already be sharing in a visible tab. The SDK never starts video for a photo request.

On GPT Live or Gemini Live, opt in per call with `live.start({ decisionPhotos: true })`. The session runtime advertises `photo-command-v2` in `X-Caltra-Live-Transports` at WebRTC or relay start alongside `photo-decision-v1` and on the authenticated owner event stream alongside `photo-command-v1`. A server that returns `X-Caltra-Live-Photo-Commands: 1` sends `session.live.photo.requested` directly to that tab. The SDK copies the current shared frame on a fresh request for this session and connection. Encoding, optional location lookup, uploading and saving run asynchronously while the conversation continues. On a server that supports overlapping commands, each new capture ID takes its own frame immediately, even while earlier photos are uploading. Each upload keeps the requested filename and reports its result by capture ID. A repeated capture ID reuses the original attempt across reconnects. Transcripts and provider decision events never operate the shutter.

The command's `shutter_expires_at` limits when the SDK can take the still. Its later `expires_at` leaves time to upload. During that upload, an older Live read or empty photo state cannot cancel the photo. Camera stop or switch, a hidden tab and call termination cancel pending work. Older servers and ordinary countdown requests use the authorized Live state read. Location lookup still requires consent.

Use `live.start({ photoOnFirstSilentDelegation: true })` to authorize one silent photo on a visual cue during the first GPT Live delegation while the camera is sharing. This independent option defaults to off and applies to calls that offer a camera track. The SDK still requires the owner's photo command and a visible tab with the camera already running.

Enable both options for a dedicated silent camera task. Specify a single visual cue in the runtime’s Live instructions. The first delegation before speech triggers a direct SDK shot without a worker or transcript classifier. Any first delegation can trigger that shot, so keep unrelated tasks out of the call. The saved JPEG appears as a user attachment. A later delegation can inspect it.

Custom viewfinders can read all active and recent results from `snapshot.photoCaptures` in request order. The existing `snapshot.photoCapture` gives priority to a cancellable countdown, then to failed or unconfirmed results, then to the newest pending upload or most recent photo. Each photo has its own preview lifetime.

Custom viewfinders can render `snapshot.photoCapture` as `countdown`, `saving`, `saved`, `failed` or `unconfirmed`. During the countdown, render `remaining` and call `live.cancelPhotoCapture()` from the cancel control. An immediate request goes straight to `saving`. If the acknowledgement may have reached Caltra, the SDK retries it once with the same attachment ID. `unconfirmed` means the SDK could not verify whether Caltra published the photo. `previewUrl` displays the JPEG and is revoked when the viewfinder feedback clears about three seconds after the result. Use the ordinary session attachment APIs to access saved images later.

For startup debugging, filter the browser's User Timing measures by `caltra.live.startup.`. Each name includes the transport, outcome and milestone. Durations are milliseconds from `live.start()`. Group entries by `startTime` to compare milestones from one attempt. The SDK replaces the last entry of each name. `readyMs` records the first provider readiness signal. `playbackMs` indicates that playback could start, without confirming that speech was heard.

On WebRTC, compare `remoteDescriptionMs`, ICE connectivity, DTLS, peer and SCTP connection times, `dataChannelOpenMs` and `firstMessageMs` with `readyMs` (the provider's `session.started`). These are browser observations and may overlap or be absent. Sending the additional transport and message offsets also requires `diagnostics.webrtc_startup: true`.

The client uses a prearranged WebRTC channel when the Live API advertises `webrtc_data_channel_id: 4` for GPT Live. Servers without that capability keep the standard data channel. The microphone can send audio once the authorized media path connects. The provider's `session.started` event still controls readiness.

On browsers with transceiver support, microphone permission and WebRTC offer preparation overlap. Either `iceMs` or `microphoneMs` can occur first. The SDK waits for both and attaches the disabled microphone track before calling the API. Browsers without track replacement prepare the offer after microphone access.

WebRTC startup gives up to three fresh peers time to gather ICE candidates before submitting an offer. The last attempt can use the candidates already present in the SDP if browser completion stalls. Confirmed offline startup releases the microphone and waits up to 25 seconds for the connection to return. If an ambiguous start response is lost, the SDK can submit the same peer, offer, and owner credentials once more after checking that the session is free or that the exact connection is already active.

When a call requests video and the runtime allows it, `video` becomes `starting` as the call connects. This lets hosts mount the camera surface before permission settles. Calling `stopVideo()` during startup cancels the request. A late permission grant is released.

During an active WebRTC interruption, `reconnecting` becomes true immediately. Keep the call, hangup, mute and camera privacy controls mounted. The status stays `active` while the browser tries to repair the original peer. The SDK pauses outgoing video, cancels pending photo requests and prevents new photos. The local `videoStream` may continue to run. Hosts can freeze its last visible frame until recovery, camera off or hangup. Microphone mute continues to apply to live audio. The SDK never queues audio for replay.

The SDK samples inbound audio and ICE responses locally. Recent progress can extend the ordinary ten-second repair window to twenty seconds. Failed ICE advances to the stop handshake after a brief wait for terminal events. Caltra must confirm that this SDK's authenticated stop request closed that exact connection before the SDK can start one replacement. Older servers without the stop receipt can still recover through the original peer.

During replacement, `status` becomes `connecting` with `reconnecting` still true. The original call's pending photo actions and first silent photo authorization expire. The SDK can reuse an already granted camera and disabled microphone for a short handoff. It releases hardware if the old connection takes more than eight seconds to settle or the browser is offline. A requested camera stays visibly `starting` while waiting, and the caller can cancel sharing before the replacement is admitted. `reconnecting` clears when the media path recovers or the call ends.

Hosts can show a short offline toast when `getSnapshot().networkNotice` becomes `offline` after the browser reports sustained offline status. Treat the notice as a transient event in the UI. It clears when the browser returns online or the caller stops Live.

Stopping Live immediately releases the microphone, camera and local playback. The stop handshake and status check share a 15-second budget. During this time a host can show that the call is disconnecting when `status === 'ending'` or `awaitingClose` is true. If the SDK still has to confirm that Caltra released the session, `closeTimedOut` becomes true. Stop the spinner and show a short notice once when this flag changes to true. The SDK checks the same session for about another minute and also accepts subsequent session updates.

An explicit `live.start(options, signal)` while both flags are true checks the server once, with a two-second limit. It starts a call only if that check confirms the slot is free. Pass an `AbortSignal` and cancel it when the user dismisses the surface or leaves the session to withdraw the pending intent. Background checks never start a call.

An API that returns `diagnostics.startup: true` with a current enhanced grant can receive one authenticated timing report per connection. The SDK observes the first outgoing relay audio frame or, during a granted WebRTC session, samples outgoing audio packet counts every 150 ms after readiness. Observation ends after 1.5 seconds of readiness at the latest under normal scheduling. Earlier failures without a grant stay local. Reports contain only bounded timings, outcome, transport and the connection and grant identifiers. No audio, transcripts, packet contents or raw statistics are sent.

Use `const unsubscribe = live.onDisconnect(report => { /* handle locally */ })` to observe unexpected disconnects. Call `unsubscribe()` when leaving the session. The SDK sets `snapshot.error` with a reference matching the first eight characters of `report.connectionId`. The report captures the first signal observed by the tab, the media and network states before cleanup, and the server status and end code when available. `elapsedMs` measures time since the start attempt. A provider close signal alone does not establish the cause.

If the start response advertises `diagnostics`, the SDK sends one authenticated summary on an unexpected disconnect. Check `live.reportsDisconnect` in the listener to avoid duplicate uploads. Calls on older servers stay local. When the organization grants temporary enhanced diagnostics, the SDK also keeps at most 30 events from the preceding 30 seconds in memory. These include media state changes, tab visibility, connectivity and WebRTC packet loss and round-trip time samples every five seconds. Only the authenticated report includes this history and the grant ID issued when the call started. A replacement grant cannot authorize the old call’s history. A normal stop or expiry discards the history. Reports exclude media, transcripts, credentials, addresses and raw provider messages. Delivery is best effort when a tab closes or the network fails.

On mobile, the SDK prefers a rear camera that supports both 0.5× and 1× when the browser exposes that information. The device decides which physical lens to use. `snapshot.cameraZoom` exposes the current `value`, `min` and `max` when zoom is available. The SDK requests native zoom first. When canvas capture is supported, the SDK centers the feed on the mobile viewport and applies any remaining digital zoom up to 4× total. Digital zoom cannot widen the camera's field of view. Both providers receive the preview framing. Switching cameras resets zoom to 1×.

GPT Live sends the outgoing camera track over WebRTC once the provider session starts. The SDK estimates transmission time from changes in outbound video counters and reports cumulative milliseconds about every five seconds and at the end of sharing. Caltra uses these best effort estimates for reconciliation. Wallet charges are calculated independently.

Gemini Live sends the current client access token and the tab's control token in the first relay WebSocket message, then streams 16 kHz PCM16 microphone audio and plays 24 kHz PCM16 replies. With video on, it sends one JPEG of at most 640 px per second to the Live model. Gemini camera frames are exempt from Caltra wallet charges. A dropped relay retries after 0.5, 1, 2 and 4 seconds and ends the call after about 20 seconds. The camera stays on during retries so it can resume without a permission prompt.

`snapshot.video` can be `unavailable`, `off`, `starting` or `on`. The `videoStream` is the self-preview. Camera errors leave voice running and appear as `not-found`, `denied`, `stopped`, `failed`, `switch-failed` or `rejected`. A `devicechange` event clears `not-found` when a camera becomes available. For browser microphone and camera permissions, see the React README.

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

## Session desktops

For a hosted session with Sandbox enabled, call `client.desktops.status(sessionId)` to check availability without starting a VM. Use `screenshot(sessionId)` for a single private PNG and `takeover(sessionId)` only after a deliberate user action. An exclusive lease blocks agent input until release or expiry. Renew with `renew(sessionId, leaseId)` and return control with `release(sessionId, leaseId)`. The control grant is single-use. Keep it in memory, validate the relay origin and send it as a WebSocket subprotocol. For a read-only start, call `watch(sessionId)`. Use `control(sessionId, leaseId)` and `handback(sessionId, leaseId)` to change input authority without replacing that socket. The React viewer uses this watch-first flow and handles renewals and cleanup.
