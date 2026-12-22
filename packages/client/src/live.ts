import { z } from 'zod';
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
import { CaltraLivePhotoCapture, LivePhotoCaptureSchema, LivePhotoDecisionSchema, type CaltraLivePhotoCaptureSnapshot } from './live_photo_capture.js';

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
  transport:z.enum(['webrtc','relay']).nullable().optional(),video:z.boolean().optional(),model:z.string().nullable().optional(),relay_path:z.string().optional()});
export type CaltraLiveResponse=z.infer<typeof LiveResponseSchema>;
export type CaltraLiveOwner={connectionId:string;controlToken:string};
/**
 * Why the camera is not running while voice continues. `not-found` means the device has no camera
 * and lasts until one is connected; the others describe the last attempt and allow another try.
 */
export type CaltraLiveVideoError='not-found'|'denied'|'stopped'|'failed'|'switch-failed'|'rejected';
export interface CaltraLiveSnapshot {
  enabled:boolean; status:'idle'|'connecting'|'active'|'ending'; muted:boolean; elsewhere:boolean;
  /** The server is still closing a call after browser ownership has been released. */
  awaitingClose?:boolean;
  error:string|null; playbackBlocked:boolean; amplitude:number; speaking:boolean;
  transcript:readonly {id:string;role:'user'|'assistant';text:string}[];
  /** The Live model the runtime uses, such as gpt-live-1.2 or gemini-4-live; null when unknown. */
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
  photoLocation?:boolean;
}
type Transport=Pick<CaltraClient,'getLiveConnection'|'startLiveConnection'|'stopLiveConnection'>
  & Partial<Pick<CaltraClient,'startLiveRelay'|'getLiveRelayAccess'|'reportLiveVideoUsage'|'reportLiveDisconnect'|'reportLiveStartup'|'completeLivePhotoCapture'|'uploadLivePhoto'|'removeAttachment'>>;
export interface CaltraLiveStartOptions {
  /** Ask for the camera as the call starts when the runtime allows video. */
  video?:boolean;
  /** Allow GPT Live to freeze an already shared camera frame when it says it is taking a photo. */
  decisionPhotos?:boolean;
  /** Allow one silent photo on a visual cue during the first GPT Live delegation while sharing the camera. */
  photoOnFirstSilentDelegation?:boolean;
}
const expectedEndCodes=new Set(['user_stopped','silence_timeout','call_time_limit','caller_ended']);
const goodbyeEndCodes=new Set(['user_stopped','silence_timeout']);
const providerClosedEvent=z.object({type:z.literal('session.closed'),event_id:z.string().min(1),session:z.object({id:z.string().min(1)})});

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
  private acknowledgeStop?:()=>void;
  private ownedCloseStatus?:'ending'|'terminal';
  private connectionRequest=0;
  private relay?:CaltraLiveRelay;private pcm?:CaltraLivePcmAudio;private videoAvailable=false;private videoAttempt=0;private watchingCameras=false;
  private videoSender?: RTCRtpSender;
  private videoNegotiated=false;
  private decisionPhotos=false;
  private videoUsage?: CaltraLiveVideoUsage;
  private readonly camera=new CaltraLiveCamera({
    frame:jpeg=>{if(this.snapshot.video==='on'&&this.relay?.ready)this.relay.sendVideo(jpeg);},
    changed:({stream,canSwitch,zoom})=>this.update({videoStream:stream,canSwitchCamera:canSwitch,cameraZoom:zoom}),
    ended:()=>{this.stopVideo();this.setVideoError('stopped');},
  });
  private readonly photoCapture?:CaltraLivePhotoCapture;
  owner?:CaltraLiveOwner;
  constructor(private readonly client:Transport,private readonly sessionId:string,private readonly ownerChanged:()=>void) {
    const { completeLivePhotoCapture, uploadLivePhoto, removeAttachment } = client;
    if (completeLivePhotoCapture && uploadLivePhoto && removeAttachment) {
      this.photoCapture = new CaltraLivePhotoCapture({
        track: () => this.snapshot.status === 'active' && this.snapshot.video === 'on' ? this.camera.photoTrack : undefined,
        read: (track, signal, onShutter) => this.camera.capturePhoto(track, signal, onShutter),
        freeze: track => this.camera.freezePhoto(track),
        upload: (name, blob, signal, location) => location
          ? uploadLivePhoto.call(client, sessionId, name, blob, signal, location)
          : uploadLivePhoto.call(client, sessionId, name, blob, signal),
        discard: id => removeAttachment.call(client, sessionId, id),
        report: (owner, id, result) => completeLivePhotoCapture.call(client, sessionId, owner, id, result),
        changed: photoCapture => this.update({ photoCapture }),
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
  async refresh(signal?: AbortSignal):Promise<void> { await this.refreshConnection(false, signal); }

  /** Reuses an initial session read. Null asks for an independent Live read, while undefined skips hydration. */
  async hydrate(initial: Promise<CaltraLiveResponse | null | undefined>, signal: AbortSignal): Promise<void> {
    await this.refreshConnection(false, signal, initial);
  }

  private async refreshConnection(finishing=false, signal?: AbortSignal, initial?: Promise<CaltraLiveResponse | null | undefined>):Promise<boolean> {
    const generation=this.generation;
    const request=++this.connectionRequest;
    // Both the bootstrap and standalone reads can race a newer SSE invalidation or local call change.
    const current=()=>generation===this.generation&&request===this.connectionRequest&&!signal?.aborted;
    try {
      const state=initial?await initial:null;
      if(!current()||state===undefined)return false;
      // An owned tab refreshes directly after SSE reconnects because bootstrap omits pending photos.
      const response=(this.owner&&this.photoCapture?null:state)??await this.client.getLiveConnection(this.sessionId,signal,this.owner);
      if(!current())return false;
      const { connection, enabled, transport = null, video, model = null, webrtc_data_channel_id } = response;
      this.negotiatedEvents=enabled===true&&transport==='webrtc'&&model==='gpt-live-1.2'&&webrtc_data_channel_id===4;
      const open = connection && ['starting','active','ending'].includes(connection.status);
      const relay=Boolean(this.client.startLiveRelay&&this.client.getLiveRelayAccess);
      const available=video===true&&(transport==='webrtc'||(transport==='relay'&&relay));
      // An SSE refresh can supersede the final stop read after ownership was released.
      const idle=finishing||this.snapshot.status==='idle'||(this.snapshot.status==='ending'&&!this.owner);
      // Only idle calls follow the latest settings. Reserved calls use their pinned media capability.
      if(idle){
        this.videoAvailable=available;
        this.resetVideo();
      }
      // An ending call reserves the session even when no browser is connected anymore.
      const unowned = Boolean(open && connection.id !== this.owner?.connectionId);
      this.update({enabled:(enabled??false)&&(transport!=='relay'||relay),
        elsewhere:unowned && connection?.status!=='ending',awaitingClose:unowned && connection?.status==='ending',
        ...(idle?{transport,model}:{})});
      if(!current()) return false;
      if(!this.owner || connection?.id!==this.owner.connectionId) {
        this.photoCapture?.invalidateDecisionFrame();
        this.photoCapture?.cancel(false);
        return false;
      }
      const { status, end_code: endCode } = connection;
      if(status==='active'&&this.snapshot.status==='active')this.photoCapture?.observe(this.owner,connection.photo_capture);
      else if(status!=='active'){
        this.photoCapture?.invalidateDecisionFrame();
        this.photoCapture?.cancel(false);
      }
      this.observeOwnedCloseStatus(status);
      const expectedClose = status !== 'failed' && endCode!==null && expectedEndCodes.has(endCode);
      // A silence timeout or agent-initiated stop can still have a goodbye to play.
      const hardEnding=status==='ending'&&endCode!==null&&!goodbyeEndCodes.has(endCode);
      const shouldRelease=(hardEnding||!open)&&this.snapshot.status!=='idle'&&this.snapshot.status!=='ending';
      if(shouldRelease&&!expectedClose)this.captureLoss('server-ended');
      if(this.loss)this.recordServerState(status,endCode);
      if(shouldRelease) {
        this.startup?.finish(expectedClose?'cancelled':'failed');
        if(!expectedClose)this.reportLoss();
        this.videoAvailable=available;
        if(hardEnding){
          void this.stop();
          return expectedClose;
        }
        this.generation++;this.cleanup();this.owner=undefined;this.ownerChanged();
        this.update({status:'idle',transport,model});
      }
      return expectedClose;
    } catch {
      // Older APIs have no Live surface. Never reuse an unconfirmed channel hint.
      if(current())this.negotiatedEvents=false;
    }
    return false;
  }
  start(options:CaltraLiveStartOptions={}):Promise<void> {
    if(this.pending)return this.pending;
    if(this.stopping||this.snapshot.awaitingClose||this.snapshot.status!=='idle')return Promise.resolve();
    this.loss=undefined;
    this.ownedCloseStatus=undefined;
    this.startedAt=performance.now();
    const relay=this.snapshot.transport==='relay'&&this.client.startLiveRelay&&this.client.getLiveRelayAccess;
    const startup=new CaltraLiveStartup(relay?'relay':'webrtc',this.startedAt);
    this.startup=startup;
    this.decisionPhotos=Boolean(!relay&&options.decisionPhotos===true&&this.photoCapture);
    const operation=relay?this.connectRelay(options.video===true,startup):this.connect(options,startup);
    const pending=operation.finally(()=>{if(this.pending===pending)this.pending=undefined;});this.pending=pending;return pending;
  }
  private async connect({video,photoOnFirstSilentDelegation}:CaltraLiveStartOptions,startup:CaltraLiveStartup):Promise<void> {
    // A concurrent status refresh must not change this attempt's channel or submitted offer.
    const negotiatedEvents=this.negotiatedEvents;
    const generation=++this.generation;const abort=new AbortController();this.abort=abort;
    this.setVideoError(null);this.update({status:'connecting',error:null,transcript:[],muted:false,transport:'webrtc'});
    let reserved=false;
    try {
      const microphone=this.acquireWebRtcMicrophone(generation,startup);
      const [stream,prepared]=await Promise.all([
        microphone,this.prepareWebRtc(generation,abort.signal,startup,microphone,negotiatedEvents),
      ]);
      if(generation!==this.generation||!stream||!prepared)return;
      const { peer, audioSender, videoTransceiver, negotiated }=prepared;
      if(audioSender)await audioSender.replaceTrack(stream.getAudioTracks()[0]!);
      if(generation!==this.generation)return;
      const sdpOffer=this.webRtcOffer(peer.localDescription!.sdp,negotiated);
      const owner={connectionId:crypto.randomUUID(),controlToken:Array.from(crypto.getRandomValues(new Uint8Array(32)),n=>n.toString(16).padStart(2,'0')).join('')};
      this.owner=owner;
      reserved=true;
      startup.record('requestMs');
      const silentPhotoAllowed=Boolean(videoTransceiver&&this.photoCapture&&photoOnFirstSilentDelegation===true);
      const result=await this.client.startLiveConnection(this.sessionId,owner,sdpOffer,abort.signal,()=>startup.record('fetchMs'),
        this.decisionPhotos||silentPhotoAllowed?{
          ...(this.decisionPhotos?{decisionPhotos:true}:{}),
          ...(silentPhotoAllowed?{photoOnFirstSilentDelegation:true}:{}),
        }:undefined);
      if(generation!==this.generation)return;
      this.authorizeStartup(startup,result,owner);
      this.ownerChanged();
      if(result.connection?.status!=='active'||!result.sdp_answer)throw new Error('Live could not start. Please retry once the connection has closed.');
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
      if(video===true)void this.startVideo();
    } catch(error) {
      if(generation!==this.generation)return;
      abort.abort();
      await this.failed(error,reserved);
    }
  }
  private async acquireWebRtcMicrophone(generation:number,startup:CaltraLiveStartup):Promise<MediaStream|undefined> {
    const stream=await navigator.mediaDevices.getUserMedia({audio:true});
    if(generation!==this.generation){
      stream.getTracks().forEach(track=>track.stop());
      return;
    }
    this.stream=stream;
    stream.getTracks().forEach(track=>{track.enabled=false;});
    startup.record('microphoneMs');
    if(!stream.getAudioTracks().length)throw new Error('No microphone track was returned.');
    return stream;
  }
  private async prepareWebRtc(generation:number,signal:AbortSignal,startup:CaltraLiveStartup,microphone:Promise<MediaStream|undefined>,negotiatedEvents:boolean):
    Promise<{peer:RTCPeerConnection;audioSender?:RTCRtpSender;videoTransceiver?:RTCRtpTransceiver;negotiated:boolean}|undefined> {
    const peer=new RTCPeerConnection();this.peer=peer;
    this.audio=new Audio();this.audio.autoplay=true;
    peer.ontrack=event=>{if(generation!==this.generation)return;const playback = new MediaStream([event.track]);
      this.audio!.srcObject = playback;
      if (this.audioContext) this.playbackMeter = this.createAnalyser(this.audioContext, playback);
      void this.play();};
    peer.onconnectionstatechange=()=>{
      if(generation!==this.generation)return;
      clearTimeout(this.disconnected);
      if(peer.connectionState==='failed'||peer.connectionState==='closed')void this.lost(generation,peer.connectionState==='failed'?'peer-failed':'peer-closed');
      // WebRTC may recover a brief network interruption without a new provider session.
      else if(peer.connectionState==='disconnected')this.disconnected=setTimeout(()=>void this.lost(generation,'peer-disconnected'),10000);
    };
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
    channel.onclose=()=>void this.lost(generation,'channel-closed');
    channel.onerror=()=>void this.lost(generation,'channel-error');
    channel.onmessage=event=>{if(generation===this.generation)this.receive(event.data);};
    const offer=await peer.createOffer();
    if(signal.aborted)return;
    await peer.setLocalDescription(offer);
    if(signal.aborted)return;
    startup.record('offerMs');
    await this.gather(peer,signal);
    startup.record('iceMs');
    return {peer,audioSender,videoTransceiver,negotiated};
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
    this.setVideoError(null);this.update({status:'connecting',error:null,transcript:[],muted:false});
    let reserved=false;
    let startWithVideo=video;
    const requestCamera=()=>{
      if(!startWithVideo||!this.videoAvailable)return;
      startWithVideo=false;
      void this.startVideo();
    };
    try {
      const stream=await navigator.mediaDevices.getUserMedia({audio:true});
      if(generation!==this.generation){stream.getTracks().forEach(track=>track.stop());return;}
      startup.record('microphoneMs');
      this.stream=stream;
      const pcm=new CaltraLivePcmAudio(samples=>this.relay?.sendAudio(samples));this.pcm=pcm;
      if(!await pcm.start(stream)){if(generation!==this.generation)return;throw new Error('This browser cannot play Live audio.');}
      if(generation!==this.generation)return;
      startup.record('audioGraphMs');
      const owner:CaltraLiveOwner={connectionId:crypto.randomUUID(),controlToken:Array.from(crypto.getRandomValues(new Uint8Array(32)),n=>n.toString(16).padStart(2,'0')).join('')};
      this.owner=owner;reserved=true;
      startup.record('requestMs');
      const result=await this.client.startLiveRelay!(this.sessionId,owner,abort.signal,()=>startup.record('fetchMs'));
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
  private async failed(error:unknown,reserved:boolean):Promise<void> {
    const message=error instanceof DOMException&&error.name==='NotAllowedError'?'Allow microphone access to start Live.'
      :error instanceof CaltraApiError&&error.code==='live_transport_mismatch'?'Live settings changed. Please start the call again.'
      :error instanceof Error?error.message:'Live could not connect.';
    this.startup?.finish('failed');
    if(reserved&&this.owner){
      // The provider may already be running when applying its SDP fails locally.
      const stopping=this.stop();
      this.update({error:message});
      await stopping;
      return;
    }
    this.generation++;
    this.cleanup();this.owner=undefined;this.ownerChanged();
    this.update({status:'idle',error:message});
    await this.refresh();
  }
  private waitForReadiness(generation:number,startup:CaltraLiveStartup):void {
    this.readiness=setTimeout(()=>{
      if(generation!==this.generation||this.snapshot.status!=='connecting')return;
      startup.finish('failed');
      this.update({error:'The voice connection timed out. Please try again.'});
      void this.stop();
    },20000);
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
  private reportLoss():void {
    const reference=this.loss?' Reference '+this.loss.connectionId.slice(0,8)+'.':'';
    const message=this.loss?.signal==='server-ended'||this.loss?.signal==='relay-ended'
      ?'The Live call ended unexpectedly.':'The Live connection was lost.';
    this.update({error:message+' Start Live again to reconnect.'+reference});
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
    if(generation!==this.generation||this.loss)return;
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
      this.refreshConnection(),new Promise<false>(resolve=>{timeout=setTimeout(()=>resolve(false),1500);}),
    ]);
    clearTimeout(timeout);
    if(generation!==this.generation)return;
    if(!expectedClose)this.reportLoss();
    await this.stop();
  }
  /** Turns the camera on without interrupting voice if permission is refused. */
  async startVideo():Promise<void> {
    if(this.snapshot.video!=='off'||!['connecting','active'].includes(this.snapshot.status))return;
    if(this.snapshot.transport==='webrtc'&&!this.videoNegotiated)return;
    const attempt=++this.videoAttempt;
    this.setVideoError(null);this.update({video:'starting'});
    try {
      if(!await this.camera.start(this.snapshot.transport==='relay',this.decisionPhotos)||attempt!==this.videoAttempt)return;
      this.update({video:'on'});
      this.relay?.sendJson({type:'video',enabled:true});
      await this.attachVideoTrack();
    } catch(error) {
      if(attempt!==this.videoAttempt)return;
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
    if(this.snapshot.video==='on')this.camera.setZoom(value);
  }
  stopVideo():void {
    const sharing=this.snapshot.video==='on';
    this.resetVideo();
    if(sharing)this.relay?.sendJson({type:'video',enabled:false});
  }
  /** Flips between front and back cameras when more than one is present. */
  async switchCamera():Promise<void> {
    if(this.snapshot.video!=='on'||!this.snapshot.canSwitchCamera)return;
    this.photoCapture?.invalidateDecisionFrame();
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
    if(this.snapshot.status!=='active'||!this.videoNegotiated||!sender||!track)return;
    const current=()=>this.videoSender===sender&&this.camera.track===track;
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
  private resetVideo():void {
    this.videoAttempt++;
    this.photoCapture?.invalidateDecisionFrame();
    this.photoCapture?.cancel();
    // Read the final counters before releasing the track, but turn the hardware off synchronously.
    void this.videoUsage?.pause();
    this.camera.stop();
    void this.videoSender?.replaceTrack(null).catch(()=>undefined);
    const video=this.idleVideo();
    if(this.snapshot.video!==video||this.snapshot.videoStream||this.snapshot.canSwitchCamera)this.update({video,videoStream:null,canSwitchCamera:false,cameraZoom:undefined});
  }
  stop():Promise<void> {
    if(this.stopping)return this.stopping;
    const owner=this.owner;
    const peer=owner?this.peer:undefined;
    const channel=peer?this.channel:undefined;
    let acknowledge!:()=>void;
    const acknowledged=new Promise<void>(resolve=>{acknowledge=resolve;});
    if(peer)this.acknowledgeStop=acknowledge;
    // Install the pending stop before notifying subscribers or releasing media.
    const stopping=Promise.resolve().then(()=>this.finishStop(owner,peer,channel,acknowledged,usage));
    this.stopping=stopping;
    this.startup?.finish('cancelled');
    this.generation++;this.pending=undefined;this.abort?.abort();
    if(channel)channel.onmessage=event=>{
      // The channel is bound to this peer. Only a well-formed terminal event can release it early.
      try { if(providerClosedEvent.safeParse(JSON.parse(event.data)).success)acknowledge(); }
      catch { /* Ignore malformed provider messages during shutdown. */ }
    };
    this.update({status:'ending',amplitude:0,speaking:false,playbackBlocked:false});
    this.stream?.getTracks().forEach(track=>{track.enabled=false;});
    const usage=this.videoUsage?.pause();
    this.cleanup(peer);
    return stopping;
  }
  /** Remember an authenticated close state if the final status refresh cannot reach the server. */
  private observeOwnedCloseStatus(status:NonNullable<CaltraLiveResponse['connection']>['status']):void {
    if(status==='ended'||status==='failed'){
      this.ownedCloseStatus='terminal';
      this.acknowledgeStop?.();
    } else if(status==='ending'&&this.ownedCloseStatus!=='terminal')this.ownedCloseStatus='ending';
  }
  private async finishStop(owner:CaltraLiveOwner|undefined,peer:RTCPeerConnection|undefined,channel:RTCDataChannel|undefined,
    acknowledged:Promise<void>,usage:Promise<void>|undefined):Promise<void> {
    let timeout:ReturnType<typeof setTimeout>|undefined;
    try {
      // The last video counter sample gets a brief head start before settling the call.
      if(usage)await this.waitForVideoUsage(usage.catch(()=>undefined));
      if(owner){
        const request=this.client.stopLiveConnection(this.sessionId,owner).then(({connection})=>{
          if(this.owner===owner&&connection?.id===owner.connectionId)this.observeOwnedCloseStatus(connection.status);
          // A server still in `ending` can complete on the provider channel or on a later status read.
          if(peer)return acknowledged;
        });
        await Promise.race([request,acknowledged,new Promise<never>((_resolve,reject)=>{
          timeout=setTimeout(()=>reject(new Error('Live stop timed out.')),15000);
        })]);
      }
    } catch {
      if(!this.snapshot.error)this.update({error:'The call is closing. Server recovery will release it if the connection was lost.'});
    } finally {
      clearTimeout(timeout);
      this.acknowledgeStop?.();
      this.acknowledgeStop=undefined;
      if(channel){channel.onmessage=null;channel.close();}
      peer?.close();
      this.owner=undefined;
      if(this.ownedCloseStatus==='ending')this.update({awaitingClose:true,elsewhere:false});
      this.ownedCloseStatus=undefined;
      this.ownerChanged();
      await this.refreshConnection(true);
      this.stopping=undefined;
      this.update({status:'idle',amplitude:0,speaking:false,playbackBlocked:false});
    }
  }
  private async waitForVideoUsage(usage:Promise<void>):Promise<void> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try { await Promise.race([usage,new Promise<void>(resolve=>{timeout=setTimeout(resolve,750);})]); }
    finally { clearTimeout(timeout); }
  }
  setMuted(muted:boolean):void {
    if(this.snapshot.status==='ending')return;
    if(this.snapshot.transport!=='webrtc'||this.webRtcMicrophoneEnabled)
      this.stream?.getAudioTracks().forEach(track=>{track.enabled=!muted;});
    // Muted relay calls stop sending audio; the relay keeps the provider session alive itself.
    if(this.relay){this.pcm?.setSending(!muted);this.relay.sendJson({type:'mute',muted});}
    if(this.channel?.readyState==='open')this.channel.send(JSON.stringify({type:muted?'session.input_audio.mute':'session.input_audio.unmute',event_id:crypto.randomUUID()}));
    this.update({muted});
  }
  async play():Promise<void> {
    const startup=this.startup;
    if(this.pcm){
      const pcm=this.pcm;
      const audible=await pcm.resume();
      startup?.record(audible?'playbackMs':'playbackBlockedMs');
      if(this.pcm===pcm)this.update({playbackBlocked:!audible});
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
      clearTimeout(this.readiness);this.update({status:'active'});void this.attachVideoTrack();
    }
    if(event.type==='error')void this.lost(this.generation,'provider-error');
    if(event.type==='session.closed')void this.lost(this.generation,'provider-closed');
    if(this.decisionPhotos&&this.owner&&this.photoCapture){
      if(event.type==='session.output_transcript.delta'&&typeof event.event_id==='string'&&event.event_id&&typeof event.delta==='string'){
        this.photoCapture.observeDecisionSource(event.event_id);
      }else if(event.type==='decision.event'){
        const decision=LivePhotoDecisionSchema.safeParse(event);
        if(decision.success)this.photoCapture.freezeDecisionFrame(this.owner,decision.data.source_event_id);
      }
    }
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
  private gather(peer:RTCPeerConnection,signal:AbortSignal):Promise<void> {
    if(peer.iceGatheringState==='complete')return Promise.resolve();
    return new Promise((resolve,reject)=>{
      const finish=(error?:Error)=>{clearTimeout(timeout);peer.removeEventListener('icegatheringstatechange',changed);signal.removeEventListener('abort',cancel);error?reject(error):resolve();};
      const changed=()=>{if(peer.iceGatheringState==='complete')finish();};const cancel=()=>finish(new Error('Connection cancelled.'));
      const timeout=setTimeout(()=>finish(new Error('WebRTC connection timed out.')),10000);
      peer.addEventListener('icegatheringstatechange',changed);signal.addEventListener('abort',cancel,{once:true});if(signal.aborted)cancel();
    });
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
  private cleanup(peerAwaitingStop?:RTCPeerConnection):void {
    this.setPhotoLocation(false);
    this.photoCapture?.close();
    this.decisionPhotos=false;
    this.startup?.finish('failed');this.startup=undefined;
    this.webRtcMicrophoneEnabled=false;
    this.diagnostics?.close();this.diagnostics=undefined;this.reporting=false;
    clearTimeout(this.readiness);clearTimeout(this.disconnected);
    if(this.frame!==undefined)cancelAnimationFrame(this.frame);void this.audioContext?.close();this.audioContext=undefined;this.playbackMeter=undefined;
    this.stream?.getTracks().forEach(track=>track.stop());this.stream=undefined;
    this.resetVideo();this.videoSender=undefined;this.videoUsage=undefined;this.videoNegotiated=false;
    // A user stop releases media here and owns signaling until the bounded close handshake completes.
    if(!peerAwaitingStop){this.channel?.close();this.peer?.close();}
    this.channel=undefined;
    this.peer=undefined;
    if(this.audio){this.audio.pause();this.audio.srcObject=null;this.audio=undefined;}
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
