import { z } from 'zod';
import { LiveHandoff } from './live_handoff.js';
import type { CaltraClient } from './client.js';
import { CaltraApiError } from './error.js';
import { CaltraLiveCamera } from './live_camera.js';
import type { CameraZoom } from './camera/zoom.js';
import { CaltraLivePcmAudio } from './live_audio.js';
import { CaltraLiveRelay, type CaltraLiveRelayClose, type CaltraLiveRelayEvent } from './live_relay.js';
import { CaltraLiveVideoUsage } from './live_video_usage.js';
import { LiveDisconnectCode, type CaltraLiveDisconnect } from './live_disconnect.js';
import { CaltraLiveDiagnostics } from './live_diagnostics.js';
import { CaltraLiveStartup } from './live_startup.js';
import { browserOffline, gatherWebRtcOffer, networkDelay, observeNetwork, untilAborted, waitForNetwork, WebRtcNetworkError, webRtcRequestInterrupted } from './live_network.js';
import { CaltraLivePhotoCapture, LivePhotoCaptureSchema, type LivePhotoCommand, type CaltraLivePhotoCaptureSnapshot } from './live_photo_capture.js';

export const LiveResponseSchema=z.object({enabled:z.boolean().optional(),sdp_answer:z.string().nullable().optional(),connection:z.object({
  id:z.string().uuid(),session_id:z.string().uuid(),status:z.enum(['starting','active','ending','ended','failed']),state_revision:z.number(),
  created_at:z.string(),connected_at:z.string().nullable(),ended_at:z.string().nullable(),end_code:z.string().nullable(),
  photo_capture:LivePhotoCaptureSchema.nullish().catch(undefined),
}).nullable(),
  // Only a successful start can authorize reporting. Invalid or missing hints never block calls.
  diagnostics:z.object({enhanced_until:z.iso.datetime({offset:true}).nullable(),grant_id:z.uuidv4().nullish().catch(undefined),
    startup:z.boolean().optional().catch(undefined),webrtc_startup:z.boolean().optional().catch(undefined)}).optional().catch(undefined),
  // Only the supported stream ID opts a browser into out-of-band channel negotiation.
  webrtc_data_channel_id:z.literal(4).optional().catch(undefined),
  // Optional so responses from servers that predate relay calls still parse.
  transport:z.enum(['webrtc','relay']).nullable().optional(),video:z.boolean().optional(),model:z.string().nullable().optional(),relay_path:z.string().optional(),
  stopped_by_request:z.boolean().optional().catch(undefined)});
export type CaltraLiveResponse=z.infer<typeof LiveResponseSchema>;
export type CaltraLiveOwner={connectionId:string;controlToken:string};
/**
 * Why the camera is not running while voice continues. `not-found` means the device has no camera
 * and lasts until one is connected; the others describe the last attempt and allow another try.
 */
export type CaltraLiveVideoError='not-found'|'denied'|'stopped'|'failed'|'switch-failed'|'rejected';
export interface CaltraLiveSnapshot {
  enabled:boolean; status:'idle'|'connecting'|'active'|'ending'; muted:boolean; elsewhere:boolean;
  /** The previous call may still reserve the session after browser ownership has been released. */
  awaitingClose?:boolean;
  /** The interactive disconnect wait expired. The session slot still needs confirmation. */
  closeTimedOut?:boolean;
  error:string|null; playbackBlocked:boolean; amplitude:number; speaking:boolean;
  /** Transient UI notice based on the browser explicitly reporting that it is offline. */
  networkNotice?:'offline'|null;
  /** WebRTC is repairing the current peer or negotiating a confirmed replacement. */
  reconnecting?:boolean;
  transcript:readonly {id:string;role:'user'|'assistant';text:string}[];
  /** The Live model the runtime uses, such as gpt-live-1.2 or gemini-live-1; null when unknown. */
  model:string|null;
  /** How the call carries media: direct WebRTC (GPT Live) or the Caltra relay (Gemini Live). */
  transport:'webrtc'|'relay'|null;
  /** Unavailable unless the runtime allows camera input; independent of the microphone. */
  video:'unavailable'|'off'|'starting'|'on';
  videoError:CaltraLiveVideoError|null;
  /** Self-preview of the camera while video is starting or on. */
  videoStream:MediaStream|null;
  /** More than one camera is present, so front/back can be switched. */
  canSwitchCamera:boolean;
  /** Effective magnification and supported limits for the current mobile feed. */
  cameraZoom?:CameraZoom;
  /** Countdown and temporary confirmation for a still from the currently shared camera. */
  photoCapture?:CaltraLivePhotoCaptureSnapshot|null;
  /** All active and recently settled photos, in shutter request order. */
  photoCaptures?:readonly CaltraLivePhotoCaptureSnapshot[];
  photoLocation?:boolean;
}
type Transport=Pick<CaltraClient,'getLiveConnection'|'startLiveConnection'|'stopLiveConnection'>
  & Partial<Pick<CaltraClient,'startLiveRelay'|'getLiveRelayAccess'|'reportLiveVideoUsage'|'reportLiveDisconnect'|'reportLiveStartup'|'completeLivePhotoCapture'|'uploadLivePhoto'|'removeAttachment'>>;
export interface CaltraLiveStartOptions {
  /** Ask for the camera as the call starts when the runtime allows video. */
  video?:boolean;
  /** Allow server-requested photos from the shared camera during GPT Live or Gemini Live. */
  decisionPhotos?:boolean;
  /** Allow one silent photo on a visual cue during the first GPT Live delegation while sharing the camera. */
  photoOnFirstSilentDelegation?:boolean;
}
const expectedEndCodes=new Set(['user_stopped','silence_timeout','call_time_limit','caller_ended']);
const goodbyeEndCodes=new Set(['user_stopped','silence_timeout']);
const closeWaitMs=15_000;
const closeFollowUpMs=60_000;
const closeStatusReadMs=2_000;
const providerClosedEvent=z.object({type:z.literal('session.closed'),event_id:z.string().min(1),session:z.object({id:z.string().min(1)})});
type ActiveWebRtc = Pick<CaltraLiveStartOptions,'decisionPhotos'|'video'> & { replaced:boolean; admitted?:boolean };
type WebRtcCameraPreference = { facing:'user'|'environment'; zoom?:number };
type WebRtcReplacement = { muted:boolean; camera?:WebRtcCameraPreference };
type WebRtcRecovery = { connectionId:string; abort:AbortController; stopSent?:boolean; video:boolean; camera?:WebRtcCameraPreference; stop?:CaltraLiveResponse };
type CloseWatch = { connectionId:string; abort:AbortController; deadline:number; timedOut:boolean };
type PreparedWebRtc = { peer:RTCPeerConnection; audioSender?:RTCRtpSender; videoTransceiver?:RTCRtpTransceiver; negotiated:boolean; sdp:string };

/**
 * Owns one tab's Live call; server ownership remains authoritative. GPT Live uses native
 * WebRTC and Gemini Live uses the Caltra relay WebSocket. Both accept the camera as an
 * optional second input that never gates the voice call.
 */
export class CaltraLive {
  /** Use the same breakpoint for camera acquisition and the full-screen controls. */
  static readonly mobileCameraQuery = CaltraLiveCamera.mobileQuery;
  private snapshot:CaltraLiveSnapshot={enabled:false,status:'idle',muted:false,elsewhere:false,error:null,playbackBlocked:false,amplitude:0,speaking:false,transcript:[],
    model:null,transport:null,video:'unavailable',videoError:null,videoStream:null,canSwitchCamera:false};
  private readonly listeners=new Set<()=>void>();
  private readonly disconnectListeners=new Set<(event:CaltraLiveDisconnect)=>void>();
  private loss?:CaltraLiveDisconnect;
  private diagnostics?:CaltraLiveDiagnostics;
  private startup?:CaltraLiveStartup;
  private webRtcMicrophoneEnabled=false;
  private negotiatedEvents=false;
  private reporting=false;
  private startedAt=0;
  private peer?:RTCPeerConnection;private stream?:MediaStream;private audio?:HTMLAudioElement;private channel?:RTCDataChannel;
  private playbackMeter?:AnalyserNode;private audioContext?:AudioContext;private frame?:number;private abort?:AbortController;
  private pending?:Promise<void>;private stopping?:Promise<void>;private generation=0;private lastSpeakerAt=0;private readiness?:ReturnType<typeof setTimeout>;private disconnected?:ReturnType<typeof setTimeout>;
  private webRtc?:ActiveWebRtc;
  private webRtcAttempt?:AbortController;
  private webRtcMicrophone?:AbortController;
  private removeNetworkListener?:()=>void;
  private offlineNotice?:ReturnType<typeof setTimeout>;
  private recovery?:WebRtcRecovery;
  private retainedMedia?:ReturnType<typeof setTimeout>;
  private handoff?:LiveHandoff;
  private peerLoss?:CaltraLiveDisconnect['signal'];
  private readinessExpired=false;
  private networkRevision=0;
  private acknowledgeStop?:()=>void;
  private ownedCloseConfirmed=false;
  private closeWatch?:CloseWatch;
  private closedConnectionId?:string;
  private closeRecheck?:{abort:AbortController; pending:Promise<void>};
  private connectionRequest=0;
  private connectionRead=0;
  private appliedConnectionRead=0;
  private relay?:CaltraLiveRelay;private pcm?:CaltraLivePcmAudio;private videoAvailable=false;private videoAttempt=0;private watchingCameras=false;
  private relayCameraRequested=false;
  private videoSender?: RTCRtpSender;
  private videoNegotiated=false;
  private decisionPhotos=false;
  private photoStream?: { owner: CaltraLiveOwner; commands: boolean };
  private videoUsage?: CaltraLiveVideoUsage;
  private readonly camera=new CaltraLiveCamera({
    frame:jpeg=>{if(this.snapshot.video==='on'&&this.relay?.ready)this.relay.sendVideo(jpeg);},
    changed:({stream,canSwitch,zoom})=>this.update({videoStream:stream,canSwitchCamera:canSwitch,cameraZoom:zoom}),
    ended:()=>{this.stopVideo();this.setVideoError('stopped');},
  });
  private readonly photoCapture?:CaltraLivePhotoCapture;
  owner?:CaltraLiveOwner;
  constructor(private readonly client:Transport,private readonly sessionId:string,private readonly ownerChanged:()=>void,private readonly usesSessionEvents=false) {
    const { completeLivePhotoCapture, uploadLivePhoto, removeAttachment } = client;
    if (completeLivePhotoCapture && uploadLivePhoto && removeAttachment) {
      this.photoCapture = new CaltraLivePhotoCapture({
        track: () => this.snapshot.status === 'active' && !this.snapshot.reconnecting && this.snapshot.video === 'on' ? this.camera.photoTrack : undefined,
        read: (track, signal, onShutter, deadline) => this.camera.capturePhoto(track, signal, onShutter, deadline),
        upload: (name, blob, signal, location) => location
          ? uploadLivePhoto.call(client, sessionId, name, blob, signal, location)
          : uploadLivePhoto.call(client, sessionId, name, blob, signal),
        discard: id => removeAttachment.call(client, sessionId, id),
        report: (owner, id, result) => completeLivePhotoCapture.call(client, sessionId, owner, id, result),
        changed: (photoCapture, photoCaptures) => this.update({ photoCapture, photoCaptures }),
      });
    }
  }
  readonly subscribe=(listener:()=>void)=>{this.listeners.add(listener);return()=>this.listeners.delete(listener);};
  readonly getSnapshot=()=>this.snapshot;
  /** Indicates whether this call uses the authenticated API for automatic disconnect reports. */
  get reportsDisconnect():boolean { return this.reporting; }
  /** Observe the compact summary only. Enhanced event history stays private to the API transport. */
  onDisconnect(listener:(event:CaltraLiveDisconnect)=>void):()=>void {
    this.disconnectListeners.add(listener);
    return ()=>{this.disconnectListeners.delete(listener);};
  }
  /** Re-negotiate on each owner stream, including after connection replacement. */
  setPhotoCommandStream(owner: CaltraLiveOwner | undefined, commands = true): void {
    this.photoStream = owner ? { owner, commands } : undefined;
  }

  requestPhoto({ session_id, connection_id, photo_capture }: LivePhotoCommand): void {
    const owner = this.owner;
    if (!owner || owner !== this.photoStream?.owner || !this.photoStream.commands || !this.decisionPhotos
        || (this.snapshot.status !== 'active' && this.snapshot.status !== 'connecting')
        || session_id !== this.sessionId || connection_id !== owner.connectionId) return;
    this.photoCapture?.observe(owner, photo_capture);
  }

  async refresh(signal?: AbortSignal):Promise<void> { await this.refreshConnection(signal); }

  /** Reuses an initial session read. Null asks for an independent Live read, while undefined skips hydration. */
  async hydrate(initial: Promise<CaltraLiveResponse | null | undefined>, signal: AbortSignal): Promise<void> {
    await this.refreshConnection(signal, initial);
  }

  private async refreshConnection(signal?: AbortSignal, initial?: Promise<CaltraLiveResponse | null | undefined>,
    background=false):Promise<{response:CaltraLiveResponse; expectedClose:boolean}|undefined> {
    const generation=this.generation;
    // Close polling never invalidates an in-flight bootstrap, SSE or explicitly requested read.
    const request=background?this.connectionRequest:++this.connectionRequest;
    const read=++this.connectionRead;
    // Both the bootstrap and standalone reads can race a newer SSE invalidation or local call change.
    const current=()=>generation===this.generation&&request===this.connectionRequest&&read>=this.appliedConnectionRead&&!signal?.aborted;
    try {
      const state=initial?await initial:null;
      if(!current()||state===undefined)return;
      // An owned tab refreshes directly after SSE reconnects because bootstrap omits pending photos.
      const response=(this.owner&&this.photoCapture?null:state)??await this.client.getLiveConnection(this.sessionId,signal,this.owner);
      if(!current()||(response.connection&&response.connection.session_id!==this.sessionId))return;
      const { connection, enabled, transport = null, video, model = null, webrtc_data_channel_id } = response;
      const open = connection && ['starting','active','ending'].includes(connection.status);
      // A closed connection cannot reserve this session again. Ignore an older concurrent read.
      if(open&&connection.id===this.closedConnectionId)return;
      this.appliedConnectionRead=read;
      this.negotiatedEvents=enabled===true&&transport==='webrtc'&&model==='gpt-live-1.2'&&webrtc_data_channel_id===4;
      const relay=Boolean(this.client.startLiveRelay&&this.client.getLiveRelayAccess);
      const available=video===true&&(transport==='webrtc'||(transport==='relay'&&relay));
      // An SSE refresh can supersede the final stop read after ownership was released.
      const idle=this.snapshot.status==='idle'||(this.snapshot.status==='ending'&&!this.owner);
      // Only idle calls follow the latest settings. Reserved calls use their pinned media capability.
      if(idle){
        this.videoAvailable=available;
        this.resetVideo();
      }
      if(!current())return;
      // An ending call reserves the session even when no browser is connected anymore.
      const unowned = !this.recovery&&Boolean(open && connection.id !== this.owner?.connectionId);
      if(this.closeWatch&&(!open||connection.id!==this.closeWatch.connectionId))this.confirmClose(this.closeWatch);
      const awaitingClose=unowned&&(connection?.status==='ending'||connection?.id===this.closeWatch?.connectionId);
      const watch=awaitingClose&&connection?this.watchClose(connection.id):undefined;
      this.update({enabled:(enabled??false)&&(transport!=='relay'||relay),
        elsewhere:unowned&&!awaitingClose,awaitingClose,closeTimedOut:watch?.timedOut??false,
        ...(idle?{transport,model}:{})});
      if(!current()) return;
      if(!this.owner || connection?.id!==this.owner.connectionId) {
        this.photoCapture?.cancel(false);
        return {response,expectedClose:false};
      }
      const { status, end_code: endCode } = connection;
      if(this.recovery&&(status==='failed'||(status==='ended'||status==='ending')&&endCode!=='user_stopped')){
        this.recovery.abort.abort();
        this.releaseRetainedMedia();
      }
      if(status==='active'&&this.snapshot.status==='active'){
        // Wait for explicit legacy negotiation. An early GET can beat the owner stream.
        const legacy = !this.usesSessionEvents || (this.photoStream?.owner === this.owner && !this.photoStream.commands);
        if (!connection.photo_capture?.source_event_id || legacy) {
          this.photoCapture?.observe(this.owner,connection.photo_capture);
        }
      }
      else if(status!=='active'){
        this.photoCapture?.cancel(false);
      }
      this.observeOwnedCloseStatus(status);
      const expectedClose = status !== 'failed' && endCode!==null && expectedEndCodes.has(endCode);
      // A silence timeout or agent-initiated stop can still have a goodbye to play.
      const hardEnding=status==='ending'&&endCode!==null&&!goodbyeEndCodes.has(endCode);
      const shouldRelease=(hardEnding||!open)&&!this.recovery&&this.snapshot.status!=='idle'&&this.snapshot.status!=='ending';
      if(shouldRelease&&!expectedClose)this.captureLoss('server-ended');
      if(this.loss)this.recordServerState(status,endCode);
      if(shouldRelease) {
        this.startup?.finish(expectedClose?'cancelled':'failed');
        if(!expectedClose)this.reportLoss(endCode!=='owner_expired'||(!this.peerLoss&&!browserOffline()));
        this.videoAvailable=available;
        if(hardEnding){
          void this.stop();
          return {response,expectedClose};
        }
        this.generation++;this.cleanup();this.owner=undefined;this.ownerChanged();
        this.update({status:'idle',transport,model});
      }
      return {response,expectedClose};
    } catch(error) {
      // Older APIs have no Live surface. Never reuse an unconfirmed channel hint.
      if(current()&&!background)this.negotiatedEvents=false;
      if(current()&&!background&&this.closeRecheck&&error instanceof CaltraApiError&&[401,403,404].includes(error.status))
        this.update({error:error.message});
    }
  }
  /** A timed-out close may be rechecked once per explicit start. The optional signal cancels that intent. */
  start(options:CaltraLiveStartOptions={},signal?:AbortSignal):Promise<void> {
    if(this.recovery||signal?.aborted)return Promise.resolve();
    if(this.closeRecheck)return this.closeRecheck.pending;
    if(!this.stopping&&this.snapshot.awaitingClose&&this.snapshot.closeTimedOut)return this.recheckClose(options,signal);
    return this.beginStart(options);
  }
  private recheckClose(options:CaltraLiveStartOptions,external?:AbortSignal):Promise<void> {
    const abort=new AbortController();
    const signal=external?AbortSignal.any([external,abort.signal]):abort.signal;
    const generation=this.generation;
    const pending=Promise.resolve().then(async()=>{
      const result=await this.readCloseStatus(signal);
      if(!result||signal.aborted||generation!==this.generation||!this.snapshot.enabled||this.snapshot.elsewhere||this.snapshot.awaitingClose)return;
      const status=result.response.connection?.status;
      if(status!==undefined&&status!=='ended'&&status!=='failed')return;
      if(!external){await this.beginStart(options);return;}
      const cancel=()=>{
        if(this.closeRecheck?.abort===abort&&this.snapshot.status==='connecting')void this.stop();
      };
      external.addEventListener('abort',cancel,{once:true});
      let unsubscribe: (()=>void)|undefined;
      try{
        await untilAborted(this.beginStart(options),signal);
        if(this.snapshot.status==='connecting'){
          const ready=new Promise<void>(resolve=>{unsubscribe=this.subscribe(()=>{
            if(this.snapshot.status!=='connecting')resolve();
          });});
          await untilAborted(ready,signal);
        }
      }catch(error){
        if(!signal.aborted)throw error;
      }finally{
        unsubscribe?.();
        external.removeEventListener('abort',cancel);
      }
    }).finally(()=>{
      if(this.closeRecheck?.abort===abort)this.closeRecheck=undefined;
    });
    this.closeRecheck={abort,pending};
    return pending;
  }
  private beginStart(options:CaltraLiveStartOptions,replacement?:WebRtcReplacement):Promise<void> {
    if(this.pending)return this.pending;
    if(this.stopping||this.snapshot.awaitingClose||this.snapshot.status!==(replacement?'connecting':'idle'))return Promise.resolve();
    this.loss=undefined;
    this.ownedCloseConfirmed=false;
    this.startedAt=performance.now();
    const relay=this.snapshot.transport==='relay'&&this.client.startLiveRelay&&this.client.getLiveRelayAccess;
    const startup=new CaltraLiveStartup(relay?'relay':'webrtc',this.startedAt);
    this.startup=startup;
    this.decisionPhotos=Boolean(options.decisionPhotos===true&&this.photoCapture);
    const operation=relay?this.connectRelay(options.video===true,startup):this.connect(options,startup,replacement);
    const pending=operation.finally(()=>{if(this.pending===pending)this.pending=undefined;});this.pending=pending;return pending;
  }
  private async connect({video,decisionPhotos,photoOnFirstSilentDelegation}:CaltraLiveStartOptions,startup:CaltraLiveStartup,replacement?:WebRtcReplacement):Promise<void> {
    // A concurrent status refresh must not change this attempt's channel or submitted offer.
    const negotiatedEvents=this.negotiatedEvents;
    const generation=++this.generation;const abort=new AbortController();this.abort=abort;
    this.webRtc={decisionPhotos,video,replaced:replacement!==undefined};
    this.removeNetworkListener=observeNetwork(()=>this.networkChanged(generation));
    this.setVideoError(null);
    this.update({status:'connecting',error:null,muted:replacement?.muted??false,transport:'webrtc',
      ...(replacement?{reconnecting:true}:{transcript:[]}),
      ...(video&&this.videoAvailable?{video:'starting' as const}:{})});
    this.updateNetworkNotice();
    let reserved=false;
    let awaitingStart=false;
    try {
      const ready=await this.prepareWebRtcWithRetries(generation,abort.signal,startup,negotiatedEvents);
      if(generation!==this.generation||!ready)return;
      const { peer, videoTransceiver, negotiated, sdp, stream }=ready;
      const sdpOffer=this.webRtcOffer(sdp,negotiated);
      const owner={connectionId:crypto.randomUUID(),controlToken:Array.from(crypto.getRandomValues(new Uint8Array(32)),n=>n.toString(16).padStart(2,'0')).join('')};
      this.owner=owner;
      reserved=true;
      awaitingStart=true;
      startup.record('requestMs');
      const silentPhotoAllowed=Boolean(videoTransceiver&&this.photoCapture&&photoOnFirstSilentDelegation===true);
      const photoOptions=this.decisionPhotos||silentPhotoAllowed?{
          ...(this.decisionPhotos?{decisionPhotos:true}:{}),
          ...(this.decisionPhotos&&this.usesSessionEvents?{parallelPhotoCommands:true}:{}),
          ...(silentPhotoAllowed?{photoOnFirstSilentDelegation:true}:{}),
        }:undefined;
      const submit=()=>this.client.startLiveConnection(this.sessionId,owner,sdpOffer,abort.signal,()=>startup.record('fetchMs'),photoOptions);
      const result=await this.submitWebRtcOffer(submit,owner,peer,abort.signal);
      awaitingStart=false;
      if(generation!==this.generation)return;
      this.authorizeStartup(startup,result,owner);
      this.ownerChanged();
      if(result.connection?.status!=='active'||!result.sdp_answer)throw new Error('Live could not start. Please retry once the connection has closed.');
      this.webRtc!.admitted=true;
      this.configureDiagnostics(result);
      this.videoAvailable=Boolean(this.videoSender&&result.video===true);
      if(!this.videoAvailable)this.resetVideo();
      if(result.model!==undefined)this.update({model:result.model});
      this.waitForReadiness(generation,startup);
      const applyingAnswer=peer.setRemoteDescription({type:'answer',sdp:result.sdp_answer});
      startup.sampleWebRtc(peer,this.channel);
      await applyingAnswer;
      // Stopping while the browser applies SDP must not restart audio or its meter.
      if(generation!==this.generation)return;
      startup.record('remoteDescriptionMs');
      startup.sampleWebRtc(peer,this.channel);
      if(videoTransceiver&&this.videoAvailable) {
        this.videoNegotiated=videoTransceiver.currentDirection==='sendonly'||videoTransceiver.currentDirection==='sendrecv';
        if(!this.videoNegotiated) {
          this.videoAvailable=false;this.resetVideo();this.setVideoError('rejected');
        } else if(this.client.reportLiveVideoUsage) {
          this.videoUsage=new CaltraLiveVideoUsage(videoTransceiver.sender,
            milliseconds=>this.client.reportLiveVideoUsage!(this.sessionId,owner,milliseconds));
        }
      }
      this.webRtcMicrophoneEnabled=true;
      stream.getTracks().forEach(track=>{track.enabled=!this.snapshot.muted;});
      this.meter(stream);
      if(this.audioContext)startup.record('audioGraphMs');
      startup.observeOutbound(peer);
      if(this.webRtc?.video===true)void this.enableVideo(replacement?.camera,true);
    } catch(error) {
      if(generation!==this.generation)return;
      if(awaitingStart&&(browserOffline()||webRtcRequestInterrupted(error))){
        this.updateNetworkNotice();
        await this.recoverWebRtc(generation);
      }else{
        abort.abort();
        await this.failed(error,reserved,error instanceof WebRtcNetworkError);
      }
    }
  }
  private async submitWebRtcOffer(submit:()=>Promise<CaltraLiveResponse>,owner:CaltraLiveOwner,peer:RTCPeerConnection,
    signal:AbortSignal):Promise<CaltraLiveResponse> {
    const network=this.networkRevision;
    try { return await submit(); }
    catch(error){
      const samePeer=()=>!signal.aborted&&!browserOffline()&&network===this.networkRevision&&this.peer===peer&&
        !this.peerLoss&&!['closed','failed'].includes(peer.connectionState);
      if(!samePeer()||!webRtcRequestInterrupted(error))throw error;
      // Caltra serializes admission and reuses the authenticated owner ID and saved offer.
      // The same ID can be submitted once if the slot is vacant or this owner already started.
      for(const delay of [0,350,900]){
        if(delay)await networkDelay(delay,signal);
        if(!samePeer())break;
        const attempt=AbortSignal.any([signal,AbortSignal.timeout(2000)]);
        const state=await untilAborted(this.client.getLiveConnection(this.sessionId,attempt,owner),attempt).catch(failure=>{
          if(failure instanceof CaltraApiError&&[401,403,404].includes(failure.status))throw failure;
          return undefined;
        });
        if(!samePeer())break;
        if(!state)continue;
        if(state.enabled===false||state.transport==='relay')break;
        const previousClosed=state.connection?.id!==owner.connectionId&&
          (state.connection?.status==='ended'||state.connection?.status==='failed');
        if(state.enabled===true&&(state.connection===null||previousClosed))return await submit();
        if(state.connection?.id!==owner.connectionId)break;
        if(state.connection.status==='active')return await submit();
        if(state.connection.status!=='starting')break;
      }
      throw error;
    }
  }
  private async prepareWebRtcWithRetries(generation:number,signal:AbortSignal,startup:CaltraLiveStartup,negotiatedEvents:boolean):
    Promise<(PreparedWebRtc & {stream:MediaStream})|undefined> {
    let microphone:Promise<MediaStream|undefined>|undefined;
    for(let failures=0;;){
      if(browserOffline())await waitForNetwork(signal,25_000);
      signal.throwIfAborted();
      if(!microphone||this.webRtcMicrophone?.signal.aborted){
        this.webRtcMicrophone=new AbortController();
        startup.resetMicrophone();
        microphone=this.acquireWebRtcMicrophone(generation,startup,this.webRtcMicrophone.signal);
      }
      const attempt=new AbortController();this.webRtcAttempt=attempt;
      const attemptSignal=AbortSignal.any([signal,attempt.signal]);
      try {
        const [stream,prepared]=await untilAborted(Promise.all([
          microphone,this.prepareWebRtc(generation,attemptSignal,startup,microphone,negotiatedEvents,failures===2),
        ]),attemptSignal);
        if(!stream||!prepared)return;
        if(prepared.audioSender)await untilAborted(prepared.audioSender.replaceTrack(stream.getAudioTracks()[0]!),attemptSignal);
        if(browserOffline())throw new WebRtcNetworkError();
        return {...prepared,stream};
      }catch(error){
        if(signal.aborted||!(error instanceof WebRtcNetworkError))throw error;
        attempt.abort(error);
        this.closeUnreservedPeer();
        startup.resetWebRtcAttempt();
        this.updateNetworkNotice();
        if(browserOffline()){this.releaseWebRtcMicrophone();continue;}
        if(++failures>=3)throw error;
        await networkDelay(failures*350,signal);
      }finally{
        if(this.webRtcAttempt===attempt)this.webRtcAttempt=undefined;
      }
    }
  }
  private async acquireWebRtcMicrophone(generation:number,startup:CaltraLiveStartup,signal:AbortSignal):Promise<MediaStream|undefined> {
    // Only a bounded replacement can still own a disabled live track from the previous peer.
    const retained=this.stream?.getAudioTracks()[0];
    if(retained?.readyState==='ended')this.releaseWebRtcMicrophone();
    const stream=this.stream??await navigator.mediaDevices.getUserMedia({audio:true});
    if(generation!==this.generation||signal.aborted){
      stream.getTracks().forEach(track=>track.stop());
      return;
    }
    this.stream=stream;
    stream.getTracks().forEach(track=>{track.enabled=false;});
    startup.record('microphoneMs');
    if(!stream.getAudioTracks().length)throw new Error('No microphone track was returned.');
    return stream;
  }
  private releaseWebRtcMicrophone():void {
    this.webRtcMicrophone?.abort();
    this.stream?.getTracks().forEach(track=>track.stop());
    this.stream=undefined;
  }
  private async prepareWebRtc(generation:number,signal:AbortSignal,startup:CaltraLiveStartup,microphone:Promise<MediaStream|undefined>,negotiatedEvents:boolean,allowPartialIce:boolean):
    Promise<PreparedWebRtc|undefined> {
    const peer=new RTCPeerConnection();this.peer=peer;
    this.audio=new Audio();this.audio.autoplay=true;
    const current=()=>generation===this.generation&&this.peer===peer;
    peer.ontrack=event=>{if(!current())return;const playback = new MediaStream([event.track]);
      this.audio!.srcObject = playback;
      if (this.audioContext) this.playbackMeter = this.createAnalyser(this.audioContext, playback);
      void this.play();};
    peer.onconnectionstatechange=peer.oniceconnectionstatechange=()=>{if(current())this.webRtcStateChanged(generation,peer);};
    const audioSender=this.reserveWebRtcAudio(peer);
    if(!audioSender){
      const stream=await microphone;
      if(signal.aborted||!stream)return;
      stream.getAudioTracks().forEach(track=>peer.addTrack(track,stream));
    }
    let videoTransceiver:RTCRtpTransceiver|undefined;
    // Offer a media section for the camera without asking permission or attaching a track.
    // A caller can then turn the camera on in the middle of the call without renegotiating.
    if(this.videoAvailable) {
      try {
        videoTransceiver=peer.addTransceiver('video',{direction:'sendonly'});
        this.videoSender=videoTransceiver.sender;
      }
      catch { this.videoAvailable=false;this.resetVideo(); }
    }
    const {channel,negotiated}=this.createWebRtcChannel(peer,negotiatedEvents);this.channel=channel;
    startup.observeWebRtc(peer,channel);
    channel.onopen=()=>{if(current())this.webRtcStateChanged(generation,peer);};
    channel.onclose=()=>{if(current())this.webRtcChannelLost(generation,'channel-closed');};
    channel.onerror=()=>{if(current())this.webRtcChannelLost(generation,'channel-error');};
    channel.onmessage=event=>{if(current()&&this.owner)this.receive(event.data);};
    const offer=await untilAborted(peer.createOffer(),signal);
    const sdp=await gatherWebRtcOffer(peer,offer,signal,()=>startup.record('offerMs'),allowPartialIce);
    startup.record('iceMs');
    return {peer,audioSender,videoTransceiver,negotiated,sdp};
  }
  private updateNetworkNotice():void {
    if(browserOffline()){
      if(!this.offlineNotice&&this.snapshot.networkNotice!=='offline')this.offlineNotice=setTimeout(()=>{
        this.offlineNotice=undefined;
        if(browserOffline())this.update({networkNotice:'offline'});
      },750);
    }else this.clearNetworkNotice();
  }
  private clearNetworkNotice():void {
    clearTimeout(this.offlineNotice);this.offlineNotice=undefined;
    if(this.snapshot.networkNotice)this.update({networkNotice:null});
  }
  private networkChanged(generation:number):void {
    if(generation!==this.generation)return;
    this.networkRevision++;
    this.updateNetworkNotice();
    if(this.recovery)return;
    if(!this.owner){
      this.webRtcAttempt?.abort(new WebRtcNetworkError());
      if(browserOffline())this.releaseWebRtcMicrophone();
      return;
    }
    if(this.peer)this.webRtcStateChanged(generation,this.peer);
  }
  private webRtcStateChanged(generation:number,peer:RTCPeerConnection):void {
    const state=peer.connectionState,ice=peer.iceConnectionState;
    const failed=state==='failed'||ice==='failed';
    // navigator.onLine is a hint, not proof that the admitted media path is broken.
    const disconnected=state==='disconnected'||ice==='disconnected'||(browserOffline()&&!this.webRtcPathReady(peer));
    if(!this.owner){
      if(failed||state==='closed')this.webRtcAttempt?.abort(new WebRtcNetworkError());
      return;
    }
    if(this.loss||this.recovery)return;
    if(failed&&(this.snapshot.status==='active'||this.peerLoss||ice==='failed')){
      this.scheduleWebRtcRecovery(generation,'peer-failed');
    }else if(disconnected){
      this.scheduleWebRtcRecovery(generation,'peer-disconnected');
    }else if(state==='closed'||failed){
      if(this.peerLoss)this.scheduleWebRtcRecovery(generation,failed?'peer-failed':'peer-closed');
      else void this.lost(generation,failed?'peer-failed':'peer-closed');
    }else if(this.webRtcPathReady(peer)){
      if(this.peerLoss)this.resumeWebRtc();
      if(this.readinessExpired)this.finishReadinessTimeout(generation);
    }
  }
  private webRtcPathReady(peer:RTCPeerConnection):boolean {
    const state=peer.connectionState,ice=peer.iceConnectionState;
    return this.channel?.readyState==='open'&&
      (state==='connected'&&!['checking','disconnected','failed','closed'].includes(ice)||
        !state&&['connected','completed'].includes(ice));
  }
  private webRtcChannelLost(generation:number,signal:'channel-closed'|'channel-error'):void {
    if(!this.owner){this.webRtcAttempt?.abort(new WebRtcNetworkError());return;}
    const peer=this.peer;
    const disrupted=(state?:string)=>state==='disconnected'||state==='failed';
    if(this.peerLoss||disrupted(peer?.iceConnectionState)||disrupted(peer?.connectionState))this.scheduleWebRtcRecovery(generation,signal);
    else void this.lost(generation,signal);
  }
  private scheduleWebRtcRecovery(generation:number,signal:CaltraLiveDisconnect['signal']):void {
    if(this.loss||this.recovery)return;
    if(!this.peerLoss){
      this.peerLoss=signal;
      this.handoff=this.peer&&new LiveHandoff(this.peer);
      if(this.snapshot.status==='active'){
        this.photoCapture?.cancel();
        void this.videoUsage?.pause();
        // Keep the local preview, but never transmit unseen frames behind a frozen image.
        if(this.videoSender&&this.camera.track){
          const sender=this.videoSender;
          void sender.replaceTrack(null).catch(()=>{
            if(this.videoSender===sender&&this.peerLoss)this.stopVideo();
          });
        }
        this.update({reconnecting:true});
      }
    }
    if(generation!==this.generation)return;
    // Failed ICE cannot resume without a new offer. Leave a brief window for a racing provider close.
    const failed=signal==='peer-failed'||signal==='peer-closed'||signal==='channel-closed';
    if(failed)clearTimeout(this.disconnected);
    else if(this.disconnected!==undefined)return;
    const check=()=>{
      if(generation!==this.generation||!this.peerLoss||this.loss||this.recovery)return;
      const peer=this.peer;
      if(peer&&this.webRtcPathReady(peer)){this.webRtcStateChanged(generation,peer);return;}
      if(failed||!this.handoff||this.handoff.expired()){
        void this.recoverWebRtc(generation,this.peerLoss);
        return;
      }
      void this.handoff.sample();
      this.disconnected=setTimeout(check,2500);
    };
    if(failed)this.disconnected=setTimeout(check,1000);
    else check();
  }
  private resumeWebRtc():void {
    clearTimeout(this.disconnected);this.disconnected=undefined;this.peerLoss=undefined;this.handoff=undefined;
    if(this.snapshot.status==='active'&&this.snapshot.reconnecting){
      this.update({reconnecting:false});
      void this.attachVideoTrack();
    }
  }
  /** Older implementations may reject the options or silently ignore them. Fall back before creating the offer. */
  private createWebRtcChannel(peer:RTCPeerConnection,negotiate:boolean) {
    if(negotiate){
      let candidate:RTCDataChannel|undefined;
      try { candidate=peer.createDataChannel('oai-events',{negotiated:true,id:4}); }
      catch { /* The ordinary channel below uses in-band negotiation. */ }
      if(candidate?.negotiated===true&&candidate.id===4)return {channel:candidate,negotiated:true};
      // Some browsers ignore the options entirely and have already created the ordinary channel.
      if(candidate&&!candidate.negotiated&&candidate.id==null)return {channel:candidate,negotiated:false};
      candidate?.close();
    }
    return {channel:peer.createDataChannel('oai-events'),negotiated:false};
  }
  /** Map the prearranged stream only in the submitted offer. Leave the browser's local description intact. */
  private webRtcOffer(sdp:string,negotiated:boolean):string {
    const mapping='a=dcmap:4 label="oai-events"\r\n';
    const application=sdp.lastIndexOf('\r\nm=');
    // A second mapping, an ambiguous media section or a truncated offer could strand a paid call.
    if(/^a=dcmap:/imu.test(sdp)||negotiated&&(
      sdp.length+mapping.length>65536||!sdp.endsWith('\r\n')||/\r(?!\n)|(^|[^\r])\n/u.test(sdp)||
      application<0||sdp.indexOf('\r\nm=application ')!==application||
      !/^m=application [1-9]\d{0,4} (?:(?:UDP|TCP)\/DTLS\/SCTP webrtc-datachannel|DTLS\/SCTP \d+)\r\n/u.test(sdp.slice(application+2))
    ))throw new Error('The browser returned an incompatible WebRTC offer.');
    return negotiated?sdp+mapping:sdp;
  }
  private reserveWebRtcAudio(peer:RTCPeerConnection):RTCRtpSender|undefined {
    if(typeof peer.addTransceiver!=='function'||typeof globalThis.RTCRtpSender?.prototype.replaceTrack!=='function')return;
    try {
      // Keep the offer's stream association even when the real microphone stream arrives later.
      return peer.addTransceiver('audio',{direction:'sendrecv',streams:[new MediaStream()]}).sender;
    } catch { /* Older WebRTC implementations can still offer the granted microphone directly. */ }
  }
  /** Gemini Live: microphone PCM over the relay WebSocket; the camera is requested only after the microphone. */
  private async connectRelay(video:boolean,startup:CaltraLiveStartup):Promise<void> {
    const generation=++this.generation;const abort=new AbortController();this.abort=abort;
    this.relayCameraRequested=video;
    this.setVideoError(null);this.update({status:'connecting',error:null,transcript:[],muted:false,
      ...(video&&this.videoAvailable?{video:'starting' as const}:{})});
    let reserved=false;
    const requestCamera=()=>{
      if(!this.relayCameraRequested||!this.videoAvailable)return;
      this.relayCameraRequested=false;
      void this.enableVideo(undefined,true);
    };
    try {
      const stream=await navigator.mediaDevices.getUserMedia({audio:true});
      if(generation!==this.generation){stream.getTracks().forEach(track=>track.stop());return;}
      stream.getAudioTracks().forEach(track=>{track.enabled=!this.snapshot.muted;});
      startup.record('microphoneMs');
      this.stream=stream;
      const pcm=new CaltraLivePcmAudio(samples=>this.relay?.sendAudio(samples));this.pcm=pcm;
      if(!await pcm.start(stream)){if(generation!==this.generation)return;throw new Error('This browser cannot play Live audio.');}
      if(generation!==this.generation)return;
      startup.record('audioGraphMs');
      const owner:CaltraLiveOwner={connectionId:crypto.randomUUID(),controlToken:Array.from(crypto.getRandomValues(new Uint8Array(32)),n=>n.toString(16).padStart(2,'0')).join('')};
      this.owner=owner;reserved=true;
      startup.record('requestMs');
      const result=await this.client.startLiveRelay!(this.sessionId,owner,abort.signal,()=>startup.record('fetchMs'),
        this.decisionPhotos ? {decisionPhotos:true,parallelPhotoCommands:this.usesSessionEvents} : undefined);
      if(generation!==this.generation)return;
      this.authorizeStartup(startup,result,owner);
      this.ownerChanged();
      if(result.connection?.status!=='active'||!result.relay_path)throw new Error('Live could not start. Please retry once the connection has closed.');
      this.configureDiagnostics(result);
      if(result.model!==undefined)this.update({model:result.model});
      if(result.video!==undefined)this.setRelayVideoAvailable(result.video);
      if(result.video===true)requestCamera();
      const relayPath=result.relay_path;
      this.waitForReadiness(generation,startup);
      const relay=new CaltraLiveRelay(()=>this.client.getLiveRelayAccess!(relayPath),owner.controlToken,{
        opened:()=>startup.record('relayOpenMs'),
        accepted:()=>startup.record('relayAcceptedMs'),
        firstAudioSent:()=>startup.record('firstOutboundMs'),
        ready:info=>{
          if(generation!==this.generation)return;
          startup.ready();
          this.relayReady(info.video);
          requestCamera();
        },
        audio:bytes=>{if(generation===this.generation)this.pcm?.play(bytes);},
        event:event=>{if(generation===this.generation)this.relayEvent(event);},
        closed:reason=>{if(generation===this.generation)void this.relayClosed(reason);},
      });
      this.relay=relay;relay.open();
      this.meterRelay(pcm);
    } catch(error) {
      if(generation!==this.generation)return;
      await this.failed(error,reserved);
    }
  }
  private async failed(error:unknown,reserved:boolean,network=false):Promise<void> {
    const message=error instanceof DOMException&&error.name==='NotAllowedError'?'Allow microphone access to start Live.'
      :error instanceof CaltraApiError&&error.code==='live_transport_mismatch'?'Live settings changed. Please start the call again.'
      :error instanceof Error?error.message:'Live could not connect.';
    this.startup?.finish('failed');
    if(reserved&&this.owner){
      // The provider may already be running when applying its SDP fails locally.
      const stopping=this.stopConnection();
      if(!network)this.update({error:message});
      await stopping;
      return;
    }
    this.generation++;
    this.cleanup();this.owner=undefined;this.ownerChanged();
    this.update({status:'idle',error:network?null:message});
    const refresh=this.refresh();
    if(!network)await refresh;
  }
  private waitForReadiness(generation:number,startup:CaltraLiveStartup):void {
    clearTimeout(this.retainedMedia);this.retainedMedia=undefined;
    this.readiness=setTimeout(()=>this.finishReadinessTimeout(generation,startup),20000);
  }
  private finishReadinessTimeout(generation:number,startup=this.startup):void {
    if(generation!==this.generation||this.snapshot.status!=='connecting')return;
    this.readinessExpired=true;
    if(this.peerLoss||this.recovery)return;
    if(this.webRtc?.admitted&&this.peer&&!this.webRtcPathReady(this.peer)){
      void this.recoverWebRtc(generation);
      return;
    }
    startup?.finish('failed');
    this.update({error:'The voice connection timed out. Please try again.'});
    void this.stop();
  }
  private relayReady(video:boolean):void {
    clearTimeout(this.readiness);
    if(this.snapshot.status==='connecting')this.update({status:'active'});
    this.pcm?.setSending(!this.snapshot.muted);
    if(this.snapshot.muted)this.relay?.sendJson({type:'mute',muted:true});
    this.setRelayVideoAvailable(video);
    // After a reconnect the camera track is still running, so frames resume without another prompt.
    if(video&&this.snapshot.video==='on')this.relay?.sendJson({type:'video',enabled:true});
    void this.play();
  }
  private setRelayVideoAvailable(video:boolean):void {
    if(this.videoAvailable===video)return;
    this.videoAvailable=video;this.resetVideo();
  }
  private relayEvent(event:CaltraLiveRelayEvent):void {
    if(event.type==='interrupted')this.pcm?.flush();
    if(event.type==='transcript')this.appendTranscript(event.role,event.text,crypto.randomUUID());
    if(event.type==='video_rejected'&&event.reason==='not_allowed'){this.videoAvailable=false;this.resetVideo();this.setVideoError('rejected');}
  }
  private async relayClosed(reason:CaltraLiveRelayClose):Promise<void> {
    if(reason.kind==='ended') {
      // The server already ended the call, so only local media needs releasing.
      if(reason.endCode!==null&&!expectedEndCodes.has(reason.endCode)){
        this.startup?.finish('failed');
        this.captureLoss('relay-ended');
        this.recordServerState('ended',reason.endCode);
        this.reportLoss();
      } else this.startup?.finish('cancelled');
      this.generation++;this.cleanup();this.owner=undefined;this.ownerChanged();
      this.update({status:'idle',amplitude:0,speaking:false,playbackBlocked:false});
      await this.refresh();return;
    }
    if(reason.kind==='refused'&&reason.code===4000) {
      // Only this tab holds the control token, so a newer relay already owns the call.
      this.startup?.finish('cancelled');
      this.generation++;this.cleanup();this.owner=undefined;this.ownerChanged();
      this.update({status:'idle',amplitude:0,speaking:false,error:'Live continued in another connection.'});
      await this.refresh();return;
    }
    await this.lost(this.generation,reason.kind==='refused'?'relay-refused':'relay-lost');
  }
  private authorizeStartup(startup:CaltraLiveStartup,result:CaltraLiveResponse,owner:CaltraLiveOwner):void {
    startup.record('responseMs');
    const upload=this.client.reportLiveStartup;
    if(result.connection?.id===owner.connectionId&&result.diagnostics&&upload) {
      startup.authorize(result.diagnostics,owner,report=>upload.call(this.client,this.sessionId,owner,report));
    }
  }
  private configureDiagnostics(result:CaltraLiveResponse):void {
    if(!result.diagnostics||!this.client.reportLiveDisconnect||result.connection?.id!==this.owner?.connectionId)return;
    this.reporting=true;
    this.diagnostics=CaltraLiveDiagnostics.start(result.diagnostics,this.getSnapshot,this.peer,this.channel);
  }
  private captureLoss(signal:CaltraLiveDisconnect['signal']):void {
    if(this.loss||!this.owner)return;
    this.diagnostics?.freeze();
    this.loss={
      connectionId:this.owner.connectionId,signal,transport:this.snapshot.transport??'webrtc',
      video:this.snapshot.video,peer:this.peer?.connectionState??null,ice:this.peer?.iceConnectionState??null,
      channel:this.channel?.readyState??null,visibility:globalThis.document?.visibilityState??null,
      online:globalThis.navigator?.onLine??null,elapsedMs:Math.round(performance.now()-this.startedAt),
      serverStatus:null,endCode:null,
    };
  }
  private recordServerState(status:CaltraLiveDisconnect['serverStatus'],code:string|null):void {
    if(!this.loss)return;
    this.loss.serverStatus=status;
    this.loss.endCode=code===null?null:LiveDisconnectCode.safeParse(code).data??'unknown';
  }
  private reportLoss(notify=true):void {
    const reference=this.loss?' Reference '+this.loss.connectionId.slice(0,8)+'.':'';
    const message=this.loss?.signal==='server-ended'||this.loss?.signal==='relay-ended'
      ?'The Live call ended unexpectedly.':'The Live connection was lost.';
    if(notify)this.update({error:message+' Start Live again to reconnect.'+reference});
    if(!this.loss)return;
    if(this.reporting&&this.owner)void this.uploadLoss(this.owner,this.loss);
    for(const listener of this.disconnectListeners){
      try { listener({...this.loss}); } catch { /* Reporting must never block media cleanup. */ }
    }
  }
  private async uploadLoss(owner:CaltraLiveOwner,loss:CaltraLiveDisconnect):Promise<void> {
    try {
      await this.client.reportLiveDisconnect?.(this.sessionId,owner,{...loss,...this.diagnostics?.enhancement()});
    } catch { /* Even a synchronous failure from a custom transport must not interrupt cleanup. */ }
  }
  private async lost(generation:number,signal:CaltraLiveDisconnect['signal']):Promise<void> {
    if(generation!==this.generation)return;
    if(this.recovery){
      // Provider terminal events take precedence while a replacement is still pending.
      if(signal==='provider-closed'||signal==='provider-error'){
        this.recovery.abort.abort();
        this.releaseRetainedMedia();
      }
      return;
    }
    if(this.loss)return;
    this.startup?.finish('failed');
    this.captureLoss(signal);
    this.videoNegotiated=false;
    this.videoAvailable=false;
    this.stopVideo();
    this.stream?.getAudioTracks().forEach(track=>{track.enabled=false;});
    // A normal server timeout can arrive after the media closes. Bound the wait
    // so going offline cannot hide the error or leave the microphone running.
    let timeout:ReturnType<typeof setTimeout>|undefined;
    const expectedClose=this.snapshot.status==='active'&&await Promise.race([
      this.refreshConnection().then(result=>result?.expectedClose??false),new Promise<false>(resolve=>{timeout=setTimeout(()=>resolve(false),1500);}),
    ]);
    clearTimeout(timeout);
    if(generation!==this.generation)return;
    if(!expectedClose)this.reportLoss();
    await this.stop();
  }
  private async recoverWebRtc(generation:number,signal?:CaltraLiveDisconnect['signal']):Promise<void> {
    if(generation!==this.generation||!this.owner||this.loss||this.stopping)return;
    const owner=this.owner;
    const options=this.webRtc;
    const sharing=this.snapshot.video==='on';
    const video=sharing||this.snapshot.video==='starting'||(this.snapshot.status==='connecting'&&options?.video===true&&this.snapshot.videoError===null);
    const recovery:WebRtcRecovery={connectionId:owner.connectionId,abort:new AbortController(),video,
      ...(sharing?{camera:{facing:this.camera.direction,zoom:this.snapshot.cameraZoom?.value}}:{})};
    this.recovery=recovery;
    const abort=recovery.abort.signal;
    const removeNetworkListener=observeNetwork(()=>this.updateNetworkNotice());
    this.startup?.finish('failed');
    // Start timings already cover readiness timeouts. Disconnect summaries require a real media signal.
    if(options?.admitted&&signal){this.captureLoss(signal);this.reportLoss(false);}
    // Reuse only already-granted media on a brief, authenticated handoff. The old
    // microphone is disabled before the handshake and stays disabled through admission.
    try {
      await this.stopConnection(recovery);
      if(abort.aborted||options?.replaced||!recovery.stop?.stopped_by_request)return;
      const state=await this.confirmWebRtcReplacement(owner,abort);
      if(!state||abort.aborted||this.recovery!==recovery)return;
      this.videoAvailable=state.video===true;
      if(!this.videoAvailable||!recovery.video)this.resetVideo();
      this.negotiatedEvents=state.model==='gpt-live-1.2'&&state.webrtc_data_channel_id===4;
      this.update({enabled:true,transport:'webrtc',model:state.model??null,elsewhere:false,awaitingClose:false});
      if(abort.aborted)return;
      // Once closure is confirmed, negotiation has its own bounded startup budget.
      if(this.retainedMedia!==undefined){
        clearTimeout(this.retainedMedia);
        this.retainedMedia=setTimeout(()=>{void this.stop();},20_000);
      }
      this.recovery=undefined;
      removeNetworkListener();
      await this.beginStart({video:recovery.video,decisionPhotos:options?.decisionPhotos},
        {muted:this.snapshot.muted,camera:recovery.camera});
    }finally{
      removeNetworkListener();
      if(this.recovery===recovery){
        this.recovery=undefined;
        this.clearNetworkNotice();
        this.releaseRetainedMedia();
        if(!this.stopping&&!this.owner)this.update({status:'idle',reconnecting:false});
        void this.refresh();
      }
    }
  }
  private async confirmWebRtcReplacement(owner:CaltraLiveOwner,signal:AbortSignal):Promise<CaltraLiveResponse|undefined> {
    // Refresh can fail through a network handoff. Try again without losing the stop receipt.
    for(const delay of [0,350,900,1800]){
      try {
        if(delay)await networkDelay(delay,signal);
        const attempt=AbortSignal.any([signal,AbortSignal.timeout(3000)]);
        const state=await untilAborted(this.client.getLiveConnection(this.sessionId,attempt,owner),attempt);
        const connection=state.connection;
        if(!state.enabled||state.transport!=='webrtc'||connection?.id!==owner.connectionId||
          connection.session_id!==this.sessionId||connection.end_code!=='user_stopped')return;
        if(connection.status==='ended')return state;
        if(connection.status!=='ending')return;
      }catch(error){
        if(signal.aborted||error instanceof CaltraApiError&&[401,403,404].includes(error.status))return;
      }
    }
  }
  /** Turns the camera on without interrupting voice if permission is refused. */
  async startVideo():Promise<void> {
    if(this.recovery){
      if(!this.recovery.abort.signal.aborted&&this.videoAvailable){this.recovery.video=true;this.update({video:'starting'});}
      return;
    }
    if(this.webRtc&&this.snapshot.video==='off'){
      this.webRtc.video=true;
      if(!this.videoNegotiated){this.update({video:'starting'});return;}
    }
    await this.enableVideo();
  }
  private async enableVideo(preference?:WebRtcCameraPreference,restore=false):Promise<void> {
    if(this.snapshot.video!=='off'&&!(restore&&this.snapshot.video==='starting'))return;
    if(!['connecting','active'].includes(this.snapshot.status))return;
    if(this.snapshot.transport==='webrtc'&&!this.videoNegotiated)return;
    if(restore&&this.camera.track?.readyState==='live'){
      this.update({video:'on'});
      await this.attachVideoTrack();
      return;
    }
    const attempt=++this.videoAttempt;
    this.setVideoError(null);this.update({video:'starting'});
    try {
      if(!await this.camera.start(this.snapshot.transport==='relay',this.decisionPhotos,preference?.facing)||attempt!==this.videoAttempt)return;
      if(preference?.zoom!==undefined)this.camera.setZoom(preference.zoom);
      this.update({video:'on'});
      this.relay?.sendJson({type:'video',enabled:true});
      await this.attachVideoTrack();
    } catch(error) {
      if(attempt!==this.videoAttempt)return;
      if(this.webRtc)this.webRtc.video=false;
      this.resetVideo();
      this.setVideoError(error instanceof DOMException&&error.name==='NotAllowedError'?'denied':error instanceof DOMException&&error.name==='NotFoundError'?'not-found':'failed');
    }
  }
  /** Decline the pending still before the countdown completes. */
  cancelPhotoCapture():void { this.photoCapture?.cancelCountdown(); }

  /** Applies a user's explicit choice to stills taken during the current Live call. */
  setPhotoLocation(enabled:boolean):void {
    if(!this.photoCapture||(enabled&&this.snapshot.status!=='active')||enabled===(this.snapshot.photoLocation===true))return;
    this.photoCapture.setLocationConsent(enabled);
    this.update({photoLocation:enabled});
  }

  /** Configure browser-managed location for future shutters while the host allows it. */
  setAutomaticPhotoLocation(enabled:boolean):void {
    this.photoCapture?.setAutomaticLocation(enabled);
  }

  /** Change both the preview and outgoing mobile video without interrupting voice. */
  setCameraZoom(value:number):void {
    if(!this.snapshot.reconnecting&&this.snapshot.video==='on')this.camera.setZoom(value);
  }
  stopVideo():void {
    this.relayCameraRequested=false;
    if(this.recovery){this.recovery.video=false;this.recovery.camera=undefined;}
    if(this.webRtc)this.webRtc.video=false;
    const sharing=this.snapshot.video==='on';
    this.resetVideo();
    if(sharing)this.relay?.sendJson({type:'video',enabled:false});
  }
  /** Flips between front and back cameras when more than one is present. */
  async switchCamera():Promise<void> {
    if(this.snapshot.reconnecting||this.snapshot.video!=='on'||!this.snapshot.canSwitchCamera)return;
    this.photoCapture?.cancel();
    const attempt=this.videoAttempt;
    this.setVideoError(null);
    try {
      await this.camera.switch();
      if(attempt===this.videoAttempt)await this.attachVideoTrack();
    }
    catch { if(attempt===this.videoAttempt)this.setVideoError('switch-failed'); }
  }
  private async attachVideoTrack():Promise<void> {
    const sender=this.videoSender, track=this.camera.track;
    if(this.snapshot.status!=='active'||this.snapshot.video!=='on'||this.snapshot.reconnecting||!this.videoNegotiated||!sender||!track)return;
    const current=()=>this.videoSender===sender&&this.camera.track===track&&!this.snapshot.reconnecting;
    try {
      await sender.replaceTrack(track);
      if(current())this.videoUsage?.start();
    } catch {
      if(current()){ this.stopVideo();this.setVideoError('failed'); }
    }
  }
  /** A missing camera stays reported until the device gains one; enumerateDevices alone never reports it missing. */
  private setVideoError(videoError:CaltraLiveVideoError|null):void {
    const devices=typeof navigator==='undefined'?undefined:navigator.mediaDevices;
    const watch=videoError==='not-found'&&typeof devices?.addEventListener==='function';
    if(watch&&!this.watchingCameras)devices!.addEventListener('devicechange',this.devicesChanged);
    if(!watch&&this.watchingCameras)devices?.removeEventListener?.('devicechange',this.devicesChanged);
    this.watchingCameras=watch;
    if(this.snapshot.videoError!==videoError)this.update({videoError});
  }
  private readonly devicesChanged=async():Promise<void>=>{
    let found=false;
    try{found=(await navigator.mediaDevices.enumerateDevices()).some(device=>device.kind==='videoinput');}catch{/* Keep the reported state. */}
    if(found&&this.snapshot.videoError==='not-found')this.setVideoError(null);
  };
  private idleVideo():'off'|'unavailable' {return this.videoAvailable?'off':'unavailable';}
  /** Releases the camera and invalidates any pending permission answer. */
  private resetVideo(pending=false):void {
    this.videoAttempt++;
    this.photoCapture?.cancel();
    // Read the final counters before releasing the track, but turn the hardware off synchronously.
    void this.videoUsage?.pause();
    this.camera.stop();
    void this.videoSender?.replaceTrack(null).catch(()=>undefined);
    const video=pending&&this.videoAvailable?'starting':this.idleVideo();
    if(this.snapshot.video!==video||this.snapshot.videoStream||this.snapshot.canSwitchCamera)this.update({video,videoStream:null,canSwitchCamera:false,cameraZoom:undefined});
  }
  stop():Promise<void> {
    this.closeRecheck?.abort.abort();
    const recovery=this.recovery;
    recovery?.abort.abort();this.recovery=undefined;
    this.clearNetworkNotice();
    if(recovery){
      this.releaseRetainedMedia();
      if(recovery.stop?.connection?.status!=='ended'&&!this.ownedCloseConfirmed)this.watchClose(recovery.connectionId);
      if(this.stopping)this.update({status:'ending',reconnecting:false});
    }
    if(!this.stopping&&this.snapshot.status==='idle'&&!this.owner){
      this.stopWatchingClose();
      return Promise.resolve();
    }
    return this.stopConnection();
  }
  /** Cancels close observation when the owning session runtime stops. */
  stopWatchingClose():void {
    this.connectionRequest++;
    this.closeRecheck?.abort.abort();
    this.closeWatch?.abort.abort();
  }
  private stopConnection(recovery?:WebRtcRecovery):Promise<void> {
    if(this.stopping)return this.stopping;
    const owner=this.owner;
    const peer=owner?this.peer:undefined;
    const channel=peer?this.channel:undefined;
    const relay=owner&&!recovery?this.relay:undefined;
    let acknowledge!:()=>void;
    const acknowledged=new Promise<void>(resolve=>{acknowledge=resolve;});
    if(owner)this.acknowledgeStop=acknowledge;
    // Keep this connection's authenticated signaling until the server drains final usage.
    // Cleanup below immediately stops capture, camera frames and playback.
    if(relay){
      relay.beginStop(acknowledge);
      this.relay=undefined;
    }
    // Install the pending stop before notifying subscribers or releasing media.
    const started=Date.now();
    const stopping=Promise.resolve().then(()=>recovery
      ?this.finishRecoveryStop(recovery,owner,peer,channel,usage)
      :this.finishStop(started,watch,owner,peer,channel,relay,acknowledged,usage));
    this.stopping=stopping;
    this.startup?.finish('cancelled');
    this.generation++;this.pending=undefined;this.abort?.abort();
    const watch=recovery?undefined:owner?this.watchClose(owner.connectionId,started):this.closeWatch;
    if(channel)channel.onmessage=event=>{
      // The channel is bound to this peer. Only a well-formed terminal event can release it early.
      try {
        const message=JSON.parse(event.data);
        const closed=providerClosedEvent.safeParse(message).success;
        // A terminal event before our stop POST cannot have been caused by it.
        if(recovery&&!recovery.stopSent&&(closed||message?.type==='error')){
          recovery.abort.abort();
          this.releaseRetainedMedia();
        }
        if(closed)acknowledge();
      }
      catch { /* Ignore malformed provider messages during shutdown. */ }
    };
    this.update({status:recovery?'connecting':'ending',reconnecting:recovery!==undefined,
      ...(recovery?.video?{video:'starting' as const}:{}),amplitude:0,speaking:false,playbackBlocked:false});
    this.stream?.getTracks().forEach(track=>{track.enabled=false;});
    const usage=this.videoUsage?.pause();
    const retain=Boolean(recovery&&!recovery.abort.signal.aborted&&!this.webRtc?.replaced&&this.webRtc?.admitted&&!browserOffline());
    this.cleanup(peer,recovery!==undefined,retain);
    return stopping;
  }
  /** An authenticated terminal observation can end the local signaling wait. */
  private observeOwnedCloseStatus(status:NonNullable<CaltraLiveResponse['connection']>['status']):void {
    if(status==='ended'||status==='failed'){
      this.ownedCloseConfirmed=true;
      this.acknowledgeStop?.();
    }
  }
  private watchClose(connectionId:string,started=Date.now()):CloseWatch {
    const previous=this.closeWatch;
    if(previous?.connectionId===connectionId&&!previous.abort.signal.aborted)return previous;
    previous?.abort.abort();
    const watch:CloseWatch={connectionId,abort:new AbortController(),deadline:started+closeWaitMs,
      timedOut:previous?.connectionId===connectionId&&previous.timedOut===true};
    this.closeWatch=watch;
    void this.pollClose(watch);
    return watch;
  }
  private confirmClose(watch:CloseWatch):void {
    if(this.closeWatch!==watch)return;
    this.closedConnectionId=watch.connectionId;
    this.closeWatch=undefined;
    watch.abort.abort();
    this.acknowledgeStop?.();
  }
  private async pollClose(watch:CloseWatch):Promise<void> {
    const signal=watch.abort.signal;
    const timeout=setTimeout(()=>{
      if(signal.aborted)return;
      watch.timedOut=true;
      if(this.snapshot.awaitingClose)this.update({closeTimedOut:true});
    },Math.max(0,watch.deadline-Date.now()));
    const end=watch.deadline+closeFollowUpMs;
    try {
      while(Date.now()<end) {
        await networkDelay(Math.min(watch.timedOut?4_000:1_250,end-Date.now()),signal);
        if(Date.now()>=end)break;
        if(this.closeRecheck||browserOffline())continue;
        await this.readCloseStatus(signal,true,Math.min(closeStatusReadMs,end-Date.now()));
      }
    } catch {
      // Ownership changed or the session was stopped.
    } finally { clearTimeout(timeout); }
  }
  private async readCloseStatus(signal:AbortSignal,background=false,budget=closeStatusReadMs) {
    if(signal.aborted)return;
    const read=new AbortController();
    const timeout=setTimeout(()=>read.abort(),budget);
    const combined=AbortSignal.any([signal,read.signal]);
    try { return await untilAborted(this.refreshConnection(combined,undefined,background),combined); }
    catch { return undefined; }
    finally { clearTimeout(timeout); }
  }
  private releaseClosingMedia(peer?:RTCPeerConnection,channel?:RTCDataChannel):void {
    this.acknowledgeStop?.();
    this.acknowledgeStop=undefined;
    if(channel){channel.onmessage=null;channel.close();}
    peer?.close();
    this.owner=undefined;
    this.ownedCloseConfirmed=false;
    this.ownerChanged();
  }
  private async finishStop(started:number,watch:CloseWatch|undefined,owner:CaltraLiveOwner|undefined,peer:RTCPeerConnection|undefined,
    channel:RTCDataChannel|undefined,relay:CaltraLiveRelay|undefined,acknowledged:Promise<void>,usage:Promise<void>|undefined):Promise<void> {
    const deadline=new AbortController();
    const signal=deadline.signal;
    const timeout=setTimeout(()=>deadline.abort(),Math.max(0,started+closeWaitMs-Date.now()));
    try {
      try {
        if(usage)await this.waitForVideoUsage(usage.catch(()=>undefined));
        if(owner){
          const request=this.client.stopLiveConnection(this.sessionId,owner).then(({connection})=>{
            if(signal.aborted||connection?.id!==owner.connectionId||connection.session_id!==this.sessionId)return;
            if(connection.status==='ended'||connection.status==='failed'){
              if(watch)this.confirmClose(watch);
              this.acknowledgeStop?.();
            }
          });
          // Either transport can report terminal state while the stop POST is in flight.
          const handoff=peer||relay?request.then(()=>acknowledged):request;
          await untilAborted(Promise.race([handoff,acknowledged]),signal);
        }
      }catch(error){
        if(error instanceof CaltraApiError&&![408,429,504].includes(error.status)&&!this.snapshot.error)
          this.update({error:error.message});
      }finally{
        relay?.close();
        this.releaseClosingMedia(peer,channel);
        if(watch&&this.closeWatch===watch)this.update({awaitingClose:true,elsewhere:false,closeTimedOut:watch.timedOut});
      }
      // A slow status request spends the same budget as the stop handshake.
      if(!signal.aborted)await this.readCloseStatus(signal);
      // Caltra may still be settling after the provider closes. Poll independently of SSE.
      if(watch&&this.closeWatch===watch&&!watch.abort.signal.aborted&&!signal.aborted){
        const waiting=AbortSignal.any([signal,watch.abort.signal]);
        await networkDelay(closeWaitMs,waiting).catch(()=>undefined);
      }
    } finally {
      clearTimeout(timeout);
      deadline.abort();
      // A terminal stop receipt can overtake the final read without another session event.
      const watch=this.closeWatch;
      this.stopping=undefined;
      this.update({status:'idle',awaitingClose:watch!==undefined,closeTimedOut:watch?.timedOut??false,
        amplitude:0,speaking:false,playbackBlocked:false});
    }
  }
  private async finishRecoveryStop(recovery:WebRtcRecovery,owner:CaltraLiveOwner|undefined,peer:RTCPeerConnection|undefined,
    channel:RTCDataChannel|undefined,usage:Promise<void>|undefined):Promise<void> {
    let timeout:ReturnType<typeof setTimeout>|undefined;
    try {
      // The last video counter sample gets a brief head start before settling the call.
      if(usage)await this.waitForVideoUsage(usage.catch(()=>undefined));
      if(owner){
        if(browserOffline()){
          // Give an offline handoff time to return. An explicit stop skips this wait.
          await waitForNetwork(recovery.abort.signal,15_000).catch(()=>undefined);
        }
        recovery.stopSent=true;
        const request=this.client.stopLiveConnection(this.sessionId,owner).then(response=>{
          const {connection}=response;
          if(this.owner!==owner||connection?.id!==owner.connectionId||connection.session_id!==this.sessionId)return;
          this.observeOwnedCloseStatus(connection.status);
          if(connection.end_code==='user_stopped'&&
            (connection.status==='ending'||connection.status==='ended'))recovery.stop=response;
        });
        await Promise.race([request,new Promise<never>((_resolve,reject)=>{
          timeout=setTimeout(()=>reject(new Error('Live stop timed out.')),closeWaitMs);
        })]);
      }
    } catch {
      // Recovery requires the authenticated receipt before attempting a replacement.
    } finally {
      clearTimeout(timeout);
      const watch=recovery.abort.signal.aborted&&this.closeWatch?.connectionId===recovery.connectionId?this.closeWatch:undefined;
      if(watch&&this.ownedCloseConfirmed)this.confirmClose(watch);
      this.releaseClosingMedia(peer,channel);
      if(watch&&this.closeWatch===watch)this.update({awaitingClose:true,elsewhere:false,closeTimedOut:watch.timedOut});
      this.stopping=undefined;
      this.update({status:recovery.stop?.stopped_by_request&&!recovery.abort.signal.aborted?'connecting':'idle',amplitude:0,speaking:false,playbackBlocked:false});
    }
  }
  private async waitForVideoUsage(usage:Promise<void>):Promise<void> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try { await Promise.race([usage,new Promise<void>(resolve=>{timeout=setTimeout(resolve,750);})]); }
    finally { clearTimeout(timeout); }
  }
  setMuted(muted:boolean):void {
    if(this.snapshot.status==='ending')return;
    if(this.recovery){this.update({muted});return;}
    if(this.snapshot.transport!=='webrtc'||this.webRtcMicrophoneEnabled)
      this.stream?.getAudioTracks().forEach(track=>{track.enabled=!muted;});
    // Muted relay calls stop sending audio; the relay keeps the provider session alive itself.
    if(this.relay){this.pcm?.setSending(!muted);this.relay.sendJson({type:'mute',muted});}
    if(this.snapshot.status==='active'&&this.channel?.readyState==='open')this.channel.send(JSON.stringify({type:muted?'session.input_audio.mute':'session.input_audio.unmute',event_id:crypto.randomUUID()}));
    this.update({muted});
  }
  async play():Promise<void> {
    const startup=this.startup;
    if(this.pcm){
      const pcm=this.pcm;
      const audible=await pcm.resume();
      if(this.pcm!==pcm)return;
      startup?.record(audible?'playbackMs':'playbackBlockedMs');
      this.update({playbackBlocked:!audible});
      return;
    }
    const audio=this.audio;
    try {
      await audio?.play();
      if(audio)startup?.record('playbackMs');
      if(this.audio===audio)this.update({playbackBlocked:false});
    } catch {
      startup?.record('playbackBlockedMs');
      if(this.audio===audio)this.update({playbackBlocked:true});
    }
  }
  private receive(data:string):void {
    let event:Record<string,unknown>;try{event=JSON.parse(data);}catch{return;}
    if(!event||typeof event!=='object')return;
    if(event.type==='session.started'){
      this.startup?.ready();
      clearTimeout(this.readiness);
      this.update({status:'active',reconnecting:Boolean(this.peerLoss)});
      void this.attachVideoTrack();
      if(this.peer)this.webRtcStateChanged(this.generation,this.peer);
      if(this.snapshot.muted)this.setMuted(true);
    }
    if(event.type==='error')void this.lost(this.generation,'provider-error');
    if(event.type==='session.closed')void this.lost(this.generation,'provider-closed');
    if((event.type==='session.input_transcript.delta'||event.type==='session.output_transcript.delta')&&typeof event.delta==='string')
      this.appendTranscript(event.type==='session.input_transcript.delta'?'user':'assistant',event.delta,String(event.event_id));
  }
  /** Joins consecutive deltas from one speaker and keeps the last two turns. */
  private appendTranscript(role:'user'|'assistant',delta:string,id:string):void {
    const transcript=[...this.snapshot.transcript];const last=transcript.at(-1);
    if(last?.role===role)transcript[transcript.length-1]={...last,text:last.text+delta};
    else transcript.push({id,role,text:delta});
    if(role==='assistant')this.lastSpeakerAt=Date.now();
    this.update({transcript:transcript.slice(-2)});
  }
  private meterRelay(pcm:CaltraLivePcmAudio):void {
    let last=0;
    const frame=(now:number)=>{
      if(this.pcm!==pcm)return;
      if(now-last>100){
        last=now;const {input,output}=pcm.levels(this.snapshot.muted);
        this.update({amplitude:Math.max(input,output),speaking:output>0.04||pcm.playing||Date.now()-this.lastSpeakerAt<1500});
      }
      this.frame=requestAnimationFrame(frame);
    };
    this.frame=requestAnimationFrame(frame);
  }
  private meter(stream:MediaStream):void {
    if(typeof AudioContext==='undefined')return;
    const context=new AudioContext();this.audioContext=context;
    const microphone = this.createAnalyser(context, stream);
    // The remote track may arrive before or after setRemoteDescription resolves.
    const playback = this.audio?.srcObject;
    if (playback instanceof MediaStream) this.playbackMeter = this.createAnalyser(context, playback);
    const samples = new Uint8Array(microphone.fftSize);
    let last = 0;
    const frame = (now: number) => {
      if (this.audioContext !== context) return;
      if (now - last > 100) {
        last = now;
        const input = this.snapshot.muted ? 0 : this.voiceLevel(microphone, samples);
        const output = this.playbackMeter && !this.snapshot.playbackBlocked ? this.voiceLevel(this.playbackMeter, samples) : 0;
        this.update({ amplitude: Math.max(input, output), speaking: output > 0.04 || Date.now() - this.lastSpeakerAt < 1500 });
      }
      this.frame = requestAnimationFrame(frame);
    };
    this.frame = requestAnimationFrame(frame);
  }
  private createAnalyser(context: AudioContext, stream: MediaStream): AnalyserNode {
    const analyser = context.createAnalyser();
    analyser.fftSize = 256;
    // Observe the stream without routing another copy to the audio destination.
    context.createMediaStreamSource(stream).connect(analyser);
    return analyser;
  }
  private voiceLevel(analyser: AnalyserNode, samples: Uint8Array<ArrayBuffer>): number {
    analyser.getByteTimeDomainData(samples);
    const sum = samples.reduce((total, value) => total + ((value - 128) / 128) ** 2, 0);
    return Math.min(1, Math.sqrt(sum / samples.length) * 4);
  }
  private closeUnreservedPeer():void {
    const {peer,channel,audio}=this;
    this.peer=undefined;this.channel=undefined;this.audio=undefined;this.videoSender=undefined;
    channel?.close();peer?.close();
    if(audio){audio.pause();audio.srcObject=null;}
  }
  private releaseRetainedMedia(pending=false):void {
    clearTimeout(this.retainedMedia);this.retainedMedia=undefined;
    this.releaseWebRtcMicrophone();
    this.resetVideo(pending);
  }
  private cleanup(peerAwaitingStop?:RTCPeerConnection,preserveNotice=false,retain=false):void {
    this.setPhotoLocation(false);
    this.photoCapture?.close();
    this.photoStream=undefined;
    this.decisionPhotos=false;
    this.startup?.finish('failed');this.startup=undefined;
    this.webRtcMicrophoneEnabled=false;
    this.diagnostics?.close();this.diagnostics=undefined;this.reporting=false;
    clearTimeout(this.readiness);this.readinessExpired=false;clearTimeout(this.disconnected);this.disconnected=undefined;this.peerLoss=undefined;this.handoff=undefined;
    this.removeNetworkListener?.();this.removeNetworkListener=undefined;
    if(!preserveNotice){
      this.clearNetworkNotice();
      if(this.snapshot.reconnecting)this.update({reconnecting:false});
    }
    this.webRtc=undefined;this.relayCameraRequested=false;
    if(this.frame!==undefined)cancelAnimationFrame(this.frame);void this.audioContext?.close();this.audioContext=undefined;this.playbackMeter=undefined;
    clearTimeout(this.retainedMedia);this.retainedMedia=undefined;
    if(retain){
      if(!this.camera.track||!this.snapshot.videoStream)this.resetVideo(this.recovery?.video);
      else void this.videoSender?.replaceTrack(null).catch(()=>undefined);
      // Release hardware even if the previous owner's stop or status read stalls.
      this.retainedMedia=setTimeout(()=>this.releaseRetainedMedia(this.recovery?.video),8000);
    }else this.releaseRetainedMedia(preserveNotice&&this.recovery?.video);
    this.webRtcMicrophone=undefined;
    this.videoSender=undefined;this.videoUsage=undefined;this.videoNegotiated=false;
    // A user stop releases media here and owns signaling until the bounded close handshake completes.
    if(!peerAwaitingStop)this.closeUnreservedPeer();
    else {
      this.channel=undefined;this.peer=undefined;
      if(this.audio){this.audio.pause();this.audio.srcObject=null;this.audio=undefined;}
    }
    this.relay?.close();this.relay=undefined;this.pcm?.close();this.pcm=undefined;
    this.setVideoError(null);
  }
  private update(update:Partial<CaltraLiveSnapshot>):void {
    const previous=this.snapshot;
    this.snapshot={...previous,...update};
    if(this.diagnostics){
      if(previous.status!=='active'&&this.snapshot.status==='active')this.diagnostics.record('active');
      if(previous.video!==this.snapshot.video)this.diagnostics.record('camera');
      if(previous.muted!==this.snapshot.muted)this.diagnostics.record('microphone');
    }
    for(const listener of this.listeners)listener();
  }
}
