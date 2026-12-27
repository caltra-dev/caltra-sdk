import { CaltraPcmResampler } from './live_resampler.js';

/** Capture worklet: copies microphone blocks to the main thread, where they are resampled. */
const captureWorklet = `class CaltraPcmCapture extends AudioWorkletProcessor {
  constructor(){super();this.buffer=new Float32Array(2048);this.length=0;}
  process(inputs){const channel=inputs[0]&&inputs[0][0];if(!channel)return true;
    for(let i=0;i<channel.length;i++){this.buffer[this.length++]=channel[i];
      if(this.length===this.buffer.length){this.port.postMessage(this.buffer.slice(0));this.length=0;}}
    return true;}
}
registerProcessor('caltra-pcm-capture',CaltraPcmCapture);`;

/**
 * Owns the relay transport's Web Audio graph: microphone capture as 16 kHz PCM16 for the
 * provider, and gapless playback of the provider's 24 kHz PCM16. Playback is a queue of
 * scheduled buffers so an interruption can stop every queued buffer at once. It also exposes
 * input and output levels for the call's voice meter. Capture prefers an AudioWorklet and falls
 * back to a ScriptProcessor when the host page's policy blocks worklet modules.
 */
export class CaltraLivePcmAudio {
  static readonly inputRate = 16_000;
  static readonly outputRate = 24_000;
  private context?: AudioContext;
  private capture?: AudioNode;
  private sink?: GainNode;
  private output?: GainNode;
  private inputMeter?: AnalyserNode;
  private outputMeter?: AnalyserNode;
  private resampler?: CaltraPcmResampler;
  private readonly queued = new Set<AudioBufferSourceNode>();
  private nextStart = 0;
  private sending = false;
  private closed = false;

  constructor(private readonly onPcm: (pcm: Int16Array) => void) {}

  /** Builds the graph for a granted microphone stream. Returns false when the browser has no Web Audio. */
  async start(stream: MediaStream): Promise<boolean> {
    if (typeof AudioContext === 'undefined') return false;
    const context = new AudioContext();this.context = context;
    this.resampler = new CaltraPcmResampler(context.sampleRate, CaltraLivePcmAudio.inputRate);
    const source = context.createMediaStreamSource(stream);
    this.inputMeter = context.createAnalyser();this.inputMeter.fftSize = 256;source.connect(this.inputMeter);
    // Capture nodes must reach the destination to keep running; a silent gain avoids local echo.
    this.sink = context.createGain();this.sink.gain.value = 0;this.sink.connect(context.destination);
    this.output = context.createGain();this.outputMeter = context.createAnalyser();this.outputMeter.fftSize = 256;
    this.output.connect(this.outputMeter);this.output.connect(context.destination);
    try {
      if (!context.audioWorklet || typeof AudioWorkletNode === 'undefined') throw new Error('AudioWorklet unavailable');
      const url = URL.createObjectURL(new Blob([captureWorklet], { type: 'text/javascript' }));
      try { await context.audioWorklet.addModule(url); } finally { URL.revokeObjectURL(url); }
      if (this.closed) return false;
      const node = new AudioWorkletNode(context, 'caltra-pcm-capture');
      node.port.onmessage = event => this.captured(event.data as Float32Array);
      this.capture = node;
    } catch {
      if (this.closed) return false;
      const processor = context.createScriptProcessor(2048, 1, 1);
      processor.onaudioprocess = event => this.captured(event.inputBuffer.getChannelData(0));
      this.capture = processor;
    }
    source.connect(this.capture);this.capture.connect(this.sink);
    return true;
  }

  /** Muting stops sending frames; the relay keeps the provider session alive on its own. */
  setSending(sending: boolean): void { this.sending = sending; }

  /** Resumes a context the browser suspended for autoplay. Returns whether playback can be heard. */
  async resume(): Promise<boolean> {
    const context = this.context;
    if (!context) return true;
    try { await context.resume(); } catch { /* The state check below reports the outcome. */ }
    // Hangup can close and release the context while the browser is resuming it.
    return this.context === context && context.state === 'running';
  }

  /** Queues one 24 kHz PCM16 little-endian chunk directly after the previous one. */
  play(bytes: Uint8Array): void {
    const context = this.context, output = this.output;
    if (!context || !output || bytes.byteLength < 2) return;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength - (bytes.byteLength % 2));
    const samples = new Float32Array(view.byteLength / 2);
    for (let index = 0; index < samples.length; index++) samples[index] = view.getInt16(index * 2, true) / 0x8000;
    const buffer = context.createBuffer(1, samples.length, CaltraLivePcmAudio.outputRate);
    buffer.getChannelData(0).set(samples);
    const source = context.createBufferSource();source.buffer = buffer;source.connect(output);
    // A small lead absorbs network jitter when playback restarts from an empty queue.
    this.nextStart = Math.max(this.nextStart, context.currentTime + 0.04);
    source.start(this.nextStart);this.nextStart += buffer.duration;
    this.queued.add(source);source.onended = () => this.queued.delete(source);
  }

  /** Stops queued model speech immediately, as required when the caller interrupts. */
  flush(): void {
    for (const source of this.queued) { try { source.stop(); } catch { /* Already finished. */ } }
    this.queued.clear();this.nextStart = 0;
  }

  get playing(): boolean { return this.queued.size > 0; }

  levels(muted: boolean): { input: number; output: number } {
    return { input: muted || !this.inputMeter ? 0 : CaltraLivePcmAudio.level(this.inputMeter), output: this.outputMeter ? CaltraLivePcmAudio.level(this.outputMeter) : 0 };
  }

  close(): void {
    this.closed = true;this.sending = false;this.flush();
    if (this.capture && 'port' in this.capture) (this.capture as AudioWorkletNode).port.onmessage = null;
    if (this.capture && 'onaudioprocess' in this.capture) (this.capture as ScriptProcessorNode).onaudioprocess = null;
    this.capture?.disconnect();this.capture = undefined;
    void this.context?.close().catch(() => undefined);this.context = undefined;
  }

  private captured(block: Float32Array): void {
    if (!this.sending || !this.resampler) return;
    const pcm = this.resampler.push(block);
    if (pcm.length) this.onPcm(pcm);
  }

  private static level(analyser: AnalyserNode): number {
    const samples = new Uint8Array(analyser.fftSize);
    analyser.getByteTimeDomainData(samples);
    const sum = samples.reduce((total, value) => total + ((value - 128) / 128) ** 2, 0);
    return Math.min(1, Math.sqrt(sum / samples.length) * 4);
  }
}
