"use client";
import { createContext, useCallback, useContext, useRef, useSyncExternalStore, type ComponentType } from 'react';
import type { CaltraLive, CaltraLiveVideoError } from '@caltra/client';
import { AudioLinesIcon, LoaderCircleIcon } from 'lucide-react';
import { TooltipIconButton } from './upstream/components/assistant-ui/elements/tooltip-icon-button.js';
import { VoiceConversation } from './upstream/components/assistant-ui/elements/voice-conversation.js';
import { Button } from './upstream/components/ui/button.js';
import { defaultCaltraChatLabels, type CaltraChatLabels } from './labels.js';
import { MobileCamera, useMobileCamera } from './mobile_camera.js';
import { CameraPhotoFeedback } from './camera_photo_feedback.js';

/** Keeps media state outside assistant-ui's mutually exclusive text/voice execution runtime. */
export const CaltraLiveContext=createContext<{live?:CaltraLive;Controls?:ComponentType;startWithVideo?:boolean;labels?:CaltraChatLabels}>({});

const cameraLabel:Record<CaltraLiveVideoError,keyof CaltraChatLabels>={'not-found':'cameraNotFound',denied:'cameraDenied',stopped:'cameraStopped',failed:'cameraFailed','switch-failed':'cameraSwitchFailed',rejected:'cameraRejected'};
function cameraText(labels:CaltraChatLabels|undefined,error:CaltraLiveVideoError):string {
  const key=cameraLabel[error];
  return labels?.[key]??defaultCaltraChatLabels[key]!;
}

export function CaltraComposerControls() {
  const {live,Controls,startWithVideo}=useContext(CaltraLiveContext);
  return <>{Controls&&<Controls/>}{live&&<LiveButton live={live} startWithVideo={startWithVideo===true}/>}</>;
}

function LiveButton({live,startWithVideo}:{live:CaltraLive;startWithVideo:boolean}) {
  const state=useSyncExternalStore(live.subscribe,live.getSnapshot,live.getSnapshot);
  if(!state.enabled)return null;
  const connecting=state.status==='connecting';
  const ending=state.status==='ending'||state.awaitingClose===true;
  return <TooltipIconButton type="button" data-caltra-live-trigger="" className="ms-auto me-1.5 shrink-0" tooltip={state.elsewhere?'Live is active in another tab':ending?'Ending Live call':connecting?'Cancel Live connection':'Start Live'} aria-label={ending?'Ending Live call':connecting?'Cancel Live connection':'Start Live'} aria-busy={connecting||ending}
    disabled={state.elsewhere||state.status==='active'||ending} onClick={()=>{void (connecting?live.stop():live.start({video:startWithVideo}));}} variant="ghost" size="icon">
    {connecting||ending?<LoaderCircleIcon className="size-4 animate-spin motion-reduce:animate-none"/>:<AudioLinesIcon className="size-4"/>}
  </TooltipIconButton>;
}

export function CaltraCallPanel() {
  const {live,labels}=useContext(CaltraLiveContext);
  return live ? <LivePanel live={live} labels={labels}/> : null;
}

function LivePanel({live,labels}:{live:CaltraLive;labels?:CaltraChatLabels}) {
  const state=useSyncExternalStore(live.subscribe,live.getSnapshot,live.getSnapshot);
  const mobile=useMobileCamera();
  const cancelPhoto=useCallback(()=>live.cancelPhotoCapture(),[live]);
  // Resizing or expanding the camera remounts the viewfinder, but the shot only flashes once.
  const animatedPhoto=useRef<string|null>(null);
  const claimPhotoAnimation=useCallback((captureId:string)=>{
    if(animatedPhoto.current===captureId)return false;
    animatedPhoto.current=captureId;
    return true;
  },[]);
  // Camera problems are a brief tooltip on the video button, not a notice in the chat. Only a runtime
  // that stops accepting video removes the button, so that one case keeps a notice.
  const videoNotice=state.videoError&&state.videoError!=='rejected'?cameraText(labels,state.videoError):null;
  return <>
    {state.elsewhere&&<div className="caltra-chat__connection" role="status">Live is active in another tab.</div>}
    {state.awaitingClose&&<div className="caltra-chat__connection" role="status">The previous Live call is still closing. You can start Live in another chat.</div>}
    {state.error&&<div className="caltra-chat__connection" role="alert">{state.error}</div>}
    {mobile&&state.videoStream&&state.status==='active'&&
      <MobileCamera live={live} stream={state.videoStream} notice={videoNotice} muted={state.muted}
        canSwitchCamera={state.canSwitchCamera} cameraZoom={state.cameraZoom} playbackBlocked={state.playbackBlocked}
        photoCapture={state.photoCapture} claimPhotoAnimation={claimPhotoAnimation}/>}
    {(state.status==='connecting'||state.status==='active')&&<VoiceConversation mode={state.status==='active'?(state.speaking?'speaking':'listening'):'connecting'}
        showStatusText={false} layout="composer"
        amplitude={state.amplitude} transcript={state.transcript} muted={state.muted}
        onToggleMute={state.status==='active'?()=>live.setMuted(!state.muted):undefined}
        onEnd={()=>{void live.stop();}}
        // Show the camera control only when the current call can carry video.
        video={state.video==='unavailable'?undefined:state.video}
        onToggleVideo={state.status==='active'?()=>{if(state.video==='off')void live.startVideo();else live.stopVideo();}:undefined}
        videoStream={mobile&&state.status==='active'?null:state.videoStream}
        previewOverlay={!mobile&&state.videoStream&&<CameraPhotoFeedback layout="compact" capture={state.photoCapture}
          onCancel={cancelPhoto} claimAnimation={claimPhotoAnimation}/>}
        onSwitchCamera={state.canSwitchCamera?()=>{void live.switchCamera();}:undefined}
        videoNotice={videoNotice} videoBlocked={state.videoError==='not-found'}/>}
    {state.videoError==='rejected'&&<div className="caltra-chat__connection" role="status">{cameraText(labels,'rejected')}</div>}
    {state.playbackBlocked&&<Button onClick={()=>{void live.play();}}>Enable voice playback</Button>}
  </>;
}
