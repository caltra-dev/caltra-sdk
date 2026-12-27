import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {CaltraLive,LiveResponseSchema,type CaltraLiveOwner,type CaltraLiveResponse} from '../src/live.js';
import {CaltraClient} from '../src/client.js';
import {CaltraSessionRuntime} from '../src/session_runtime.js';
import {CaltraSessionEventConnection} from '../src/event_connection.js';
import {CaltraApiError} from '../src/error.js';
import {CaltraLiveDisconnectSchema} from '../src/live_disconnect.js';
import {LiveDiagnosticReportSchema} from '../src/live_diagnostics.js';
import type {CaltraLiveStartupReport} from '../src/live_startup.js';
const sessionId='40000000-0000-4000-8000-000000000001';
const iceCandidate='a=candidate:1 1 udp 2122260223 192.0.2.1 54321 typ host\r\n';
const mediaOffer='v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n'+iceCandidate;
class Sender {
 replaceTrack=vi.fn(async(_track:unknown)=>{});
 getStats=vi.fn(async()=>new Map<string,unknown>());
}
class Channel extends EventTarget {
 negotiated=false;
 id:number|null=null;
 onmessage?: (event:{data:string})=>void;
 onopen?: ()=>void;
 onclose?: ()=>void;
 onerror?: ()=>void;
 readyState='open';
 send=vi.fn();
 close=vi.fn();
}
class Dtls extends EventTarget {
 state='new';
}
class Sctp extends EventTarget {
 state='connecting';
 transport=new Dtls();
}
class Peer extends EventTarget {
 static current:Peer; constructor(){super();Peer.current=this;}
 getStats=vi.fn(async()=>new Map<string,unknown>());
 iceGatheringState='complete';iceConnectionState='new';connectionState='new';localDescription={sdp:mediaOffer};
 channel=new Channel();
 sctp?:Sctp;
 ontrack?:unknown;onconnectionstatechange?:()=>void;oniceconnectionstatechange?:()=>void;
 createDataChannel=vi.fn((_label:string,options?:RTCDataChannelInit)=>{
   this.channel.negotiated=options?.negotiated??false;
   this.channel.id=options?.id??null;
   return this.channel;
 });
 addTrack=vi.fn();createOffer=async()=>({type:'offer',sdp:mediaOffer});
 audioSender=new Sender();
 sender=new Sender();
 addTransceiver=vi.fn((kind:string,_options:RTCRtpTransceiverInit)=>kind==='audio'
   ?{sender:this.audioSender,currentDirection:'sendrecv'}
   :{sender:this.sender,currentDirection:'sendonly'});
 setLocalDescription=vi.fn(async()=>{});setRemoteDescription=vi.fn(async()=>{});close=vi.fn();
 event(type:string,fields:Record<string,unknown>={}){
   this.channel.dispatchEvent(new Event('message'));
   this.channel.onmessage?.({data:JSON.stringify({type,...fields})});
 }
}
class AudioStub {autoplay=false;srcObject=null;play=vi.fn(async()=>{});pause=vi.fn();}
const track={enabled:true,stop:vi.fn()};const stream={getTracks:()=>[track],getAudioTracks:()=>[track]};
const connection=(owner:CaltraLiveOwner)=>({id:owner.connectionId,session_id:sessionId,status:'active' as const,state_revision:1,created_at:'now',connected_at:'now',ended_at:null,end_code:null});
const ended=(owner:CaltraLiveOwner)=>({...connection(owner),status:'ended' as const,ended_at:'now',end_code:'user_stopped'});
const transport=()=>({getLiveConnection:vi.fn<CaltraClient['getLiveConnection']>(async()=>({enabled:true,connection:null})),startLiveConnection:vi.fn<CaltraClient['startLiveConnection']>(async(_session,owner)=>({connection:connection(owner),sdp_answer:'answer'})),stopLiveConnection:vi.fn<CaltraClient['stopLiveConnection']>(async(_session,owner)=>({connection:ended(owner)}))});
beforeEach(()=>{
 vi.stubGlobal('RTCPeerConnection',Peer);vi.stubGlobal('RTCRtpSender',{prototype:{replaceTrack:vi.fn()}});
 vi.stubGlobal('MediaStream',class {});
 vi.stubGlobal('Audio',AudioStub);vi.stubGlobal('navigator',{mediaDevices:{getUserMedia:vi.fn(async()=>stream)}});
 track.enabled=true;track.stop.mockClear();
});
afterEach(()=>{vi.unstubAllGlobals();vi.useRealTimers();});
const webRtcSettings={enabled:true,model:'gpt-live-1.2',transport:'webrtc',webrtc_data_channel_id:4,connection:null} as const;
const applicationOffer=mediaOffer+'m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=sctp-port:5000\r\n';
const channelMapping='a=dcmap:4 label="oai-events"\r\n';

function browserNetwork(onLine=true){
  const window=new EventTarget();
  const getUserMedia=vi.fn(async()=>stream);
  const connection=Object.assign(new EventTarget(),{type:'wifi'});
  const navigator={onLine,connection,mediaDevices:{getUserMedia}};
  vi.stubGlobal('window',window);vi.stubGlobal('navigator',navigator);
  return {getUserMedia,connection,online(value:boolean){
    navigator.onLine=value;window.dispatchEvent(new Event(value?'online':'offline'));
  }};
}

it('replaces a stuck gathering peer before sending a single offer',async()=>{
  vi.useFakeTimers();
  const network=browserNetwork(),client=transport(),live=new CaltraLive(client,sessionId,()=>{});
  const start=live.start(),stuck=Peer.current;
  stuck.iceGatheringState='gathering';
  await vi.advanceTimersByTimeAsync(0);
  const stale=stuck.channel.onclose;
  await vi.advanceTimersByTimeAsync(3850);
  await start;
  stale?.();
  expect(Peer.current).not.toBe(stuck);
  expect(stuck.close).toHaveBeenCalledOnce();
  expect(stuck.channel.close).toHaveBeenCalledOnce();
  expect(network.getUserMedia).toHaveBeenCalledOnce();
  expect(client.startLiveConnection).toHaveBeenCalledOnce();
  expect(live.getSnapshot()).toMatchObject({status:'connecting',error:null});
  await live.stop();
});

it.each(['final event','late state','partial candidates','no candidates'])('bounds ICE gathering with %s',async completion=>{
  vi.useFakeTimers();
  const peers:Peer[]=[];
  vi.stubGlobal('RTCPeerConnection',class extends Peer {constructor(){
    super();peers.push(this);this.iceGatheringState='gathering';
    if(completion==='no candidates')this.localDescription.sdp='v=0\r\n';
  }});
  const client=transport(),live=new CaltraLive(client,sessionId,()=>{});
  const start=live.start();
  await vi.advanceTimersByTimeAsync(0);
  if(completion==='final event')Peer.current.dispatchEvent(Object.assign(new Event('icecandidate'),{candidate:null}));
  if(completion==='late state')Peer.current.iceGatheringState='complete';
  await vi.advanceTimersByTimeAsync(11_551);
  await start;
  expect(peers).toHaveLength(completion==='final event'||completion==='late state'?1:3);
  expect(client.startLiveConnection).toHaveBeenCalledTimes(completion==='no candidates'?0:1);
  expect(live.getSnapshot().error).toBeNull();
  if(completion!=='no candidates')await live.stop();
  expect(peers.every(peer=>peer.close.mock.calls.length===1)).toBe(true);
});

it('releases hardware offline, shows only sustained offline, and retries when online',async()=>{
  vi.useFakeTimers();
  const network=browserNetwork(),client=transport(),live=new CaltraLive(client,sessionId,()=>{});
  const start=live.start(),stuck=Peer.current;
  stuck.iceGatheringState='gathering';
  await vi.advanceTimersByTimeAsync(0);
  network.online(false);
  expect(track.stop).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(749);
  expect(live.getSnapshot().networkNotice).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1);
  expect(live.getSnapshot()).toMatchObject({status:'connecting',networkNotice:'offline',error:null});
  await vi.advanceTimersByTimeAsync(5000);
  expect(client.startLiveConnection).not.toHaveBeenCalled();
  expect(network.getUserMedia).toHaveBeenCalledOnce();
  network.online(true);
  await start;
  expect(Peer.current).not.toBe(stuck);
  expect(client.startLiveConnection).toHaveBeenCalledOnce();
  expect(network.getUserMedia).toHaveBeenCalledTimes(2);
  expect(live.getSnapshot().networkNotice).toBeNull();
  await live.stop();
});

it.each(['cancelled','expired'])('never activates an offline startup after it is %s',async reason=>{
  vi.useFakeTimers();
  const network=browserNetwork(false),client=transport(),live=new CaltraLive(client,sessionId,()=>{});
  const start=live.start();
  if(reason==='cancelled')await live.stop();
  else await vi.advanceTimersByTimeAsync(25_000);
  await start;
  network.online(true);
  await vi.advanceTimersByTimeAsync(1000);
  expect(network.getUserMedia).not.toHaveBeenCalled();
  expect(client.startLiveConnection).not.toHaveBeenCalled();
  expect(live.getSnapshot()).toMatchObject({status:'idle',error:null});
});

it('waits for the exact authenticated owner to become active before requesting its saved answer',async()=>{
  vi.useFakeTimers();
  const client=transport(),live=new CaltraLive(client,sessionId,()=>{});
  client.startLiveConnection.mockImplementationOnce(async(_session,owner)=>{
    client.getLiveConnection.mockResolvedValueOnce({enabled:true,connection:{...connection(owner),status:'starting'}})
      .mockResolvedValueOnce({enabled:true,connection:connection(owner)});
    throw new TypeError('Failed to fetch');
  });
  const start=live.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(client.startLiveConnection).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(350);
  await start;
  expect(client.startLiveConnection).toHaveBeenCalledTimes(2);
  expect(client.startLiveConnection.mock.calls[0]!.slice(0,3)).toEqual(client.startLiveConnection.mock.calls[1]!.slice(0,3));
  expect(client.stopLiveConnection).not.toHaveBeenCalled();
  await live.stop();
});

it.each(['vacant slot','closed prior owner','different active owner','same ended owner'])('replays only when safe after a failed fetch with %s',async state=>{
  const client=transport(),live=new CaltraLive(client,sessionId,()=>{});
  const otherOwner={connectionId:crypto.randomUUID(),controlToken:'another owner'};
  client.startLiveConnection.mockImplementationOnce(async(_session,owner)=>{
    const observed={
      'vacant slot':null,'closed prior owner':ended(otherOwner),'different active owner':connection(otherOwner),'same ended owner':ended(owner),
    }[state];
    client.getLiveConnection.mockResolvedValueOnce({enabled:true,transport:'webrtc',connection:observed!});
    throw new TypeError('Failed to fetch');
  });
  await live.start();
  const safe=state==='vacant slot'||state==='closed prior owner';
  expect(client.startLiveConnection).toHaveBeenCalledTimes(safe?2:1);
  if(safe){
    expect(client.startLiveConnection.mock.calls[0]!.slice(0,3)).toEqual(client.startLiveConnection.mock.calls[1]!.slice(0,3));
    await live.stop();
  }else expect(live.getSnapshot()).toMatchObject({status:'idle',error:null});
});

it('allows a manual retry without waiting for a failed startup refresh',async()=>{
  vi.useFakeTimers();
  const client=transport(),live=new CaltraLive(client,sessionId,()=>{});
  const refresh=Promise.withResolvers<CaltraLiveResponse>();
  client.getLiveConnection.mockReturnValueOnce(refresh.promise);
  vi.stubGlobal('RTCPeerConnection',class extends Peer {constructor(){
    super();this.localDescription.sdp='v=0\r\n';
  }});
  const first=live.start();
  await vi.advanceTimersByTimeAsync(1050);
  await first;
  expect(live.getSnapshot()).toMatchObject({status:'idle',error:null});
  vi.stubGlobal('RTCPeerConnection',Peer);
  await live.start();
  expect(client.startLiveConnection).toHaveBeenCalledOnce();
  refresh.resolve({enabled:false,connection:null});
  await live.stop();
});

it('pins the advertised channel through a status refresh and only annotates the submitted SDP',async()=>{
  const client=transport(),live=new CaltraLive(client,sessionId,()=>{});
  client.getLiveConnection.mockResolvedValueOnce(LiveResponseSchema.parse(webRtcSettings));
  await live.refresh();
  const start=live.start();
  const peer=Peer.current;
  peer.localDescription.sdp=applicationOffer;
  await live.refresh();
  await start;
  expect(peer.createDataChannel).toHaveBeenCalledExactlyOnceWith('oai-events',{negotiated:true,id:4});
  expect(peer.localDescription.sdp).toBe(applicationOffer);
  expect(client.startLiveConnection).toHaveBeenCalledOnce();
  expect(client.startLiveConnection.mock.calls[0]![2]).toBe(applicationOffer+channelMapping);
  expect(live.getSnapshot().status).toBe('connecting');
  peer.event('session.started');
  expect(live.getSnapshot().status).toBe('active');
  await live.stop();
  expect(peer.channel.close).toHaveBeenCalledOnce();
  await live.start();
  expect(Peer.current.createDataChannel).toHaveBeenCalledExactlyOnceWith('oai-events');
  expect(client.startLiveConnection.mock.calls[1]![2]).toBe(mediaOffer);
  await live.stop();
});

it.each([
  {enabled:false},{model:'gpt-live-1.1'},{transport:null},{webrtc_data_channel_id:undefined},
  {webrtc_data_channel_id:3},{webrtc_data_channel_id:'4'},
])('keeps in-band negotiation when a required capability is missing or incompatible %j',async override=>{
  const client=transport(),live=new CaltraLive(client,sessionId,()=>{});
  client.getLiveConnection.mockResolvedValueOnce(LiveResponseSchema.parse({...webRtcSettings,...override}));
  await live.refresh();await live.start();
  expect(Peer.current.createDataChannel).toHaveBeenCalledExactlyOnceWith('oai-events');
  expect(client.startLiveConnection.mock.calls[0]![2]).toBe(mediaOffer);
  await live.stop();
});

it.each(['rejects','ignores'])('falls back before making a single offer when the browser %s negotiation options',async behavior=>{
  vi.stubGlobal('RTCPeerConnection',class extends Peer {
    constructor(){
      super();
      this.createDataChannel.mockImplementationOnce(()=>{
        if(behavior==='rejects')throw new Error('Unsupported channel options');
        return this.channel;
      });
    }
  });
  const client=transport(),live=new CaltraLive(client,sessionId,()=>{});
  client.getLiveConnection.mockResolvedValueOnce(webRtcSettings);
  await live.refresh();await live.start();
  const peer=Peer.current;
  expect(peer.createDataChannel).toHaveBeenCalledTimes(behavior==='rejects'?2:1);
  expect(peer.channel.close).not.toHaveBeenCalled();
  expect(peer.setLocalDescription).toHaveBeenCalledOnce();
  expect(client.startLiveConnection).toHaveBeenCalledOnce();
  expect(client.startLiveConnection.mock.calls[0]![2]).toBe(mediaOffer);
  peer.event('session.started');
  expect(live.getSnapshot().status).toBe('active');
  await live.stop();
});

it.each([
  ['missing application section',mediaOffer],
  ['rejected application section',applicationOffer.replace('application 9','application 0')],
  ['trailing video section',applicationOffer+'m=video 9 UDP/TLS/RTP/SAVPF 96\r\n'],
  ['existing mapping',applicationOffer+channelMapping],
  ['unterminated SDP',applicationOffer.slice(0,-2)],
  ['mixed line endings',applicationOffer.replace('\r\n','\n')],
  ['oversized submission',applicationOffer+'a='+'x'.repeat(65536-applicationOffer.length-channelMapping.length-3)+'\r\n'],
])('aborts negotiated startup before reserving a paid connection for %s',async(_name,sdp)=>{
  const client=transport(),live=new CaltraLive(client,sessionId,()=>{});
  client.getLiveConnection.mockResolvedValueOnce(webRtcSettings);
  await live.refresh();
  const start=live.start();
  Peer.current.localDescription.sdp=sdp;
  await start;
  expect(client.startLiveConnection).not.toHaveBeenCalled();
  expect(client.stopLiveConnection).not.toHaveBeenCalled();
  expect(live.owner).toBeUndefined();
  expect(Peer.current.close).toHaveBeenCalledOnce();
  expect(track.stop).toHaveBeenCalledOnce();
  expect(live.getSnapshot()).toMatchObject({status:'idle',error:expect.any(String)});
});

it('never retries a negotiated start after submitting the offer',async()=>{
  const client=transport(),live=new CaltraLive(client,sessionId,()=>{});
  client.getLiveConnection.mockResolvedValueOnce(webRtcSettings);
  client.startLiveConnection.mockRejectedValueOnce(new Error('Lost start response'));
  await live.refresh();
  const start=live.start();
  Peer.current.localDescription.sdp=applicationOffer;
  await start;
  expect(client.startLiveConnection).toHaveBeenCalledOnce();
  expect(client.stopLiveConnection).toHaveBeenCalledExactlyOnceWith(sessionId,client.startLiveConnection.mock.calls[0]![1]);
  expect(live.getSnapshot().status).toBe('idle');
});

it('creates one owner, waits for provider readiness, mutes, and releases every media resource',async()=>{
 const client=transport(),changed=vi.fn(),live=new CaltraLive(client,sessionId,changed);
 const first=live.start();expect(live.start()).toBe(first);await first;
 expect(client.startLiveConnection).toHaveBeenCalledTimes(1);expect(live.getSnapshot().status).toBe('connecting');
 expect(live.owner?.controlToken).toMatch(/^[a-f0-9]{64}$/);Peer.current.event('session.started');expect(live.getSnapshot().status).toBe('active');
 live.setMuted(true);expect(track.enabled).toBe(false);expect(Peer.current.channel.send).toHaveBeenCalled();
 await live.stop();expect(track.stop).toHaveBeenCalledOnce();expect(Peer.current.close).toHaveBeenCalledOnce();expect(live.owner).toBeUndefined();expect(client.stopLiveConnection).toHaveBeenCalledOnce();
});
it('applies startup mute locally and waits for session readiness before signaling the provider',async()=>{
 const client=transport(),live=new CaltraLive(client,sessionId,()=>{});
 const grant=Promise.withResolvers<typeof stream>();
 vi.stubGlobal('navigator',{mediaDevices:{getUserMedia:()=>grant.promise}});
 const starting=live.start();
 live.setMuted(true);
 grant.resolve(stream);
 await starting;
 const peer=Peer.current;
 expect(track.enabled).toBe(false);
 live.setMuted(false);
 live.setMuted(true);
 expect(track.enabled).toBe(false);
 expect(peer.channel.send).not.toHaveBeenCalled();
 peer.event('session.started');
 expect(peer.channel.send).toHaveBeenCalledOnce();
 expect(JSON.parse(peer.channel.send.mock.calls[0]![0]).type).toBe('session.input_audio.mute');
 expect(track.enabled).toBe(false);
 await live.stop();
});

it('cancels while microphone permission is pending without reserving a connection',async()=>{
 let release!:(value:typeof stream)=>void;vi.stubGlobal('navigator',{mediaDevices:{getUserMedia:()=>new Promise(resolve=>{release=resolve;})}});
 const client=transport(),live=new CaltraLive(client,sessionId,()=>{});const start=live.start();await live.stop();release(stream);await start;
 expect(track.stop).toHaveBeenCalledOnce();expect(client.startLiveConnection).not.toHaveBeenCalled();expect(live.getSnapshot().status).toBe('idle');
});
it.each(['microphone','ICE'])('prepares WebRTC in parallel and waits for %s and attachment before POST',async last=>{
 let grant!:(value:typeof stream)=>void;
 let attach!:()=>void;
 vi.stubGlobal('navigator',{mediaDevices:{getUserMedia:()=>new Promise(resolve=>{grant=resolve;})}});
 const client=transport(),live=new CaltraLive(client,sessionId,()=>{});
 const start=live.start();
 const peer=Peer.current;
 peer.iceGatheringState='gathering';
 const listen=vi.spyOn(peer,'addEventListener');
 peer.audioSender.replaceTrack.mockImplementation(audioTrack=>{
   expect(audioTrack).toBe(track);
   expect(track.enabled).toBe(false);
   return new Promise<void>(resolve=>{attach=resolve;});
 });
 await vi.waitFor(()=>expect(listen).toHaveBeenCalledWith('icegatheringstatechange',expect.any(Function)));
 expect(peer.addTransceiver).toHaveBeenCalledWith('audio',{direction:'sendrecv',streams:[expect.any(MediaStream)]});
 expect(peer.setLocalDescription).toHaveBeenCalledOnce();
 expect(peer.addTrack).not.toHaveBeenCalled();
 const finishIce=()=>{
   peer.iceGatheringState='complete';
   peer.dispatchEvent(new Event('icegatheringstatechange'));
 };
 if(last==='ICE')grant(stream);else finishIce();
 await Promise.resolve();
 expect(peer.audioSender.replaceTrack).not.toHaveBeenCalled();
 expect(client.startLiveConnection).not.toHaveBeenCalled();
 if(last==='ICE')finishIce();else grant(stream);
 await vi.waitFor(()=>expect(attach).toBeDefined());
 live.setMuted(false);
 expect(track.enabled).toBe(false);
 expect(client.startLiveConnection).not.toHaveBeenCalled();
 attach();
 await start;
 expect(client.startLiveConnection).toHaveBeenCalledOnce();
 expect(track.enabled).toBe(true);
 await live.stop();
});

it('falls back to the microphone stream association when the browser lacks transceiver track replacement',async()=>{
 let grant!:(value:typeof stream)=>void;
 vi.stubGlobal('RTCRtpSender',undefined);
 vi.stubGlobal('navigator',{mediaDevices:{getUserMedia:()=>new Promise(resolve=>{grant=resolve;})}});
 const client=transport(),live=new CaltraLive(client,sessionId,()=>{});
 const start=live.start();
 const peer=Peer.current;
 expect(peer.setLocalDescription).not.toHaveBeenCalled();
 grant(stream);
 await start;
 expect(peer.addTrack).toHaveBeenCalledWith(track,stream);
 expect(peer.addTransceiver).not.toHaveBeenCalled();
 expect(client.startLiveConnection).toHaveBeenCalledOnce();
 await live.stop();
});

it('cancels pending ICE and closes the peer when the microphone is denied',async()=>{
 let deny!:(error:Error)=>void;
 vi.stubGlobal('navigator',{mediaDevices:{getUserMedia:()=>new Promise((_resolve,reject)=>{deny=reject;})}});
 const upload=vi.fn<CaltraClient['reportLiveStartup']>(async()=>{});
 const client={...transport(),reportLiveStartup:upload},live=new CaltraLive(client,sessionId,()=>{});
 const start=live.start();
 const peer=Peer.current;
 peer.iceGatheringState='gathering';
 const listen=vi.spyOn(peer,'addEventListener');
 const remove=vi.spyOn(peer,'removeEventListener');
 const removeChannel=vi.spyOn(peer.channel,'removeEventListener');
 await vi.waitFor(()=>expect(listen).toHaveBeenCalledWith('icegatheringstatechange',expect.any(Function)));
 deny(new DOMException('Denied','NotAllowedError'));
 await start;
 expect(remove).toHaveBeenCalledWith('icegatheringstatechange',expect.any(Function));
 expect(remove).toHaveBeenCalledWith('iceconnectionstatechange',expect.any(Function));
 expect(removeChannel).toHaveBeenCalledWith('open',expect.any(Function));
 expect(peer.close).toHaveBeenCalledOnce();
 expect(client.startLiveConnection).not.toHaveBeenCalled();
 expect(upload).not.toHaveBeenCalled();
 expect(live.getSnapshot().error).toBe('Allow microphone access to start Live.');
});

it('stops a late microphone stream after synchronous peer construction failure',async()=>{
 let grant!:(value:typeof stream)=>void;
 vi.stubGlobal('navigator',{mediaDevices:{getUserMedia:()=>new Promise(resolve=>{grant=resolve;})}});
 vi.stubGlobal('RTCPeerConnection',class { constructor(){throw new Error('Peer unavailable');} });
 const client=transport(),live=new CaltraLive(client,sessionId,()=>{});
 await live.start();
 expect(live.getSnapshot().error).toBe('Peer unavailable');
 grant(stream);
 await vi.waitFor(()=>expect(track.stop).toHaveBeenCalledOnce());
 expect(client.startLiveConnection).not.toHaveBeenCalled();
});

it('does not POST when stopped during microphone track replacement',async()=>{
 let attach!:()=>void;
 const client=transport(),live=new CaltraLive(client,sessionId,()=>{});
 const start=live.start();
 const peer=Peer.current;
 peer.audioSender.replaceTrack.mockImplementation(()=>new Promise<void>(resolve=>{attach=resolve;}));
 await vi.waitFor(()=>expect(attach).toBeDefined());
 await live.stop();
 attach();
 await start;
 expect(track.stop).toHaveBeenCalledOnce();
 expect(peer.close).toHaveBeenCalledOnce();
 expect(client.startLiveConnection).not.toHaveBeenCalled();
});
it('cleans up a rejected start and reports ownership in another tab',async()=>{
 const client=transport();client.startLiveConnection.mockRejectedValue(new Error('Live already active'));
 client.getLiveConnection.mockResolvedValue({enabled:true,connection:connection({connectionId:crypto.randomUUID(),controlToken:'other'})} as never);
 const live=new CaltraLive(client,sessionId,()=>{});await live.start();expect(live.getSnapshot()).toMatchObject({status:'idle',elsewhere:true,error:'Live already active'});expect(track.stop).toHaveBeenCalledOnce();
});
it('polls independently of session events when the provider closes before Caltra releases the session',async()=>{
 vi.useFakeTimers();
 const client=transport(),live=new CaltraLive(client,sessionId,()=>{});
 await live.start();
 const owner=live.owner!,peer=Peer.current;
 peer.event('session.started');
 const ending={...connection(owner),status:'ending' as const,end_code:'user_stopped'};
 client.stopLiveConnection.mockResolvedValue({connection:ending});
 client.getLiveConnection.mockResolvedValue({enabled:true,connection:ending});
 const stop=live.stop();
 expect(track.stop).toHaveBeenCalledOnce();
 await vi.advanceTimersByTimeAsync(780);
 peer.event('session.closed',{event_id:'closed',session:{id:'provider-session'}});
 await vi.advanceTimersByTimeAsync(0);
 expect(peer.close).toHaveBeenCalledOnce();
 expect(live.getSnapshot()).toMatchObject({status:'ending',elsewhere:false,awaitingClose:true,closeTimedOut:false});
 await vi.advanceTimersByTimeAsync(14_220);
 await stop;
 expect(live.getSnapshot()).toMatchObject({status:'idle',elsewhere:false,awaitingClose:true,closeTimedOut:true,error:null});
 await vi.advanceTimersByTimeAsync(12_000);
 client.getLiveConnection.mockResolvedValue({enabled:true,connection:ended(owner)});
 await vi.advanceTimersByTimeAsync(4_000);
 expect(live.getSnapshot()).toMatchObject({elsewhere:false,awaitingClose:false,closeTimedOut:false});
 expect(client.startLiveConnection).toHaveBeenCalledOnce();
 expect(client.stopLiveConnection).toHaveBeenCalledOnce();
 expect(vi.getTimerCount()).toBe(0);
});

it.each(['same','newer'])('settles the observed %s reservation when the terminal stop receipt follows the final read',async reservation=>{
 vi.useFakeTimers();
 const client=transport(),live=new CaltraLive(client,sessionId,()=>{});
 await live.start();
 const owner=live.owner!,peer=Peer.current;
 const observed=reservation==='same'?owner:{connectionId:crypto.randomUUID(),controlToken:'other'};
 peer.event('session.started');
 const response=Promise.withResolvers<CaltraLiveResponse>();
 client.stopLiveConnection.mockReturnValueOnce(response.promise);
 client.getLiveConnection.mockResolvedValue({enabled:true,connection:{...connection(observed),status:'ending',end_code:'user_stopped'}});
 const stop=live.stop();
 await vi.advanceTimersByTimeAsync(782);
 peer.event('session.closed',{event_id:'closed',session:{id:'provider-session'}});
 await vi.advanceTimersByTimeAsync(8);
 expect(client.getLiveConnection).toHaveBeenCalledOnce();
 expect(live.getSnapshot()).toMatchObject({awaitingClose:true,closeTimedOut:false});
 await vi.advanceTimersByTimeAsync(410);
 response.resolve({connection:ended(owner)});
 await stop;
 expect(live.getSnapshot()).toMatchObject({
  status:'idle',awaitingClose:reservation==='newer',closeTimedOut:false,elsewhere:false,error:null,
 });
 expect(client.getLiveConnection).toHaveBeenCalledOnce();
 if(reservation==='same'){
  expect(vi.getTimerCount()).toBe(0);
  await live.start();
  expect(client.startLiveConnection).toHaveBeenCalledTimes(2);
 }
 client.getLiveConnection.mockResolvedValue({enabled:true,connection:null});
 await live.stop();
});

it('rechecks a hydrated ending call before starting on a fresh explicit intent',async()=>{
 vi.useFakeTimers();
 const client=transport(),live=new CaltraLive(client,sessionId,()=>{});
 const previous={connectionId:crypto.randomUUID(),controlToken:'other'};
 const ending={...connection(previous),status:'ending' as const,end_code:'user_stopped'};
 client.getLiveConnection.mockResolvedValue({enabled:true,connection:ending});
 await live.hydrate(Promise.resolve({enabled:true,connection:ending}),new AbortController().signal);
 expect(live.getSnapshot()).toMatchObject({status:'idle',awaitingClose:true,closeTimedOut:false});
 await vi.advanceTimersByTimeAsync(15_000);
 expect(live.getSnapshot()).toMatchObject({status:'idle',awaitingClose:true,closeTimedOut:true,elsewhere:false});
 const reads=client.getLiveConnection.mock.calls.length;
 await live.start();
 expect(client.getLiveConnection).toHaveBeenCalledTimes(reads+1);
 expect(client.startLiveConnection).not.toHaveBeenCalled();

 const controller=new AbortController();
 const cancelled=Promise.withResolvers<CaltraLiveResponse>();
 client.getLiveConnection.mockReturnValueOnce(cancelled.promise);
 const retry=live.start({},controller.signal);
 await vi.advanceTimersByTimeAsync(0);
 controller.abort();
 await retry;
 cancelled.resolve({enabled:true,connection:ended(previous)});
 await vi.advanceTimersByTimeAsync(0);
 expect(client.startLiveConnection).not.toHaveBeenCalled();
 expect(live.getSnapshot().awaitingClose).toBe(true);

 client.getLiveConnection.mockResolvedValue({enabled:true,connection:ended(previous)});
 await live.start();
 expect(client.startLiveConnection).toHaveBeenCalledOnce();
 expect(live.getSnapshot()).toMatchObject({awaitingClose:false,closeTimedOut:false});
 await live.stop();
});

it('does not start a new call when the timed-out reservation belongs to someone else',async()=>{
 vi.useFakeTimers();
 const client=transport(),live=new CaltraLive(client,sessionId,()=>{});
 const previous={connectionId:crypto.randomUUID(),controlToken:'old'};
 const next={connectionId:crypto.randomUUID(),controlToken:'next'};
 client.getLiveConnection.mockResolvedValue({enabled:true,connection:{...connection(previous),status:'ending'}});
 await live.refresh();
 await vi.advanceTimersByTimeAsync(15_000);
 client.getLiveConnection.mockResolvedValue({enabled:true,connection:connection(next)});
 await live.start();
 expect(client.startLiveConnection).not.toHaveBeenCalled();
 expect(client.stopLiveConnection).not.toHaveBeenCalled();
 expect(live.getSnapshot()).toMatchObject({awaitingClose:false,closeTimedOut:false,elsewhere:true});
});

it.each(['ending','vacant'])('ignores a stale %s read overtaken by a background observation of a new owner',async status=>{
 vi.useFakeTimers();
 const client=transport(),live=new CaltraLive(client,sessionId,()=>{});
 const previous={connectionId:crypto.randomUUID(),controlToken:'old'};
 const next={connectionId:crypto.randomUUID(),controlToken:'new'};
 const ending={enabled:true,connection:{...connection(previous),status:'ending' as const}};
 client.getLiveConnection.mockResolvedValue(ending);
 await live.refresh();
 const stale=Promise.withResolvers<CaltraLiveResponse>();
 client.getLiveConnection.mockReturnValueOnce(stale.promise).mockResolvedValue({enabled:true,connection:connection(next)});
 const refresh=live.refresh();
 await vi.advanceTimersByTimeAsync(1_250);
 expect(live.getSnapshot()).toMatchObject({awaitingClose:false,closeTimedOut:false,elsewhere:true});
 stale.resolve(status==='ending'?ending:{enabled:true,connection:null});
 await refresh;
 expect(live.getSnapshot()).toMatchObject({awaitingClose:false,closeTimedOut:false,elsewhere:true});
});

it('withdraws the retry while microphone permission is pending after vacancy was confirmed',async()=>{
 vi.useFakeTimers();
 const network=browserNetwork(),client=transport(),live=new CaltraLive(client,sessionId,()=>{});
 const previous={connectionId:crypto.randomUUID(),controlToken:'old'};
 client.getLiveConnection.mockResolvedValue({enabled:true,connection:{...connection(previous),status:'ending'}});
 await live.refresh();
 await vi.advanceTimersByTimeAsync(15_000);
 const microphone=Promise.withResolvers<typeof stream>();
 network.getUserMedia.mockReturnValueOnce(microphone.promise);
 client.getLiveConnection.mockResolvedValue({enabled:true,connection:null});
 const controller=new AbortController();
 const retry=live.start({},controller.signal);
 await vi.advanceTimersByTimeAsync(2_500);
 expect(network.getUserMedia).toHaveBeenCalledOnce();
 expect(live.getSnapshot().status).toBe('connecting');
 controller.abort();
 microphone.resolve(stream);
 await vi.advanceTimersByTimeAsync(0);
 await retry;
 expect(track.stop).toHaveBeenCalledOnce();
 expect(live.getSnapshot().status).toBe('idle');
 expect(client.startLiveConnection).not.toHaveBeenCalled();
 expect(client.stopLiveConnection).not.toHaveBeenCalled();
});

it('cancels close observation and outstanding retry intent when stopping an idle session',async()=>{
 vi.useFakeTimers();
 const client=transport(),live=new CaltraLive(client,sessionId,()=>{});
 const previous={connectionId:crypto.randomUUID(),controlToken:'old'};
 client.getLiveConnection.mockResolvedValue({enabled:true,connection:{...connection(previous),status:'ending'}});
 await live.refresh();
 await vi.advanceTimersByTimeAsync(15_000);
 const delayed=Promise.withResolvers<CaltraLiveResponse>();
 client.getLiveConnection.mockReturnValueOnce(delayed.promise);
 const retry=live.start();
 await vi.advanceTimersByTimeAsync(0);
 await live.stop();
 await retry;
 const reads=client.getLiveConnection.mock.calls.length;
 delayed.resolve({enabled:true,connection:null});
 await vi.advanceTimersByTimeAsync(60_000);
 expect(client.getLiveConnection).toHaveBeenCalledTimes(reads);
 expect(client.startLiveConnection).not.toHaveBeenCalled();
 expect(vi.getTimerCount()).toBe(0);
});
it.each(['open','connecting'])('distinguishes a provider readiness timeout from a data channel stuck %s',async channelState=>{
 vi.useFakeTimers();const client=transport(),live=new CaltraLive(client,sessionId,()=>{});
 await live.start();const peer=Peer.current;
 peer.connectionState='connected';peer.iceConnectionState='completed';peer.channel.readyState=channelState;
 await vi.advanceTimersByTimeAsync(20_000);
 expect(client.stopLiveConnection).toHaveBeenCalledOnce();
 expect(live.getSnapshot()).toMatchObject({status:'idle',error:channelState==='open'?expect.stringContaining('timed out'):null});
});

it('reports WebRTC startup after observing audio RTP and playback, once per attempt',async()=>{
  vi.useFakeTimers();
  const upload=vi.fn<CaltraClient['reportLiveStartup']>(async()=>{});
  const client={...transport(),reportLiveStartup:upload};
  const grantId=crypto.randomUUID();
  client.startLiveConnection.mockImplementation(async(_session,owner,_sdp,_signal,fetchStarted)=>{
    fetchStarted?.();
    return {connection:connection(owner),sdp_answer:'answer',
      diagnostics:{startup:true,enhanced_until:new Date(Date.now()+60_000).toISOString(),grant_id:grantId}};
  });
  const live=new CaltraLive(client,sessionId,()=>{});
  await live.start();
  const owner=live.owner!;
  const videoRtp={type:'outbound-rtp',kind:'video',packetsSent:10};
  Peer.current.getStats
    .mockResolvedValueOnce(new Map([['video',videoRtp]]))
    .mockResolvedValueOnce(new Map([['audio',{...videoRtp,kind:'audio'}]]));
  Peer.current.event('session.started');
  await live.play();
  expect(upload).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(150);
  expect(upload).toHaveBeenCalledExactlyOnceWith(sessionId,owner,{
    signal:'startup',connectionId:owner.connectionId,transport:'webrtc',grantId,outcome:'ready',
    timings:{
      microphoneMs:expect.any(Number),offerMs:expect.any(Number),iceMs:expect.any(Number),
      requestMs:expect.any(Number),fetchMs:expect.any(Number),responseMs:expect.any(Number),
      remoteDescriptionMs:expect.any(Number),readyMs:expect.any(Number),playbackMs:expect.any(Number),
      firstOutboundMs:expect.any(Number),elapsedMs:expect.any(Number),
    },
  });
  Peer.current.event('session.started');
  await live.stop();
  await vi.advanceTimersByTimeAsync(2000);
  expect(upload).toHaveBeenCalledOnce();
});

it.each([true,false])('keeps transport milestones local and uploads them only with support (%s)',async webRtcStartup=>{
  vi.stubGlobal('RTCPeerConnection',class extends Peer {
    constructor(){super();this.channel.readyState='connecting';}
  });
  const upload=vi.fn<CaltraClient['reportLiveStartup']>(async()=>{});
  const client={...transport(),reportLiveStartup:upload};
  const sctp=new Sctp();
  client.startLiveConnection.mockImplementation(async(_session,owner)=>{
    const peer=Peer.current;
    peer.setRemoteDescription.mockImplementation(async()=>{
      peer.sctp=sctp;
      peer.iceConnectionState='checking';
      sctp.transport.state='connecting';
      await Promise.resolve();
      // These states are visible without receiving a change event on every browser.
      peer.iceConnectionState=webRtcStartup?'completed':'connected';
      sctp.transport.state='connected';
    });
    return {connection:connection(owner),sdp_answer:'answer',diagnostics:{
      startup:true,webrtc_startup:webRtcStartup,enhanced_until:new Date(Date.now()+60_000).toISOString(),
      grant_id:crypto.randomUUID(),
    }};
  });
  const live=new CaltraLive(client,sessionId,()=>{});
  await live.start();
  const peer=Peer.current;
  const removePeer=vi.spyOn(peer,'removeEventListener');
  const removeChannel=vi.spyOn(peer.channel,'removeEventListener');
  const removeSctp=vi.spyOn(sctp,'removeEventListener');
  const removeDtls=vi.spyOn(sctp.transport,'removeEventListener');
  sctp.state='connected';
  sctp.dispatchEvent(new Event('statechange'));
  peer.connectionState='connected';
  peer.dispatchEvent(new Event('connectionstatechange'));
  peer.channel.readyState='open';
  peer.channel.dispatchEvent(new Event('open'));
  peer.event('session.updated');
  expect(live.getSnapshot().status).toBe('connecting');
  peer.event('session.started');
  await live.stop();

  expect(upload).toHaveBeenCalledOnce();
  const report=upload.mock.calls[0]![2];
  expect(report).toMatchObject({outcome:'ready',timings:{requestMs:expect.any(Number),readyMs:expect.any(Number)}});
  for(const key of ['iceCheckingMs','iceConnectedMs','dtlsConnectingMs','dtlsConnectedMs','peerConnectedMs',
    'sctpConnectedMs','dataChannelOpenMs','firstMessageMs'] as const){
    if(webRtcStartup)expect(report.timings[key]).toEqual(expect.any(Number));
    else expect(report.timings).not.toHaveProperty(key);
    const name=`caltra.live.startup.webrtc.ready.${key}`;
    expect(performance.getEntriesByName(name,'measure')).toHaveLength(1);
    performance.clearMeasures(name);
  }
  expect(removePeer).toHaveBeenCalledWith('signalingstatechange',expect.any(Function));
  expect(removePeer).toHaveBeenCalledWith('iceconnectionstatechange',expect.any(Function));
  expect(removePeer).toHaveBeenCalledWith('connectionstatechange',expect.any(Function));
  expect(removeChannel).toHaveBeenCalledWith('open',expect.any(Function));
  expect(removeChannel).toHaveBeenCalledWith('message',expect.any(Function));
  expect(removeSctp).toHaveBeenCalledWith('statechange',expect.any(Function));
  expect(removeDtls).toHaveBeenCalledWith('statechange',expect.any(Function));
});

it.each(['legacy','expired','invalid','wrong-owner'])('keeps startup local when the grant is %s',async scenario=>{
  vi.useFakeTimers();
  const upload=vi.fn<CaltraClient['reportLiveStartup']>(async()=>{});
  const client={...transport(),reportLiveStartup:upload};
  client.startLiveConnection.mockImplementation(async(_session,owner)=>({
    connection:{...connection(owner),id:scenario==='wrong-owner'?crypto.randomUUID():owner.connectionId},
    sdp_answer:'answer',diagnostics:{
      startup:scenario==='legacy'?undefined:true,
      enhanced_until:new Date(Date.now()+(scenario==='expired'?-1:60_000)).toISOString(),
      grant_id:scenario==='invalid'?'invalid-grant':crypto.randomUUID(),
    },
  }));
  const live=new CaltraLive(client,sessionId,()=>{});
  await live.start();
  Peer.current.event('session.started');
  await vi.advanceTimersByTimeAsync(1500);
  expect(upload).not.toHaveBeenCalled();
  expect(Peer.current.getStats).not.toHaveBeenCalled();
  await live.stop();
});

it('keeps a bounded local startup measure for microphone failure before the POST',async()=>{
  const name='caltra.live.startup.webrtc.failed.elapsedMs';
  performance.clearMeasures(name);
  vi.stubGlobal('navigator',{mediaDevices:{getUserMedia:async()=>{throw new DOMException('Denied','NotAllowedError');}}});
  const upload=vi.fn<CaltraClient['reportLiveStartup']>(async()=>{});
  const client={...transport(),reportLiveStartup:upload},live=new CaltraLive(client,sessionId,()=>{});
  await live.start();
  await live.start();
  expect(client.startLiveConnection).not.toHaveBeenCalled();
  expect(upload).not.toHaveBeenCalled();
  expect(performance.getEntriesByName(name,'measure')).toHaveLength(1);
  performance.clearMeasures(name);
});

it('reports cancellation for the original owner while remote SDP is pending',async()=>{
  let release!:()=>void;
  const upload=vi.fn<CaltraClient['reportLiveStartup']>(async()=>{});
  const client={...transport(),reportLiveStartup:upload};
  const grantId=crypto.randomUUID();
  client.startLiveConnection.mockImplementationOnce(async(_session,owner)=>{
    Peer.current.setRemoteDescription.mockImplementation(()=>new Promise<void>(resolve=>{release=resolve;}));
    return {connection:connection(owner),sdp_answer:'answer',
      diagnostics:{startup:true,enhanced_until:new Date(Date.now()+60_000).toISOString(),grant_id:grantId}};
  });
  const live=new CaltraLive(client,sessionId,()=>{});
  const first=live.start();
  await vi.waitFor(()=>expect(release).toBeDefined());
  const owner=live.owner!;
  await live.stop();
  await live.start();
  expect(live.owner).not.toEqual(owner);
  release();
  await first;
  expect(upload).toHaveBeenCalledExactlyOnceWith(sessionId,owner,expect.objectContaining({
    outcome:'cancelled',connectionId:owner.connectionId,grantId,timings:expect.anything(),
  }));
  expect(upload.mock.calls[0]![2].timings).not.toHaveProperty('remoteDescriptionMs');
  await live.stop();
});

it('drops a startup report if the grant expires during post-ready observation',async()=>{
  vi.useFakeTimers();
  const upload=vi.fn<CaltraClient['reportLiveStartup']>(async()=>{});
  const client={...transport(),reportLiveStartup:upload};
  client.startLiveConnection.mockImplementation(async(_session,owner)=>({
    connection:connection(owner),sdp_answer:'answer',
    diagnostics:{startup:true,enhanced_until:new Date(Date.now()+500).toISOString(),grant_id:crypto.randomUUID()},
  }));
  const live=new CaltraLive(client,sessionId,()=>{});
  await live.start();
  Peer.current.event('session.started');
  await vi.advanceTimersByTimeAsync(1500);
  expect(upload).not.toHaveBeenCalled();
  await live.stop();
});

it('allows a new start after cancelling an unresolved microphone request',async()=>{
 const releases:Array<(value:typeof stream)=>void>=[];vi.stubGlobal('navigator',{mediaDevices:{getUserMedia:()=>new Promise(resolve=>releases.push(resolve as never))}});
 const client=transport(),live=new CaltraLive(client,sessionId,()=>{});const first=live.start();await live.stop();const second=live.start();expect(releases).toHaveLength(2);
 releases[0]!(stream);await first;expect(live.getSnapshot().status).toBe('connecting');expect(client.startLiveConnection).not.toHaveBeenCalled();
 releases[1]!(stream);await second;expect(client.startLiveConnection).toHaveBeenCalledOnce();await live.stop();
});

it('does not re-enable audio when stopped while applying the remote answer',async()=>{
 let release!:()=>void;
 const client=transport(),live=new CaltraLive(client,sessionId,()=>{});
 client.startLiveConnection.mockImplementation(async(_session,owner)=>{
  Peer.current.setRemoteDescription.mockImplementation(()=>new Promise<void>(resolve=>{release=resolve;}));
  return {connection:connection(owner),sdp_answer:'answer'};
 });
 const start=live.start();await vi.waitFor(()=>expect(release).toBeDefined());
 await live.stop();release();await start;
 expect(track.enabled).toBe(false);expect(track.stop).toHaveBeenCalledOnce();expect(live.getSnapshot().status).toBe('idle');
});

it('keeps signaling available to stop a reserved call when applying the remote answer fails',async()=>{
 const client=transport(),live=new CaltraLive(client,sessionId,()=>{});
 client.startLiveConnection.mockImplementationOnce(async(_session,owner)=>{
  Peer.current.setRemoteDescription.mockRejectedValueOnce(new Error('SDP answer rejected'));
  return {connection:connection(owner),sdp_answer:'answer'};
 });
 const response=Promise.withResolvers<CaltraLiveResponse>();
 client.stopLiveConnection.mockReturnValueOnce(response.promise);
 const starting=live.start();
 const peer=Peer.current;
 await vi.waitFor(()=>expect(client.stopLiveConnection).toHaveBeenCalledOnce());
 expect(track.stop).toHaveBeenCalledOnce();
 expect(peer.close).not.toHaveBeenCalled();
 expect(peer.channel.close).not.toHaveBeenCalled();
 response.reject(new Error('Stop unavailable'));
 await starting;
 expect(peer.close).toHaveBeenCalledOnce();
 expect(peer.channel.close).toHaveBeenCalledOnce();
 expect(live.getSnapshot()).toMatchObject({status:'idle',error:'SDP answer rejected'});
});

it('stops local media immediately and keeps WebRTC open until the authenticated stop is terminal',async()=>{
 const audio=new AudioStub();vi.stubGlobal('Audio',function(){return audio;});
 const client=transport(),live=new CaltraLive(client,sessionId,()=>{});await live.start();
 const peer=Peer.current,owner=live.owner!;
 peer.event('session.started');
 const response=Promise.withResolvers<CaltraLiveResponse>();
 client.stopLiveConnection.mockReturnValue(response.promise);
 const stop=live.stop();
 expect(live.stop()).toBe(stop);
 expect(track.stop).toHaveBeenCalledOnce();
 expect(track.enabled).toBe(false);
 expect(audio.pause).toHaveBeenCalledOnce();
 expect(audio.srcObject).toBeNull();
 await vi.waitFor(()=>expect(client.stopLiveConnection).toHaveBeenCalledExactlyOnceWith(sessionId,owner));
 expect(live.getSnapshot().status).toBe('ending');
 expect(peer.close).not.toHaveBeenCalled();
 expect(peer.channel.close).not.toHaveBeenCalled();
 response.resolve({connection:ended(owner)});
 await stop;
 expect(peer.close).toHaveBeenCalledOnce();
 expect(peer.channel.close).toHaveBeenCalledOnce();
 expect(live.owner).toBeUndefined();
 expect(live.getSnapshot().status).toBe('idle');
});

it('accepts only a valid current provider close during stop and ignores callbacks after a new call starts',async()=>{
 const client=transport(),live=new CaltraLive(client,sessionId,()=>{}),report=vi.fn();live.onDisconnect(report);
 await live.start();
 const peer=Peer.current;
 peer.event('session.started');
 const response=Promise.withResolvers<CaltraLiveResponse>();
 client.stopLiveConnection.mockReturnValueOnce(response.promise);
 const stop=live.stop();
 await vi.waitFor(()=>expect(client.stopLiveConnection).toHaveBeenCalledOnce());
 const callback=peer.channel.onmessage!;
 peer.event('session.started');
 peer.event('session.closed');
 peer.event('error');
 peer.channel.onclose?.();
 await Promise.resolve();
 expect(live.getSnapshot().status).toBe('ending');
 expect(peer.close).not.toHaveBeenCalled();
 const close={data:JSON.stringify({type:'session.closed',event_id:'event-1',session:{id:'session-1'}})};
 callback(close);
 await stop;
 expect(peer.close).toHaveBeenCalledOnce();
 expect(report).not.toHaveBeenCalled();
 await live.start();Peer.current.event('session.started');
 callback(close);
 response.reject(new Error('late stop error'));
 await Promise.resolve();
 expect(live.getSnapshot()).toMatchObject({status:'active',error:null});
 expect(Peer.current.close).not.toHaveBeenCalled();
 await live.stop();
});

it.each(['ending','wrong connection','missing connection','no response'])('bounds the WebRTC close wait for %s',async state=>{
 vi.useFakeTimers();
 const client=transport(),live=new CaltraLive(client,sessionId,()=>{});
 await live.start();
 const peer=Peer.current,owner=live.owner!;
 peer.event('session.started');
 const response=Promise.withResolvers<CaltraLiveResponse>();
 client.stopLiveConnection.mockReturnValueOnce(response.promise);
 client.getLiveConnection.mockImplementation(()=>new Promise(()=>{}));
 const stop=live.stop();
 if(state==='ending'){
  const ending={...connection(owner),status:'ending' as const,end_code:'user_stopped'};
  response.resolve({connection:ending});
 }
 if(state==='wrong connection')response.resolve({connection:{...ended(owner),id:crypto.randomUUID()}});
 if(state==='missing connection')response.resolve({connection:null});
 await vi.advanceTimersByTimeAsync(14999);
 expect(peer.close).not.toHaveBeenCalled();
 expect(live.getSnapshot().status).toBe('ending');
 await vi.advanceTimersByTimeAsync(1);
 await stop;
 expect(peer.close).toHaveBeenCalledOnce();
 expect(peer.channel.close).toHaveBeenCalledOnce();
 expect(live.owner).toBeUndefined();
 expect(live.getSnapshot()).toMatchObject({status:'idle',awaitingClose:true,closeTimedOut:true,elsewhere:false,error:null});
 await live.stop();
});

it('releases the peer and channel when the authenticated stop request fails and preserves the denial',async()=>{
 const client=transport(),live=new CaltraLive(client,sessionId,()=>{});
 await live.start();
 const peer=Peer.current;
 peer.event('session.started');
 const response=Promise.withResolvers<CaltraLiveResponse>();
 client.stopLiveConnection.mockReturnValueOnce(response.promise);
 const stop=live.stop();
 await vi.waitFor(()=>expect(client.stopLiveConnection).toHaveBeenCalledOnce());
 expect(peer.close).not.toHaveBeenCalled();
 response.reject(new CaltraApiError({
  status:403,code:'forbidden',request_id:'',detail:'Stop access was denied.',retryable:false,title:'Forbidden',type:'about:blank',
 }));
 await stop;
 expect(peer.close).toHaveBeenCalledOnce();
 expect(peer.channel.close).toHaveBeenCalledOnce();
 expect(live.getSnapshot()).toMatchObject({status:'idle',error:'Stop access was denied.',closeTimedOut:false});
});

it('releases the call after a terminal stop even if the final status refresh hangs',async()=>{
 vi.useFakeTimers();
 const client=transport(),live=new CaltraLive(client,sessionId,()=>{});
 await live.start();
 client.getLiveConnection.mockImplementation(()=>new Promise(()=>{}));
 const stop=live.stop();
 await vi.advanceTimersByTimeAsync(2_000);
 await stop;
 expect(live.getSnapshot()).toMatchObject({status:'idle',closeTimedOut:false,error:null});
 expect(live.getSnapshot().awaitingClose).toBeFalsy();
 expect(vi.getTimerCount()).toBe(0);
});

it('uses one deadline for the stop handshake and a hanging final status read',async()=>{
 vi.useFakeTimers();
 const client=transport(),live=new CaltraLive(client,sessionId,()=>{});
 await live.start();
 const owner=live.owner!;
 const response=Promise.withResolvers<CaltraLiveResponse>();
 client.stopLiveConnection.mockReturnValueOnce(response.promise);
 client.getLiveConnection.mockImplementation(()=>new Promise(()=>{}));
 const stop=live.stop();
 await vi.advanceTimersByTimeAsync(14_500);
 response.resolve({connection:ended(owner)});
 await vi.advanceTimersByTimeAsync(0);
 expect(live.getSnapshot().status).toBe('ending');
 await vi.advanceTimersByTimeAsync(500);
 await stop;
 expect(live.getSnapshot()).toMatchObject({status:'idle',closeTimedOut:false,error:null});
 expect(vi.getTimerCount()).toBe(0);
});

it('restores current media settings if an event overtakes the final stop read',async()=>{
 const client=transport(),live=new CaltraLive(client,sessionId,()=>{});
 await live.start();Peer.current.event('session.started');
 const finalRead=Promise.withResolvers<CaltraLiveResponse>();
 client.getLiveConnection.mockReturnValueOnce(finalRead.promise);
 const ending=live.stop();
 await vi.waitFor(()=>expect(client.getLiveConnection).toHaveBeenCalledOnce());
 client.getLiveConnection.mockResolvedValueOnce({enabled:true,transport:'webrtc',video:true,connection:null});
 await live.refresh();
 finalRead.resolve({enabled:false,connection:null});
 await ending;
 expect(live.getSnapshot()).toMatchObject({status:'idle',enabled:true,transport:'webrtc',video:'off'});
});

it('keeps new calls exclusive with stop until the final refresh completes',async()=>{
 const client=transport(),live=new CaltraLive(client,sessionId,()=>{});
 await live.start();Peer.current.event('session.started');
 const peer=Peer.current,owner=live.owner!;
 const response=Promise.withResolvers<CaltraLiveResponse>();
 client.stopLiveConnection.mockReturnValueOnce(response.promise);
 const stopping=live.stop();
 await live.start();
 expect(live.getSnapshot().status).toBe('ending');
 expect(client.startLiveConnection).toHaveBeenCalledOnce();
 const finalRefresh=Promise.withResolvers<CaltraLiveResponse>();
 client.getLiveConnection.mockResolvedValueOnce({enabled:true,connection:ended(owner)}).mockReturnValueOnce(finalRefresh.promise);
 await live.refresh();
 await vi.waitFor(()=>expect(peer.close).toHaveBeenCalledOnce());
 await live.start();
 expect(client.startLiveConnection).toHaveBeenCalledOnce();
 finalRefresh.resolve({enabled:true,connection:null});
 await stopping;
 response.resolve({connection:ended(owner)});
 await live.start();Peer.current.event('session.started');await live.stop();
 expect(track.stop).toHaveBeenCalledTimes(2);
 expect(client.stopLiveConnection).toHaveBeenCalledTimes(2);
});

it.each(['failed','closed','channel-close','channel-error'])('closes failed transport during startup: %s',async failure=>{
 const client=transport(),live=new CaltraLive(client,sessionId,()=>{});await live.start();
 if(failure==='channel-close')Peer.current.channel.onclose?.();
 else if(failure==='channel-error')Peer.current.channel.onerror?.();
 else {Peer.current.connectionState=failure;Peer.current.onconnectionstatechange?.();}
 await vi.waitFor(()=>expect(live.getSnapshot().status).toBe('idle'));
 expect(client.stopLiveConnection).toHaveBeenCalledOnce();expect(track.stop).toHaveBeenCalledOnce();
 expect(live.getSnapshot().error).toContain('lost');
});

it('allows brief disconnection but ends a persistent one',async()=>{
 vi.useFakeTimers();const client=transport(),live=new CaltraLive(client,sessionId,()=>{});await live.start();Peer.current.event('session.started');
 Peer.current.connectionState='disconnected';Peer.current.onconnectionstatechange?.();await vi.advanceTimersByTimeAsync(5000);
 Peer.current.connectionState='connected';Peer.current.onconnectionstatechange?.();await vi.advanceTimersByTimeAsync(10000);
 expect(client.stopLiveConnection).not.toHaveBeenCalled();expect(live.getSnapshot().status).toBe('active');
 Peer.current.connectionState='disconnected';Peer.current.onconnectionstatechange?.();await vi.advanceTimersByTimeAsync(10001);
 expect(client.stopLiveConnection).toHaveBeenCalledOnce();expect(live.getSnapshot().status).toBe('idle');
});

it('extends native repair for fresh inbound audio and reopens without a second owner',async()=>{
 vi.useFakeTimers();
 const client=transport(),live=new CaltraLive(client,sessionId,()=>{});
 await live.start();const peer=Peer.current;
 peer.event('session.started');
 let packets=40;
 peer.getStats.mockImplementation(async()=>new Map([['a',{id:'a',type:'inbound-rtp',kind:'audio',packetsReceived:++packets}]]));
 peer.iceConnectionState='disconnected';peer.oniceconnectionstatechange?.();
 expect(live.getSnapshot()).toMatchObject({status:'active',reconnecting:true});
 expect(track.enabled).toBe(true);
 await vi.advanceTimersByTimeAsync(12_500);
 expect(client.stopLiveConnection).not.toHaveBeenCalled();
 peer.iceConnectionState='completed';peer.connectionState='connected';peer.onconnectionstatechange?.();
 expect(live.getSnapshot()).toMatchObject({status:'active',reconnecting:false});
 await vi.advanceTimersByTimeAsync(25_000);
 expect(client.startLiveConnection).toHaveBeenCalledOnce();
 expect(client.stopLiveConnection).not.toHaveBeenCalled();
 await live.stop();
});

it.each(['consent','local sender','unavailable'])('bounds recovery when the only evidence is %s',async evidence=>{
 vi.useFakeTimers();
 const client=transport(),live=new CaltraLive(client,sessionId,()=>{});
 await live.start();const peer=Peer.current;
 peer.event('session.started');
 let count=0;
 peer.getStats.mockImplementation(async()=>{
   if(evidence==='unavailable')throw new Error('no stats');
   return new Map<string,unknown>([
     ['local',{type:'outbound-rtp',kind:'audio',id:'local',packetsSent:++count}],
     ['transport',{type:'transport',selectedCandidatePairId:'pair'}],
     ['pair',{id:'pair',type:'candidate-pair',responsesReceived:evidence==='consent'?count:1}],
   ]);
 });
 peer.connectionState='disconnected';peer.onconnectionstatechange?.();
 await vi.advanceTimersByTimeAsync(evidence==='consent'?19_999:9999);
 expect(client.stopLiveConnection).not.toHaveBeenCalled();
 await vi.advanceTimersByTimeAsync(1);
 expect(client.stopLiveConnection).toHaveBeenCalledOnce();
 expect(track.stop).toHaveBeenCalledOnce();
 expect(live.getSnapshot()).toMatchObject({status:'idle',reconnecting:false});
});

it('keeps a connected peer through a sustained false offline indication',async()=>{
 vi.useFakeTimers();
 const network=browserNetwork(),client=transport(),live=new CaltraLive(client,sessionId,()=>{});
 await live.start();const peer=Peer.current;
 peer.connectionState='connected';peer.iceConnectionState='completed';peer.event('session.started');
 network.online(false);
 await vi.advanceTimersByTimeAsync(30_000);
 expect(live.getSnapshot().reconnecting).toBeFalsy();
 expect(client.stopLiveConnection).not.toHaveBeenCalled();
 network.online(true);
 await live.stop();
});

it('keeps brief offline handoffs silent and lets native ICE recover the same call',async()=>{
 vi.useFakeTimers();const network=browserNetwork(),client=transport(),live=new CaltraLive(client,sessionId,()=>{});
 await live.start();const peer=Peer.current;
 peer.event('session.started');
 peer.connectionState='connected';peer.iceConnectionState='completed';
 network.online(false);
 await vi.advanceTimersByTimeAsync(300);
 network.online(true);
 await vi.advanceTimersByTimeAsync(10_000);
 expect(client.stopLiveConnection).not.toHaveBeenCalled();
 expect(live.getSnapshot()).toMatchObject({status:'active',error:null});
 expect(live.getSnapshot().networkNotice).toBeUndefined();
 await live.stop();
});

it.each(['channel open','deadline sample'])('keeps a repaired peer when the %s confirms recovery',async recovered=>{
 vi.useFakeTimers();const client=transport(),live=new CaltraLive(client,sessionId,()=>{});
 await live.start();const peer=Peer.current;
 peer.event('session.started');
 peer.connectionState='disconnected';peer.onconnectionstatechange?.();
 peer.channel.readyState='connecting';
 peer.connectionState='connected';peer.iceConnectionState='completed';peer.onconnectionstatechange?.();
 peer.channel.readyState='open';
 if(recovered==='channel open')peer.channel.onopen?.();
 await vi.advanceTimersByTimeAsync(10_000);
 expect(client.stopLiveConnection).not.toHaveBeenCalled();
 expect(client.startLiveConnection).toHaveBeenCalledOnce();
 expect(live.getSnapshot()).toMatchObject({status:'active',error:null});
 await live.stop();
});

it('does not publish a persistent error when hanging up offline',async()=>{
 const network=browserNetwork(),client=transport(),live=new CaltraLive(client,sessionId,()=>{});
 await live.start();Peer.current.event('session.started');
 network.online(false);
 client.stopLiveConnection.mockRejectedValueOnce(new TypeError('Failed to fetch'));
 await live.stop();
 expect(track.stop).toHaveBeenCalledOnce();
 expect(live.getSnapshot()).toMatchObject({status:'idle',error:null});
});

it('rejoins only after its authenticated close and a successful status retry, preserving the latest mute',async()=>{
 vi.useFakeTimers();
 const client=transport(),live=new CaltraLive(client,sessionId,()=>{});
 await live.start();const oldPeer=Peer.current,owner=live.owner!;
 oldPeer.event('session.started');
 const response=Promise.withResolvers<CaltraLiveResponse>();
 client.stopLiveConnection.mockReturnValueOnce(response.promise);
 client.getLiveConnection.mockRejectedValueOnce(new TypeError('Failed to fetch'))
  .mockResolvedValueOnce({enabled:true,transport:'webrtc',connection:ended(owner)});
 oldPeer.iceConnectionState='disconnected';oldPeer.oniceconnectionstatechange?.();
 await vi.advanceTimersByTimeAsync(10_000);
 expect(live.getSnapshot()).toMatchObject({status:'connecting',error:null});
 expect(track.stop).not.toHaveBeenCalled();
 expect(track.enabled).toBe(false);
 expect(client.stopLiveConnection).toHaveBeenCalledExactlyOnceWith(sessionId,owner);
 expect(client.startLiveConnection).toHaveBeenCalledOnce();
 response.resolve({connection:{...ended(owner),status:'ending'},stopped_by_request:true});
 await vi.advanceTimersByTimeAsync(0);
 live.setMuted(true);
 expect(live.getSnapshot()).toMatchObject({status:'connecting',muted:true,error:null});
 expect(client.startLiveConnection).toHaveBeenCalledOnce();
 await vi.advanceTimersByTimeAsync(350);
 expect(client.startLiveConnection).toHaveBeenCalledTimes(2);
 expect(live.owner).not.toEqual(owner);
 expect(Peer.current).not.toBe(oldPeer);
 expect(oldPeer.close).toHaveBeenCalledOnce();
 Peer.current.event('session.started');
 expect(live.getSnapshot()).toMatchObject({status:'active',muted:true,error:null});
 expect(track.enabled).toBe(false);
 await live.stop();
});

it.each(['no proof','silence timeout','revoked','detached cleanup','explicit stop'])('never replaces the old call after %s',async reason=>{
 vi.useFakeTimers();const client=transport(),live=new CaltraLive(client,sessionId,()=>{});
 await live.start();const peer=Peer.current,owner=live.owner!;
 peer.event('session.started');
 const response=Promise.withResolvers<CaltraLiveResponse>();
 client.stopLiveConnection.mockReturnValueOnce(response.promise);
 client.getLiveConnection.mockResolvedValue({enabled:true,transport:'webrtc',connection:reason==='detached cleanup'
  ?{...ended(owner),status:'failed'}:ended(owner)});
 peer.iceConnectionState='failed';peer.oniceconnectionstatechange?.();
 await vi.advanceTimersByTimeAsync(10_000);
 const stop=reason==='explicit stop'?live.stop():undefined;
 if(reason==='revoked')client.getLiveConnection.mockRejectedValueOnce(new CaltraApiError({
  status:403,code:'forbidden',request_id:'',detail:'Session access expired.',retryable:false,title:'Forbidden',type:'about:blank',
 }));
 response.resolve({connection:reason==='silence timeout'?{...ended(owner),end_code:'silence_timeout'}:ended(owner),
  stopped_by_request:reason!=='no proof'});
 await vi.advanceTimersByTimeAsync(4000);
 await stop;
 expect(client.startLiveConnection).toHaveBeenCalledOnce();
 expect(live.getSnapshot()).toMatchObject({status:'idle',error:null});
});

it('keeps the slot guarded when the caller cancels recovery and the stop receipt is lost',async()=>{
 vi.useFakeTimers();
 const client=transport(),live=new CaltraLive(client,sessionId,()=>{});
 await live.start();const peer=Peer.current,owner=live.owner!;
 peer.event('session.started');
 const response=Promise.withResolvers<CaltraLiveResponse>();
 client.stopLiveConnection.mockReturnValueOnce(response.promise);
 client.getLiveConnection.mockResolvedValue({enabled:true,transport:'webrtc',connection:connection(owner)});
 peer.iceConnectionState='failed';peer.oniceconnectionstatechange?.();
 await vi.advanceTimersByTimeAsync(10_000);
 const stop=live.stop();
 response.reject(new TypeError('Failed to fetch'));
 await stop;
 expect(live.getSnapshot()).toMatchObject({status:'idle',awaitingClose:true,closeTimedOut:false});
 await live.start();
 expect(client.startLiveConnection).toHaveBeenCalledOnce();
 await vi.advanceTimersByTimeAsync(15_000);
 await live.start();
 expect(client.startLiveConnection).toHaveBeenCalledOnce();
 expect(client.stopLiveConnection).toHaveBeenCalledOnce();
 await live.stop();
});

it.each([['session.closed','silence_timeout'],['channel-close','user_stopped']])('keeps playing the goodbye until %s for %s',async(signal,endCode)=>{
 const client=transport(),live=new CaltraLive(client,sessionId,()=>{});
 const report=vi.fn();live.onDisconnect(report);
 await live.start();Peer.current.event('session.started');
 client.getLiveConnection.mockResolvedValue({enabled:true,
  connection:{...connection(live.owner!),status:'ending',end_code:endCode}});
 await live.refresh();
 expect(live.getSnapshot()).toMatchObject({status:'active',error:null});
 expect(track.stop).not.toHaveBeenCalled();
 if(signal==='session.closed')Peer.current.event(signal);
 else Peer.current.channel.onclose?.();
 await vi.waitFor(()=>expect(live.getSnapshot()).toMatchObject({status:'idle',error:null}));
 expect(report).not.toHaveBeenCalled();
 expect(track.stop).toHaveBeenCalledOnce();
});

it.each(['silence_timeout','provider_error'])('shows an alert only for an unexpected terminal server state: %s',async endCode=>{
 const client=transport(),live=new CaltraLive(client,sessionId,()=>{});
 const report=vi.fn();live.onDisconnect(report);
 await live.start();Peer.current.event('session.started');
 client.getLiveConnection.mockResolvedValue({enabled:true,connection:{...connection(live.owner!),
  status:endCode==='silence_timeout'?'ended':'failed',end_code:endCode,ended_at:'now'}});
 await live.refresh();
 expect(live.getSnapshot()).toMatchObject({status:'idle',error:endCode==='silence_timeout'?null:expect.stringContaining('ended')});
 if(endCode==='silence_timeout')expect(report).not.toHaveBeenCalled();
 else expect(report).toHaveBeenCalledWith(expect.objectContaining({signal:'server-ended',serverStatus:'failed',endCode}));
 expect(track.stop).toHaveBeenCalledOnce();
});

it('meters the louder voice and keeps measuring replies with a muted microphone', async () => {
  class RemoteStream { constructor(readonly tracks: unknown[]) {} }
  vi.stubGlobal('MediaStream', RemoteStream);
  let remoteSample = 128;
  const close = vi.fn();
  vi.stubGlobal('AudioContext', class {
    createAnalyser() { return { fftSize: 256, getByteTimeDomainData: vi.fn() }; }
    createMediaStreamSource(source: unknown) {
      return { connect: (node: { getByteTimeDomainData: ReturnType<typeof vi.fn> }) => {
        node.getByteTimeDomainData.mockImplementation((samples: Uint8Array) => samples.fill(source === stream ? 144 : remoteSample));
      } };
    }
    close = close;
  });
  let tick!: FrameRequestCallback;
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { tick = cb; return 1; });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  const live = new CaltraLive(transport(), sessionId, () => {});
  await live.start();
  Peer.current.event('session.started');
  tick(200);
  expect(live.getSnapshot().amplitude).toBe(.5);
  (Peer.current.ontrack as (event: { track: object }) => void)({ track: {} });
  live.setMuted(true);
  remoteSample = 152;
  tick(400);
  expect(live.getSnapshot()).toMatchObject({ amplitude: .75, speaking: true });
  remoteSample = 128;
  tick(600);
  expect(live.getSnapshot().amplitude).toBe(0);
  await live.stop();
  expect(close).toHaveBeenCalledOnce();
});

class CameraTrack extends EventTarget {
  stop=vi.fn();
  enabled=true;
  muted=false;
  readyState='live';
  get stream() { return {getTracks:()=>[this],getVideoTracks:()=>[this]}; }
}

function videoTransport(video=true) {
  const client={...transport(),reportLiveVideoUsage:vi.fn(async(_session:string,_owner:CaltraLiveOwner,_ms:number)=>{})};
  client.getLiveConnection.mockResolvedValue({enabled:true,connection:null,video:true,transport:'webrtc',model:'gpt-live-1.2'});
  client.startLiveConnection.mockImplementation(async(_session,owner)=>({connection:connection(owner),sdp_answer:'answer',video}));
  return client;
}

it('detaches unseen frames during native repair and reuses local media only on the confirmed replacement',async()=>{
 vi.useFakeTimers();
 const camera=new CameraTrack(),getUserMedia=vi.fn(async(c:MediaStreamConstraints)=>c.video?camera.stream:stream);
 vi.stubGlobal('navigator',{mediaDevices:{getUserMedia}});
 const client=videoTransport(),live=new CaltraLive(client,sessionId,()=>{});
 await live.refresh();
 const starting=live.start({video:true});
 expect(live.getSnapshot()).toMatchObject({status:'connecting',video:'starting',videoStream:null});
 await starting;
 const peer=Peer.current,owner=live.owner!;
 peer.event('session.started');
 await vi.advanceTimersByTimeAsync(0);
 const preview=live.getSnapshot().videoStream;
 expect(preview).toBeTruthy();
 expect(peer.sender.replaceTrack).toHaveBeenLastCalledWith(camera);
 peer.connectionState='disconnected';peer.onconnectionstatechange?.();
 expect(live.getSnapshot()).toMatchObject({status:'active',video:'on',reconnecting:true});
 expect(peer.sender.replaceTrack).toHaveBeenLastCalledWith(null);
 expect(track.enabled).toBe(true);
 peer.connectionState='connected';peer.onconnectionstatechange?.();
 expect(live.getSnapshot().reconnecting).toBe(false);
 expect(peer.sender.replaceTrack).toHaveBeenLastCalledWith(camera);
 const receipt=Promise.withResolvers<CaltraLiveResponse>();
 client.stopLiveConnection.mockReturnValueOnce(receipt.promise);
 client.getLiveConnection.mockResolvedValueOnce({enabled:true,transport:'webrtc',video:true,connection:ended(owner)});
 peer.iceConnectionState='failed';peer.oniceconnectionstatechange?.();
 await vi.advanceTimersByTimeAsync(1000);
 expect(live.getSnapshot()).toMatchObject({status:'connecting',reconnecting:true,video:'starting'});
 expect(live.getSnapshot().videoStream).toBe(preview);
 expect(track.enabled).toBe(false);
 expect(camera.stop).not.toHaveBeenCalled();
 expect(client.startLiveConnection).toHaveBeenCalledOnce();
 live.setMuted(true);
 receipt.resolve({stopped_by_request:true,connection:ended(owner)});
 await vi.advanceTimersByTimeAsync(0);
 expect(client.startLiveConnection).toHaveBeenCalledTimes(2);
 expect(Peer.current.sender.replaceTrack).not.toHaveBeenCalledWith(camera);
 expect(track.enabled).toBe(false);
 expect(live.getSnapshot().videoStream).toBe(preview);
 expect(getUserMedia).toHaveBeenCalledTimes(2);
 await vi.advanceTimersByTimeAsync(12_000);
 expect(live.getSnapshot()).toMatchObject({status:'connecting',reconnecting:true});
 Peer.current.event('session.started');
 expect(live.getSnapshot()).toMatchObject({status:'active',video:'on',muted:true,reconnecting:false});
 expect(Peer.current.sender.replaceTrack).toHaveBeenCalledWith(camera);
 expect(live.getSnapshot().videoStream).toBe(preview);
 expect(track.stop).not.toHaveBeenCalled();
 await live.stop();
 expect(camera.stop).toHaveBeenCalledOnce();
 expect(track.stop).toHaveBeenCalledOnce();
});

it.each(['hangup','deadline','server ending'])('releases retained media on %s while the old stop is pending',async reason=>{
 vi.useFakeTimers();
 const camera=new CameraTrack(),client=videoTransport(),live=new CaltraLive(client,sessionId,()=>{});
 vi.stubGlobal('navigator',{mediaDevices:{getUserMedia:async(c:MediaStreamConstraints)=>c.video?camera.stream:stream}});
 await live.refresh();await live.start({video:true});
 const peer=Peer.current,owner=live.owner!;
 peer.event('session.started');
 const receipt=Promise.withResolvers<CaltraLiveResponse>();
 client.stopLiveConnection.mockReturnValueOnce(receipt.promise);
 peer.iceConnectionState='failed';peer.oniceconnectionstatechange?.();
 await vi.advanceTimersByTimeAsync(1000);
 expect(track.stop).not.toHaveBeenCalled();
 if(reason==='hangup')void live.stop();
 if(reason==='deadline')await vi.advanceTimersByTimeAsync(8000);
 if(reason==='server ending'){
   client.getLiveConnection.mockResolvedValueOnce({enabled:true,connection:{...connection(owner),status:'ending',end_code:'access_revoked'}});
   await live.refresh();
 }
 expect(camera.stop).toHaveBeenCalledOnce();
 expect(track.stop).toHaveBeenCalledOnce();
 expect(live.getSnapshot().videoStream).toBeNull();
 receipt.resolve({connection:ended(owner)});
 await vi.advanceTimersByTimeAsync(0);
 expect(client.startLiveConnection).toHaveBeenCalledOnce();
 expect(live.getSnapshot()).toMatchObject({status:'idle',reconnecting:false});
});

it.each([true,false])('keeps camera intent visible after releasing hardware while waiting for stop (cancel=%s)',async cancel=>{
 vi.useFakeTimers();
 const camera=new CameraTrack(),client=videoTransport(),live=new CaltraLive(client,sessionId,()=>{});
 const getUserMedia=vi.fn(async(c:MediaStreamConstraints)=>c.video?camera.stream:stream);
 vi.stubGlobal('navigator',{mediaDevices:{getUserMedia}});
 await live.refresh();await live.start({video:true});
 const peer=Peer.current,owner=live.owner!;
 peer.event('session.started');
 const receipt=Promise.withResolvers<CaltraLiveResponse>();
 client.stopLiveConnection.mockReturnValueOnce(receipt.promise);
 client.getLiveConnection.mockResolvedValueOnce({enabled:true,transport:'webrtc',video:true,connection:ended(owner)});
 peer.iceConnectionState='failed';peer.oniceconnectionstatechange?.();
 await vi.advanceTimersByTimeAsync(9000);
 expect(live.getSnapshot()).toMatchObject({status:'connecting',reconnecting:true,video:'starting',videoStream:null});
 expect(camera.stop).toHaveBeenCalledOnce();
 if(cancel)live.stopVideo();
 receipt.resolve({stopped_by_request:true,connection:ended(owner)});
 await vi.advanceTimersByTimeAsync(0);
 Peer.current.event('session.started');
 await vi.advanceTimersByTimeAsync(0);
 expect(getUserMedia.mock.calls.filter(([c])=>c.video)).toHaveLength(cancel?1:2);
 expect(live.getSnapshot().video).toBe(cancel?'off':'on');
 await live.stop();
});

it.each(['session.closed','error'])('declines a replacement after an independent %s during final usage collection',async type=>{
 vi.useFakeTimers();
 const camera=new CameraTrack(),client=videoTransport(),live=new CaltraLive(client,sessionId,()=>{});
 vi.stubGlobal('navigator',{mediaDevices:{getUserMedia:async(c:MediaStreamConstraints)=>c.video?camera.stream:stream}});
 await live.refresh();await live.start({video:true});
 const peer=Peer.current,owner=live.owner!;
 peer.event('session.started');
 await vi.advanceTimersByTimeAsync(0);
 const sample=Promise.withResolvers<Map<string,unknown>>();
 peer.sender.getStats.mockReturnValueOnce(sample.promise);
 client.stopLiveConnection.mockResolvedValueOnce({stopped_by_request:true,connection:ended(owner)});
 client.getLiveConnection.mockResolvedValueOnce({enabled:true,transport:'webrtc',video:true,connection:ended(owner)});
 peer.iceConnectionState='failed';peer.oniceconnectionstatechange?.();
 await vi.advanceTimersByTimeAsync(1000);
 expect(client.stopLiveConnection).not.toHaveBeenCalled();
 peer.event(type,{event_id:'terminal',session:{id:'provider-session'}});
 expect(track.stop).toHaveBeenCalledOnce();
 expect(camera.stop).toHaveBeenCalledOnce();
 sample.resolve(new Map());
 await vi.advanceTimersByTimeAsync(0);
 expect(client.startLiveConnection).toHaveBeenCalledOnce();
 expect(live.getSnapshot()).toMatchObject({status:'idle',reconnecting:false});
});

it('honors a camera request on a negotiated replacement before session.started',async()=>{
 vi.useFakeTimers();
 const camera=new CameraTrack(),client=videoTransport(),live=new CaltraLive(client,sessionId,()=>{});
 vi.stubGlobal('navigator',{mediaDevices:{getUserMedia:async(c:MediaStreamConstraints)=>c.video?camera.stream:stream}});
 await live.refresh();await live.start();
 const peer=Peer.current,owner=live.owner!;
 peer.event('session.started');
 client.stopLiveConnection.mockResolvedValueOnce({stopped_by_request:true,connection:ended(owner)});
 client.getLiveConnection.mockResolvedValueOnce({enabled:true,transport:'webrtc',video:true,connection:ended(owner)});
 peer.iceConnectionState='failed';peer.oniceconnectionstatechange?.();
 await vi.advanceTimersByTimeAsync(1000);
 await live.startVideo();
 expect(Peer.current.sender.replaceTrack).not.toHaveBeenCalledWith(camera);
 Peer.current.event('session.started');
 expect(Peer.current.sender.replaceTrack).toHaveBeenCalledWith(camera);
 expect(live.getSnapshot()).toMatchObject({video:'on',status:'active',reconnecting:false});
 await live.stop();
});

it('finishes a single pending camera grant across native recovery',async()=>{
 vi.useFakeTimers();
 const camera=new CameraTrack(),client=videoTransport(),live=new CaltraLive(client,sessionId,()=>{});
 const permission=Promise.withResolvers<typeof camera.stream>();
 const getUserMedia=vi.fn(async(c:MediaStreamConstraints)=>c.video?permission.promise:stream);
 vi.stubGlobal('navigator',{mediaDevices:{getUserMedia}});
 await live.refresh();await live.start({video:true});
 const peer=Peer.current;
 peer.event('session.started');
 peer.connectionState='disconnected';peer.onconnectionstatechange?.();
 peer.connectionState='connected';peer.onconnectionstatechange?.();
 permission.resolve(camera.stream);
 await vi.advanceTimersByTimeAsync(0);
 expect(getUserMedia.mock.calls.filter(([c])=>c.video)).toHaveLength(1);
 expect(peer.sender.replaceTrack).toHaveBeenCalledExactlyOnceWith(camera);
 expect(live.getSnapshot()).toMatchObject({video:'on',reconnecting:false});
 await live.stop();
});

it.each(['initial startup','replacement startup'])('respects camera off while applying the answer during %s',async phase=>{
 vi.useFakeTimers();
 const camera=new CameraTrack();
 const getUserMedia=vi.fn(async(constraints:MediaStreamConstraints)=>constraints.video?camera.stream:stream);
 vi.stubGlobal('navigator',{mediaDevices:{getUserMedia}});
 const client=videoTransport(),live=new CaltraLive(client,sessionId,()=>{});
 await live.refresh();
 const answer=Promise.withResolvers<void>();
 const apply=()=>{
   client.startLiveConnection.mockImplementationOnce(async(_session,owner)=>{
     Peer.current.setRemoteDescription.mockReturnValueOnce(answer.promise);
     return {connection:connection(owner),sdp_answer:'answer',video:true};
   });
 };
 let starting:Promise<void>|undefined;
 if(phase==='initial startup'){
   apply();starting=live.start({video:true});
 }else{
   await live.start();const old=Peer.current,owner=live.owner!;
   old.event('session.started');
   client.stopLiveConnection.mockResolvedValueOnce({stopped_by_request:true,connection:ended(owner)});
   client.getLiveConnection.mockResolvedValueOnce({enabled:true,transport:'webrtc',video:true,connection:ended(owner)});
   apply();
   await live.startVideo();
   expect(live.getSnapshot().video).toBe('on');
   getUserMedia.mockClear();
   old.iceConnectionState='failed';old.oniceconnectionstatechange?.();
   await vi.advanceTimersByTimeAsync(1000);
 }
 await vi.advanceTimersByTimeAsync(0);
 expect(Peer.current.setRemoteDescription).toHaveBeenCalledOnce();
 expect(live.getSnapshot()).toMatchObject({video:'starting',status:'connecting'});
 live.stopVideo();
 answer.resolve();
 await starting;
 await vi.advanceTimersByTimeAsync(0);
 expect(getUserMedia.mock.calls.some(([constraints])=>constraints.video)).toBe(false);
 expect(live.getSnapshot().video).toBe('off');
 await live.stop();
});

const photoId='40000000-0000-4000-8000-000000000002';
const photoAttachmentId='40000000-0000-4000-8000-000000000003';

function photoDevice(videoAvailable=true, geolocation?:Pick<Geolocation,'getCurrentPosition'>) {
  const front=new CameraTrack(),back=new CameraTrack();
  const getUserMedia=vi.fn(async(constraints:MediaStreamConstraints)=>constraints.video
    ? (typeof constraints.video==='object'&&typeof constraints.video.facingMode==='object'?back:front).stream
    : stream);
  vi.stubGlobal('navigator',{geolocation,mediaDevices:{getUserMedia,enumerateDevices:async()=>[{kind:'videoinput'},{kind:'videoinput'}]}});
  const jpeg=new Blob([new Uint8Array([255,216,255,217])],{type:'image/jpeg'});
  const video={srcObject:null,videoWidth:640,videoHeight:480,readyState:2,play:vi.fn(async()=>{}),pause:vi.fn()};
  const drawImage=vi.fn();
  const toBlob=vi.fn((resolve:(blob:Blob|null)=>void)=>resolve(jpeg));
  const canvas={width:0,height:0,getContext:()=>({drawImage}),toBlob};
  const createElement=vi.fn((tag:string)=>tag==='canvas'?canvas:video);
  const document=Object.assign(new EventTarget(),{visibilityState:'visible',createElement});
  vi.stubGlobal('document',document);
  const client={...videoTransport(videoAvailable),
    completeLivePhotoCapture:vi.fn<CaltraClient['completeLivePhotoCapture']>(async()=>{}),
    uploadLivePhoto:vi.fn<CaltraClient['uploadLivePhoto']>(async()=>photoAttachmentId),
    removeAttachment:vi.fn<CaltraClient['removeAttachment']>(async()=>({id:photoAttachmentId})),
  };
  return {client,document,video,jpeg,createElement,drawImage,toBlob,getUserMedia,front};
}

async function photoCall({share=true, countdown=0, expires=15000, geolocation, decisionPhotos, sourceId, connecting=false, sessionEvents=true,
  photoOnFirstSilentDelegation, videoAvailable=true}: {
  share?:boolean; countdown?:number; expires?:number; geolocation?: Pick<Geolocation,'getCurrentPosition'>;
  decisionPhotos?:boolean; sourceId?:string; connecting?:boolean; sessionEvents?:boolean; photoOnFirstSilentDelegation?:boolean; videoAvailable?:boolean;
}={}) {
  const device=photoDevice(videoAvailable,geolocation);
  const {client,document}=device;
  const live=new CaltraLive(client,sessionId,()=>{},sessionEvents);
  if(!videoAvailable)client.getLiveConnection.mockResolvedValueOnce({enabled:true,transport:'webrtc',video:false,connection:null});
  await live.refresh();await live.start({decisionPhotos,photoOnFirstSilentDelegation});
  if(!connecting)Peer.current.event('session.started');
  if(share)await live.startVideo();
  const owner=live.owner!;
  const photo_capture={id:photoId,filename:'live-photo.jpg',countdown_seconds:countdown,expires_at:new Date(Date.now()+expires).toISOString(),
    ...(sourceId?{source_event_id:sourceId}:{})};
  const response:CaltraLiveResponse={enabled:true,connection:{...connection(owner),photo_capture}};
  client.getLiveConnection.mockResolvedValue(response);
  return {live,owner,response,...device};
}

const photoSourceId='photo-transcript-1';
function sendPhotoSource(sourceId=photoSourceId) {
  Peer.current.event('session.output_transcript.delta',{event_id:sourceId,delta:'I am taking a photo now.'});
}
function sendPhotoDecision(sourceId=photoSourceId,choice='capture_photo',fields:Record<string,unknown>={}) {
  Peer.current.event('decision.event',{
    delegation_id:null,trigger_id:'trg-photo',source_event_type:'session.output_transcript.delta',source_event_id:sourceId,
    event:{type:'decision.completed',decision:{answers:[{type:'choice',name:'photo_action',choice}]}},
    ...fields,
  });
}

function directPhoto({owner,response}:Awaited<ReturnType<typeof photoCall>>) {
  return {session_id:sessionId,connection_id:owner.connectionId,photo_capture:{
    ...response.connection!.photo_capture!,source_event_id:photoSourceId,countdown_seconds:0 as const,
    shutter_expires_at:new Date(Date.now()+5000).toISOString(),
  }};
}

it('cancels the shutter and rejects new captures while native repair freezes the preview',async()=>{
  const call=await photoCall({decisionPhotos:true});
  const {live,client,owner,drawImage}=call;
  live.setPhotoCommandStream(owner);
  const peer=Peer.current;
  peer.connectionState='disconnected';peer.onconnectionstatechange?.();
  live.requestPhoto(directPhoto(call));
  expect(client.completeLivePhotoCapture).toHaveBeenCalledExactlyOnceWith(sessionId,owner,photoId,{error:'camera_unavailable'});
  peer.connectionState='connected';peer.onconnectionstatechange?.();
  live.requestPhoto(directPhoto(call));
  expect(drawImage).not.toHaveBeenCalled();
  await live.stop();
});

it('reports unavailable during startup and never defers the shutter until video starts',async()=>{
  const call=await photoCall({decisionPhotos:true,connecting:true,share:false});
  const {live,client,owner,drawImage}=call;
  const command=directPhoto(call);
  live.setPhotoCommandStream(owner);
  live.requestPhoto(command);
  expect(client.completeLivePhotoCapture).toHaveBeenCalledExactlyOnceWith(sessionId,owner,photoId,{error:'camera_unavailable'});
  Peer.current.event('session.started');
  await live.startVideo();
  live.requestPhoto(command);
  expect(drawImage).not.toHaveBeenCalled();
  await live.stop();
});

it('never waits for a future camera frame to fulfill an immediate command',async()=>{
  const call=await photoCall({decisionPhotos:true});
  const {live,client,owner,drawImage,video,createElement}=call;
  live.setPhotoCommandStream(owner);
  createElement.mockClear();
  video.readyState=0;
  live.requestPhoto(directPhoto(call));
  await vi.waitFor(()=>expect(client.completeLivePhotoCapture).toHaveBeenCalledExactlyOnceWith(sessionId,owner,photoId,{error:'capture_failed'}));
  expect(createElement).not.toHaveBeenCalledWith('video');
  expect(drawImage).not.toHaveBeenCalled();
  expect(client.uploadLivePhoto).not.toHaveBeenCalled();
  await live.stop();
});

it('takes the current frame only on the owner command and keeps consuming speech through a slow upload',async()=>{
  const call=await photoCall({decisionPhotos:true,sourceId:photoSourceId});
  const {live,client,owner,drawImage,toBlob,jpeg}=call;
  const command=directPhoto(call);
  const upload=Promise.withResolvers<string>();
  client.uploadLivePhoto.mockReturnValueOnce(upload.promise);
  live.setPhotoCommandStream(owner);
  sendPhotoSource();
  sendPhotoDecision();
  await live.refresh();
  expect(drawImage).not.toHaveBeenCalled();
  expect(client.uploadLivePhoto).not.toHaveBeenCalled();
  const pending=Promise.withResolvers<CaltraLiveResponse>();
  client.getLiveConnection.mockReturnValueOnce(pending.promise);
  const initial=live.refresh();
  live.requestPhoto(command);
  expect(drawImage).toHaveBeenCalledOnce();
  expect(toBlob).toHaveBeenCalledOnce();
  await vi.waitFor(()=>expect(client.uploadLivePhoto).toHaveBeenCalledOnce());
  Peer.current.event('session.input_transcript.delta',{event_id:'user-2',delta:'Please continue'});
  expect(live.getSnapshot().transcript.at(-1)?.text).toBe('Please continue');
  expect(Peer.current.channel.send).not.toHaveBeenCalled();
  const empty={enabled:true,connection:{...connection(owner),photo_capture:null}};
  client.getLiveConnection.mockResolvedValue(empty);
  await Promise.all(Array.from({length:75},()=>live.refresh()));
  pending.resolve(empty);
  await initial;
  live.requestPhoto(command);
  live.setPhotoCommandStream(owner);
  live.requestPhoto(command);
  expect(live.getSnapshot()).toMatchObject({status:'active',video:'on',photoCapture:{status:'saving'}});
  expect(client.completeLivePhotoCapture).not.toHaveBeenCalled();
  expect(client.uploadLivePhoto).toHaveBeenCalledExactlyOnceWith(sessionId,command.photo_capture.filename,jpeg,expect.any(AbortSignal));
  upload.resolve(photoAttachmentId);
  await vi.waitFor(()=>expect(live.getSnapshot().photoCapture?.status).toBe('saved'));
  live.requestPhoto(command);
  expect(drawImage).toHaveBeenCalledOnce();
  expect(client.completeLivePhotoCapture).toHaveBeenCalledExactlyOnceWith(sessionId,owner,photoId,{attachment_id:photoAttachmentId});
  await live.stop();
});

it('copies both owner frames over SSE while the first upload is stalled and handles replay after reconnect',async()=>{
  const {client,drawImage,jpeg}=photoDevice();
  let stream!:ReadableStreamDefaultController<Uint8Array>;
  const openSessionEvents=vi.fn(async()=>new CaltraSessionEventConnection(new Response(
    new ReadableStream<Uint8Array>({start:controller=>{stream=controller;}}),
    {headers:{'x-caltra-live-photo-commands':'1'}},
  )));
  const runtime=new CaltraSessionRuntime({
    ...client,openSessionEvents,sendMessage:vi.fn(),cancelSession:vi.fn(),invalidateToken:vi.fn(),
    listSessionMessages:async()=>({data:[],next_cursor:null}),
    getSessionById:async()=>({id:sessionId,agent:{id:sessionId,name:'Agent'},agentIdentity:null,auto_name:false,
      title:null,title_source:null,title_updated_at:null,created_at:'now',updated_at:'now',external_id:null,status:'active'}),
  },sessionId,{retryDelay:async()=>{}});
  const live=runtime.live!;
  const first=Promise.withResolvers<string>();
  const secondId=crypto.randomUUID(),secondAttachment=crypto.randomUUID();
  client.uploadLivePhoto.mockReturnValueOnce(first.promise).mockResolvedValueOnce(secondAttachment);
  try {
    await live.refresh();
    await live.start({decisionPhotos:true});
    expect(client.startLiveConnection.mock.calls[0]![5]).toMatchObject({decisionPhotos:true,parallelPhotoCommands:true});
    Peer.current.event('session.started');
    await live.startVideo();
    const owner=live.owner!;
    client.getLiveConnection.mockResolvedValue({enabled:true,connection:{...connection(owner),photo_capture:null}});
    await runtime.start();
    const send=(id:string,filename:string)=>{
      const data={session_id:sessionId,connection_id:owner.connectionId,photo_capture:{id,filename,
        countdown_seconds:0,source_event_id:id,expires_at:new Date(Date.now()+15000).toISOString(),
        shutter_expires_at:new Date(Date.now()+5000).toISOString()}};
      stream.enqueue(new TextEncoder().encode(`event: session.live.photo.requested\nid: photo:${id}\ndata: ${JSON.stringify(data)}\n\n`));
    };
    send(photoId,'photo-1.jpg');
    await vi.waitFor(()=>expect(client.uploadLivePhoto).toHaveBeenCalledOnce());
    const firstSignal=client.uploadLivePhoto.mock.calls[0]![3];
    client.getLiveConnection.mockResolvedValueOnce({enabled:true,connection:{...connection(owner),photo_capture:{
      id:crypto.randomUUID(),filename:'stale.jpg',countdown_seconds:0,expires_at:new Date(Date.now()+15000).toISOString(),
    }}});
    await live.refresh();
    send(secondId,'photo-2.jpg');
    await vi.waitFor(()=>expect(client.completeLivePhotoCapture).toHaveBeenCalledExactlyOnceWith(
      sessionId,owner,secondId,{attachment_id:secondAttachment}));
    expect(firstSignal.aborted).toBe(false);
    expect(client.uploadLivePhoto.mock.calls.map(call=>call.slice(0,3))).toEqual([
      [sessionId,'photo-1.jpg',jpeg],[sessionId,'photo-2.jpg',jpeg],
    ]);
    expect(live.getSnapshot().photoCaptures).toMatchObject([{id:photoId,status:'saving'},{id:secondId,status:'saved'}]);
    stream.close();
    await vi.waitFor(()=>expect(openSessionEvents).toHaveBeenCalledTimes(2));
    send(photoId,'photo-1.jpg');
    send(secondId,'photo-2.jpg');
    first.resolve(photoAttachmentId);
    await vi.waitFor(()=>expect(live.getSnapshot().photoCaptures?.map(photo=>photo.status)).toEqual(['saved','saved']));
    expect(client.completeLivePhotoCapture).toHaveBeenLastCalledWith(sessionId,owner,photoId,{attachment_id:photoAttachmentId});
    expect(client.completeLivePhotoCapture).toHaveBeenCalledTimes(2);
    expect(client.removeAttachment).not.toHaveBeenCalled();
    expect(drawImage).toHaveBeenCalledTimes(2);
    expect(live.getSnapshot().photoCapture?.id).toBe(secondId);
  } finally {
    await runtime.stop();
  }
});

it('keeps a failed upload visible through another success and expires each preview independently',async()=>{
  vi.useFakeTimers();
  const call=await photoCall({decisionPhotos:true});
  const {live,client,owner,drawImage}=call;
  const first=directPhoto(call);
  const second={...first,photo_capture:{...first.photo_capture,id:crypto.randomUUID(),filename:'photo-2.jpg'}};
  const success=Promise.withResolvers<string>();
  client.uploadLivePhoto.mockRejectedValueOnce(new Error('upload failed')).mockReturnValueOnce(success.promise);
  live.setPhotoCommandStream(owner);
  live.requestPhoto(first);
  live.requestPhoto(second);
  expect(drawImage).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1000);
  success.resolve(photoAttachmentId);
  await vi.advanceTimersByTimeAsync(0);
  expect(live.getSnapshot().photoCaptures).toMatchObject([{id:photoId,status:'failed'},{id:second.photo_capture.id,status:'saved'}]);
  expect(live.getSnapshot().photoCapture?.status).toBe('failed');
  expect(client.completeLivePhotoCapture).toHaveBeenCalledWith(sessionId,owner,photoId,{error:'upload_failed'});
  await vi.advanceTimersByTimeAsync(2000);
  expect(live.getSnapshot().photoCapture?.status).toBe('saved');
  await vi.advanceTimersByTimeAsync(1000);
  live.requestPhoto(first);
  live.requestPhoto(second);
  expect(live.getSnapshot().photoCaptures).toEqual([]);
  expect(drawImage).toHaveBeenCalledTimes(2);
  await live.stop();
});

it('expires one upload and cancels only the remaining pending commands when the tab hides',async()=>{
  vi.useFakeTimers();
  const call=await photoCall({decisionPhotos:true});
  const {live,client,owner,document}=call;
  const first=directPhoto(call);
  const late=Promise.withResolvers<string>();
  client.uploadLivePhoto.mockReturnValueOnce(late.promise).mockReturnValueOnce(new Promise(()=>{}))
    .mockReturnValueOnce(new Promise(()=>{}));
  live.setPhotoCommandStream(owner);
  live.requestPhoto({...first,photo_capture:{...first.photo_capture,expires_at:new Date(Date.now()+500).toISOString()}});
  const pending=[crypto.randomUUID(),crypto.randomUUID()];
  for(const id of pending)live.requestPhoto({...first,photo_capture:{...first.photo_capture,id}});
  await vi.advanceTimersByTimeAsync(501);
  expect(client.uploadLivePhoto.mock.calls.map(call=>call[3].aborted)).toEqual([true,false,false]);
  expect(live.getSnapshot().photoCaptures?.map(photo=>photo.id)).toEqual([photoId,...pending]);
  expect(live.getSnapshot().photoCapture).toMatchObject({id:photoId,status:'failed'});
  document.visibilityState='hidden';
  document.dispatchEvent(new Event('visibilitychange'));
  late.resolve(photoAttachmentId);
  await vi.advanceTimersByTimeAsync(0);
  expect(client.removeAttachment).toHaveBeenCalledExactlyOnceWith(sessionId,photoAttachmentId);
  expect(client.completeLivePhotoCapture.mock.calls).toEqual(pending.map(id=>[sessionId,owner,id,{error:'cancelled'}]));
  expect(live.getSnapshot().photoCaptures).toMatchObject([{id:photoId,status:'failed'}]);
  await live.stop();
  expect(live.getSnapshot().photoCaptures).toEqual([]);
});

it('rejects a stale shutter, wrong owner, wrong session, replaced stream or ended call',async()=>{
  const call=await photoCall({decisionPhotos:true});
  const {live,owner,drawImage,client}=call;
  const command=directPhoto(call);
  live.requestPhoto(command);
  live.setPhotoCommandStream({...owner});
  live.requestPhoto(command);
  live.setPhotoCommandStream(owner);
  live.requestPhoto({...command,session_id:crypto.randomUUID()});
  live.requestPhoto({...command,connection_id:crypto.randomUUID()});
  live.requestPhoto({...command,photo_capture:{...command.photo_capture,shutter_expires_at:new Date(Date.now()-1).toISOString()}});
  await live.stop();
  live.requestPhoto(command);
  expect(drawImage).not.toHaveBeenCalled();
  expect(client.uploadLivePhoto).not.toHaveBeenCalled();
});

it.each(['disabled','hidden','camera off'] as const)('requires opt-in and visible sharing for a shutter when %s',async cause=>{
  const call=await photoCall({decisionPhotos:cause!=='disabled',share:cause!=='camera off'});
  const {live,owner,document,drawImage,client}=call;
  live.setPhotoCommandStream(owner);
  if(cause==='hidden')document.visibilityState='hidden';
  live.requestPhoto(directPhoto(call));
  expect(drawImage).not.toHaveBeenCalled();
  expect(client.uploadLivePhoto).not.toHaveBeenCalled();
  if(cause!=='disabled'){
    expect(client.completeLivePhotoCapture).toHaveBeenCalledWith(sessionId,owner,photoId,{error:'camera_unavailable'});
    expect(live.getSnapshot().photoCapture).toMatchObject({id:photoId,status:'failed'});
  }
  await live.stop();
});

it.each(['camera off','camera switch','visibility','call end','upload failure'] as const)(
  'settles one owner command on %s without taking a replacement frame',async cause=>{
    const call=await photoCall({decisionPhotos:true});
    const {live,owner,document,client,drawImage}=call;
    const upload=Promise.withResolvers<string>();
    client.uploadLivePhoto.mockReturnValueOnce(upload.promise);
    const command=directPhoto(call);
    live.setPhotoCommandStream(owner);
    live.requestPhoto(command);
    await vi.waitFor(()=>expect(client.uploadLivePhoto).toHaveBeenCalledOnce());
    if(cause==='camera off')live.stopVideo();
    if(cause==='camera switch')await live.switchCamera();
    if(cause==='visibility'){
      document.visibilityState='hidden';document.dispatchEvent(new Event('visibilitychange'));
    }
    if(cause==='call end')await live.stop();
    upload.reject(new Error('upload failed'));
    const error=cause==='upload failure'?'upload_failed':'cancelled';
    await vi.waitFor(()=>expect(client.completeLivePhotoCapture).toHaveBeenCalledExactlyOnceWith(sessionId,owner,photoId,{error}));
    live.requestPhoto(command);
    expect(drawImage).toHaveBeenCalledOnce();
    if(cause!=='call end'){
      expect(live.getSnapshot().status).toBe('active');
      await live.stop();
    }
  },
);

it.each([true,false])('uses an owner state request only after legacy negotiation or standalone use, session events %s',async sessionEvents=>{
  const {live,client,drawImage,owner}=await photoCall({decisionPhotos:true,sourceId:photoSourceId,sessionEvents});
  if(!sessionEvents)expect(client.startLiveConnection.mock.calls[0]![5]).toEqual({decisionPhotos:true});
  if(sessionEvents){
    await live.refresh();
    expect(drawImage).not.toHaveBeenCalled();
    live.setPhotoCommandStream(owner,false);
  }
  sendPhotoSource();
  sendPhotoDecision();
  expect(drawImage).not.toHaveBeenCalled();
  await live.refresh();
  await vi.waitFor(()=>expect(live.getSnapshot().photoCapture?.status).toBe('saved'));
  expect(drawImage).toHaveBeenCalledOnce();
  expect(client.uploadLivePhoto).toHaveBeenCalledOnce();
  await live.stop();
});

it.each([true,false])('advertises the independent silent photo opt-in when camera is available: %s',async videoAvailable=>{
  const {live,client,getUserMedia}=await photoCall({photoOnFirstSilentDelegation:true,videoAvailable,share:false});
  expect(client.startLiveConnection.mock.calls[0]?.[5]).toEqual(videoAvailable?{photoOnFirstSilentDelegation:true}:undefined);
  expect(getUserMedia).toHaveBeenCalledExactlyOnceWith({audio:true});
  await live.stop();
});

it.each(['manual','automatic'] as const)('requests one fresh location at the shutter with %s location enabled',async mode=>{
  vi.useFakeTimers();
  const getCurrentPosition=vi.fn<Geolocation['getCurrentPosition']>(success=>success({
    coords:{ latitude:46.06, longitude:13.23, accuracy:8 }, timestamp:1,
  } as GeolocationPosition));
  const {live,client,jpeg}=await photoCall({countdown:2,geolocation:{getCurrentPosition}});
  if(mode==='manual')live.setPhotoLocation(true);
  else live.setAutomaticPhotoLocation(true);
  expect(getCurrentPosition).not.toHaveBeenCalled();
  await live.refresh();
  await vi.advanceTimersByTimeAsync(1999);
  expect(getCurrentPosition).not.toHaveBeenCalled();
  const shutterTime=new Date(Date.now()+1).toISOString();
  await vi.advanceTimersByTimeAsync(1);
  expect(getCurrentPosition).toHaveBeenCalledExactlyOnceWith(expect.any(Function),expect.any(Function),expect.objectContaining({maximumAge:0}));
  expect(client.uploadLivePhoto).toHaveBeenCalledExactlyOnceWith(sessionId,'live-photo.jpg',jpeg,expect.any(AbortSignal),{
    latitude:46.06,longitude:13.23,accuracy_meters:8,captured_at:shutterTime,source:'device',
  });
  await live.stop();
  expect(live.getSnapshot().photoLocation).not.toBe(true);
});

it.each(['unchecked','denied','unavailable','timeout','withdrawn'] as const)('saves the automatic photo without location when %s',async cause=>{
  vi.useFakeTimers();
  let success: PositionCallback | undefined;
  const getCurrentPosition=vi.fn<Geolocation['getCurrentPosition']>((onSuccess,onError)=>{
    success=onSuccess;
    if(cause==='denied')onError?.({code:1,message:'Permission denied'} as GeolocationPositionError);
  });
  const {live,client,jpeg}=await photoCall({geolocation:cause==='unavailable'?undefined:{getCurrentPosition}});
  if(cause!=='unchecked')live.setAutomaticPhotoLocation(true);
  await live.refresh();
  if(cause==='withdrawn'){
    await vi.advanceTimersByTimeAsync(0);
    expect(getCurrentPosition).toHaveBeenCalledOnce();
    live.setAutomaticPhotoLocation(false);
  }
  await vi.advanceTimersByTimeAsync(1500);
  expect(getCurrentPosition).toHaveBeenCalledTimes(cause==='unchecked'||cause==='unavailable'?0:1);
  expect(client.uploadLivePhoto).toHaveBeenCalledExactlyOnceWith(sessionId,'live-photo.jpg',jpeg,expect.any(AbortSignal));
  success?.({coords:{latitude:46.06,longitude:13.23,accuracy:8},timestamp:1} as GeolocationPosition);
  expect(client.uploadLivePhoto).toHaveBeenCalledTimes(1);
  await live.stop();
});

it('drops a late position from a closed call and reads a new position at the next call’s shutter',async()=>{
  vi.useFakeTimers();
  const callbacks:PositionCallback[]=[];
  const getCurrentPosition=vi.fn<Geolocation['getCurrentPosition']>(success=>{callbacks.push(success);});
  const {live,client,jpeg}=await photoCall({geolocation:{getCurrentPosition}});
  live.setAutomaticPhotoLocation(true);
  await live.refresh();
  await vi.advanceTimersByTimeAsync(0);
  expect(callbacks).toHaveLength(1);
  client.getLiveConnection.mockResolvedValue({enabled:true,connection:null,video:true,transport:'webrtc'});
  await live.stop();

  await live.start();
  Peer.current.event('session.started');
  await live.startVideo();
  const owner=live.owner!;
  client.getLiveConnection.mockResolvedValue({enabled:true,connection:{...connection(owner),photo_capture:{
    id:crypto.randomUUID(),filename:'live-photo.jpg',countdown_seconds:0,expires_at:new Date(Date.now()+15000).toISOString(),
  }}});
  await live.refresh();
  await vi.advanceTimersByTimeAsync(0);
  expect(callbacks).toHaveLength(2);
  callbacks[0]!({coords:{latitude:0,longitude:0,accuracy:1}} as GeolocationPosition);
  await vi.advanceTimersByTimeAsync(0);
  expect(client.uploadLivePhoto).not.toHaveBeenCalled();
  callbacks[1]!({coords:{latitude:46,longitude:13,accuracy:2}} as GeolocationPosition);
  await vi.advanceTimersByTimeAsync(0);
  expect(client.uploadLivePhoto).toHaveBeenCalledExactlyOnceWith(sessionId,'live-photo.jpg',jpeg,expect.any(AbortSignal),
    expect.objectContaining({latitude:46,longitude:13,accuracy_meters:2,source:'device'}));
  await live.stop();
});

it.each([0,2,3])('takes one still from the shared camera after %s seconds and holds its JPEG preview briefly',async countdown=>{
  vi.useFakeTimers();
  const {live,client,owner,video,jpeg,drawImage,toBlob,getUserMedia}=await photoCall({countdown});
  await live.refresh();
  await live.refresh();
  for(let remaining=countdown;remaining>0;remaining--){
    expect(live.getSnapshot().photoCapture?.remaining).toBe(remaining);
    await vi.advanceTimersByTimeAsync(999);
    expect(drawImage).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
  }
  await vi.advanceTimersByTimeAsync(0);
  expect(client.getLiveConnection).toHaveBeenLastCalledWith(sessionId,undefined,owner);
  expect(drawImage).toHaveBeenCalledExactlyOnceWith(video,0,0,640,480);
  expect(toBlob).toHaveBeenCalledExactlyOnceWith(expect.any(Function),'image/jpeg',0.9);
  expect(video.srcObject).toBeNull();
  expect(getUserMedia).toHaveBeenCalledTimes(2);
  expect(client.uploadLivePhoto).toHaveBeenCalledExactlyOnceWith(sessionId,'live-photo.jpg',jpeg,expect.any(AbortSignal));
  expect(client.completeLivePhotoCapture).toHaveBeenCalledExactlyOnceWith(sessionId,owner,photoId,{attachment_id:photoAttachmentId});
  const snapshot=live.getSnapshot().photoCapture;
  expect(snapshot).toMatchObject({id:photoId,remaining:0,status:'saved'});
  expect(await (await fetch(snapshot!.previewUrl!)).text()).toBe(await jpeg.text());
  await vi.advanceTimersByTimeAsync(3000);
  expect(live.getSnapshot().photoCapture).toBeNull();
  await expect(fetch(snapshot!.previewUrl!)).rejects.toThrow();
  await live.stop();
});

it.each(['user','visibility','camera off','switch','track ended','call stop'] as const)('cancels a countdown on %s without taking or uploading a photo',async cause=>{
  vi.useFakeTimers();
  const getCurrentPosition=vi.fn<Geolocation['getCurrentPosition']>();
  const {live,client,owner,document,createElement,front}=await photoCall({countdown:3,geolocation:{getCurrentPosition}});
  live.setPhotoLocation(true);
  await live.refresh();
  expect(live.getSnapshot().photoCapture).toMatchObject({id:photoId,remaining:3,status:'countdown'});
  await vi.advanceTimersByTimeAsync(1000);
  expect(live.getSnapshot().photoCapture?.remaining).toBe(2);
  if(cause==='user')live.cancelPhotoCapture();
  if(cause==='visibility'){document.visibilityState='hidden';document.dispatchEvent(new Event('visibilitychange'));}
  if(cause==='camera off')live.stopVideo();
  if(cause==='switch')await live.switchCamera();
  if(cause==='track ended')front.dispatchEvent(new Event('ended'));
  if(cause==='call stop')await live.stop();
  await live.refresh();
  await vi.advanceTimersByTimeAsync(3000);
  expect(live.getSnapshot().photoCapture).toBeNull();
  expect(createElement).not.toHaveBeenCalled();
  expect(getCurrentPosition).not.toHaveBeenCalled();
  expect(client.uploadLivePhoto).not.toHaveBeenCalled();
  expect(client.completeLivePhotoCapture).toHaveBeenCalledExactlyOnceWith(sessionId,owner,photoId,{error:'cancelled'});
  if(cause!=='call stop')await live.stop();
});

it('declines a photo with the camera off and ignores expired or nonowned requests',async()=>{
  const {live,client,owner,response,getUserMedia}=await photoCall({share:false});
  const other=new CaltraLive(client,sessionId,()=>{});
  await other.refresh();
  expect(client.completeLivePhotoCapture).not.toHaveBeenCalled();
  client.getLiveConnection.mockResolvedValueOnce({enabled:true,connection:{...connection(owner),
    photo_capture:{...response.connection!.photo_capture!,expires_at:new Date(Date.now()-1).toISOString()}}});
  await live.refresh();
  expect(client.completeLivePhotoCapture).not.toHaveBeenCalled();
  await live.refresh();
  expect(client.completeLivePhotoCapture).toHaveBeenCalledExactlyOnceWith(sessionId,owner,photoId,{error:'camera_unavailable'});
  expect(client.uploadLivePhoto).not.toHaveBeenCalled();
  expect(getUserMedia).toHaveBeenCalledOnce();
  await live.stop();
});

it('aborts an upload on camera stop and discards a finalized result arriving after cancellation',async()=>{
  const {live,client,owner}=await photoCall();
  let finish!: (id:string)=>void;
  client.uploadLivePhoto.mockImplementation(()=>new Promise(resolve=>{finish=resolve;}));
  await live.refresh();
  await vi.waitFor(()=>expect(client.uploadLivePhoto).toHaveBeenCalledOnce());
  const signal=client.uploadLivePhoto.mock.calls[0]![3];
  live.stopVideo();
  expect(signal.aborted).toBe(true);
  finish(photoAttachmentId);
  await vi.waitFor(()=>expect(client.removeAttachment).toHaveBeenCalledExactlyOnceWith(sessionId,photoAttachmentId));
  expect(client.completeLivePhotoCapture).toHaveBeenCalledExactlyOnceWith(sessionId,owner,photoId,{error:'cancelled'});
  await live.stop();
});

it.each(['saved','unconfirmed'] as const)('retries an ambiguous acknowledgement with the same attachment and reports %s',async status=>{
  vi.useFakeTimers();
  const {live,client,owner}=await photoCall({expires:1000});
  let timeOut!:()=>void;
  client.completeLivePhotoCapture.mockImplementationOnce(()=>new Promise((_resolve,reject)=>{
    timeOut=()=>reject(new DOMException('Acknowledgement timed out','TimeoutError'));
  }));
  if(status==='unconfirmed')client.completeLivePhotoCapture.mockRejectedValueOnce(new TypeError('Network connection lost'));
  await live.refresh();
  await vi.advanceTimersByTimeAsync(1001);
  expect(live.getSnapshot().photoCapture?.status).toBe('saving');
  timeOut();
  await vi.advanceTimersByTimeAsync(0);
  expect(live.getSnapshot().photoCapture).toMatchObject({status,previewUrl:expect.stringMatching(/^blob:/)});
  const acknowledgement=[sessionId,owner,photoId,{attachment_id:photoAttachmentId}];
  expect(client.completeLivePhotoCapture.mock.calls).toEqual([acknowledgement,acknowledgement]);
  expect(client.uploadLivePhoto).toHaveBeenCalledOnce();
  expect(client.removeAttachment).not.toHaveBeenCalled();
  await live.stop();
});

it('cleans up a draft after a definite rejection of the first acknowledgement',async()=>{
  const {live,client,owner}=await photoCall();
  client.completeLivePhotoCapture.mockRejectedValueOnce(await CaltraApiError.fromResponse(new Response(null,{status:409})));
  await live.refresh();
  await vi.waitFor(()=>expect(live.getSnapshot().photoCapture?.status).toBe('failed'));
  expect(client.completeLivePhotoCapture).toHaveBeenCalledExactlyOnceWith(sessionId,owner,photoId,{attachment_id:photoAttachmentId});
  expect(client.removeAttachment).toHaveBeenCalledExactlyOnceWith(sessionId,photoAttachmentId);
  await live.stop();
});

it('authorizes Live photo state and completion while uploading the JPEG with only signed storage headers',async()=>{
  const owner={connectionId:'40000000-0000-4000-8000-000000000004',controlToken:'a'.repeat(64)};
  const pending={id:photoId,filename:'live-photo.jpg',countdown_seconds:2,expires_at:new Date(Date.now()+15000).toISOString()};
  const jpeg=new Blob(['jpeg-bytes'],{type:'image/jpeg'});
  const uploadUrl='https://uploads.example.test/staged-photo';
  const fetch=vi.fn<typeof globalThis.fetch>(async(input,init)=>{
    const url=String(input);
    if(url.endsWith('/auth/authenticate'))return Response.json({client_token:'token',expires_at:new Date(Date.now()+600000).toISOString(),refresh_after:new Date(Date.now()+500000).toISOString()});
    if(url.endsWith('/live'))return Response.json({enabled:true,connection:{...connection(owner),photo_capture:pending}});
    if(url.endsWith('/attachments'))return Response.json({attachment:{id:photoAttachmentId,...JSON.parse(String(init?.body))},url:uploadUrl,headers:[{name:'Content-Type',value:'image/jpeg'}]});
    if(url===uploadUrl)return new Response(null,{status:200});
    if(url.endsWith('/finalize'))return Response.json({id:photoAttachmentId});
    if(url.endsWith(`/photo-captures/${photoId}`))return new Response(null,{status:204});
    throw new Error(`Unexpected request to ${url}`);
  });
  const client=new CaltraClient({apiUrl:'https://api.example.test',authorizationCodeProvider:async()=>'code',fetch});
  expect((await client.getLiveConnection(sessionId,undefined,owner)).connection?.photo_capture).toEqual(pending);
  const id=await client.uploadLivePhoto(sessionId,pending.filename,jpeg,new AbortController().signal);
  await client.completeLivePhotoCapture(sessionId,owner,photoId,{attachment_id:id});
  const calls=fetch.mock.calls.filter(([url])=>!String(url).endsWith('/auth/authenticate'));
  expect(calls.map(([url,init])=>[new URL(String(url)).pathname,init?.method??'GET'])).toEqual([
    [`/client/v1/sessions/${sessionId}/live`,'GET'],
    [`/client/v1/sessions/${sessionId}/attachments`,'POST'],
    ['/staged-photo','PUT'],
    [`/client/v1/sessions/${sessionId}/attachments/${photoAttachmentId}/finalize`,'POST'],
    [`/client/v1/sessions/${sessionId}/live/${owner.connectionId}/photo-captures/${photoId}`,'POST'],
  ]);
  for(const init of [calls[0]![1],calls[4]![1]]){
    const headers=new Headers(init?.headers);
    expect(headers.get('x-caltra-live-connection-id')).toBe(owner.connectionId);
    expect(headers.get('x-caltra-live-control-token')).toBe(owner.controlToken);
  }
  expect(JSON.parse(String(calls[1]![1]?.body))).toEqual({name:pending.filename,media_type:'image/jpeg',size_bytes:jpeg.size});
  expect(calls[2]![1]).toMatchObject({body:jpeg,headers:{'Content-Type':'image/jpeg'}});
  expect(JSON.parse(String(calls[4]![1]?.body))).toEqual({attachment_id:photoAttachmentId});
});

it.each(['access_revoked','insufficient_credit','call_time_limit','provider_error'])('releases microphone and camera immediately on server-side ending for %s',async endCode=>{
 const camera=new CameraTrack(),client=videoTransport(),report=vi.fn();
 vi.stubGlobal('navigator',{mediaDevices:{getUserMedia:async(c:MediaStreamConstraints)=>c.video?camera.stream:stream}});
 const live=new CaltraLive(client,sessionId,()=>{});
 live.onDisconnect(report);
 await live.refresh();await live.start();Peer.current.event('session.started');
 await live.startVideo();
 const peer=Peer.current,owner=live.owner!;
 const response=Promise.withResolvers<CaltraLiveResponse>();
 client.stopLiveConnection.mockReturnValueOnce(response.promise);
 client.getLiveConnection.mockResolvedValueOnce({enabled:true,connection:{...connection(owner),status:'ending',end_code:endCode}});
 await live.refresh();
 expect(track.stop).toHaveBeenCalledOnce();
 expect(camera.stop).toHaveBeenCalledOnce();
 expect(live.getSnapshot().status).toBe('ending');
 expect(peer.close).not.toHaveBeenCalled();
 if(endCode==='call_time_limit')expect(report).not.toHaveBeenCalled();
 else expect(report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({signal:'server-ended',serverStatus:'ending',endCode}));
 response.resolve({connection:{...ended(owner),end_code:endCode}});
 await live.stop();
 expect(peer.close).toHaveBeenCalledOnce();
});

it('preserves the first WebRTC signal and camera state across a racing server failure and cleanup',async()=>{
  const camera=new CameraTrack(),client=videoTransport(),report=vi.fn();
  vi.stubGlobal('navigator',{onLine:true,mediaDevices:{getUserMedia:async(c:MediaStreamConstraints)=>c.video?camera.stream:stream}});
  const live=new CaltraLive(client,sessionId,()=>{});
  live.onDisconnect(()=>{throw new Error('unavailable logger');});
  const unsubscribe=live.onDisconnect(report);
  await live.refresh();await live.start({video:true});Peer.current.event('session.started');
  await vi.waitFor(()=>expect(live.getSnapshot().video).toBe('on'));
  const owner=live.owner!;
  client.getLiveConnection.mockResolvedValueOnce({enabled:true,connection:{
    ...connection(owner),status:'failed',end_code:'provider_error',
  }});
  Object.assign(Peer.current,{connectionState:'connected',iceConnectionState:'completed'});
  Peer.current.event('session.closed');
  Peer.current.channel.onclose?.();
  Peer.current.connectionState='failed';Peer.current.onconnectionstatechange?.();
  expect(camera.stop).toHaveBeenCalledOnce();
  await vi.waitFor(()=>expect(live.getSnapshot().status).toBe('idle'));
  expect(report).toHaveBeenCalledOnce();
  expect(CaltraLiveDisconnectSchema.parse(report.mock.calls[0]![0])).toMatchObject({
    connectionId:owner.connectionId,signal:'provider-closed',transport:'webrtc',video:'on',
    peer:'connected',ice:'completed',channel:'open',online:true,serverStatus:'failed',endCode:'provider_error',
  });
  expect(client.stopLiveConnection).not.toHaveBeenCalled();
  await live.refresh();
  expect(live.getSnapshot().error).toContain(owner.connectionId.slice(0,8));
  unsubscribe();
  await live.start();expect(live.getSnapshot().error).toBeNull();
  await live.stop();
});

it('redacts arbitrary provider data and preserves the reference if the server stop fails',async()=>{
  const client=transport(),live=new CaltraLive(client,sessionId,()=>{}),report=vi.fn();
  live.onDisconnect(report);
  await live.start();Peer.current.event('session.started');
  const owner=live.owner!;
  client.getLiveConnection.mockResolvedValueOnce({connection:{...connection(owner),end_code:'private server message'}});
  client.stopLiveConnection.mockRejectedValueOnce(new Error('stop failed'));
  Peer.current.channel.onmessage?.({data:JSON.stringify({type:'error',message:'private provider message',token:owner.controlToken})});
  await vi.waitFor(()=>expect(live.getSnapshot().status).toBe('idle'));
  expect(report).toHaveBeenCalledWith(expect.objectContaining({signal:'provider-error',endCode:'unknown'}));
  expect(JSON.stringify(report.mock.calls)).not.toContain('private');
  expect(JSON.stringify(report.mock.calls)).not.toContain(owner.controlToken);
  expect(live.getSnapshot().error).toContain(owner.connectionId.slice(0,8));
});

it('reports a lost channel even when the status lookup hangs and ignores its late answer',async()=>{
  vi.useFakeTimers();
  const client=transport(),live=new CaltraLive(client,sessionId,()=>{}),report=vi.fn();
  live.onDisconnect(report);
  await live.start();Peer.current.event('session.started');
  const owner=live.owner!;
  let release!:(response:CaltraLiveResponse)=>void;
  client.getLiveConnection.mockImplementationOnce(()=>new Promise(resolve=>{release=resolve;}));
  Peer.current.channel.onerror?.();
  await vi.advanceTimersByTimeAsync(1501);
  expect(report).toHaveBeenCalledWith(expect.objectContaining({signal:'channel-error',serverStatus:null}));
  expect(track.stop).toHaveBeenCalledOnce();
  await live.start();Peer.current.event('session.started');
  release({enabled:true,connection:connection(owner)});
  await vi.advanceTimersByTimeAsync(0);
  expect(live.getSnapshot()).toMatchObject({elsewhere:false,status:'active',error:null});
  await live.stop();
  expect(report).toHaveBeenCalledOnce();
});

it('offers native video before negotiation, attaches only once ready, and switches cameras',async()=>{
  const front=new CameraTrack(),back=new CameraTrack();
  const getUserMedia=vi.fn(async(constraints:MediaStreamConstraints)=>constraints.video
    ? (typeof constraints.video==='object'&&typeof constraints.video.facingMode==='object'?back:front).stream
    : stream);
  const createElement=vi.fn();
  vi.stubGlobal('document',{createElement});
  vi.stubGlobal('navigator',{mediaDevices:{getUserMedia,enumerateDevices:async()=>[{kind:'videoinput'},{kind:'videoinput'}]}});
  const client=videoTransport(),live=new CaltraLive(client,sessionId,()=>{});
  await live.refresh();
  expect(live.getSnapshot()).toMatchObject({model:'gpt-live-1.2',video:'off'});
  await live.start({video:true});
  expect(Peer.current.addTransceiver).toHaveBeenCalledWith('video',{direction:'sendonly'});
  expect(Peer.current.addTransceiver.mock.invocationCallOrder.at(-1)).toBeLessThan(Peer.current.setLocalDescription.mock.invocationCallOrder[0]!);
  expect(Peer.current.sender.replaceTrack).not.toHaveBeenCalled();
  Peer.current.event('session.started');
  await vi.waitFor(()=>expect(Peer.current.sender.replaceTrack).toHaveBeenCalledWith(front));
  expect(live.getSnapshot()).toMatchObject({status:'active',video:'on',canSwitchCamera:true});
  await live.switchCamera();
  expect(Peer.current.sender.replaceTrack).toHaveBeenLastCalledWith(back);
  expect(front.stop).toHaveBeenCalledOnce();
  expect(createElement).not.toHaveBeenCalled();
  live.setMuted(true);
  expect(track.enabled).toBe(false);
  expect(live.getSnapshot().video).toBe('on');
  back.dispatchEvent(new Event('ended'));
  expect(Peer.current.sender.replaceTrack).toHaveBeenLastCalledWith(null);
  expect(back.stop).toHaveBeenCalledOnce();
  expect(live.getSnapshot()).toMatchObject({status:'active',video:'off',videoError:'stopped'});
  await live.stop();
});

it('sends the mobile preview track to WebRTC and applies pinch crops without replacing the sender',async()=>{
  const raw=new CameraTrack(),outgoing=new CameraTrack(),drawImage=vi.fn();
  const canvas={width:0,height:0,getContext:()=>({drawImage}),captureStream:()=>outgoing.stream};
  let draw!:()=>void;
  const video={videoWidth:1080,videoHeight:1920,readyState:2,play:async()=>{},pause:vi.fn(),
    requestVideoFrameCallback:(callback:()=>void)=>{draw=callback;return 1;},cancelVideoFrameCallback:vi.fn()};
  vi.stubGlobal('window',{matchMedia:()=>({matches:true}),innerWidth:360,innerHeight:800});
  vi.stubGlobal('document',{createElement:(tag:string)=>tag==='canvas'?canvas:video});
  const getUserMedia=vi.fn(async(constraints:MediaStreamConstraints)=>constraints.video?raw.stream:stream);
  vi.stubGlobal('navigator',{mediaDevices:{getUserMedia,enumerateDevices:async()=>[{kind:'videoinput'}]}});
  const live=new CaltraLive(videoTransport(),sessionId,()=>{});
  await live.refresh();await live.start();Peer.current.event('session.started');
  await live.startVideo();
  expect(getUserMedia).toHaveBeenLastCalledWith({audio:false,video:expect.objectContaining({facingMode:'environment'})});
  expect(live.getSnapshot().videoStream?.getVideoTracks()[0]).toBe(outgoing);
  expect(Peer.current.sender.replaceTrack).toHaveBeenLastCalledWith(outgoing);
  draw();
  expect(drawImage).toHaveBeenLastCalledWith(video,108,0,864,1920,0,0,432,960);
  live.setCameraZoom(2);
  draw();
  expect(drawImage).toHaveBeenLastCalledWith(video,324,480,432,960,0,0,432,960);
  expect(Peer.current.sender.replaceTrack).toHaveBeenCalledOnce();
  live.stopVideo();
  expect(live.getSnapshot().cameraZoom).toBeUndefined();
  expect(raw.stop).toHaveBeenCalledOnce();
  expect(outgoing.stop).toHaveBeenCalledOnce();
  expect(video.cancelVideoFrameCallback).toHaveBeenCalledWith(1);
  expect(track.stop).not.toHaveBeenCalled();
  await live.stop();
});

it('retries a busy phone camera after releasing the old one and ends only video on a failed retry',async()=>{
  const raw=new CameraTrack();
  vi.stubGlobal('window',{matchMedia:()=>({matches:true}),innerWidth:390,innerHeight:844});
  vi.stubGlobal('document',{createElement:()=>({getContext:()=>null})});
  const getUserMedia=vi.fn(async(constraints:MediaStreamConstraints)=>{
    if(!constraints.video)return stream;
    if(typeof constraints.video==='object'&&typeof constraints.video.facingMode==='object'){
      throw new DOMException('Busy','NotReadableError');
    }
    return raw.stream;
  });
  vi.stubGlobal('navigator',{mediaDevices:{getUserMedia,enumerateDevices:async()=>[{kind:'videoinput'},{kind:'videoinput'}]}});
  const live=new CaltraLive(videoTransport(),sessionId,()=>{});
  await live.refresh();await live.start();Peer.current.event('session.started');
  await live.startVideo();await live.switchCamera();
  expect(getUserMedia).toHaveBeenCalledTimes(4);
  expect(raw.stop.mock.invocationCallOrder[0]).toBeLessThan(getUserMedia.mock.invocationCallOrder.at(-1)!);
  expect(live.getSnapshot()).toMatchObject({status:'active',video:'off',videoError:'stopped',videoStream:null});
  expect(track.stop).not.toHaveBeenCalled();
  await live.stop();
});

it.each([false, true])('keeps voice available when the camera is refused (pinned video=%s)',async video=>{
  const denied=vi.fn(async(constraints:MediaStreamConstraints)=>{
    if(constraints.video)throw new DOMException('Denied','NotAllowedError');
    return stream;
  });
  vi.stubGlobal('navigator',{mediaDevices:{getUserMedia:denied}});
  const live=new CaltraLive(videoTransport(video),sessionId,()=>{});
  await live.refresh();await live.start({video:true});Peer.current.event('session.started');
  await vi.waitFor(()=>expect(live.getSnapshot()).toMatchObject({
    status:'active',video:video?'off':'unavailable',videoError:video?'denied':null,
  }));
  expect(denied).toHaveBeenCalledTimes(video?2:1);
  expect(track.enabled).toBe(true);
  await live.stop();
});

it('drops camera permission that resolves after ending a WebRTC call',async()=>{
  const camera=new CameraTrack();
  let release!:(value:typeof camera.stream)=>void;
  vi.stubGlobal('navigator',{mediaDevices:{getUserMedia:async(constraints:MediaStreamConstraints)=>
    constraints.video?new Promise<typeof camera.stream>(resolve=>{release=resolve;}):stream}});
  const live=new CaltraLive(videoTransport(),sessionId,()=>{});
  await live.refresh();await live.start({video:true});Peer.current.event('session.started');
  await live.stop();
  release(camera.stream);
  await vi.waitFor(()=>expect(camera.stop).toHaveBeenCalledOnce());
  expect(Peer.current.sender.replaceTrack).not.toHaveBeenCalledWith(camera);
});

it('reports advancing video counters cumulatively and stops the camera before server cleanup',async()=>{
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout','setInterval','clearInterval','performance']});
  const camera=new CameraTrack();
  vi.stubGlobal('navigator',{mediaDevices:{
    getUserMedia:async(constraints:MediaStreamConstraints)=>constraints.video?camera.stream:stream,
    enumerateDevices:async()=>[],
  }});
  const client=videoTransport(),live=new CaltraLive(client,sessionId,()=>{});
  await live.refresh();await live.start();Peer.current.event('session.started');
  expect(live.getSnapshot().video).toBe('off');
  await live.startVideo();
  const owner=live.owner!;
  let bytesSent=10;
  Peer.current.sender.getStats.mockImplementation(async()=>new Map([
    ['camera',{id:'camera',type:'outbound-rtp',kind:'video',bytesSent}],
    ['microphone',{id:'microphone',type:'outbound-rtp',kind:'audio',bytesSent:performance.now()}],
  ]));
  await vi.advanceTimersByTimeAsync(5000);
  expect(client.reportLiveVideoUsage).toHaveBeenLastCalledWith(sessionId,owner,5000);
  await vi.advanceTimersByTimeAsync(5000);
  expect(client.reportLiveVideoUsage).toHaveBeenCalledOnce();
  bytesSent=25;
  await vi.advanceTimersByTimeAsync(1000);
  const stop=live.stop();
  expect(camera.stop).toHaveBeenCalledOnce();
  await stop;
  expect(client.reportLiveVideoUsage).toHaveBeenLastCalledWith(sessionId,owner,6000);
  expect(client.reportLiveVideoUsage.mock.invocationCallOrder.at(-1)).toBeLessThan(client.stopLiveConnection.mock.invocationCallOrder[0]!);
  await vi.advanceTimersByTimeAsync(10000);
  expect(client.reportLiveVideoUsage).toHaveBeenCalledTimes(2);
});

it('uploads only approved call states and aggregated counters once, before losing ownership',async()=>{
  vi.useFakeTimers();
  const document=Object.assign(new EventTarget(),{visibilityState:'visible'});
  const window=new EventTarget();
  vi.stubGlobal('document',document);vi.stubGlobal('window',window);
  const upload=vi.fn<CaltraClient['reportLiveDisconnect']>(()=>{throw new Error('offline');});
  const client={...transport(),reportLiveDisconnect:upload};
  const live=new CaltraLive(client,sessionId,()=>{});
  const until=new Date(Date.now()+60_000).toISOString();
  const grantId=crypto.randomUUID();
  client.startLiveConnection.mockImplementation(async(_session,owner)=>({
    connection:connection(owner),sdp_answer:'answer',diagnostics:{enhanced_until:until,grant_id:grantId},
  }));
  const local=vi.fn();live.onDisconnect(local);
  await live.start();
  const peer=Peer.current,owner=live.owner!;
  peer.event('session.started');
  peer.getStats.mockResolvedValue(new Map<string,unknown>([
    ['audio',{type:'inbound-rtp',packetsLost:12,ssrc:123,trackIdentifier:'private'}],
    ['candidate',{type:'candidate-pair',nominated:true,state:'succeeded',currentRoundTripTime:0.115,localCandidateId:'private'}],
    ['address',{type:'local-candidate',address:'private'}],
  ]));
  peer.channel.onmessage?.({data:JSON.stringify({type:'session.output_transcript.delta',delta:'private'})});
  live.setMuted(true);
  document.visibilityState='hidden';document.dispatchEvent(new Event('visibilitychange'));
  window.dispatchEvent(new Event('offline'));
  peer.connectionState='disconnected';peer.dispatchEvent(new Event('connectionstatechange'));
  peer.dispatchEvent(new Event('iceconnectionstatechange'));
  await vi.advanceTimersByTimeAsync(5000);
  expect(upload).not.toHaveBeenCalled();
  peer.event('session.closed');peer.channel.onclose?.();
  await vi.advanceTimersByTimeAsync(0);
  expect(live.getSnapshot().status).toBe('idle');
  expect(upload).toHaveBeenCalledOnce();
  expect(upload.mock.invocationCallOrder[0]).toBeLessThan(client.stopLiveConnection.mock.invocationCallOrder[0]!);
  expect(upload).toHaveBeenCalledWith(sessionId,owner,expect.objectContaining({connectionId:owner.connectionId}));
  const report=LiveDiagnosticReportSchema.parse(upload.mock.calls[0]![2]);
  expect(report.grantId).toBe(grantId);
  expect(report.events!.map(event=>event.kind)).toEqual(['start','active','microphone','visibility','network','peer','ice','stats','disconnect']);
  expect(report.events!.at(-2)).toMatchObject({packetsLost:12,rttMs:115,muted:true,visibility:'hidden',peer:'disconnected'});
  expect(report.events![0]!.ageMs).toBe(5000);
  expect(JSON.stringify(report)).not.toContain('private');
  expect(JSON.stringify(report)).not.toContain(owner.controlToken);
  expect(local.mock.calls[0]![0]).not.toHaveProperty('events');
  expect(JSON.stringify(local.mock.calls)).not.toContain(grantId);
  expect(JSON.stringify(live.getSnapshot())).not.toContain(grantId);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(peer.getStats).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it('keeps only the last 30 events from the preceding 30 seconds',async()=>{
  vi.useFakeTimers();
  const upload=vi.fn<CaltraClient['reportLiveDisconnect']>(async()=>{});
  const client={...transport(),reportLiveDisconnect:upload};
  const live=new CaltraLive(client,sessionId,()=>{});
  client.startLiveConnection.mockImplementation(async(_session,owner)=>({
    connection:connection(owner),sdp_answer:'answer',diagnostics:{enhanced_until:new Date(Date.now()+90_000).toISOString(),grant_id:crypto.randomUUID()},
  }));
  await live.start();Peer.current.event('session.started');
  await vi.advanceTimersByTimeAsync(31_000);
  live.setMuted(true);Peer.current.event('session.closed');
  await vi.advanceTimersByTimeAsync(0);
  const first=LiveDiagnosticReportSchema.parse(upload.mock.calls[0]![2]);
  expect(first.events!.map(event=>event.kind)).toEqual(['microphone','disconnect']);
  await live.start();Peer.current.event('session.started');
  for(let i=0;i<60;i++)live.setMuted(i%2===0);
  Peer.current.event('session.closed');
  await vi.advanceTimersByTimeAsync(0);
  const second=LiveDiagnosticReportSchema.parse(upload.mock.calls[1]![2]);
  expect(second.grantId).not.toBe(first.grantId);
  expect(second.events).toHaveLength(30);
  expect(second.events!.at(-1)?.kind).toBe('disconnect');
  expect(JSON.stringify(second).length).toBeLessThan(12*1024);
});

it('retains the original grant through reconciliation after the server replaces the override',async()=>{
  const upload=vi.fn<CaltraClient['reportLiveDisconnect']>(async()=>{});
  const client={...transport(),reportLiveDisconnect:upload};
  const live=new CaltraLive(client,sessionId,()=>{});
  const enhanced_until=new Date(Date.now()+60_000).toISOString();
  const old=crypto.randomUUID(),replacement=crypto.randomUUID();
  client.startLiveConnection.mockImplementationOnce(async(_session,owner)=>({
    connection:connection(owner),sdp_answer:'answer',diagnostics:{enhanced_until,grant_id:old},
  }));
  await live.start();Peer.current.event('session.started');
  client.getLiveConnection.mockResolvedValue({
    connection:connection(live.owner!),diagnostics:{enhanced_until,grant_id:replacement},
  });
  await live.refresh();
  Peer.current.event('session.closed');
  await vi.waitFor(()=>expect(live.getSnapshot().status).toBe('idle'));
  expect(upload.mock.calls[0]![2]).toMatchObject({grantId:old,events:expect.any(Array)});
  expect(JSON.stringify(upload.mock.calls[0]![2])).not.toContain(replacement);
});

it.each(['legacy','summary','missing-id','invalid-id','expired','mid-reconciliation','normal-stop','normal-timeout'])('respects %s policy without leaking history into the next call',async scenario=>{
  vi.useFakeTimers();
  const upload=vi.fn<CaltraClient['reportLiveDisconnect']>(async()=>{});
  const client={...transport(),reportLiveDisconnect:upload};
  const live=new CaltraLive(client,sessionId,()=>{});
  const enhanced_until=scenario==='summary'?null:new Date(Date.now()+6000).toISOString();
  const grant_id=scenario==='missing-id'?undefined:scenario==='invalid-id'?'invalid':crypto.randomUUID();
  client.startLiveConnection.mockImplementationOnce(async(_session,owner)=>({
    connection:connection(owner),sdp_answer:'answer',...(scenario==='legacy'?{}:{diagnostics:{enhanced_until,grant_id}}),
  }));
  await live.start();Peer.current.event('session.started');
  const peer=Peer.current;
  await vi.advanceTimersByTimeAsync(scenario==='expired'?16_000:5500);
  expect(peer.getStats).toHaveBeenCalledTimes(['legacy','summary','missing-id','invalid-id'].includes(scenario)?0:1);
  if(scenario==='normal-timeout')client.getLiveConnection.mockResolvedValueOnce({
    connection:{...connection(live.owner!),status:'ended',end_code:'silence_timeout'},
  });
  if(scenario==='mid-reconciliation')client.getLiveConnection.mockImplementationOnce(
    ()=>new Promise(resolve=>setTimeout(()=>resolve({connection:null}),750)),
  );
  if(scenario==='normal-stop')await live.stop();
  else peer.event('session.closed');
  await vi.advanceTimersByTimeAsync(2000);
  expect(live.getSnapshot().status).toBe('idle');
  const expected=['summary','missing-id','invalid-id','expired','mid-reconciliation'].includes(scenario)?1:0;
  expect(upload).toHaveBeenCalledTimes(expected);
  if(expected){
    expect(upload.mock.calls[0]![2]).not.toHaveProperty('events');
    expect(upload.mock.calls[0]![2]).not.toHaveProperty('grantId');
  }
  expect(vi.getTimerCount()).toBe(0);
  await live.start();Peer.current.event('session.started');Peer.current.event('session.closed');
  await vi.advanceTimersByTimeAsync(0);
  expect(upload).toHaveBeenCalledTimes(expected);
});

it('uses the authenticated owner for a bounded diagnostic POST and rejects unexpected payload keys',async()=>{
  const request=vi.fn(async(url:URL|RequestInfo)=>{
    if(String(url).endsWith('/auth/authenticate'))return Response.json({
      client_token:'client-token',expires_at:'9999-01-01T00:00:00Z',refresh_after:'9998-12-31T23:59:00Z',
    });
    return new Response(null,{status:204});
  });
  const client=new CaltraClient({apiUrl:'https://caltra.example',authorizationCodeProvider:async()=> 'code',fetch:request});
  const owner={connectionId:crypto.randomUUID(),controlToken:'control'};
  const report=LiveDiagnosticReportSchema.parse({
    connectionId:owner.connectionId,signal:'provider-closed',transport:'webrtc',video:'off',peer:'connected',ice:'completed',
    channel:'open',visibility:'visible',online:true,elapsedMs:1000,serverStatus:null,endCode:null,
  });
  await client.reportLiveDisconnect('session/path',owner,report);
  const [url,init]=request.mock.lastCall as unknown as [URL,RequestInit];
  expect(String(url)).toBe(`https://caltra.example/client/v1/sessions/session%2Fpath/live/${owner.connectionId}/diagnostics`);
  expect(init).toMatchObject({method:'POST',keepalive:true,signal:expect.any(AbortSignal)});
  expect(JSON.parse(String(init.body))).toEqual(report);
  expect(new Headers(init.headers).get('authorization')).toBe('Bearer client-token');
  expect(new Headers(init.headers).get('x-caltra-live-control-token')).toBe('control');
  await expect(client.reportLiveDisconnect('session',owner,{...report,connectionId:crypto.randomUUID()})).rejects.toThrow();
  const bad={...report,sdp:'private'};
  await expect(client.reportLiveDisconnect('session',owner,bad)).rejects.toThrow();
  await expect(client.reportLiveDisconnect('session',owner,{...report,events:[]})).rejects.toThrow();
  expect(request).toHaveBeenCalledTimes(2);
  const grantId=crypto.randomUUID();
  await client.reportLiveDisconnect('session',owner,{...report,events:[],grantId});
  expect(JSON.parse(String((request.mock.lastCall as unknown as [URL,RequestInit])[1].body))).toMatchObject({grantId,events:[]});
});

it('marks actual Live fetch after authentication and posts a strict startup report with the same owner',async()=>{
  const progress:string[]=[];
  const connectionId=crypto.randomUUID();
  const grantId=crypto.randomUUID();
  const owner={connectionId,controlToken:'control'};
  const request=vi.fn(async(url:URL|RequestInfo,_init?:RequestInit)=>{
    if(String(url).endsWith('/auth/authenticate')){
      progress.push('authenticate');
      return Response.json({
        client_token:'client-token',expires_at:'9999-01-01T00:00:00Z',refresh_after:'9998-12-31T23:59:00Z',
      });
    }
    if(String(url).endsWith('/live')){
      progress.push('live');
      return Response.json({connection:connection(owner),sdp_answer:'answer',
        diagnostics:{startup:true,webrtc_startup:true,enhanced_until:'9999-01-01T00:00:00Z',grant_id:grantId}});
    }
    return new Response(null,{status:204});
  });
  const client=new CaltraClient({apiUrl:'https://caltra.example',authorizationCodeProvider:async()=> 'code',fetch:request});
  const response=await client.startLiveConnection('session/path',owner,'offer',undefined,()=>progress.push('timing'));
  expect(progress).toEqual(['authenticate','timing','live']);
  expect(response.diagnostics).toMatchObject({startup:true,webrtc_startup:true,grant_id:grantId});
  const report:CaltraLiveStartupReport={signal:'startup',connectionId,transport:'webrtc',grantId,outcome:'ready',
    timings:{requestMs:0,fetchMs:50,dtlsConnectedMs:85,readyMs:90,elapsedMs:100}};
  await client.reportLiveStartup('session/path',owner,report);
  const [url,init]=request.mock.lastCall!;
  expect(String(url)).toBe(`https://caltra.example/client/v1/sessions/session%2Fpath/live/${connectionId}/diagnostics`);
  expect(init).toMatchObject({method:'POST',keepalive:true,signal:expect.any(AbortSignal)});
  expect(JSON.parse(String(init?.body))).toEqual(report);
  expect(new Headers(init?.headers).get('authorization')).toBe('Bearer client-token');
  expect(new Headers(init?.headers).get('x-caltra-live-control-token')).toBe(owner.controlToken);
  const privateData={...report,timings:{...report.timings,sdp:'private'}};
  await expect(client.reportLiveStartup(sessionId,owner,privateData)).rejects.toThrow();
  await expect(client.reportLiveStartup(sessionId,owner,{...report,timings:{elapsedMs:3_600_001}})).rejects.toThrow();
  await expect(client.reportLiveStartup(sessionId,owner,{...report,timings:{firstMessageMs:3_600_001}})).rejects.toThrow();
  await expect(client.reportLiveStartup(sessionId,owner,{...report,connectionId:crypto.randomUUID()})).rejects.toThrow();
  expect(request).toHaveBeenCalledTimes(3);
});

it('sends authenticated cumulative WebRTC video usage and accepts 204',async()=>{
  const request=vi.fn(async(url:URL|RequestInfo)=>{
    if(String(url).endsWith('/auth/authenticate'))return Response.json({
      client_token:'client-token',expires_at:'9999-01-01T00:00:00Z',refresh_after:'9998-12-31T23:59:00Z',
    });
    return new Response(null,{status:204});
  });
  const client=new CaltraClient({apiUrl:'https://caltra.example',authorizationCodeProvider:async()=> 'code',fetch:request});
  await client.reportLiveVideoUsage('session/path',{connectionId:'connection/path',controlToken:'control'},3500);
  expect(request).toHaveBeenLastCalledWith(new URL('https://caltra.example/client/v1/sessions/session%2Fpath/live/connection%2Fpath/video-usage'),expect.objectContaining({
    method:'POST',keepalive:true,body:'{"video_milliseconds":3500}',
    headers:expect.any(Headers),
  }));
  const [,init]=request.mock.lastCall as unknown as [URL,RequestInit];
  const headers=new Headers(init.headers);
  expect(headers.get('authorization')).toBe('Bearer client-token');
  expect(headers.get('x-caltra-live-control-token')).toBe('control');
});
