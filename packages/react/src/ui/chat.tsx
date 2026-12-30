"use client";

import type { SessionQuestionCardProps } from "./session_question_card.js";
import { SessionQuestionAnswers } from "./session_question_answers.js";
import { SessionQuestionPanel } from "./session_question_panel.js";
import { VaultPasswordCard } from "./vault_password_card.js";
import { CaltraLiveContext, CaltraCallPanel, CaltraComposerControls } from "./live.js";
import { AttachmentSession } from "./attachment_content.js";
import { AssistantAttachmentRenderer } from "./assistant_attachment.js";
import { CaltraReasoning, type CaltraReasoningDisplay, type CaltraReasoningProps } from "./reasoning.js";

import {
  AssistantRuntimeProvider, AuiIf,
  ComposerPrimitive, MessagePrimitive, ThreadPrimitive, makeAssistantDataUI, useAuiState, type ToolCallMessagePartProps,
} from "@assistant-ui/react";
import { TriangleAlert } from "lucide-react";
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType, type ComponentPropsWithoutRef, type CSSProperties } from "react";
import { CaltraSessionRuntime, toolMedia, type CaltraMessageContext, type CaltraQuestionAnswersPart, type CaltraSessionMessage } from "@caltra/client";
import { useAssistantUiRuntime, useCaltraReasoningMessages, type CaltraPhotoUploadOptions, type CountedToolMessage, type TurnActivity } from "@caltra/assistant-ui";
import { type UseCaltraRuntimeOptions, type UseCaltraRuntimeResult } from "../use_caltra_runtime.js";
import { caltraThemes, type CaltraColorMode, type CaltraTheme, type CaltraThemeName } from "../themes/index.js";
import { themeStyle, type CaltraChatStyle } from "./theme_style.js";
import { defaultCaltraChatLabels, type CaltraChatLabels } from "./labels.js";
import { italian } from "./italian-labels.js";

import { McpTool, mcpContent } from "./tool_result.js";
import { LazyTool, ToolResourcesVisible } from "./lazy_tool.js";
import { CountedTools } from "./counted_tools.js";
import { LiveReasoningProvider, LiveThinkingDescription, LiveTurnActivityView, TurnActivityView } from "./turn_activity.js";
import { EarlierHistory } from "./earlier_history.js";
import { useCachedViewportProps } from "./viewport_scroll.js";
import { ToolFallback } from "./upstream/components/assistant-ui/elements/tool-fallback.aui.js";
import { Thread, AssistantMessage, UserMessage, ThreadWelcome, ThreadHistorySkeleton, Composer, type ThreadComponents } from "./upstream/components/assistant-ui/elements/thread.aui.js";
import { ThreadLocaleProvider, ThreadTextOverrides, type ThreadLocale, type ThreadLabel } from "./upstream/lib/thread-i18n.js";
import { ThreadPortalContainer } from "./upstream/lib/portal-container.js";
import { PopoverPortalContainer } from "./upstream/components/ui/popover.js";
import { PhotoLocationControl } from "./photo_location_control.js";

const ToolContext = createContext<{ locale?: ThreadLocale; Question?: ComponentType<SessionQuestionCardProps>; labels: CaltraChatLabels; session?: CaltraSessionRuntime; Tool?: ComponentType<ToolCallMessagePartProps>; reasoningDisplay?: CaltraReasoningDisplay; Reasoning?: ComponentType<CaltraReasoningProps> }>({ labels: defaultCaltraChatLabels });

export interface CaltraChatSlotProps { labels: CaltraChatLabels; }
export type CaltraComposerInputProps = Omit<ComponentPropsWithoutRef<typeof ComposerPrimitive.Input>, "children" | "asChild" | "submitOnEnter">;
export type CaltraViewportProps = Omit<ComponentPropsWithoutRef<typeof ThreadPrimitive.Viewport>, "children" | "asChild" | "hidden">;
export interface CaltraComposerProps extends CaltraChatSlotProps {
  /** Allow follow-ups during a running turn. Defaults to true. */
  allowSteering?: boolean;
  submitMode: "enter" | "ctrlEnter" | "none";
  inputProps?: CaltraComposerInputProps;
}
export interface CaltraConnectionProps extends CaltraChatSlotProps {
  unconfirmedSend?: boolean;
  connection: UseCaltraRuntimeResult["connection"];
  error: Error | null;
  historyLoaded: boolean;
  retry(): Promise<void>;
}

/** Slots replace presentation while staying inside the same assistant-ui runtime provider. */
export interface CaltraChatComponents {
  /** Inserts controls without replacing the native composer. */
  ComposerControls?: ComponentType;
  Welcome?: ComponentType<CaltraChatSlotProps>;
  Loading?: ComponentType<CaltraChatSlotProps>;
  Message?: ComponentType<CaltraChatSlotProps>;
  Composer?: ComponentType<CaltraComposerProps>;
  Connection?: ComponentType<CaltraConnectionProps>;
  Tool?: ComponentType<ToolCallMessagePartProps>;
  Question?: ComponentType<SessionQuestionCardProps>;
  Reasoning?: ComponentType<CaltraReasoningProps>;
}

export type CaltraChatSource =
  | (UseCaltraRuntimeOptions & { runtime?: never })
  | { runtime: CaltraSessionRuntime; client?: never; sessionId?: never };

export interface CaltraChatPresentationProps {
  /** Block submission and defer the empty welcome while caller-owned controls initialize. */
  initializing?: boolean;
  /** Native presentation locale; explicit labels take precedence. */
  locale?: ThreadLocale;
  autoFocus?: boolean;
  /** Snapshot application data with each send; not returned in the visible transcript. */
  getContext?: () => CaltraMessageContext | undefined;
  /** Normalize JPEG and HEIC photos before staging their upload. */
  photoUpload?: CaltraPhotoUploadOptions;
  /** Use opt-in controls (`true`) or browser permissions (`"automatic"`) with a compatible API. Defaults to false. */
  photoLocation?: boolean | "automatic";
  /** Defaults to `auto`. Fetching is disclosure-owned; `hidden` opens no reasoning stream. */
  reasoningDisplay?: CaltraReasoningDisplay;
  /** Defaults to count for a chat-owned runtime. Custom Tool renderers use summary. */
  toolHistory?: "count" | "summary";
  /** Upstream assistant-ui options, applied over Caltra's presentation defaults. */
  slotProps?: { viewport?: CaltraViewportProps; composerInput?: CaltraComposerInputProps };
  labels?: Partial<CaltraChatLabels>;
  components?: CaltraChatComponents;
  className?: string;
  style?: CaltraChatStyle;
  /** Named preset or a complete theme from createCaltraTheme. Defaults to assistant-ui. */
  theme?: CaltraThemeName | CaltraTheme;
  /** System follows prefers-color-scheme, including changes while the chat is mounted. */
  colorMode?: CaltraColorMode;
  /** Pause chat-owned text streams while preserving the conversation, draft and active Live call. */
  hidden?: boolean;
  submitMode?: CaltraComposerProps["submitMode"];
  /** Live call options. Video applies when the runtime allows camera input. */
  live?: CaltraChatLiveOptions;
}

export interface CaltraChatLiveOptions {
  /** Initial layout for each Live call. Defaults to expanded within the chat. */
  initialView?: "embedded" | "expanded" | "fullscreen";
  /** Where the floating panel opens. Defaults to the last large view in the call, or expanded. */
  expandTo?: "expanded" | "fullscreen";
  /**
   * Ask for the camera when a video-enabled call starts. Defaults to false.
   * A refused camera never blocks the voice call. Host pages that set a
   * Permissions-Policy, or embed the chat in an iframe, must allow camera as well as microphone.
   */
  startWithVideo?: boolean;
  /** Allow requested photos from the already shared camera on a compatible GPT Live call. */
  decisionPhotos?: boolean;
  /** Allow one silent photo on a visual cue during the first GPT Live delegation while sharing the camera. */
  photoOnFirstSilentDelegation?: boolean;
}

export type CaltraChatProps = CaltraChatSource & CaltraChatPresentationProps;

/** Styled chat with safe loading/empty states. The @caltra/react/ui entry loads its scoped CSS. */
export function CaltraChat(props: CaltraChatProps) {
  // An identity change must discard both the adapter repository and composer draft atomically.
  const Session = useMemo(() => function Session(next: CaltraChatProps) {
    return <ChatSession {...next} />;
  }, [props.client, props.sessionId, props.runtime]);
  return <Session {...props} />;
}


const ChatSlots = createContext<{ labels: CaltraChatLabels; components: CaltraChatComponents; submitMode: CaltraComposerProps["submitMode"];
  inputProps?: CaltraComposerInputProps; galleryLocation?: { checked: boolean; change(checked: boolean): void } }>({ labels: defaultCaltraChatLabels, components: {}, submitMode: "enter" });
const threadStyle = { "--thread-max-width": "var(--caltra-content-width, var(--caltra-theme-content-width, 44rem))" } as CSSProperties;
const emptyComponents: CaltraChatComponents = {};

function ChatSession(props: CaltraChatProps) {
  const { components = emptyComponents, className, style, hidden, theme = "assistant-ui", colorMode = "system", submitMode = "enter", slotProps = {} } = props;
  const toolHistory = components.Tool ? "summary" : (props.toolHistory ?? "count");
  const session = useMemo(() => props.runtime ?? new CaltraSessionRuntime(props.client!, props.sessionId!, { toolHistory }),
    [props.runtime, props.client, props.sessionId, toolHistory]);
  useEffect(() => {
    if (props.runtime) return;
    return () => { void session.stop(); };
  }, [session, props.runtime]);
  useEffect(() => {
    if (props.runtime) return;
    if (!hidden) {
      void session.start().catch(() => undefined);
      return;
    }
    // A connected Live call needs the session channel until it relinquishes ownership.
    const live = session.live;
    const pauseWhenIdle = () => {
      if (!live || (live.getSnapshot().status === "idle" && !live.owner)) void session.pause();
    };
    const unsubscribe = live?.subscribe(pauseWhenIdle);
    pauseWhenIdle();
    return () => { unsubscribe?.(); };
  }, [session, props.runtime, hidden]);
  useLayoutEffect(() => {
    const live = session.live;
    if (!hidden || props.runtime || !live) return;
    const cancelConnecting = () => {
      const { status, transport } = live.getSnapshot();
      if (status === "connecting" && transport === "webrtc") void live.stop().catch(() => undefined);
    };
    // A call can enter recovery while hidden. Cancel inline before it can reacquire media.
    const unsubscribe = live.subscribe(cancelConnecting);
    cancelConnecting();
    return () => { unsubscribe(); };
  }, [hidden, session, props.runtime]);
  const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot);
  const turnActivity = !components.Message && !components.Reasoning && !components.Tool;
  const photoLocationSupported = !!props.photoLocation && snapshot.attachmentsEnabled === true && snapshot.photoLocationEnabled === true;
  const photoLocationEnabled = photoLocationSupported && !hidden && props.photoLocation === true;
  const automaticPhotoLocation = photoLocationSupported && !hidden && props.photoLocation === "automatic";
  useLayoutEffect(() => {
    if (!automaticPhotoLocation) return;
    session.live?.setAutomaticPhotoLocation(true);
    return () => session.live?.setAutomaticPhotoLocation(false);
  }, [session, automaticPhotoLocation]);
  const galleryConsent = useRef(false);
  const [galleryLocationChecked, setGalleryLocationChecked] = useState(false);
  const changeGalleryLocation = useCallback((checked: boolean) => {
    galleryConsent.current = checked;
    setGalleryLocationChecked(checked);
  }, []);
  const takePhotoLocationConsent = useCallback(() => {
    const checked = galleryConsent.current;
    if (checked) changeGalleryLocation(false);
    return checked;
  }, [changeGalleryLocation]);
  useLayoutEffect(() => {
    if (!photoLocationEnabled) changeGalleryLocation(false);
    return () => { galleryConsent.current = false; };
  }, [session, photoLocationEnabled, changeGalleryLocation]);
  const runtime = useAssistantUiRuntime(session, { getContext: props.getContext, initializing: props.initializing,
    questionParts: true, vaultPasswordParts: true, compactionParts: true, turnActivity,
    photoUpload: props.photoUpload ?? (photoLocationSupported ? {} : undefined), takePhotoLocationConsent, automaticPhotoLocation });
  const labels = useMemo(() => ({ ...defaultCaltraChatLabels, ...(props.locale === "it" ? italian : {}), ...props.labels }), [props.labels, props.locale]);
  const resolvedTheme = typeof theme === "string" ? caltraThemes[theme] : theme;
  const [content, setContent] = useState<HTMLDivElement | null>(null);
  const [systemDark, setSystemDark] = useState(() => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: dark)").matches);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const update = () => setSystemDark(media.matches);
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  const dark = colorMode === "dark" || (colorMode === "system" && systemDark);
  // Streaming changes runtime state, not presentation configuration. Stable contexts
  // let native selectors update the affected parts without rerendering every slot.
  const nativeComponents = useMemo<ThreadComponents>(() => ({
    AssistantMessage: AssistantSlot,
    UserMessage: UserSlot,
    Welcome: components.Welcome || props.labels?.welcomeDescription ? WelcomeSlot : undefined,
    Loading: components.Loading ? LoadingSlot : undefined,
    LoadEarlier: EarlierHistorySlot,
    Composer: ComposerSlot,
    ComposerControls: CaltraComposerControls,
    ToolFallback: ToolRenderer,
    WorkingStatus: turnActivity ? WorkingStatus : undefined,
  }), [components, props.labels?.welcomeDescription, turnActivity]);
  const textOverrides = useMemo(() => nativeLabels(props.labels), [props.labels]);
  const slots = useMemo(() => ({ labels, components, submitMode, inputProps: slotProps.composerInput,
    galleryLocation: photoLocationEnabled ? { checked: galleryLocationChecked, change: changeGalleryLocation } : undefined }),
  [labels, components, submitMode, slotProps.composerInput, photoLocationEnabled, galleryLocationChecked, changeGalleryLocation]);
  const toolSettings = useMemo(() => ({ labels, session, Tool: components.Tool, Question: components.Question, locale: props.locale,
    reasoningDisplay: hidden ? "hidden" as const : (props.reasoningDisplay ?? "auto"), Reasoning: components.Reasoning }),
  [labels, session, components.Tool, components.Question, components.Reasoning, hidden, props.reasoningDisplay, props.locale]);
  const viewportProps = useCachedViewportProps(session, slotProps.viewport);
  const thread = useMemo(() => <Thread composeWhileLoading={props.initializing ? "draft" : "send"} components={nativeComponents} autoFocus={props.autoFocus} rootStyle={threadStyle}
    viewportProps={viewportProps} composerInputProps={slotProps.composerInput} submitMode={submitMode} />,
  [nativeComponents, props.initializing, props.autoFocus, viewportProps, slotProps.composerInput, submitMode]);
  const Connection = components.Connection ?? CaltraConnection;
  const startWithVideo=props.live?.startWithVideo===true;
  const decisionPhotos=props.live?.decisionPhotos===true;
  const photoOnFirstSilentDelegation=props.live?.photoOnFirstSilentDelegation===true;
  const initialView = props.live?.initialView;
  const expandTo = props.live?.expandTo;
  const offlineLabel = props.labels?.liveOffline;
  const hasSession = snapshot.historyLoaded && snapshot.session !== null;
  const liveContext = useMemo(() => ({
    live: hasSession ? session.live : undefined,
    Controls: hasSession ? components.ComposerControls : undefined,
    startWithVideo, decisionPhotos, photoOnFirstSilentDelegation, initialView, expandTo,
    labels, photoLocationEnabled, locale: props.locale, offlineLabel, hidden,
  }), [hasSession, session.live, components.ComposerControls, startWithVideo, decisionPhotos, photoOnFirstSilentDelegation, initialView, expandTo, labels, photoLocationEnabled, props.locale, offlineLabel, hidden]);
  return <CaltraLiveContext.Provider value={liveContext}><AssistantRuntimeProvider runtime={runtime}>
    <ThreadLocaleProvider value={props.locale ?? "en"}><ThreadTextOverrides.Provider value={textOverrides}>
    <ChatSlots.Provider value={slots}>
    <ToolContext.Provider value={toolSettings}><ToolResourcesVisible.Provider value={!hidden}>
      <QuestionAnswersRenderer />
      <VaultPasswordRenderer />
      <CountedToolsRenderer />
      <TurnActivityRenderer />
      <CompactionRenderer />
      <AssistantAttachmentRenderer />
    <ThreadPortalContainer.Provider value={content}><PopoverPortalContainer.Provider value={content}>
      <div className={`caltra-chat${dark ? " dark" : ""}${className ? ` ${className}` : ""}`} style={{ ...themeStyle(resolvedTheme), ...style }} data-theme={resolvedTheme.name} data-color-mode={colorMode} hidden={hidden} aria-label={labels.chat} lang={props.locale}>
        <div ref={setContent} className="caltra-chat__content">
          <Connection labels={labels} connection={snapshot.connection} error={snapshot.error} historyLoaded={snapshot.historyLoaded}
            unconfirmedSend={!!snapshot.unconfirmedSend} retry={() => session.reconnect()} />
          {snapshot.olderError && <div className="caltra-chat__connection" role="alert">{labels.olderFailed}</div>}
          <AttachmentSession.Provider value={session}>{thread}</AttachmentSession.Provider>
        </div>
      </div>
    </PopoverPortalContainer.Provider></ThreadPortalContainer.Provider>
    </ToolResourcesVisible.Provider></ToolContext.Provider></ChatSlots.Provider></ThreadTextOverrides.Provider></ThreadLocaleProvider>
  </AssistantRuntimeProvider></CaltraLiveContext.Provider>;
}

/** Explicit caller labels adapt native strings; absent overrides keep upstream defaults. */
function nativeLabels(labels?: Partial<CaltraChatLabels>): Partial<Record<ThreadLabel, string>> {
  const map: Partial<Record<keyof CaltraChatLabels, ThreadLabel>> = {
    welcomeTitle: "How can I help you today?", placeholder: "Send a message...", messageInput: "Message input",
    send: "Send message", stop: "Stop generating", copy: "Copy", scrollToBottom: "Scroll to bottom",
    loading: "Loading conversation", loadOlder: "Load earlier messages", olderLoading: "Loading earlier messages",
    thought: "Reasoning", reasoningLoading: "Loading reasoning…", reasoningFailed: "Could not load reasoning.", retry: "Try again",
  };
  const result: Partial<Record<ThreadLabel, string>> = {};
  for (const [key, text] of Object.entries(labels ?? {})) {
    const native = map[key as keyof CaltraChatLabels];
    if (native && text !== undefined) result[native] = text;
  }
  return result;
}
function WelcomeSlot() { const { components, labels } = useContext(ChatSlots); const Component = components.Welcome ?? CaltraWelcome; return <Component labels={labels} />; }
function LoadingSlot() { const { components, labels } = useContext(ChatSlots); const Component = components.Loading!; return <Component labels={labels} />; }
function EarlierHistorySlot() { const { session, labels } = useContext(ToolContext); return session ? <EarlierHistory session={session} labels={labels} /> : null; }
function MessageSlot() { const { components, labels } = useContext(ChatSlots); const Component = components.Message!; return <Component labels={labels} />; }
function ComposerSlot({ autoFocus }: { autoFocus?: boolean }) {
  const { components, galleryLocation, ...props } = useContext(ChatSlots);
  const { session, locale, Question } = useContext(ToolContext);
  const CustomComposer = components.Composer;
  return <>
    <CaltraCallPanel />
    <AuiIf condition={s => !s.thread.isLoading}>
      {session && <SessionQuestionPanel key={session.sessionId} session={session} locale={locale} Question={Question} />}
    </AuiIf>
    {galleryLocation && <PhotoLocationControl label="Include saved location with the next JPEG or HEIC photo"
      checked={galleryLocation.checked} onChange={galleryLocation.change} />}
    {CustomComposer ? <CustomComposer {...props} /> : <Composer autoFocus={autoFocus} allowSteering />}
  </>;
}
function AssistantSlot() {
  const { components, labels } = useContext(ChatSlots);
  const questionOnly = useAuiState(state => state.message.metadata.custom.caltraQuestionOnly === true);
  if (questionOnly) return null;
  return components.Message ? <MessageSlot /> : <CaltraMessage labels={labels} />;
}

function UserSlot() {
  const { components } = useContext(ChatSlots);
  const hasAnswers = useAuiState(state => state.message.parts.some(part => part.type === "data" && part.name === "caltra-question-answers"));
  if (hasAnswers) return <MessagePrimitive.Root data-role="user" className="w-full min-w-0 px-2">
    <MessagePrimitive.Parts />
  </MessagePrimitive.Root>;
  return components.Message ? <MessageSlot /> : <UserMessage />;
}

export function CaltraWelcome({ labels }: CaltraChatSlotProps) {
  return <ThreadTextOverrides.Provider value={nativeLabels(labels)}><ThreadWelcome />{labels.welcomeDescription && <p>{labels.welcomeDescription}</p>}</ThreadTextOverrides.Provider>;
}
export function CaltraHistoryLoading({ labels }: CaltraChatSlotProps) {
  return <ThreadTextOverrides.Provider value={nativeLabels(labels)}><ThreadHistorySkeleton /></ThreadTextOverrides.Provider>;
}
export function CaltraMessage(_props: CaltraChatSlotProps) {
  const role = useAuiState(state => state.message.role);
  const hasLiveReasoning = useAuiState(state => typeof state.message.metadata.custom.caltraWorkingReasoningId === "string");
  const { session } = useContext(ToolContext);
  if (role === "user") return <UserMessage />;
  return <LiveReasoningProvider session={session} active={hasLiveReasoning}>
    {session && <ReasoningRenderer session={session} />}
    <AssistantMessage />
  </LiveReasoningProvider>;
}
export function CaltraComposer({ labels, submitMode, inputProps, allowSteering = true }: CaltraComposerProps) {
  return <ThreadTextOverrides.Provider value={nativeLabels(labels)}><Composer inputProps={inputProps} submitMode={submitMode} allowSteering={allowSteering} /></ThreadTextOverrides.Provider>;
}

const QuestionAnswersRenderer = makeAssistantDataUI<{ answers: CaltraQuestionAnswersPart["answers"] }>({
  name: "caltra-question-answers",
  render: function QuestionAnswers({ data }) {
    const { locale } = useContext(ToolContext);
    return <SessionQuestionAnswers answers={data.answers} locale={locale} />;
  },
});

const VaultPasswordRenderer = makeAssistantDataUI<{ requestId: string }>({
  name: "caltra-vault-password-request",
  render: function VaultPassword({ data }) {
    const { session, locale } = useContext(ToolContext);
    const visible = useContext(ToolResourcesVisible);
    return session && visible ? <VaultPasswordCard key={`${session.sessionId}:${data.requestId}`}
      requestId={data.requestId} session={session} locale={locale} /> : null;
  },
});

const CountedToolsRenderer = makeAssistantDataUI<{ messages: CountedToolMessage[] }>({
  name: "caltra-tool-count",
  render: function ToolCount({ data }) {
    const { session, labels } = useContext(ToolContext);
    return session ? <CountedTools messages={data.messages} session={session} labels={labels} /> : null;
  },
});

const TurnActivityRenderer = makeAssistantDataUI<TurnActivity>({
  name: "caltra-turn-activity",
  render: function Activity({ data }) {
    const { session, labels, locale, reasoningDisplay = "auto" } = useContext(ToolContext);
    const View = data.live ? LiveTurnActivityView : TurnActivityView;
    return session ? <View activity={data} session={session}
      labels={labels} locale={locale} reasoningDisplay={reasoningDisplay} /> : null;
  },
});

function WorkingStatus() {
  const { session, locale, reasoningDisplay } = useContext(ToolContext);
  const working = useAuiState(state => state.message.metadata.custom.caltraWorking === true);
  const messageId = useAuiState(state => state.message.metadata.custom.caltraWorkingReasoningId);
  if (!working || !session) return null;
  const fallback = locale === "it" ? "Sto ragionando" : "Thinking";
  return <span aria-hidden="true" className="ms-2 text-sm text-muted-foreground wrap-break-word">
    {(reasoningDisplay === "auto" || reasoningDisplay === "expanded") && typeof messageId === "string"
      ? <LiveThinkingDescription session={session} messageId={messageId} fallback={fallback} /> : fallback}
  </span>;
}

type CompactionNoticeData = { status: NonNullable<CaltraSessionMessage["compaction_status"]> };

const CompactionRenderer = makeAssistantDataUI<CompactionNoticeData>({
  name: "caltra-compaction",
  render: function Compaction({ data }: { data: CompactionNoticeData }) {
    const { locale } = useContext(ToolContext);
    const { status } = data;
    const labels = locale === "it"
      ? { in_progress: "Riepilogo dei messaggi precedenti…", completed: "Messaggi precedenti riepilogati", failed: "Impossibile riepilogare i messaggi precedenti" }
      : { in_progress: "Summarizing earlier messages…", completed: "Earlier messages summarized", failed: "Couldn’t summarize earlier messages" };
    const label = labels[status];
    const previousStatus = useRef(status);
    const [announcement, setAnnouncement] = useState("");
    useEffect(() => {
      // The transcript keeps completed notices, but opening history should not
      // announce an old success or failure as a new status change.
      if (status === "in_progress" || previousStatus.current !== status) setAnnouncement(label);
      previousStatus.current = status;
    }, [label, status]);
    return (
      <div className="caltra-compaction-status" data-state={status}>
        <span className="caltra-compaction-status__label">
          {status === "in_progress" && <span className="caltra-compaction-status__pulse" aria-hidden="true" />}
          {status === "failed" && <TriangleAlert size={14} aria-hidden="true" />}
          <span>{label}</span>
        </span>
        <span className="sr-only" role="status">{announcement}</span>
      </div>
    );
  },
});

function ToolRenderer(props: ToolCallMessagePartProps) {
  const { Tool } = useContext(ToolContext);
  return Tool ? <Tool {...props} /> : <CaltraTool {...props} />;
}

/** The upstream assistant-ui ToolFallback; retained under the existing public name. */
export function CaltraTool(props: ToolCallMessagePartProps) {
  const { session, labels } = useContext(ToolContext);
  const artifact = props.artifact;
  const lifecycle = artifact && typeof artifact === "object" && "caltraToolStatus" in artifact
    ? artifact.caltraToolStatus : undefined;
  // assistant-ui derives a completed part from any result, even isError.
  // Normalize Caltra's durable per-call status at the boundary, not in upstream UI.
  const status: ToolCallMessagePartProps["status"] = lifecycle === "cancelled"
    ? { type: "incomplete", reason: "cancelled" }
    : lifecycle === "failed" || props.isError
      ? { type: "incomplete", reason: "error" }
      : lifecycle === "running"
        ? { type: "running" }
        : props.status;
  const media = toolMedia(props.result, { name: props.toolName, status: lifecycle, arguments: props.args });

  if (session && artifact && typeof artifact === "object" && "caltraToolDetailsLoaded" in artifact
    && (artifact.caltraToolDetailsLoaded === false || (media && !media.hasImages)) && "caltraMessageId" in artifact && typeof artifact.caltraMessageId === "string") {
    const toolStatus = lifecycle === "running" || lifecycle === "completed" || lifecycle === "failed" || lifecycle === "cancelled"
      ? lifecycle : undefined;
    return <LazyTool {...props} status={status} session={session} messageId={artifact.caltraMessageId}
      lifecycle={toolStatus} labels={labels} />;
  }
  const blocks = mcpContent(props.result);
  if (blocks || media) return <McpTool {...props} status={status} blocks={blocks ?? []} />;
  return <ToolFallback {...props} status={status} />;
}

export function CaltraConnection({ labels, connection, error, unconfirmedSend, retry }: CaltraConnectionProps) {
  const [retrying, setRetrying] = useState(false);
  // Automatic connection recovery is silent; only an actionable failure needs a banner.
  if (!unconfirmedSend && connection !== "failed" && !(connection === "connected" && error)) return null;
  return <div className="caltra-chat__connection" role="alert">
    <span>{unconfirmedSend ? labels.deliveryUnknown ?? defaultCaltraChatLabels.deliveryUnknown : labels.connectionFailed}</span>
    <button type="button" disabled={retrying} onClick={() => {
      setRetrying(true);
      void retry().catch(() => undefined).finally(() => setRetrying(false));
    }}>{unconfirmedSend ? labels.refreshConversation ?? defaultCaltraChatLabels.refreshConversation : labels.retry}</button>
  </div>;
}

/** Adapts the text-free reasoning metadata to Caltra's separately loaded disclosure. */
function ReasoningRenderer({ session }: { session: CaltraSessionRuntime }) {
  const { labels, reasoningDisplay = "hidden", Reasoning = CaltraReasoning } = useContext(ToolContext);
  const messages = useCaltraReasoningMessages();
  return <>{messages.map(message => <Reasoning key={message.messageId} session={session}
    {...message} display={reasoningDisplay} labels={labels} />)}</>;
}
