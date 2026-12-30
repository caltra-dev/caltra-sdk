# `@caltra/react`

Ready-to-use Caltra chat with scoped standard styling, plus a headless assistant-ui runtime.
The styled entry point is available starting in **0.9.0**.

## Session desktop

Use `ComputerLiveView` from the same styled entry as `BrowserLiveView`. The client and the selected chat’s session ID are the only required props. Provide a height for the desktop, just as you would for the chat.

```tsx
import type { CaltraClient } from "@caltra/client";
import { ComputerLiveView } from "@caltra/react/ui";

export function SessionDesktop({ client, sessionId }: { client: CaltraClient; sessionId: string }) {
  return <section style={{ height: "80dvh" }}>
    <ComputerLiveView client={client} sessionId={sessionId} labels={{ refresh: "Retry" }} />
  </section>;
}
```

Mount the viewer when the user opens a desktop and unmount it when they close it. Opening starts or resumes the private session VM in watch mode. The agent can continue acting. Select **Take control** in the header or click the desktop and confirm to pause agent input. The original click is discarded. **Hand back** restores watch mode on the same connection. Only session owners can interact, and the hosted agent needs **Sandbox / VM** enabled. When the agent is still finishing an operation, the stream stays open and you can retry.

The SDK renders a single header with connection and clipboard feedback on the left, **Take control** or **Hand back** in the center and clipboard buttons on the right. The viewer includes the controls and their styles automatically.

Keyboard input, modifier reset and clipboard controls are active only after the server confirms control. While you control the desktop, the remote canvas accepts keyboard input directly. A quick reopen may wait briefly for the previous connection to close.

Changing the session or client, unmounting the component, or leaving the page disconnects and releases the input lease. Calling `client.invalidateToken()` immediately disconnects locally and lets the server expire the lease to avoid obtaining new credentials. Use **Refresh** to retry after an error, restoring a cached page or an identity reset.

On acquiring control, loss of canvas focus, handback and disconnect, the viewer sends only key-up events for standard Ctrl, Alt, Shift, Super/Meta and AltGr modifiers. This clears input left held by an interrupted session without typing anything into the VM. A broken connection can miss cleanup, so the next connection repeats it.

Clipboard sharing is text only and requires a secure context. Choose **Send clipboard to desktop** to read the device clipboard, then press Ctrl+V inside the desktop. Copy text in the VM to enable **Copy from desktop**, which writes that text to your device. Each transfer requires a click and browser permission. Text is limited to 64 KiB of UTF-8. Sends accept Latin-1 characters to avoid silent replacement on legacy VNC servers. Handback or disconnect clears the viewer’s copy of guest text.

The viewer loads noVNC on demand. Allow WebSocket connections to the Caltra relay (`wss://app.caltra.dev` in production) in your Content Security Policy. Register the embedding site’s exact HTTPS origin with the environment. Keep the grant and lease out of application logs. Customize styling with `className` and translate controls, feedback and accessible names with `labels` (`Partial<ComputerLiveViewLabels>`).

### Desktop appearance and components

`ComputerLiveView` accepts the same `theme`, `colorMode`, `className` and `style` props as `CaltraChat`. Share a named preset or a `createCaltraTheme` result between them. The default `assistant-ui` theme follows the system color mode. Pass `headerEnd` for a trailing host action such as a modal close button. Changes to appearance, translated labels and presentation slots keep the current stream and input mode.

Replace individual surfaces through `components.Header`, `components.Notice` (loading, retry and error states) and `components.Confirmation` (the contents of the SDK’s takeover dialog). Use the exported defaults to compose with your own UI. The viewer owns the canvas, read-only input shield, confirmation dialog, clipboard policy, control requests and cleanup.

```tsx
import { ComputerLiveView, type ComputerHeaderProps } from "@caltra/react/ui";

function DesktopHeader({ labels, control, status, headerEnd }: ComputerHeaderProps) {
  return <header>
    <strong>{labels.title}</strong>
    <span role="status">{status}</span>
    {control && <button type="button" disabled={control.disabled} onClick={control.onClick}>
      {control.label}
    </button>}
    {headerEnd}
  </header>;
}

const components = { Header: DesktopHeader };

// Inside the host's session component, in a container with a defined height:
<ComputerLiveView client={client} sessionId={sessionId} theme="ocean" colorMode="light"
  components={components} headerEnd={<button type="button" onClick={close}>Close</button>} />;
```

For host-owned styling, pass `unstyled`. The viewer renders semantic controls without the scoped chat class, theme variables or styled button primitives. It keeps only the layout needed to size the display, cover it while watching and position the confirmation. Supply your own styles through `className`, `style` and the slots. The styled entry imports CSS scoped to themed viewers. The default surfaces are exported as `ComputerHeader`, `ComputerNotice` and `ComputerConfirmation`. Use `ComputerLiveViewComponents`, `ComputerHeaderProps`, `ComputerNoticeProps` and `ComputerConfirmationProps` for your replacements. Use the supplied action labels and disabled flags, and call action handlers from user gestures.

## Styled chat

Install the styled chat and its peer dependencies:

```bash
npm install @caltra/client @caltra/react @assistant-ui/react@0.15.30 react react-dom
```

```tsx
import { CaltraChat } from "@caltra/react/ui";
import type { CaltraClient } from "@caltra/client";

export function Assistant({ client, sessionId }: { client: CaltraClient; sessionId: string }) {
  return <div style={{ height: "100dvh" }}><CaltraChat client={client} sessionId={sessionId} /></div>;
}
```

The `@caltra/react/ui` entry automatically imports its scoped CSS through your application's
CSS-capable bundler. No separate stylesheet import, Tailwind, shadcn setup, copied component
source, or host CSS reset is required. The explicit `@caltra/react/styles.css` export remains
available for compatibility. The headless `@caltra/react` entry does not import CSS. The defaults
include a welcome, history skeleton with a mounted composer (the loading label is screen-reader-only), Markdown transcript, copy icon with checkmark feedback and localized accessible labels/tooltips, scroll-to-bottom button,
upstream text composer, connection recovery and retry. Enter sends; Shift+Enter inserts a newline.
While a turn runs, the native Stop control calls `CaltraClient.cancelSession`, then reloads persisted history. A failed cancellation preserves the running state and exposes the existing error alert; Stop can be retried. HTTP cancellation also works while the event stream reconnects. Running-state presentation follows the persisted queued/running turn on current servers, including pauses between messages and tools. Older servers retain the legacy message-activity fallback.

When Caltra summarizes earlier messages, CaltraChat shows a localized activity row with a dot. The same row becomes a divider above the reply, or a warning if summarization fails. The saved marker remains readable after reload. Consumers using their own assistant-ui Thread receive the notice's text by default.
You can type immediately. With a session selected and the runtime started, text submission
uses authenticated HTTP while events connect and history loads. The first submitted turn replaces
the skeleton. Saved history loads above it. Focus and the next draft survive that update.
Attachments and Live appear when the session reports the relevant capabilities.
Pass `initializing` while caller-owned controls are required for sending. It keeps the input
editable and blocks submission until you clear it. Saved messages appear as soon as the transcript arrives.
An empty chat keeps its loading state until the controls are ready. A blocked Enter or click leaves the text
in the composer. If delivery is uncertain, refresh the conversation before sending again.
The native composer is centered
for a confirmed empty conversation and docked for an existing transcript. Bootstrap integrations may render
`CaltraHistoryLoading` inside the SDK's `caltra-chat` root to use the same presentation.
Markdown uses the upstream assistant-ui `MarkdownText` component, including heading
hierarchy, paragraph/list/blockquote spacing and the standard code-copy header. The
SDK bundles its styling; consumers need no Markdown or Tailwind overrides.
Use `submitMode="ctrlEnter"` or `"none"` to change keyboard submission.

Reopening a recently viewed session on the same client shows the saved transcript and reading
position immediately while the SDK reconnects and refreshes it. The server verifies each new
submission against the current session, including sends from a restored conversation.
Drafts reset on a session change.
Only confirmed empty history displays the welcome. Keep the same client across chat switches,
and invalidate its token and discard it at logout or a user or workspace change. See the
[client runtime](../client/README.md#framework-neutral-session-runtime-0100) for cache lifetime and access boundaries.

Transcript startup opens and begins consuming the session event stream before fetching the
latest 20 messages and session metadata. This subscription-before-snapshot order closes the
startup gap without a duplicate initial history request. Events continue to be consumed while
history is pending. History merges by message ID, stream events deduplicate by event ID,
and completed canonical text replaces provisional text without appending it twice.
HTTP reconciliation never blocks consumption of subsequent events.

CaltraChat automatically requests an older cursor page within 256px of the top of
its own viewport. Compact skeletons appear above existing messages during loading;
assistant-ui owns loading state and prepend anchoring. Automatic loading pauses on
failure until **Try again** is pressed. Browsers without IntersectionObserver retain
a manual load button. The headless result exposes `hasOlderMessages`, `loadingOlder`,
`olderError`, and `loadOlder()` without installing an automatic trigger. `loadOlder`
customizes the fallback button, `olderLoading` the accessible loading announcement,
`olderFailed` the sanitized error feedback, and `retry` the retry button.

Keep the same client instance for the same authenticated identity. Keep the component mounted
and use `hidden` when collapsing a panel to retain its draft and transcript.

## Live calls and video (unreleased)

When the session's runtime has Live enabled, CaltraChat shows a Start Live button in the composer. GPT Live (`gpt-live-1.2`) uses WebRTC and Gemini Live (`gemini-live-1` and `gemini-live-duplex-1`) uses Caltra's relay. Both models can see the caller's camera when the runtime allows video and the caller opts in.

```tsx
<CaltraChat runtime={runtime} live={{ initialView: "embedded", expandTo: "fullscreen" }} />
```

`live.initialView` sets the starting layout for each call. Changes during a call apply to the next call.

| View | Behavior |
| --- | --- |
| `"expanded"` (default) | Fills the CaltraChat component. The surrounding app stays interactive. |
| `"embedded"` | Floats the controls and optional camera preview over the transcript. |
| `"fullscreen"` | Fills the browser viewport and makes the rest of the page inactive. |

`live.expandTo` independently sets where tapping the floating video or choosing **Expand call** takes you. Set it to `"expanded"` or `"fullscreen"` to always open that view. Omit it to return to the last large view used during this call, defaulting to `"expanded"` on first expansion. The example above starts with a floating panel and opens the full browser viewport on tap.

Both large views keep the call controls at the bottom. **Enter full screen** and **Exit full screen** switch between them when the chat and the viewport differ. Browsers without modal dialog support use the expanded view. Use **Minimize call**, **Minimize video** or Escape to return to the transcript. Switching views preserves the microphone, camera, zoom and floating panel position.

During startup and WebRTC recovery, CaltraChat displays **Connecting…** or **Reconnecting…**. The animated voice dot turns fully grayscale while the teal ring rotates around it. The label appears beneath the dot. Camera calls show the label and spinner over a dimmed, frozen preview. The preview stays dark until a frame is available. The SDK keeps the still in memory only during the interruption, discards it when the camera stops or the call ends, and never sends or saves it. Reduced motion keeps the indicators still. Use `labels.liveConnecting` and `labels.liveReconnecting` to override the English and Italian defaults.

Callers can mute, stop video, change views or hang up while connecting. **Start video** becomes available when the call connects. If the browser goes offline during startup, CaltraChat briefly shows an offline notification near the controls. During recovery the reconnecting indicator takes its place. The notification uses `locale`, or the document language when `locale` is omitted, and accepts a `labels.liveOffline` override.

When `hidden` is set, CaltraChat releases its tool and reasoning subscriptions and pauses a chat-owned session stream while Live is idle. Showing it again resumes the session with the transcript and draft in place. A connected call keeps its session channel. CaltraChat cancels pending WebRTC startup or reconnect on a runtime it owns. A runtime passed through `runtime` remains under the host's control.

In the transcript, drag the video or the animated orb to move the controls and preview together. They snap to the nearest of nine positions. You can also focus the group and use the arrow keys. With the camera off, the controls are still movable.

`live.startWithVideo` defaults to `false` in all views. Set it to ask for the camera when a video-enabled call starts. During the call, choose **Start video** to share your camera.

Set `live.decisionPhotos` to `true` to capture a photo when the owning tab receives an authorized request during a compatible GPT Live or Gemini Live call. The camera must already be sharing in a visible tab. The call continues while the photo saves as a session attachment.

Set `live.photoOnFirstSilentDelegation` to `true` to authorize one silent photo on a visual cue during the first GPT Live delegation while the camera is already sharing. Both photo options default to off.

Enable both options for a dedicated silent camera task. Specify a single visual cue in the runtime’s Live instructions. The first delegation before speech triggers a direct SDK shot without a worker or transcript classifier. Any first delegation can trigger that shot, so keep unrelated tasks out of the call. The saved JPEG appears as a user attachment. A later delegation can inspect it.

On phones, the camera prefers the rear camera. In either large view, pinch the feed to change what the Live model sees. Tap the zoom indicator to return to 1×. Cameras that support 0.5× can zoom out past 1×. The browser controls physical lens selection. The SDK can crop the outgoing video when native zoom is unavailable. Switching cameras resets zoom.

When the assistant requests a photo from the shared camera, CaltraChat shows the requested countdown with a **Cancel** button. Escape also cancels the pending shot in either large view. A zero-second request captures immediately. The still briefly shrinks into a corner thumbnail while Caltra saves it as a session attachment. When reduced motion is enabled, the thumbnail appears directly.

Camera permission and errors are independent of voice. A short tooltip on the video button describes camera problems and supports mouse, keyboard and touch. If there is no camera, the button stays disabled until one is connected. If the call rejects video, the panel shows a notice. Stopping video or ending the call releases the camera.

Host pages need microphone and, for video, camera permission. A page that sends a `Permissions-Policy` header must allow both, for example `Permissions-Policy: microphone=(self), camera=(self)`, and an embedding iframe needs `allow="microphone; camera"`. The relay is a WebSocket to the configured `apiUrl` (`wss://…/client/v1/sessions/:id/live/:connection/relay`); a `Content-Security-Policy` must allow it in `connect-src`.

## Themes and color mode

`CaltraChat` defaults to `theme="assistant-ui"` and `colorMode="system"`. The assistant-ui
preset uses the neutral light/dark palette and text-chat composition of assistant-ui's
standard Thread, adapted to Caltra's supported actions and scoped CSS. `ocean` is a second
Caltra preset with blue accents. Neither requires a stylesheet import.

```tsx
<CaltraChat client={client} sessionId={sessionId} theme="ocean" colorMode="dark" />
```

`colorMode` accepts `light`, `dark`, or `system`. System follows the browser's
`prefers-color-scheme`, including changes while mounted. CSS resolves the palette before
hydration; switching modes or themes does not reconnect, reload history, or clear a draft.
Theme scope is one chat, so multiple chats can use different appearances on the same page.
The surrounding application chooses its own color mode independently.

Create reusable custom themes from typed tokens:

```tsx
import { createCaltraTheme, caltraThemes } from "@caltra/react/themes";

const brand = createCaltraTheme({
  name: "brand",
  radius: "0.75rem",
  light: { accent: "#9a3412", accentForeground: "#ffffff" },
  dark: { accent: "#fdba74", accentForeground: "#431407" },
}, caltraThemes["assistant-ui"]);

<CaltraChat client={client} sessionId={sessionId} theme={brand} colorMode="system" />
```

Omitted tokens inherit from the chosen base; defaults are immutable. Colors include
`background`, `foreground`, `muted`, `mutedForeground`, `accent`, `accentForeground`, `border`,
and `error`. `fontFamily`, `radius`, and `contentWidth` apply to both modes. The themes entry
contains only data/types/helpers and does not import CSS. Existing `--caltra-*` CSS overrides
still take precedence; a fixed override applies in both modes, so use theme tokens for
mode-specific branding. `labels` and component slots remain independent of appearance.

## Native Thread

CaltraChat is a session/provider wrapper around the pinned native assistant-ui Thread,
shared with the demo. Thread owns the welcome/loading states, composer, pending dot,
message layout, action bars, grouping, and scrolling. Consecutive backend assistant
steps are projected into one response before Thread groups its content. Copy appears
after the full response, tool calls are disclosed through native count groups, and
CaltraChat loads older history automatically through an integration slot that calls
native pagination. Standalone Thread retains its **Load earlier messages** button.

The SDK bundles scoped Tailwind output, including preflight inside each chat only.
Consumers need no Tailwind configuration. Themes and explicit CSS overrides map
onto native tokens; native fixed sizes remain native. A host inset keeps the pinned
turn clear of the enclosing header.

For advanced composition, `@caltra/react/ui/thread` exports the pinned Thread and
its types, default components and locale providers. Supply AssistantRuntimeProvider
and a `.caltra-chat` host when using it directly. `@caltra/react/ui/model-selector`
exports the native selector and its effort-composition parts; its portal container
should be inside that host. CaltraChat supplies these providers automatically.

## Customize

```tsx
<CaltraChat client={client} sessionId={sessionId}
  labels={{ welcomeTitle: "Come posso aiutarti oggi?", placeholder: "Scrivi un messaggio…" }}
  style={{ "--caltra-accent": "#1d4ed8", "--caltra-radius": "0.75rem" }} />
```

`locale="en" | "it"` translates native Thread controls. Explicit `labels` override
matching native controls and Caltra connection/resource feedback; legacy label fields
remain available to custom slots. Native actions retain their own structure and states. Theme variables include `--caltra-background`, `--caltra-foreground`,
`--caltra-muted`, `--caltra-muted-foreground`, `--caltra-accent`, `--caltra-accent-foreground`,
`--caltra-border`, `--caltra-error`, `--caltra-font-family`, `--caltra-content-width`, and
`--caltra-radius`. CSS is scoped to `.caltra-chat`; `className` is also supported.

Replace presentation with stable component references:

```tsx
function Welcome() { return <h2>Ask about your project</h2>; }
<CaltraChat client={client} sessionId={sessionId} components={{ Welcome }} />
```

Available slots: `Welcome`, `Loading`, `Message`, `Composer`, `Connection`, `Tool`,
`Reasoning`, and `ComposerControls`. The last inserts controls inside the native composer. Each receives the
resolved labels and renders inside the assistant-ui provider. The composer also receives
`submitMode`; connection receives `connection`, `error`, `historyLoaded`, and `retry`.
The default components are exported as `CaltraWelcome`, `CaltraHistoryLoading`, `CaltraMessage`,
`CaltraComposer`, and `CaltraConnection`.

Both the built-in composer and `CaltraComposer` allow follow-ups by default.
During a running turn, typing a draft replaces Stop with **Steer current turn**.
Click it or use the configured submit shortcut to send the draft. Shift+Enter
inserts a newline. To keep drafts local while a response is running, pass
`allowSteering={false}` to `CaltraComposer` in a custom Composer slot.

The default connection component hides routine connecting/reconnecting messages
and shows only actionable failures with Retry. A custom `Connection` slot can
render those intermediate states if needed.

## Headless runtime

```tsx
import { AssistantRuntimeProvider } from "@assistant-ui/react";
import { useCaltraRuntime } from "@caltra/react";
import type { CaltraClient } from "@caltra/client";

export function CustomChat(props: { client: CaltraClient; sessionId: string }) {
  const { runtime, historyLoaded, connection, error, reconnect } = useCaltraRuntime(props);
  return <AssistantRuntimeProvider runtime={runtime}>
    {/* Render your assistant-ui thread. runtime.thread.getState().isLoading remains
        true until history is known; a failed request must not render a welcome. */}
  </AssistantRuntimeProvider>;
}
```

The result also exposes `refresh()` for history reconciliation. `reconnect()` retries transport
without clearing loaded history. Headless imports need no stylesheet. Caltra owns a linear
transcript; pending IDs becoming persisted IDs do not create edit/regeneration branches.

Authentication belongs to `@caltra/client`. Create authorization codes in your authenticated
backend using `@caltra/server`; never expose a server API key in browser code. See the
[repository guide](../../README.md) and `apps/test-app` for the full integration.

## Optional native scrollbar theme (since 0.8.3)

Version 0.8.3 adds an explicitly imported stylesheet; importing the runtime hook
alone does not load CSS. It changes only elements with `caltra-scrollbar` or
`caltra-chat__viewport`, with no global reset or JavaScript scroll handlers:

```tsx
import "@caltra/react/scrollbar.css";

<ThreadPrimitive.Viewport className="caltra-scrollbar">
  {/* Your existing thread content */}
</ThreadPrimitive.Viewport>
```

The default is a thin, rounded native thumb in light gray on a transparent track.
It uses `--caltra-border` when provided. Hover darkens it slightly; focusing the
composer does not darken the scrollbar. The browser/OS controls native visibility
and exact geometry. Forced-color mode uses system colors.

Set variables on the viewport or an ancestor, or override the zero-specificity
rules with your own CSS class. No `!important` is needed:

```css
.my-chat {
  --caltra-scrollbar-thumb: var(--input-border, #d4d4d8);
  --caltra-scrollbar-thumb-hover: #bfc0c7;
  --caltra-scrollbar-track: transparent;
  --caltra-scrollbar-width: thin;
  --caltra-scrollbar-size: 8px;
}

/* Alternatively, retain the browser's default appearance for one viewport. */
.my-native-viewport {
  scrollbar-width: auto;
  scrollbar-color: auto;
}
```

`--caltra-scrollbar-width` accepts the native `auto`, `thin`, or `none` keywords.
Keep a visible scroll affordance where needed; `none` hides the scrollbar.
`--caltra-scrollbar-size` controls width/height only in older WebKit browsers
without the standard properties. The theme does not alter overflow, layout,
scroll anchoring, keyboard navigation or touch input. The styled UI loads these optional rules automatically but leaves the native Thread
scrollbar unchanged. Opt in with `slotProps={{ viewport: { className: "caltra-scrollbar" } }}`.
Import `scrollbar.css` explicitly when using your own components; it has no React dependency
at runtime.

## Tool calls

The styled chat uses Assistant UI's upstream `ToolFallback`, vendored from the
release matching our installed runtime. It shows a compact collapsed tool row
with a status icon; expanding it reveals arguments, results, and available errors.
The SDK bundles scoped styling for light/dark themes, so no Tailwind setup is required.
Opening a tool's details never executes or retries it.

Replace it with `components={{ Tool: MyToolRenderer }}`. This slot receives
assistant-ui `ToolCallMessagePartProps`. The upstream default is also exported
as `CaltraTool`. Native tool labels follow `locale`; legacy tool label fields remain
available to custom renderers. See [source provenance](src/ui/upstream/README.md).

React 0.12.0 with client 0.11.0 requests `include_tools=summary` for history: tool ID, name
and status arrive with the page, while arguments/results are omitted. Opening the default tool
card calls `getSessionToolDetails(sessionId, messageId, toolCallId, signal, { includeImages: true })`. The session runtime
caches and deduplicates requests per call/lifecycle state, retries failed reads, and refreshes
details when a running call becomes terminal. The panel uses upstream ToolFallback parts;
their presentation stays native. Closing/reopening an ordinary completed call reuses its cached details.
An expanded MCP result shows its user-visible `content` blocks in order. Text uses Markdown
with remote images and raw HTML disabled. Inline PNG, JPEG, GIF and WebP previews open in
the chat’s zoom dialog. Raw tool arguments and `structuredContent` stay available to SDK
callers and custom renderers. The default card omits both, including attachment identifiers.
Ordinary JSON tools keep their arguments and result display. The scoped detail request asks
for `include_images=true` on expansion. Closing the card releases its temporary image URLs
and reopening rechecks access. If the server can only return a saved receipt, the chat shows
its visible text blocks.
While details load, the panel shows a mini spinner with an accessible loading label.
The custom `components.Tool` slot remains caller-owned; headless integrations can use
`runtime.getToolDetails(messageId, toolCallId)`. `CaltraToolCall.arguments` is optional on
summary pages. A tool's displayed status does not depend on downloading its result.

Deploy the API supporting summary pages and the scoped detail endpoint before publishing
this SDK change. Legacy `include_tools=true` still returns full details.

`CaltraChat` loads only tool counts in transcript history by default. Opening
a group loads its tool names and statuses. On supporting servers, live activity
subscribes to one stream of names and statuses per active turn. Each expanded
running tool receives its own argument and result updates. Closing the disclosure
releases that subscription. Completed tools fetch missing details once and reuse
them across reopens. Older servers use the HTTP summary and detail endpoints.

Set `toolHistory="summary"` to include tool names
and statuses in history. Chat-owned runtimes use summary history when a custom
`components.Tool` renderer is supplied. The client also falls back to summary
history against APIs earlier than 0.2.143. If you supply your own runtime,
set `toolHistory: "count"` when creating it to enable count-only history.

Client 0.8.3 originally opted in to structured tool history and tool-start events. Deploy the matching
Caltra API support before publishing this client version; older clients keep their existing
text-only wire format. The API exposes public tool arguments/results, never raw model metadata
or reasoning. Copy follows the entire response and copies text only, never tool
arguments or results. Native action bars control visibility during streaming and
on hover; Copy is disabled for a tool-only response. Successful copying shows the
native three-second checkmark.

## Session runtime integration (0.11.0)

There are two mutually exclusive sources for `CaltraChat`:

```tsx
// Chat creates, starts, and stops its own session runtime.
<CaltraChat client={client} sessionId={sessionId} />

// Caller creates and starts this runtime; chat only observes it.
const runtime = client.createSessionRuntime({ sessionId, toolHistory: "count" });
await runtime.start();
<CaltraChat runtime={runtime} />
// Owner calls await runtime.stop() when all consumers are done.
```

Do not create the supplied runtime during every render. Use a stable owner, useMemo, or a keyed component with useState. Unmounting a chat supplied with `runtime` never stops that runtime. Other chats/adapters can keep observing it. Each mounted chat owns its own composer draft; unmounting discards that draft. Use `hidden` to retain a chat's draft when collapsing it. Changing the runtime, client identity or session ID resets the chat's transcript and draft atomically.

### Scrolling and upstream props

The default chat follows incoming content only while the reader is at the bottom. Scrolling up pauses following across message/tool steps and new run-start notifications. The down-arrow button or manually returning to the bottom resumes following. Initial history loading and session changes still position the chat at the bottom.

Use typed upstream options to customize these defaults:

```tsx
<CaltraChat client={client} sessionId={sessionId}
  slotProps={{
    viewport: { scrollToBottomOnRunStart: false, scrollToBottomOnInitialize: true },
    composerInput: { autoFocus: false, submitMode: "ctrlEnter" },
  }} />
```

`slotProps.viewport` derives from `ThreadPrimitive.Viewport`; `composerInput` derives from `ComposerPrimitive.Input`. Explicit values override Caltra's defaults. Configure viewport anchoring/event behavior at mount: assistant-ui 0.15.16 retains the initial event callback/options in the verified integration. Remount the chat (or your custom viewport) to change those options; remounting a chat clears its composer draft. Theme/labels/hidden remain live presentation updates. Classes are appended to the SDK classes and styles are forwarded. These inputs exclude structural children/asChild and the deprecated composer submitOnEnter option (use submitMode), and viewport visibility remains controlled by history loading. Existing `components` slots replace presentation inside the same assistant-ui provider; custom slots can use upstream `useAui`/`useAuiState` directly. A custom Composer receives `inputProps` and chooses how to apply them. Caltra's own history and session lifecycle cannot be replaced through presentation props.

For a fully custom assistant-ui tree, use `useAssistantUiRuntime(sessionRuntime)` from `@caltra/assistant-ui` with upstream `AssistantRuntimeProvider`. See the [adapter guide](../assistant-ui/README.md). The original `useCaltraRuntime({ client, sessionId })` hook remains compatible and creates/manages its session runtime automatically. `CaltraSessionStore` remains a deprecated alias; new consumers import `CaltraSessionRuntime` from `@caltra/client`.

Enable client-side photo conversion with `<CaltraChat client={client} sessionId={sessionId} photoUpload={{}} />`. This resizes JPEG and HEIC/HEIF photos to at most 2,048 px on the long edge and uploads a JPEG. Set `photoUpload={{ maxLongEdge: 2048 }}` to specify a cap explicitly. See the [adapter guide](../assistant-ui/README.md) for format behavior.

`CaltraChat` defaults `photoLocation` to `false`. Location sharing requires a visible chat, enabled attachments, and an API that advertises photo location support.

- Set `photoLocation={true}` to show consent checkboxes. Live consent lasts for the current call. Composer consent applies to the next JPEG or HEIC/HEIF attachment.
- Set `photoLocation="automatic"` to use browser permissions without consent checkboxes. Live requests one fresh browser position when the shutter fires. The composer reads embedded GPS from a JPEG or HEIC/HEIF only when the Permissions API reports geolocation is already granted. Gallery uploads never request a current position or prompt for permission.

Photos still save when location is denied, unavailable, or too slow. Both location modes use the JPEG conversion described above to remove embedded metadata from JPEG and HEIC/HEIF attachments. The SDK sends approved coordinates as attachment metadata outside the JPEG. Embedded hosts must allow geolocation via their browser permissions policy. Original files uploaded without JPEG conversion can contain embedded metadata, including location.

The default viewport preserves the reading position when a new turn starts. Consumers can override upstream viewport options explicitly.

Browser deployment prerequisite: activate the Caltra API/worker capability release before upgrading consumers. Client 0.10.0 sends `x-caltra-session-run-state`, which must be allowed by the API’s CORS policy. The runtime’s missing-field fallback applies only after transport succeeds.

## Thinking display

Version 0.13.0 adds a `reasoningDisplay` presentation prop:

```tsx
<CaltraChat client={client} sessionId={sessionId} reasoningDisplay="auto" />
```

- `hidden` hides reasoning and skips reasoning-text requests. Commentary and tools stay visible.
- `auto` shows summaries as they arrive and collapses activity into **Worked for** when the turn ends.
- `collapsed` keeps summaries closed until the user expands the completed activity.
- `expanded` shows summaries live and opens completed activity containing reasoning automatically.

Live commentary, summaries, and tool calls are shown separately from the final answer.
A short reasoning title can appear next to the working indicator and disappears when
the turn ends. These settings describe the default CaltraChat integration with an API
that supports turn activity. Custom reasoning components own their disclosure behavior.

Changing display mode preserves the chat session and composer draft. Display is independent
of model reasoning settings and model context. Only provider-returned displayable text is
available; encrypted state and signatures remain internal.

Completed activity uses summaries from the transcript when present. Older transcripts
include availability metadata, so expanding can fetch the completed snapshot without
opening a stream. For live reasoning, the message-scoped stream opens before loading
a snapshot. Sequence watermarks prevent overlapping text from appearing twice.

Custom consumers can use `useCaltraReasoning(sessionRuntime, messageId, open)` from
`@caltra/assistant-ui`. It returns `parts`, `loading`, `streaming`, `error`, and `retry()`.
The assistant-ui adapter exposes availability in `message.metadata.custom.caltraReasoning`.
For framework-neutral use, `sessionRuntime.reasoning(messageId)` creates an inert independent
resource with `start()`, `stop()`, `subscribe()`, and `getSnapshot()`. Stop it on disposal.
Multiple consumers own independent subscriptions. The main runtime stops all active resources
when it stops. `components.Reasoning` customizes the packaged disclosure.

Deploy the matching API before upgrading the SDK: metadata query negotiation and the new
reasoning snapshot/stream endpoints are required. Existing clients keep their text-only payloads.

### Session questions

When a hosted Caltra runtime has **Ask clarifying questions** enabled, `CaltraChat`
automatically shows open questions in a panel above the composer. Questions
from later turns join the same ordered list and keep existing drafts. Use the
arrows to review drafts. Skip marks an empty question as skipped. Choosing a
single option or reaching the selection limit confirms the choice immediately.
For text, Other, or fewer selections, press Next, Done or Enter to confirm.
Shift+Enter inserts a line break. Editing an answer reopens it.
Confirming or skipping the last open question automatically submits the set
and resumes the session. The transcript shows a single user message
with the submitted answer values and any skipped or dismissed outcomes. That
message renders again after reload.

Use the exported `SessionQuestionCard` with open questions and an async `onSubmit`
for custom layouts, or supply `components.Question` to customize the renderer
inside `CaltraChat`. The SDK also exposes `getSessionQuestionBatch`,
`submitSessionQuestionBatch`, `listOpenSessionQuestions`,
`submitOpenSessionQuestions`, and paginated `listSessionQuestionAnswers` on
`CaltraClient`. Response permissions come from the server. Custom
transcripts can read the typed `question_answers` part and use
`SessionQuestionAnswers` from `@caltra/react/ui` to render its outcomes.
