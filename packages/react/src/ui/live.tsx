"use client";
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ComponentType, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { CaltraLive, CaltraLiveSnapshot, CaltraLiveVideoError } from '@caltra/client';
import { AudioLinesIcon, LoaderCircleIcon, Maximize2Icon } from 'lucide-react';
import type { CaltraChatLiveOptions } from './chat.js';
import { useThreadText, type ThreadLocale } from './upstream/lib/thread-i18n.js';
import { TooltipIconButton } from './upstream/components/assistant-ui/elements/tooltip-icon-button.js';
import { SelfPreview, VoiceConversation } from './upstream/components/assistant-ui/elements/voice-conversation.js';
import { Button } from './upstream/components/ui/button.js';
import { defaultCaltraChatLabels, type CaltraChatLabels } from './labels.js';
import { italian } from './italian-labels.js';
import { CameraConnection } from './camera_connection.js';
import { CallSurface } from './call_surface.js';
import { CameraPhotoFeedback } from './camera_photo_feedback.js';
import { PhotoLocationControl } from './photo_location_control.js';
import { LivePosition, type LivePoint } from './live_position.js';
import { ThreadPortalContainer } from './upstream/lib/portal-container.js';

/** Keeps media state outside assistant-ui's mutually exclusive text/voice execution runtime. */
export const CaltraLiveContext=createContext<CaltraChatLiveOptions & {
  live?:CaltraLive;Controls?:ComponentType;labels?:CaltraChatLabels;photoLocationEnabled?:boolean;
  locale?:ThreadLocale;offlineLabel?:string;hidden?:boolean;
}>({});

const cameraLabel:Record<CaltraLiveVideoError,keyof CaltraChatLabels>={'not-found':'cameraNotFound',denied:'cameraDenied',stopped:'cameraStopped',failed:'cameraFailed','switch-failed':'cameraSwitchFailed',rejected:'cameraRejected'};
function cameraText(labels:CaltraChatLabels|undefined,error:CaltraLiveVideoError):string {
  const key=cameraLabel[error];
  return labels?.[key]??defaultCaltraChatLabels[key]!;
}

export function CaltraComposerControls() {
  const {live,Controls,startWithVideo,decisionPhotos,photoOnFirstSilentDelegation}=useContext(CaltraLiveContext);
  return <>{Controls&&<Controls/>}{live&&<LiveButton live={live} startWithVideo={startWithVideo===true}
    decisionPhotos={decisionPhotos===true} photoOnFirstSilentDelegation={photoOnFirstSilentDelegation===true}/>}</>;
}

function LiveButton({live,startWithVideo,decisionPhotos,photoOnFirstSilentDelegation}:{
  live:CaltraLive;startWithVideo:boolean;decisionPhotos:boolean;photoOnFirstSilentDelegation:boolean;
}) {
  const { hidden } = useContext(CaltraLiveContext);
  const t = useThreadText();
  const state = useSyncExternalStore(live.subscribe, live.getSnapshot, live.getSnapshot);
  const [recheck, setRecheck] = useState<AbortController | null>(null);
  useLayoutEffect(() => {
    if (!recheck) return;
    const onVisibility = () => { if (document.hidden) recheck.abort(); };
    if (hidden) recheck.abort();
    onVisibility();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      recheck.abort();
    };
  }, [hidden, live, recheck]);
  if (!state.enabled) return null;

  const connecting = state.status === "connecting";
  const closeTimedOut = state.awaitingClose === true && state.closeTimedOut === true;
  const ending = state.status === "ending" || (state.awaitingClose === true && !closeTimedOut);
  const checking = closeTimedOut && !!recheck;
  const busy = connecting || ending || checking;
  const label = ending ? t("Ending Live call") : connecting ? "Cancel Live connection"
    : checking ? t("Checking Live availability") : closeTimedOut ? t("Retry Live") : "Start Live";
  return <TooltipIconButton type="button" data-caltra-live-trigger="" className="ms-auto me-1.5 shrink-0"
    tooltip={state.elsewhere ? "Live is active in another tab" : label} aria-label={label} aria-busy={busy}
    disabled={state.elsewhere || state.status === "active" || ending || checking}
    onClick={() => {
      if (connecting) return void live.stop();
      const options = { video: startWithVideo, ...(decisionPhotos ? { decisionPhotos: true } : {}),
        ...(photoOnFirstSilentDelegation ? { photoOnFirstSilentDelegation: true } : {}) };
      if (!closeTimedOut) return void live.start(options);
      if (hidden || document.hidden) return;
      const controller = new AbortController();
      setRecheck(controller);
      void live.start(options, controller.signal).finally(() => setRecheck(current => current === controller ? null : current));
    }} variant="ghost" size="icon">
    {busy ? <LoaderCircleIcon aria-hidden className="size-4 animate-spin motion-reduce:animate-none" />
      : <AudioLinesIcon aria-hidden className="size-4" />}
  </TooltipIconButton>;
}

export function CaltraCallPanel() {
  const {live,labels}=useContext(CaltraLiveContext);
  return live ? <LivePanel live={live} labels={labels}/> : null;
}

function LivePanel({live,labels}:{live:CaltraLive;labels?:CaltraChatLabels}) {
  const state=useSyncExternalStore(live.subscribe,live.getSnapshot,live.getSnapshot);
  const showOffline = useTemporaryNotice(state.networkNotice === "offline" && !state.reconnecting);
  const showCloseTimeout = useTemporaryNotice(state.status === "idle" && state.closeTimedOut === true);
  const inCall = state.status === 'connecting' || state.status === 'active';
  const networkToast = <LiveToast notice={showCloseTimeout ? "close-timeout" : showOffline ? "offline" : null} />;
  return <>
    {!inCall && networkToast}
    {state.elsewhere&&<div className="caltra-chat__connection" role="status">Live is active in another tab.</div>}
    {state.error&&<div className="caltra-chat__connection" role="alert">{state.error}</div>}
    {inCall && <LiveCall live={live} state={state} networkToast={networkToast}
      notice={state.videoError ? cameraText(labels,state.videoError) : null}/>}
  </>;
}

function useTemporaryNotice(active: boolean) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    setVisible(active);
    if (!active) return;
    const timer = setTimeout(() => setVisible(false), 4_000);
    return () => clearTimeout(timer);
  }, [active]);
  return active && visible;
}

function LiveToast({ notice }: { notice: "offline" | "close-timeout" | null }) {
  const { locale, offlineLabel } = useContext(CaltraLiveContext);
  // Embedding apps may use the document language without configuring the chat locale.
  const language = locale ?? (typeof document !== 'undefined' && /^it(?:-|$)/i.test(document.documentElement.lang) ? 'it' : 'en');
  const message = notice === "close-timeout"
    ? (language === "it" ? "Chiusura della chiamata non confermata" : "Couldn’t confirm the call ended")
    : offlineLabel ?? (language === 'it' ? italian.liveOffline : defaultCaltraChatLabels.liveOffline);
  return <div className="caltra-live-network-toast" aria-live="polite" aria-atomic="true" lang={language}>
    {notice && <span>{message}</span>}
  </div>;
}

/** Mount once per call. Choosing another initial view only affects the next call.
 * The runtime owns the media, so changing layouts never stops or reopens a device. */
function LiveCall({live, state, notice, networkToast}: {
  live: CaltraLive; state: CaltraLiveSnapshot; notice: string | null; networkToast: ReactNode;
}) {
  const { initialView = "expanded", expandTo, photoLocationEnabled, labels, locale } = useContext(CaltraLiveContext);
  const portal = useContext(ThreadPortalContainer);
  const host = portal?.closest<HTMLElement>(".caltra-chat") ?? null;
  const t = useThreadText();
  const fullscreenSupported = typeof HTMLDialogElement !== "undefined" && typeof HTMLDialogElement.prototype.showModal === "function";
  const [view, setView] = useState(() => initialView === "fullscreen" && !fullscreenSupported ? "expanded" : initialView);
  const lastLargeView = useRef(view === "embedded" ? "expanded" : view);
  const openLargeView = useCallback((target: NonNullable<CaltraChatLiveOptions["expandTo"]>) => {
    const next = target === "fullscreen" && !fullscreenSupported ? "expanded" : target;
    lastLargeView.current = next;
    setView(next);
  }, [fullscreenSupported]);
  // Keep the user's snap point for this call even while the embedded panel is unmounted.
  const [position, setPosition] = useState<LivePoint>();
  const restoreFocus = useRef(false);
  const minimize = useCallback(() => {
    restoreFocus.current = true;
    setView("embedded");
  }, []);
  const focusExpand = useCallback((button: HTMLButtonElement | null) => {
    if (!button || !restoreFocus.current) return;
    restoreFocus.current = false;
    button.focus({ preventScroll: true });
  }, []);
  const cancelPhoto=useCallback(()=>live.cancelPhotoCapture(),[live]);
  // Keep the choice across call views and withdraw it when the host hides or disables the controls.
  useLayoutEffect(() => {
    if (photoLocationEnabled) return () => live.setPhotoLocation(false);
  }, [live, photoLocationEnabled]);
  const setPhotoLocation = useCallback((checked: boolean) => live.setPhotoLocation(checked), [live]);
  // Resizing or expanding the camera remounts the viewfinder, but the shot only flashes once.
  const animatedPhotos=useRef(new Set<string>());
  useLayoutEffect(()=>{
    for(const id of animatedPhotos.current){
      if(id!==state.photoCapture?.id&&!state.photoCaptures?.some(photo=>photo.id===id))animatedPhotos.current.delete(id);
    }
  },[state.photoCaptures,state.photoCapture]);
  const claimPhotoAnimation=useCallback((captureId:string)=>{
    if(animatedPhotos.current.has(captureId))return false;
    animatedPhotos.current.add(captureId);
    return true;
  },[]);
  // Camera problems are a brief tooltip on the video button, not a notice in the chat. Only a runtime
  // that stops accepting video removes the button, so that one case keeps a notice.
  const sharingVideo = state.video === "on" || state.video === "starting";
  const stream = sharingVideo ? state.videoStream : null;
  const rejected = state.videoError === "rejected";
  const active = state.status === "active";
  const reconnecting = state.reconnecting === true;
  const pending = reconnecting || state.status === "connecting";
  const text = locale === "it" ? italian : defaultCaltraChatLabels;
  const connectionLabel = reconnecting ? labels?.liveReconnecting ?? text.liveReconnecting
    : pending ? labels?.liveConnecting ?? text.liveConnecting : undefined;
  const showCamera = sharingVideo && (!!stream || pending);
  // One local frame belongs to this interruption, even when moving between layouts.
  const frozen = useRef<HTMLCanvasElement | null>(null);
  const freeze = pending && showCamera && !state.videoError;
  useLayoutEffect(() => {
    if (!freeze) return;
    return () => {
      if (frozen.current) frozen.current.width = 0;
      frozen.current = null;
    };
  }, [freeze]);
  const cameraConnection = showCamera && connectionLabel && <CameraConnection label={connectionLabel}
    frozen={frozen} freeze={freeze} stream={stream} />;
  const toggleVideo = sharingVideo ? () => live.stopVideo()
    : active && !pending && state.video === "off" ? () => { void live.startVideo(); } : undefined;
  const showPhotoLocation = photoLocationEnabled && active && !pending && state.video === "on" && !!stream;
  const locationControl = showPhotoLocation && <PhotoLocationControl label="Include location with Live photos for this call"
    checked={state.photoLocation === true} onChange={setPhotoLocation} overVideo={view !== "embedded"} />;
  const controls = <VoiceConversation mode={pending ? "connecting" : state.speaking ? "speaking" : "listening"}
        connectionLabel={cameraConnection ? null : connectionLabel}
        showStatusText={false} layout="composer"
        amplitude={state.amplitude} transcript={state.transcript} muted={state.muted}
        onToggleMute={() => live.setMuted(!state.muted)}
        onEnd={()=>{void live.stop();}}
        // Show the camera control only when the current call can carry video.
        video={state.video==='unavailable'?undefined:state.video}
        onToggleVideo={toggleVideo}
        videoNotice={rejected ? null : notice} videoBlocked={state.video === "off" && state.videoError === "not-found"}/>;
  if (view !== "embedded") {
    const surface = <CallSurface live={live} stream={stream} notice={stream || rejected ? notice : null} muted={state.muted}
      canSwitchCamera={!pending && state.canSwitchCamera} cameraZoom={pending ? undefined : state.cameraZoom} playbackBlocked={state.playbackBlocked}
      photoCapture={state.photoCapture} claimPhotoAnimation={claimPhotoAnimation}
      locationControl={locationControl} networkToast={networkToast} cameraConnection={cameraConnection}
      host={host} view={view} fullscreenSupported={fullscreenSupported} onMinimize={minimize} onViewChange={openLargeView}>
      {!showCamera && controls}
    </CallSurface>;
    return host ? createPortal(surface, host) : surface;
  }
  const expand = <Button ref={focusExpand} type="button" variant="ghost" size="icon"
    className="caltra-live-expand" data-live-drag="" aria-label={showCamera ? t("Expand video") : t("Expand call")}
    onClick={() => openLargeView(expandTo ?? lastLargeView.current)}><Maximize2Icon className="size-4" /></Button>;
  return <>
    <div className="caltra-live-overlay">
      {networkToast}
      <LivePosition video={showCamera} selected={position} onSnap={setPosition}>
        {showCamera && <SelfPreview stream={stream} compact
          onSwitchCamera={!pending && state.canSwitchCamera ? () => { void live.switchCamera(); } : undefined}>
          {cameraConnection}
          {expand}
          <CameraPhotoFeedback layout="minimized" capture={state.photoCapture}
            onCancel={cancelPhoto} claimAnimation={claimPhotoAnimation}/>
        </SelfPreview>}
        <div className="caltra-live-bar">{!showCamera && expand}{controls}</div>
        {locationControl && <div data-live-photo-location="" className="max-w-56">{locationControl}</div>}
      </LivePosition>
    </div>
    {rejected && <div className="caltra-chat__connection" role="status">{notice}</div>}
    {state.playbackBlocked && <Button onClick={() => void live.play()}>{t("Enable voice playback")}</Button>}
  </>;
}
