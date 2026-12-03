"use client";
import { Component, createRef } from "react";

/** Draws the microphone's recent RMS levels, with newer samples entering from the left. */
export class DictationWaveform extends Component<{ stream: MediaStream }> {
  private readonly canvas = createRef<HTMLCanvasElement>();
  private readonly levels: number[] = Array(36).fill(0);
  private audio?: AudioContext;
  private frame?: number;

  componentDidMount(): void {
    this.draw();
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    try {
      const audio = new AudioContext();
      this.audio = audio;
      const analyser = audio.createAnalyser();
      analyser.fftSize = 1024;
      // Connect only to the analyser. Dictation never plays the microphone back.
      audio.createMediaStreamSource(this.props.stream).connect(analyser);
      const samples = new Float32Array(analyser.fftSize);
      let lastSample = -Infinity;
      const update = (time: number) => {
        if (time - lastSample >= 42) {
          lastSample = time;
          analyser.getFloatTimeDomainData(samples);
          const rms = Math.sqrt(samples.reduce((power, sample) => power + sample * sample, 0) / samples.length);
          this.levels.pop();
          this.levels.unshift(Math.min(1, rms * 5));
          this.draw();
        }
        this.frame = window.requestAnimationFrame(update);
      };
      void audio.resume().catch(() => undefined);
      this.frame = window.requestAnimationFrame(update);
    } catch {
      // Recording remains available if the browser cannot analyse the microphone stream.
      this.release();
    }
  }

  componentWillUnmount(): void { this.release(); }

  private release(): void {
    if (this.frame !== undefined) window.cancelAnimationFrame(this.frame);
    void this.audio?.close().catch(() => undefined);
    this.frame = undefined;
    this.audio = undefined;
  }

  render() {
    return <canvas aria-hidden="true" ref={this.canvas} width={288} height={44}
      className="block h-[22px] w-full min-w-0 flex-1 text-primary motion-reduce:opacity-70" />;
  }

  private draw(): void {
    const canvas = this.canvas.current;
    const context = canvas?.getContext("2d");
    if (!canvas || !context) return;
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = window.getComputedStyle(canvas).color;
    const step = canvas.width / this.levels.length;
    for (const [index, level] of this.levels.entries()) {
      const height = 3 + level * (canvas.height - 5);
      context.globalAlpha = 0.27 + 0.65 * level;
      context.fillRect(index * step + 1, (canvas.height - height) / 2, step - 3, height);
    }
  }
}

