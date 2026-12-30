import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {CaltraClient} from '../src/index.js';
import {CaltraLive,LiveResponseSchema,type CaltraLiveOwner,type CaltraLiveResponse} from '../src/live.js';

const sessionId='40000000-0000-4000-8000-000000000001';

class Socket {
 static CONNECTING=0;static OPEN=1;static CLOSING=2;static CLOSED=3;
 static all:Socket[]=[];
 static get last(){return Socket.all.at(-1)!;}
 readyState=Socket.CONNECTING;binaryType='blob';sent:unknown[]=[];
 onopen:null|(()=>void)=null;onmessage:null|((event:{data:unknown})=>void)=null;onclose:null|((event:{code:number})=>void)=null;onerror:null|(()=>void)=null;
 constructor(readonly url:string){Socket.all.push(this);}
 send(data:unknown){this.sent.push(data);}
 close=vi.fn(()=>{this.readyState=Socket.CLOSED;});
 open(){this.readyState=Socket.OPEN;this.onopen?.();}
 text(message:object){this.onmessage?.({data:JSON.stringify(message)});}
 binary(bytes:number[]){this.onmessage?.({data:new Uint8Array(bytes).buffer});}
 drop(code=1006){this.readyState=Socket.CLOSED;this.onclose?.({code});}
 json(){return this.sent.filter(item=>typeof item==='string').map(item=>JSON.parse(item as string));}
 frames(tag:number){return this.sent.filter((item):item is Uint8Array=>item instanceof Uint8Array&&item[0]===tag);}
}

/** Web Audio stand-in: the capture node is a ScriptProcessor because Node has no AudioWorklet. */
class Context {
 static current:Context;
 sampleRate=48000;currentTime=0;state='running';destination={};audioWorklet=undefined;
 processor={connect:vi.fn(),disconnect:vi.fn(),onaudioprocess:null as null|((event:{inputBuffer:{getChannelData:()=>Float32Array}})=>void)};
 sources:{start:ReturnType<typeof vi.fn>;stop:ReturnType<typeof vi.fn>;connect:ReturnType<typeof vi.fn>;buffer:unknown;onended:null|(()=>void)}[]=[];
 constructor(){Context.current=this;}
 createMediaStreamSource(){return {connect:vi.fn()};}
 createAnalyser(){return {fftSize:256,connect:vi.fn(),getByteTimeDomainData:(samples:Uint8Array)=>samples.fill(128)};}
 createGain(){return {gain:{value:1},connect:vi.fn()};}
 createScriptProcessor(){return this.processor;}
 createBuffer(_channels:number,length:number,rate:number){const data=new Float32Array(length);return {duration:length/rate,getChannelData:()=>data};}
 createBufferSource(){const source={start:vi.fn(),stop:vi.fn(),connect:vi.fn(),buffer:null as unknown,onended:null as null|(()=>void)};this.sources.push(source);return source;}
 resume=vi.fn(async()=>{});close=vi.fn(async()=>{});
 speak(value:number,length:number){this.processor.onaudioprocess?.({inputBuffer:{getChannelData:()=>new Float32Array(length).fill(value)}});}
}

const makeTrack=(kind:'audio'|'video')=>({kind,enabled:true,stop:vi.fn(),addEventListener:vi.fn()});
const makeStream=(track:ReturnType<typeof makeTrack>)=>({getTracks:()=>[track],getAudioTracks:()=>track.kind==='audio'?[track]:[],getVideoTracks:()=>track.kind==='video'?[track]:[]});
let microphone:ReturnType<typeof makeTrack>,camera:ReturnType<typeof makeTrack>;
let cameraAnswer:()=>Promise<unknown>;
let getUserMedia:ReturnType<typeof vi.fn>;

const connection=(owner:CaltraLiveOwner,status:'active'|'ended'='active')=>({id:owner.connectionId,session_id:sessionId,status,state_revision:1,created_at:'now',connected_at:'now',ended_at:null,end_code:null});
const transport=(response:Partial<CaltraLiveResponse>={transport:'relay',video:true,model:'gemini-live-1'})=>{
 const client={
  getLiveConnection:vi.fn<()=>Promise<CaltraLiveResponse>>(async()=>({enabled:true,connection:null,...response})),
  startLiveConnection:vi.fn(async(_session:string,owner:CaltraLiveOwner)=>({connection:connection(owner),sdp_answer:'answer'})),
  startLiveRelay:vi.fn(async(_session:string,owner:CaltraLiveOwner)=>({connection:connection(owner),transport:'relay' as const,video:true,relay_path:`/client/v1/sessions/${sessionId}/live/${owner.connectionId}/relay`})),
  getLiveRelayAccess:vi.fn(async(path:string)=>({url:`wss://api.test${path}`,token:`access-${client.getLiveRelayAccess.mock.calls.length}`})),
  stopLiveConnection:vi.fn(async(_session:string,owner:CaltraLiveOwner)=>({connection:connection(owner,'ended')})),
 };
 return client;
};
/** Starts a relay call and attaches its first socket. */
const call=async(client=transport(),options:{video?:boolean}={})=>{
 const live=new CaltraLive(client,sessionId,()=>{});await live.refresh();await live.start(options);
 await vi.waitFor(()=>expect(Socket.all).toHaveLength(1));
 Socket.last.open();Socket.last.text({type:'ready',video:'available',resumed:false});
 return {live,client,socket:Socket.last};
};

beforeEach(()=>{
 Socket.all=[];microphone=makeTrack('audio');camera=makeTrack('video');cameraAnswer=async()=>makeStream(camera);
 getUserMedia=vi.fn(async(constraints:{audio?:boolean;video?:unknown})=>constraints.video?await cameraAnswer():makeStream(microphone));
 vi.stubGlobal('WebSocket',Socket);vi.stubGlobal('AudioContext',Context);
 vi.stubGlobal('requestAnimationFrame',()=>1);vi.stubGlobal('cancelAnimationFrame',()=>undefined);
 vi.stubGlobal('navigator',{mediaDevices:{getUserMedia,enumerateDevices:async()=>[{kind:'videoinput'},{kind:'videoinput'},{kind:'audioinput'}]}});
 vi.stubGlobal('document',{createElement:(tag:string)=>tag==='video'
  ?{muted:false,playsInline:false,srcObject:null,videoWidth:1280,videoHeight:720,play:async()=>undefined,pause:()=>undefined}
  :{width:0,height:0,getContext:()=>({drawImage:()=>undefined}),toBlob:(done:(blob:Blob)=>void)=>done(new Blob([new Uint8Array([0xff,0xd8,0xff,0xd9])]))}});
});
afterEach(()=>{vi.unstubAllGlobals();vi.useRealTimers();});

describe('relay transport',()=>{
 it.each([true,false])('negotiates native photos on relay only with the caller opt-in (%s)',async decisionPhotos=>{
  const client={...transport(),completeLivePhotoCapture:vi.fn(),uploadLivePhoto:vi.fn(),removeAttachment:vi.fn()};
  const live=new CaltraLive(client,sessionId,()=>{},true);
  await live.refresh();
  await live.start({decisionPhotos});
  expect(client.startLiveRelay).toHaveBeenCalledWith(sessionId,live.owner,expect.any(AbortSignal),expect.any(Function),
    decisionPhotos ? {decisionPhotos:true,parallelPhotoCommands:true} : undefined);
  await live.stop();
 });
 it('reports the relay handshake, playback recovery and first PCM frame sent for a granted startup',async()=>{
  const upload=vi.fn<CaltraClient['reportLiveStartup']>(async()=>{});
  const client={...transport(),reportLiveStartup:upload};
  const grantId=crypto.randomUUID();
  const start=client.startLiveRelay.getMockImplementation()!;
  client.startLiveRelay.mockImplementationOnce(async(...args)=>({
    ...await start(...args),diagnostics:{startup:true,enhanced_until:new Date(Date.now()+60_000).toISOString(),grant_id:grantId},
  }));
  const live=new CaltraLive(client,sessionId,()=>{});
  await live.refresh();
  await live.start();
  const owner=live.owner!;
  const socket=Socket.last;
  Context.current.state='suspended';
  socket.open();
  socket.text({type:'accepted'});
  Context.current.speak(0.5,4800);
  expect(socket.frames(0x01)).toHaveLength(0);
  socket.text({type:'ready',video:'available'});
  await vi.waitFor(()=>expect(live.getSnapshot().playbackBlocked).toBe(true));
  Context.current.speak(0.5,4800);
  expect(socket.frames(0x01)).toHaveLength(1);
  expect(upload).not.toHaveBeenCalled();
  Context.current.state='running';
  await live.play();
  expect(upload).toHaveBeenCalledExactlyOnceWith(sessionId,owner,{
    signal:'startup',connectionId:owner.connectionId,transport:'relay',grantId,outcome:'ready',
    timings:{
      microphoneMs:expect.any(Number),audioGraphMs:expect.any(Number),requestMs:expect.any(Number),
      responseMs:expect.any(Number),relayOpenMs:expect.any(Number),relayAcceptedMs:expect.any(Number),
      readyMs:expect.any(Number),firstOutboundMs:expect.any(Number),playbackBlockedMs:expect.any(Number),
      playbackMs:expect.any(Number),elapsedMs:expect.any(Number),
    },
  });
  await live.stop();
  expect(upload).toHaveBeenCalledOnce();
 });
 it('marks a refused relay startup as failed without a readiness or outbound milestone',async()=>{
  const upload=vi.fn<CaltraClient['reportLiveStartup']>(async()=>{});
  const client={...transport(),reportLiveStartup:upload};
  const start=client.startLiveRelay.getMockImplementation()!;
  client.startLiveRelay.mockImplementationOnce(async(...args)=>({
    ...await start(...args),diagnostics:{
      startup:true,enhanced_until:new Date(Date.now()+60_000).toISOString(),grant_id:crypto.randomUUID(),
    },
  }));
  const live=new CaltraLive(client,sessionId,()=>{});
  await live.refresh();
  await live.start();
  Socket.last.open();
  Socket.last.drop(4403);
  await vi.waitFor(()=>expect(live.getSnapshot().status).toBe('idle'));
  expect(upload).toHaveBeenCalledOnce();
  const report=upload.mock.calls[0]![2];
  expect(report).toMatchObject({outcome:'failed',timings:{relayOpenMs:expect.any(Number)}});
  expect(report.timings).not.toHaveProperty('readyMs');
  expect(report.timings).not.toHaveProperty('firstOutboundMs');
 });
 it('reports the relay lifecycle without WebRTC counters when the start authorizes enhanced diagnostics',async()=>{
  const client=transport();
  const start=client.startLiveRelay.getMockImplementation()!;
  const grantId=crypto.randomUUID();
  client.startLiveRelay.mockImplementationOnce(async(...args)=>({
    ...await start(...args),diagnostics:{enhanced_until:new Date(Date.now()+60_000).toISOString(),grant_id:grantId},
  }));
  const upload=vi.fn(async()=>{});
  const transportWithReports={...client,reportLiveDisconnect:upload};
  const {live,socket}=await call(transportWithReports);
  const owner=live.owner!;
  await live.startVideo();
  socket.text({type:'ended',end_code:'provider_error'});
  expect(upload).toHaveBeenCalledWith(sessionId,owner,expect.objectContaining({
    signal:'relay-ended',transport:'relay',video:'on',grantId,
    events:expect.arrayContaining([expect.objectContaining({kind:'camera',video:'on',rttMs:null,peer:null})]),
  }));
 });
 it('authenticates first, then streams microphone PCM16 at 16 kHz with the audio tag',async()=>{
  const {live,socket}=await call();
  expect(socket.url).toBe(`wss://api.test/client/v1/sessions/${sessionId}/live/${live.owner!.connectionId}/relay`);
  expect(JSON.parse(socket.sent[0] as string)).toEqual({type:'auth',token:'access-1',control_token:live.owner!.controlToken});
  expect(live.getSnapshot()).toMatchObject({status:'active',model:'gemini-live-1',transport:'relay',video:'off'});
  // 150 ms at 48 kHz becomes 2400 samples at 16 kHz: one 100 ms frame and one 50 ms frame.
  Context.current.speak(0.5,7200);
  const frames=socket.frames(0x01);
  expect(frames.map(frame=>frame.byteLength)).toEqual([3201,1601]);
  expect(new DataView(frames[0]!.buffer).getInt16(1,true)).toBe(16384);
  expect(getUserMedia).toHaveBeenCalledWith({audio:true});
 });
 it('stops capture immediately but keeps the authenticated socket until terminal usage can drain',async()=>{
  const {live,client,socket}=await call();
  await live.startVideo();
  client.stopLiveConnection.mockImplementation(()=>new Promise(()=>{}));
  const size=socket.sent.length;
  const stopped=live.stop();
  expect(microphone.stop).toHaveBeenCalled();expect(camera.stop).toHaveBeenCalled();
  await vi.waitFor(()=>expect(client.stopLiveConnection).toHaveBeenCalledOnce());
  expect(socket.close).not.toHaveBeenCalled();
  Context.current.speak(0.5,4800);
  socket.text({type:'transcript',role:'assistant',text:'after stop'});
  expect(live.getSnapshot().transcript).toHaveLength(0);
  expect(socket.sent).toHaveLength(size);
  socket.text({type:'ended',end_code:'user_stopped'});
  await stopped;
  expect(socket.close).toHaveBeenCalledOnce();
  expect(Socket.all).toHaveLength(1);
 });
 it.each(['timeout','error','disconnect'])('releases only the stopping relay after %s and never reconnects',async reason=>{
  vi.useFakeTimers();
  const {live,client,socket}=await call();
  client.stopLiveConnection.mockImplementation(()=>reason==='error'?Promise.reject(new Error('offline')):new Promise(()=>{}));
  const stopped=live.stop();
  if(reason==='disconnect')socket.drop(1006);
  await vi.advanceTimersByTimeAsync(15_001);
  await stopped;
  expect(socket.readyState).toBe(Socket.CLOSED);
  expect(Socket.all).toHaveLength(1);
  expect(client.stopLiveConnection).toHaveBeenCalledOnce();
  expect(microphone.stop).toHaveBeenCalled();
  live.stopWatchingClose();
 });
 it('stops sending audio while muted and tells the relay',async()=>{
  const {live,socket}=await call();
  live.setMuted(true);Context.current.speak(0.2,4800);
  expect(socket.frames(0x01)).toHaveLength(0);expect(microphone.enabled).toBe(false);
  expect(socket.json()).toContainEqual({type:'mute',muted:true});
  live.setMuted(false);Context.current.speak(0.2,4800);expect(socket.frames(0x01)).toHaveLength(1);
 });
 it('queues 24 kHz playback and flushes it immediately on interruption',async()=>{
  const {socket}=await call();
  socket.binary([0x01,...new Array(960).fill(0)]);socket.binary([0x01,...new Array(960).fill(0)]);
  const [first,second]=Context.current.sources;
  expect(first!.start).toHaveBeenCalledOnce();
  // The second chunk is scheduled to begin where the first (20 ms at 24 kHz) ends.
  expect(second!.start.mock.calls[0]![0]-first!.start.mock.calls[0]![0]).toBeCloseTo(0.02);
  socket.text({type:'interrupted'});
  expect(first!.stop).toHaveBeenCalled();expect(second!.stop).toHaveBeenCalled();
 });
 it('keeps the last two transcript turns from relay deltas',async()=>{
  const {live,socket}=await call();
  socket.text({type:'transcript',role:'user',text:'Hel'});socket.text({type:'transcript',role:'user',text:'lo'});
  socket.text({type:'transcript',role:'assistant',text:'Hi'});
  expect(live.getSnapshot().transcript.map(({role,text})=>({role,text}))).toEqual([{role:'user',text:'Hello'},{role:'assistant',text:'Hi'}]);
 });
 it('reconnects with the same connection and a fresh auth message after a drop',async()=>{
  vi.useFakeTimers();
  const {live,client,socket}=await call();
  socket.drop(1006);
  await vi.advanceTimersByTimeAsync(499);expect(Socket.all).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);expect(Socket.all).toHaveLength(2);
  Socket.last.open();
  expect(Socket.last.url).toBe(socket.url);
  expect(JSON.parse(Socket.last.sent[0] as string)).toMatchObject({type:'auth',token:'access-2',control_token:live.owner!.controlToken});
  Socket.last.text({type:'ready',video:'available',resumed:true});
  expect(live.getSnapshot()).toMatchObject({status:'active',error:null});expect(client.stopLiveConnection).not.toHaveBeenCalled();
 });
 it('gives up about 20 seconds after the drop and releases the call',async()=>{
  vi.useFakeTimers();
  const {live,client}=await call();
  client.getLiveConnection.mockImplementation(async()=>({enabled:true,transport:'relay',video:true,connection:connection(live.owner!)}));
  Socket.last.drop(1006);
  for(let elapsed=0;elapsed<21000;elapsed+=250){await vi.advanceTimersByTimeAsync(250);const socket=Socket.last;if(socket.readyState===Socket.CONNECTING)socket.drop(1006);}
  expect(Socket.all.length).toBeGreaterThan(4);
  await vi.waitFor(()=>expect(live.getSnapshot().status).toBe('idle'));
  expect(live.getSnapshot().error).toContain('lost');expect(client.stopLiveConnection).toHaveBeenCalledOnce();expect(microphone.stop).toHaveBeenCalled();
 });
 it('replaces a socket the server never accepts after 5 seconds',async()=>{
  vi.useFakeTimers();
  await call();
  Socket.last.drop(1006);await vi.advanceTimersByTimeAsync(500);
  const stalled=Socket.last;stalled.open();
  await vi.advanceTimersByTimeAsync(4999);expect(stalled.close).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);expect(stalled.close).toHaveBeenCalled();
 });
 it('waits for a slow model open once the server accepted the socket',async()=>{
  vi.useFakeTimers();
  const {live}=await call();
  Socket.last.drop(1006);await vi.advanceTimersByTimeAsync(500);
  const opening=Socket.last;opening.open();opening.text({type:'accepted'});
  // The server bounds a refused resume plus a fresh setup to about 14 seconds.
  await vi.advanceTimersByTimeAsync(14_000);
  expect(opening.close).not.toHaveBeenCalled();expect(Socket.all).toHaveLength(2);
  opening.text({type:'ready',video:'available',resumed:false});
  expect(live.getSnapshot()).toMatchObject({status:'active',error:null});
 });
 it('drops an accepted socket whose model never opens',async()=>{
  vi.useFakeTimers();
  await call();
  Socket.last.drop(1006);await vi.advanceTimersByTimeAsync(500);
  const opening=Socket.last;opening.open();opening.text({type:'accepted'});
  await vi.advanceTimersByTimeAsync(20_000);expect(opening.close).toHaveBeenCalled();
 });
 it('does not reconnect when the server refuses the relay',async()=>{
  vi.useFakeTimers();
  const {live}=await call();
  Socket.last.drop(4403);await vi.advanceTimersByTimeAsync(5000);
  expect(Socket.all).toHaveLength(1);expect(live.getSnapshot().status).toBe('idle');
 });
 it('reports the final relay error without exposing provider text or requesting a second stop',async()=>{
  const {live,client,socket}=await call();
  const report=vi.fn();live.onDisconnect(report);
  socket.text({type:'ended',end_code:'provider_error',message:'private'});
  await vi.waitFor(()=>expect(live.getSnapshot().status).toBe('idle'));
  expect(report).toHaveBeenCalledOnce();
  expect(report).toHaveBeenCalledWith(expect.objectContaining({signal:'relay-ended',transport:'relay',endCode:'provider_error',peer:null}));
  expect(JSON.stringify(report.mock.calls)).not.toContain('private');
  expect(client.stopLiveConnection).not.toHaveBeenCalled();
 });
 it('stops locally when the server ends the call',async()=>{
  const {live,client,socket}=await call();
  socket.text({type:'ended',end_code:'silence_timeout'});
  await vi.waitFor(()=>expect(live.getSnapshot().status).toBe('idle'));
  expect(live.getSnapshot().error).toBeNull();expect(client.stopLiveConnection).not.toHaveBeenCalled();
  expect(microphone.stop).toHaveBeenCalled();expect(live.owner).toBeUndefined();
 });
});

describe('camera',()=>{
 it('publishes requested video while waiting for microphone access and honors cancellation',async()=>{
  const client=transport(),live=new CaltraLive(client,sessionId,()=>{});
  const grant=Promise.withResolvers<ReturnType<typeof makeStream>>();
  getUserMedia.mockReturnValueOnce(grant.promise);
  await live.refresh();
  const start=live.start({video:true});
  expect(live.getSnapshot()).toMatchObject({status:'connecting',video:'starting',videoStream:null});
  live.stopVideo();
  live.setMuted(true);
  grant.resolve(makeStream(microphone));
  await start;
  await vi.waitFor(()=>expect(Socket.all).toHaveLength(1));
  Socket.last.open();Socket.last.text({type:'ready',video:'available',resumed:false});
  expect(getUserMedia).toHaveBeenCalledOnce();
  expect(live.getSnapshot()).toMatchObject({video:'off',muted:true});
  expect(microphone.enabled).toBe(false);
  await live.stop();
 });
 it('keeps voice running when the camera is refused',async()=>{
  cameraAnswer=async()=>{throw new DOMException('denied','NotAllowedError');};
  const {live,socket}=await call(undefined,{video:true});
  await vi.waitFor(()=>expect(live.getSnapshot().videoError).toBe('denied'));
  expect(live.getSnapshot()).toMatchObject({status:'active',video:'off',videoStream:null});
  Context.current.speak(0.2,4800);expect(socket.frames(0x01)).toHaveLength(1);
 });
 it('reports a typed reason for each camera problem and clears it on the next attempt',async()=>{
  const {live}=await call();
  cameraAnswer=async()=>{throw new DOMException('busy','NotReadableError');};
  await live.startVideo();expect(live.getSnapshot()).toMatchObject({video:'off',videoError:'failed'});
  let answer!:()=>void;cameraAnswer=()=>new Promise(resolve=>{answer=()=>resolve(makeStream(camera));});
  const starting=live.startVideo();expect(live.getSnapshot()).toMatchObject({video:'starting',videoError:null});
  await vi.waitFor(()=>expect(answer).toBeDefined());answer();await starting;
  expect(live.getSnapshot()).toMatchObject({video:'on',videoError:null});
  getUserMedia.mockRejectedValueOnce(new DOMException('none','OverconstrainedError'));
  await live.switchCamera();expect(live.getSnapshot()).toMatchObject({video:'on',videoError:'switch-failed'});
  const ended=camera.addEventListener.mock.calls.find(([type])=>type==='ended')![1] as ()=>void;
  ended();expect(live.getSnapshot()).toMatchObject({video:'off',videoError:'stopped'});
 });
 it('keeps no camera found until a camera is connected, then lets video start without a new call',async()=>{
  const devices:{kind:string}[]=[{kind:'audioinput'}];
  const listeners=new Set<()=>void>();
  const mediaDevices={getUserMedia,enumerateDevices:vi.fn(async()=>devices),
   addEventListener:vi.fn((_type:string,listener:()=>void)=>listeners.add(listener)),removeEventListener:vi.fn((_type:string,listener:()=>void)=>listeners.delete(listener))};
  vi.stubGlobal('navigator',{mediaDevices});
  cameraAnswer=async()=>{throw new DOMException('none','NotFoundError');};
  const {live}=await call(undefined,{video:true});
  // Start with video connects voice and ends in the no-camera state.
  await vi.waitFor(()=>expect(live.getSnapshot().videoError).toBe('not-found'));
  expect(live.getSnapshot()).toMatchObject({status:'active',video:'off'});
  expect(mediaDevices.addEventListener).toHaveBeenCalledOnce();expect(mediaDevices.addEventListener.mock.calls[0]![0]).toBe('devicechange');
  // A device change without a camera keeps the state.
  await Promise.all([...listeners].map(listener=>listener()));
  expect(live.getSnapshot().videoError).toBe('not-found');
  devices.push({kind:'videoinput'});
  await Promise.all([...listeners].map(listener=>listener()));
  expect(live.getSnapshot().videoError).toBeNull();expect(listeners.size).toBe(0);
  cameraAnswer=async()=>makeStream(camera);
  await live.startVideo();expect(live.getSnapshot()).toMatchObject({video:'on',videoError:null});
 });
 it('removes the camera watch when the call ends and starts the next call clean',async()=>{
  const listeners=new Set<()=>void>();
  const mediaDevices={getUserMedia,enumerateDevices:vi.fn(async()=>[]),
   addEventListener:vi.fn((_type:string,listener:()=>void)=>listeners.add(listener)),removeEventListener:vi.fn((_type:string,listener:()=>void)=>listeners.delete(listener))};
  vi.stubGlobal('navigator',{mediaDevices});
  cameraAnswer=async()=>{throw new DOMException('none','NotFoundError');};
  const {live}=await call();
  await live.startVideo();await live.startVideo();
  expect(live.getSnapshot().videoError).toBe('not-found');expect(listeners.size).toBe(1);
  await live.stop();
  expect(listeners.size).toBe(0);expect(mediaDevices.removeEventListener).toHaveBeenCalledWith('devicechange',expect.any(Function));
  expect(live.getSnapshot()).toMatchObject({status:'idle',videoError:null});
  await live.start();
  expect(live.getSnapshot().videoError).toBeNull();
  await live.stop();
 });
 it('connects without waiting for the camera answer',async()=>{
  cameraAnswer=()=>new Promise(()=>undefined);
  const {live}=await call(undefined,{video:true});
  expect(live.getSnapshot()).toMatchObject({status:'active',video:'starting'});
 });
 it('releases a camera granted after the call stopped',async()=>{
  let grant!:()=>void;cameraAnswer=()=>new Promise(resolve=>{grant=()=>resolve(makeStream(camera));});
  const {live}=await call(undefined,{video:true});
  await vi.waitFor(()=>expect(grant).toBeDefined());
  await live.stop();grant();
  await vi.waitFor(()=>expect(camera.stop).toHaveBeenCalled());
  expect(live.getSnapshot()).toMatchObject({status:'idle',video:'off',videoStream:null});
 });
 it('stops the camera track when video stops and when the call ends',async()=>{
  const {live,socket}=await call();
  await live.startVideo();
  expect(live.getSnapshot()).toMatchObject({video:'on',canSwitchCamera:true});expect(live.getSnapshot().videoStream).not.toBeNull();
  expect(socket.json()).toContainEqual({type:'video',enabled:true});
  live.stopVideo();
  expect(camera.stop).toHaveBeenCalledOnce();expect(socket.json()).toContainEqual({type:'video',enabled:false});
  expect(live.getSnapshot()).toMatchObject({video:'off',videoStream:null});
  await live.startVideo();await live.stop();
  expect(camera.stop).toHaveBeenCalledTimes(2);expect(live.getSnapshot().video).toBe('off');
 });
 it('resumes video after a reconnect without asking for the camera again',async()=>{
  vi.useFakeTimers();
  const {live}=await call();
  await live.startVideo();
  await vi.advanceTimersByTimeAsync(1000);expect(Socket.last.frames(0x02)).toHaveLength(1);
  Socket.last.drop(1006);await vi.advanceTimersByTimeAsync(500);
  Socket.last.open();Socket.last.text({type:'ready',video:'available',resumed:true});
  expect(Socket.last.json()).toContainEqual({type:'video',enabled:true});
  await vi.advanceTimersByTimeAsync(1000);
  expect(Socket.last.frames(0x02)).toHaveLength(1);
  expect(Socket.last.frames(0x02)[0]!.slice(1)).toEqual(new Uint8Array([0xff,0xd8,0xff,0xd9]));
  expect(getUserMedia.mock.calls.filter(([constraints])=>constraints.video)).toHaveLength(1);
  expect(live.getSnapshot().video).toBe('on');
 });
 it('mutes the microphone without touching video',async()=>{
  vi.useFakeTimers();
  const {live,socket}=await call();
  await live.startVideo();live.setMuted(true);
  await vi.advanceTimersByTimeAsync(1000);Context.current.speak(0.2,4800);
  expect(live.getSnapshot()).toMatchObject({muted:true,video:'on'});
  expect(socket.frames(0x02)).toHaveLength(1);expect(socket.frames(0x01)).toHaveLength(0);
  live.stopVideo();expect(live.getSnapshot().muted).toBe(true);expect(microphone.stop).not.toHaveBeenCalled();
 });
 it('marks video unavailable when the relay reports no video',async()=>{
  const client=transport();const live=new CaltraLive(client,sessionId,()=>{});await live.refresh();await live.start({video:true});
  await vi.waitFor(()=>expect(Socket.all).toHaveLength(1));
  Socket.last.open();Socket.last.text({type:'ready',video:'unavailable',resumed:false});
  expect(live.getSnapshot().video).toBe('unavailable');
  await vi.waitFor(()=>expect(camera.stop).toHaveBeenCalled());
  await live.startVideo();expect(getUserMedia.mock.calls.filter(([constraints])=>constraints.video)).toHaveLength(1);
 });
 it('uses the pinned camera policy even when the earlier runtime read disabled it',async()=>{
  const {live}=await call(transport({transport:'relay',video:false,model:'gemini-live-1'}),{video:true});
  await vi.waitFor(()=>expect(live.getSnapshot()).toMatchObject({status:'active',video:'on'}));
  expect(getUserMedia.mock.calls.filter(([constraints])=>constraints.video)).toHaveLength(1);
  await live.stop();
 });
});

describe('compatibility',()=>{
 it('skips the camera when an older WebRTC runtime has video disabled',async()=>{
  vi.stubGlobal('RTCPeerConnection',class extends EventTarget {iceGatheringState='complete';localDescription={sdp:'v=0\r\na=candidate:1 1 udp 2122260223 192.0.2.1 54321 typ host\r\n'};createDataChannel(){return {close:vi.fn()};}addTrack(){}async createOffer(){return {};}async setLocalDescription(){}async setRemoteDescription(){}close(){}});
  vi.stubGlobal('Audio',class {play=async()=>undefined;pause(){}});
  const client=transport({transport:'webrtc',video:false,model:'gpt-live-1.1'});
  const live=new CaltraLive(client,sessionId,()=>{});await live.refresh();
  expect(live.getSnapshot()).toMatchObject({video:'unavailable',model:'gpt-live-1.1'});
  await live.start({video:true});
  expect(client.startLiveConnection).toHaveBeenCalledOnce();expect(client.startLiveRelay).not.toHaveBeenCalled();
  expect(getUserMedia).toHaveBeenCalledTimes(1);expect(getUserMedia).toHaveBeenCalledWith({audio:true});
  await live.startVideo();expect(getUserMedia).toHaveBeenCalledTimes(1);
  await live.stop();
 });
 it('reads responses from servers that predate relay calls',async()=>{
  expect(LiveResponseSchema.parse({enabled:true,connection:null})).toEqual({enabled:true,connection:null});
  const client=transport({});const live=new CaltraLive(client,sessionId,()=>{});await live.refresh();
  expect(live.getSnapshot()).toMatchObject({enabled:true,transport:null,model:null,video:'unavailable'});
 });
 it('advertises both transports and resolves the relay URL without secrets',async()=>{
  const headers:Headers[]=[];
  const bodies:unknown[]=[];
  const client=new CaltraClient({apiUrl:'https://api.example.test/base/',authorizationCodeProvider:async()=>'code',fetch:async(input,init)=>{
   if(String(input).endsWith('/auth/authenticate'))return Response.json({client_token:'token',expires_at:new Date(Date.now()+600000).toISOString(),refresh_after:new Date(Date.now()+500000).toISOString()});
   headers.push(new Headers(init?.headers));
   if(init?.body)bodies.push(JSON.parse(String(init.body)));
   return Response.json({enabled:true,connection:null,transport:'relay',video:true,model:'gemini-live-1'});
  }});
  expect(await client.getLiveConnection(sessionId)).toMatchObject({transport:'relay',video:true,model:'gemini-live-1'});
  await client.startLiveRelay(sessionId,{connectionId:'c',controlToken:'t'.repeat(64)});
  await client.startLiveRelay(sessionId,{connectionId:'c',controlToken:'t'.repeat(64)},undefined,undefined,{decisionPhotos:true,parallelPhotoCommands:true});
  await client.startLiveConnection(sessionId,{connectionId:'c',controlToken:'t'.repeat(64)},'offer');
  await client.startLiveConnection(sessionId,{connectionId:'c',controlToken:'t'.repeat(64)},'offer',undefined,undefined,{decisionPhotos:true});
  await client.startLiveConnection(sessionId,{connectionId:'c',controlToken:'t'.repeat(64)},'offer',undefined,undefined,{decisionPhotos:true,parallelPhotoCommands:true});
  await client.startLiveConnection(sessionId,{connectionId:'c',controlToken:'t'.repeat(64)},'offer',undefined,undefined,{photoOnFirstSilentDelegation:true});
  expect(headers.map(header=>header.get('x-caltra-live-transports'))).toEqual([
   'webrtc, relay','webrtc, relay, photo-capture-v1',
   'webrtc, relay, photo-capture-v1, photo-decision-v1, photo-command-v2',
   'webrtc, relay, photo-capture-v1',
   'webrtc, relay, photo-capture-v1, photo-decision-v1',
   'webrtc, relay, photo-capture-v1, photo-decision-v1, photo-command-v2',
   'webrtc, relay, photo-capture-v1',
  ]);
  expect(bodies).toEqual([
   {connection_id:'c',transport:'relay'},
   {connection_id:'c',transport:'relay'},
   {connection_id:'c',sdp_offer:'offer'},
   {connection_id:'c',sdp_offer:'offer'},
   {connection_id:'c',sdp_offer:'offer'},
   {connection_id:'c',sdp_offer:'offer',photo_on_first_silent_delegation:true},
  ]);
  const access=await client.getLiveRelayAccess(`/client/v1/sessions/${sessionId}/live/c/relay`);
  expect(access).toEqual({url:`wss://api.example.test/base/client/v1/sessions/${sessionId}/live/c/relay`,token:'token'});
  await expect(client.getLiveRelayAccess('https://evil.test/relay')).rejects.toThrow('invalid');
 });
});
