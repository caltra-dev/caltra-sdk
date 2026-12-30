# Caltra SDK test app

This app exercises the local `@caltra/client` and `@caltra/react` packages against a Caltra API. It can list and create sessions, send messages, and stream assistant responses.

For UI changes, start at the [UI convention entry point](../../docs/ui/README.md).

## Run Signal Room

From the SDK repository root, after `npm install`:

```sh
npm run demo                        # local API stub, no key required
npm run demo -- --local-stub         # explicitly ignore any inherited API key
npm run demo -- --caltra-api-key=<key>
```

`CALTRA_API_KEY` in the launch environment also enables and initially selects **Real Caltra API**. Open the gear at the top left to change **Connection**. The selector always offers **Local stub** and adds **Real Caltra API** when a key is supplied. Without a key (or with the explicit `--local-stub` isolation override), only Local stub is available. Switching connection remounts the client and session, clears drafts and the session deep link, and closes the previous event subscription. Server-side runs continue independently. The selector stays usable during loading or authentication errors. Use environment injection for a saved credential. Locally, the demo server reads the key from the untracked `apps/test-app/.env.local`; `npm run sprite-dev` previews take it from the GitVaulty-encrypted `.env.dev-tools`. Both hold the Caltra `demo` environment key named “SDK Sprite previews”. CLI keys are optional and may remain in shell history. Use the `--` separator to pass CLI flags.

The launcher builds the local workspace packages and opens Signal Room at `/`. It renders the packaged CaltraChat, a thin wrapper around native assistant-ui Thread. Both connection modes use the normal CaltraClient authorization exchange, REST schemas, and SSE parser.

The stub implements the demo's authorization, agent lookup, session creation/listing, paginated messages, tool details, sending, cancellation and SSE routes. It is an in-memory simulator of this API subset, not a complete Caltra backend. It starts with 60 deterministic messages and tool success/failure examples. Sending produces eight streamed steps; `/think` produces a simulated reasoning summary on the separate reasoning endpoint and SSE stream. New conversations are empty; state resets when the server restarts.

In **Local stub**, open **Sample history** and send `/queued` to simulate a two second wait before a short reply starts. The message should stay at the top through completion. Send it again and scroll up during the wait to check that the down arrow returns you to the latest reply.

Send `/activity` in **Local stub** with **Thinking display** set to **Auto** to simulate a queued turn with a streamed summary, commentary and a calculator call. The activity stays visible as the answer arrives. At completion it folds into **Worked for**. Expand that row to inspect the steps and tool result.

Real mode defaults to `https://api.caltra.dev`. Its environment key stays in the Rsbuild server. With only a key, the server resolves/creates workspace `sdk-demo` and the hosted assistant for `sdk-test-user`; the key needs `agents:provision` and `client_tokens:create`. `CALTRA_TENANT_USER_EXTERNAL_ID` overrides that user. If `CALTRA_WORKSPACE_ID` is provided, the workspace and user's hosted agent must already exist. `CALTRA_API_URL` or `--caltra-api-url` selects another backend.

Stub browser requests are isolated under `/demo/stub`; real browser requests use the existing origin-root routes and a same-origin server proxy. It validates Origin/Referer against the request host, strips browser cookies before forwarding, and maps loopback HTTP origins to HTTPS for Caltra's production origin policy. The launcher binds to loopback. On private Sprites the actual HTTPS preview origin is preserved and `X-Preview-Authorization` is restored upstream. One-time codes and scoped client tokens reach the browser; the environment API key never does. Keep hosted demos behind authentication.

`npm run dev -w @caltra/test-app` runs Rsbuild on port 5173 with the same connection selection. It reads local dotenv settings on the server only. `npm run build -w @caltra/test-app` writes the static bundle to `apps/test-app/dist`. The development server provides the demo API routes.

## Chats and browser

In **Real Caltra API** mode, the **Runtime** selector in **Settings** offers **Hosted by Caltra** and **Codex**. The server provisions a separate Codex assistant for the configured demo user on first selection. Open **Chats** to view saved conversations or start a new one for the selected runtime. Switching clears the current draft and stops its event subscription. A Codex chat link includes `runtime=codex` alongside its session ID.

With **Hosted by Caltra** selected, the globe button opens the full-screen browser. Choose a browser profile in its header, or open **Browser settings** to refresh the list, create a profile, or manage the assistant's browser tools. The list refreshes every 10 seconds while the browser is open. Use **Take over** and **Hand back** in the live view to switch control. Closing the browser returns any manual control to the assistant.

The **Computer use** monitor icon beside **Browser** opens the selected hosted chat’s desktop. Enable **Sandbox / VM** on the hosted runtime in Caltra. The viewer stays unavailable when the runtime lacks this permission or the signed-in user cannot control the chat. Opening **Computer use** starts or resumes the desktop in watch mode. The agent can keep working. The viewer follows the same theme and color mode as the chat. Choose **Take control** in the SDK viewer’s header, or click the screen and confirm. Use the keyboard and pointer directly, then choose **Hand back** to keep watching while the agent works. Both actions use the same connection. While you control the desktop, **Send clipboard to desktop** sends text for Ctrl+V in the VM. **Copy from desktop** copies text you selected and copied there. Press Escape or close the drawer to disconnect.

The relay accepts the SDK’s one-use grant at the configured Caltra HTTPS origin or the same HTTPS preview origin. The browser sends the grant in a WebSocket subprotocol. Keep it out of query strings, analytics and logs.

**Assistant can use browser tools** turns the hosted assistant's `browser` capability on or off from the next message. The switch changes only browser access. The hosted runtime's **Sandbox / VM** setting and its other permissions stay under the workspace operator's control. Until the switch is used, the demo leaves the assistant's capabilities untouched and shows the state as not set. The assistant browses as the demo user, so it can open any profile that user owns or operates. Real browsers need an API whose Anchor key is real; Sprite previews get one from `.env.anchor-development.gitvaulty`.

## Packaged chat preview

The demo imports `CaltraChat` from `@caltra/react/ui`, which loads its CSS automatically. Default styling uses the
SDK's assistant-ui preset. Independent Theme, Color mode (System/Light/Dark), and Language
selectors demonstrate both presets, a custom brand, and Italian labels while preserving
the session, transcript, scroll position, and draft within CaltraChat. Selecting a session writes `?session=<id>`
so reloading that URL exercises loading the saved transcript directly; IDs are resolved only
within the authorized session list.

Private Sprite gateways must restore `X-Preview-Authorization` to `Authorization` and forward
the exact browser Origin (including for GET requests without an Origin header). The demo's
fetch adapter uses that header only for its same-origin `.sprites.app` gateway. Production API
requests retain the standard Authorization header. Keep the Sprite private. The managed Sprite
Rsbuild process also allows the relay hostname because private preview HTTP
requests can arrive with `Host: relay.sprites.dev`. The proxy accepts that
relay host with the exact configured HTTPS preview origin.

For the combined Caltra/SDK branch preview, run this demo beside the isolated Caltra API with
its seeded local `dogfood_assistant.server_api_key`, workspace
`40000000-0000-4000-8000-000000000001` and tenant external ID
`10000000-0000-4000-8000-000000000001`. Route the demo's server authorization call to local
port 4001 with `CALTRA_API_URL=http://127.0.0.1:4001`. Set `CALTRA_DEMO_BASE=/sdk-demo/`, `CALTRA_DEMO_ALLOWED_HOST` to the exact preview hostname, and `CALTRA_BROWSER_API_URL`
to the private Sprite URL for browser API calls through the same-origin gateway. Route
`/api/client-authorization` to this demo's Rsbuild server. The existing dogfood seed
provides saved session `90000000-0000-4000-8000-000000000001` and empty conversations.
The Caltra development stack now seeds a `Local deterministic model` and starts its loopback
provider. Try `/help`, `/echo Hello`, `/capabilities records`, `/tool <capability-id>`, and
`/call <versioned-action-id> {"recordId":"demo"}`. This exercises real hosted execution,
authorization, streaming, and history without LLM tokens. Tool calls are real; the default
records backend contains isolated development data and grants `records.read`, `demo.echo`, and `demo.fail`. This is
a deterministic test provider, not evidence of live AI generation.

Use `/capabilities` or `/capabilities ""` to list the authorized demo tools. Load a returned
capability with `/tool <capability-id>`, then copy its current versioned action ID into
`/call <action-id> {"text":"Hello"}` for `demo.echo` or `/call <action-id> {}` for `demo.fail`.
Echo waits 1.5 seconds to make progress visible; failure intentionally returns an error.
The seed is idempotent, grants demo tools to the development workspace audience, and keeps
`records.update` ungranted. Do not hard-code action IDs: manifest publication versions them.

## Live (GPT Live and Gemini Live)

In **Settings**, **Initial Live view** sets `live.initialView` for the next call. **Expanded** (the default) fills the chat area and keeps the app toolbar available. **Full screen** covers the whole page. **Embedded** floats the call over the transcript. Drag the video or orb to move the controls with it.

**Expand to** sets `live.expandTo` independently of the initial view and **Start with video**. Choose **Expanded** or **Full screen** to set a fixed destination. **Last used** leaves the option unset, so expanding the floating call returns to the last large view in the current call or **Expanded** the first time.

Settings → **Live model** switches the hosted assistant between **GPT Live 1.2** and **Gemini Live** for new calls. The demo server uses `marin` for GPT Live and `Kore` for Gemini Live. **Speech eagerness** controls GPT Live's reply timing. **Allow camera** sets the runtime policy for both models. **Start with video** passes `live={{ startWithVideo: true }}` to CaltraChat. A video-enabled call shows **Start video** and **Stop video**, with a self-preview while sharing. On a device without a camera, the button greys out until one is connected.

For GPT Live 1.2, **Capture requested photos with Decisions** lets the owning tab take a still when it receives an authorized request. Speaking can continue while it saves. **Allow one silent photo on visual cue** independently authorizes one photo during the first GPT Live delegation while the camera is already sharing. In the hosted demo connected to the real API, Decisions photos start on. Silent capture starts off. Use a real runtime with camera access and photo capture enabled. Saved photos appear in the session transcript.

Real calls require a Caltra API with the chosen provider configured. Gemini Live also requires the gateway to forward WebSocket upgrades for `/client/v1/sessions/*/live/*/relay`. The demo's same-origin proxy forwards upgrades with the browser's origin and strips cookies and edge credentials.

If a call drops, match the reference shown in chat to the beginning of `connectionId` in the Live diagnostics. The SDK reports directly to supported Caltra servers. For older servers the demo logs a compact `caltra.live.disconnect` summary in the browser console and sends it to the same-origin Rsbuild development server at `POST /api/live-diagnostics`. This fallback never includes enhanced event history. Reports exclude media, transcripts, credentials and raw provider messages. Delivery is best effort if the device loses connectivity or the browser closes.

In **Local stub** mode Live is simulated and labelled as such: Gemini Live goes through the real SDK relay code against a stub relay that answers about every three seconds of speech with a short tone and a transcript counting received camera frames; GPT Live (WebRTC) is not simulated and reports that when a call starts. The stub keeps its Live settings in memory.

Browsers allow the microphone and camera only in secure contexts (HTTPS or `localhost`). A page that embeds the demo or CaltraChat in an iframe needs `allow="microphone; camera"`, and a restrictive `Permissions-Policy` must allow both.

## Local API stub scenarios

Send `/compact` in Local stub mode to see **Summarizing earlier messages…** with a pulsing dot. After about five seconds, the row becomes an **Earlier messages summarized** divider above the reply. Send `/compact fail` to see the warning state. Reload the session to check that each outcome remains in history. These commands exercise CaltraClient's HTTP history and SSE subscriptions through the bundled CaltraChat.

To preview a clip that yields no transcript, start **Dictate** and choose **Stop
dictation** or **Send dictation**. The stub returns an empty transcript for every
clip. The composer closes the recording controls and keeps any draft text.

Send `/tools` in Local stub mode to stream three consecutive tool-only steps and
a final answer. CaltraChat should show one native **3 tool calls** group;
expand it to see all three calls. Reload the session to check history grouping.
This command is a deterministic local fixture, not a production agent command.

The adapter keeps one assistant UI message per user-delimited response throughout
empty, thinking, tool and answer steps. Thread's native top anchor stays
attached to that stable message. A 1rem inset on the demo host sits outside the
scrollport so the pinned user message does not touch the header; the upstream
Thread, reserve-space logic and scroll behavior are unchanged. Native top anchoring
still intentionally leaves room below a new question for its incoming answer.

Launch with `npm run demo -- --local-stub`. Signal Room loads 60 saved messages,
initially displaying the newest 20. Scroll near the top to load older pages automatically;
compact skeletons appear while loading and your reading position is preserved.
If loading fails, use **Try again**. Send any text for eight streamed
message/tool steps; use Stop to cancel. Create a session to start empty.

Saved messages 58 and 60 include successful/failed tool calls. The local stub
starts with tool counts. Expand a group to load the tool name and status, then
expand the tool to load its arguments and result. The native Copy action follows the
entire response, including trailing tools.

The old `?demo=runtime` simulation and separate `/thread.html` entry are removed.
The server stub still uses deterministic fixtures, but the browser always uses the
real CaltraClient HTTP/SSE path. The browser regression sources now target Signal
Room. Scroll assertions should compare a visible message's viewport-relative
position, not only scrollTop, because layout changes can trigger native anchoring.

## Chat controls

The Settings dialog contains Thinking display, Theme, Color mode, and Language.
Local stub also shows Stream thinking. Theme presets map
to the standard Thread's CSS tokens; System mode follows the OS preference live.
The Thread reset and tokens are scoped to its panel, including tooltip/dialog portals.

CaltraChat supports English and Italian. Thread's copied components consume a
small typed locale context; changing language updates labels, placeholders,
tooltips, tool/reasoning controls and accessibility text without remounting Thread
or clearing the composer draft. Common Italian strings reuse the CaltraChat labels.
Upstream Thread, message layout, composer, and runtime remain in use. Locale changes
do not translate existing messages, provider errors, tool names/results or approval
payloads. The Signal Room shell controls remain English, as in CaltraChat.

**Stream thinking** sends `/think Thinking demo complete` through the shared runtime.
It is enabled only with the HTTP stub. `/think` is not a production API command;
the real demo model may answer it as ordinary text without returning reasoning.
Display settings control how existing reasoning appears in the transcript.
The native Thread pending indicator uses the upstream pulsing dot,
separate from a Reasoning disclosure. It disappears when an answer arrives.

CaltraChat supports Thinking display. The SDK adapter composes the stock Thread
message and reasoning disclosure with `useCaltraReasoning`; reasoning text is
fetched only when the disclosure opens. Auto expands during reasoning and collapses afterward; Collapsed
fetches only when opened, Hidden never fetches, and Expanded stays open. Changing
these controls does not remount the composer.

## Native Thread integration boundary

CaltraChat wraps the pinned assistant-ui React 0.15.30 Thread with its Caltra
runtime and lazy resources; see [provenance](../../packages/react/src/ui/upstream/README.md).
There is no second layout or view selector. The SDK bundles scoped styles,
so consumers need no Tailwind setup. The demo uses the exported SDK component
and supplies only its model controls through ComposerControls. Attachments,
editing, regeneration and feedback remain unavailable in this text-only runtime.

## Model and reasoning choices (unreleased)

Signal Room puts the **Model and reasoning** picker inside the native composer. Choices come from `GET /client/v1/sessions/:id/model-choices`;
the UI never hard-codes production models or supported efforts. A selection
applies to the next message in the current conversation and remains selected
while that runtime is mounted. The picker is disabled during a turn.

The HTTP stub offers Demo Fast and Demo Reasoning (provider default, low, high).
Choose Demo Reasoning and send ordinary text to stream a deterministic reasoning
summary; its effort label confirms the submitted setting. These are simulated
models, not provider inference. Real mode requires the matching Caltra API
release and hosted-agent user choices. Older servers retain session-default
messaging and show a model-catalog error with Retry. This feature does not deploy
or publish either repository automatically.

The Model and reasoning control uses upstream assistant-ui ModelSelector and its native ModelContext registration. Caltra's session model-choices endpoint supplies all choices and effort levels; the local stub supplies deterministic equivalents. The picker registers with the same runtime as the composer. Controls are disabled while a reply is active. ModelContext selection is separate from Thinking display, which only controls disclosure visibility. When an older API does not expose choices, default messaging remains available.

### Previous preview verification (before the native wrapper migration)

The connection picker and composer ModelSelector were verified on the private
branch Sprite, including a 390px viewport, selection across chat views, and the
stub's high-effort response. All 14 demo tests, demo type checking, and the demo
build passed. The real connection authenticated and loaded its separate saved
sessions. The initial production model-choices 404 was resolved by the backend
release. Subsequent client API verification returned all 40 allowed model/effort
pairs for the demo agent. This API check does not establish visual validation of
the later Thinking dropdown.

When supplying the Caltra-owned demo credential to a preview, load the development
tooling environment first and then explicitly supply the demo configuration.
Node's `--env-file` does not overwrite inherited variables; an unrelated inherited
`CALTRA_API_KEY` can otherwise shadow the encrypted demo credential. Never copy
that credential into the SDK checkout.

The model picker uses the stock assistant-ui appearance, including its default trigger and popup sizing. No selector-specific CSS or descriptive hint is added. Its popup mounts within the owning UI theme scope so light/dark and the selected chat theme remain consistent. Catalog errors still appear when actionable.

Thinking uses a dropdown of the selected model’s permitted efforts, including Provider default. This follows assistant-ui’s documented custom-effort composition because its stock horizontal row clips larger catalogs. The native ModelContext registration still forwards the selected model and effort on the next message.

### Session attachments

On the real API connection, enable **Attachments** on the hosted agent and configure private attachment storage in Caltra. `CaltraChat` then exposes assistant-ui's native **Add Attachment** control. The adapter stages and uploads the original, verifies the upload, and keeps Send disabled until that finishes. Sending publishes the attachment by ID; transcript reloads restore authorized attachment names without embedding file bytes or storage URLs.

Sent JPEG, PNG, GIF and WebP images open in assistant-ui's native preview dialog. Other files display their name and the native Download action. Caltra checks session and attachment access before resolving temporary S3 URLs, and checks again on each download click. Image object URLs live only while their message is mounted and are released when leaving the chat. Failed access shows Retry beside the affected file. Viewing previously sent files does not require the agent's upload capability to remain enabled.

The agent can read supported small files directly and search indexed documents when the API has a Bedrock knowledge base configured. Upload completion and search indexing are separate: the first message can be sent after upload, while search may still report that the document is processing. A stub connection does not verify real S3 or Bedrock behavior.

Choose **Local stub → Session questions** to exercise the full-width question
card with a single choice, a multiple choice, and free text. Drafts stay in the
card until final submission. The stub preserves the receipt across a browser
reload and resets it when the demo server restarts.

### Dictation with the real API

Enable **Dictation** for the demo’s hosted runtime in Caltra. In **Real Caltra
API** mode, the SDK checks the saved setting for the selected session and shows
a microphone for supported browsers. While recording, the waveform reacts to the
microphone. Stop puts the transcript in the editable draft. Pressing Enter or
clicking Send while recording transcribes and submits it.
