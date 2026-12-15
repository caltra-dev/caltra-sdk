"use client";
import { createContext, useContext, useSyncExternalStore, type ComponentType } from 'react';
import type { CaltraLive } from '@caltra/client';
import { AudioLinesIcon, LoaderCircleIcon } from 'lucide-react';
import { TooltipIconButton } from './upstream/components/assistant-ui/elements/tooltip-icon-button.js';
import { VoiceConversation } from './upstream/components/assistant-ui/elements/voice-conversation.js';
import { Button } from './upstream/components/ui/button.js';

/** Keeps media state outside assistant-ui's mutually exclusive text/voice execution runtime. */
export const CaltraLiveContext=createContext<{live?:CaltraLive;Controls?:ComponentType;startWithVideo?:boolean}>({});

export function CaltraComposerControls() {
  const {live,Controls,startWithVideo}=useContext(CaltraLiveContext);
  return <>{Controls&&<Controls/>}{live&&<LiveButton live={live} startWithVideo={startWithVideo===true}/>}</>;
}

function LiveButton({live,startWithVideo}:{live:CaltraLive;startWithVideo:boolean}) {
  const state=useSyncExternalStore(live.subscribe,live.getSnapshot,live.getSnapshot);
  if(!state.enabled)return null;
  const connecting=state.status==='connecting';
  const ending=state.status==='ending';
  return <TooltipIconButton type="button" data-caltra-live-trigger="" className="ms-auto me-1.5 shrink-0" tooltip={state.elsewhere?'Live is active in another tab':ending?'Ending Live call':connecting?'Cancel Live connection':'Start Live'} aria-label={ending?'Ending Live call':connecting?'Cancel Live connection':'Start Live'} aria-busy={connecting||ending}
    disabled={state.elsewhere||state.status==='active'||state.status==='ending'} onClick={()=>{void (connecting?live.stop():live.start({video:startWithVideo}));}} variant="ghost" size="icon">
    {connecting||ending?<LoaderCircleIcon className="size-4 animate-spin motion-reduce:animate-none"/>:<AudioLinesIcon className="size-4"/>}
  </TooltipIconButton>;
}

export function CaltraCallPanel() {
  const {live}=useContext(CaltraLiveContext);
  return live ? <LivePanel live={live}/> : null;
}

function LivePanel({live}:{live:CaltraLive}) {
  const state=useSyncExternalStore(live.subscribe,live.getSnapshot,live.getSnapshot);
  return <>
    {state.elsewhere&&<div className="caltra-chat__connection" role="status">Live is active in another tab.</div>}
    {state.error&&<div className="caltra-chat__connection" role="alert">{state.error}</div>}
    {(state.status==='connecting'||state.status==='active')&&<VoiceConversation mode={state.status==='active'?(state.speaking?'speaking':'listening'):'connecting'}
        showStatusText={false} layout="composer"
        amplitude={state.amplitude} transcript={state.transcript} muted={state.muted}
        onToggleMute={state.status==='active'?()=>live.setMuted(!state.muted):undefined}
        onEnd={()=>{void live.stop();}}
        // GPT Live and runtimes without video show no camera control at all.
        video={state.video==='unavailable'?undefined:state.video}
        onToggleVideo={state.status==='active'?()=>{if(state.video==='off')void live.startVideo();else live.stopVideo();}:undefined}
        videoStream={state.videoStream}
        onSwitchCamera={state.canSwitchCamera?()=>{void live.switchCamera();}:undefined}/>}
    {state.videoError&&<div className="caltra-chat__connection" role="status">{state.videoError}</div>}
    {state.playbackBlocked&&<Button onClick={()=>{void live.play();}}>Enable voice playback</Button>}
  </>;
}
