"use client";
import { useAui } from "@assistant-ui/react";
import { LoaderCircleIcon, MicIcon, SquareIcon, XIcon } from "lucide-react";
import { Component, createContext, useContext, useEffect, useState } from "react";
import type { CaltraClient } from "@caltra/client";
import { Button } from "./upstream/components/ui/button.js";

type DictationAccess = { client: CaltraClient; sessionId: string };
type Props = DictationAccess & { insert(text: string): void };
type State = {
  phase: "idle" | "permission" | "recording" | "transcribing";
  seconds: number;
  error: string | null;
};

/** Records one clip at a time and adds only its transcript to the assistant-ui draft. */
export class CaltraDictation extends Component<Props, State> {
  static readonly Access = createContext<DictationAccess | null>(null);
  static readonly recordingLimitMs = 10 * 60 * 1000;
  private recording: MediaRecorder | undefined;
  private cancellation: AbortController | undefined;
  private timer: number | undefined;
  private cutoff: number | undefined;
  private deadline = 0;
  state: State = { phase: "idle", seconds: 0, error: null };

  static Control() {
    const access = useContext(CaltraDictation.Access);
    const api = useAui();
    const [enabledForSession, setEnabledForSession] = useState<string>();
    const client = access?.client;
    const sessionId = access?.sessionId;
    useEffect(() => {
      if (!client || !sessionId) {
        setEnabledForSession(undefined);
        return;
      }
      let controller: AbortController | undefined;
      const refresh = () => {
        controller?.abort();
        const request = new AbortController();
        controller = request;
        void client.getDictationSettings(sessionId, request.signal)
          .then(({ enabled }) => { if (!request.signal.aborted) setEnabledForSession(enabled ? sessionId : undefined); })
          .catch(() => { if (!request.signal.aborted) setEnabledForSession(undefined); });
      };
      refresh();
      window.addEventListener("focus", refresh);
      return () => {
        controller?.abort();
        window.removeEventListener("focus", refresh);
      };
    }, [client, sessionId]);
    if (!access || enabledForSession !== sessionId || typeof MediaRecorder === "undefined" || !navigator.mediaDevices?.getUserMedia) return null;
    return <CaltraDictation {...access} insert={(text) => {
      const composer = api.composer();
      const draft = composer.getState().text;
      composer.setText(draft && !/\s$/u.test(draft) ? `${draft} ${text}` : draft + text);
    }} />;
  }

  componentWillUnmount(): void { this.release(); }

  render() {
    const { phase, seconds, error } = this.state;
    const recording = phase === "recording";
    const pending = phase === "permission" || phase === "transcribing";
    const label = recording ? "Stop dictation" : phase === "transcribing" ? "Transcribing" : "Dictate";
    return <div className="flex min-w-0 flex-wrap items-center gap-1.5">
      <Button aria-label={label} title={label} type="button" size="icon" variant="ghost"
        className={`size-8 shrink-0 rounded-full ${recording ? "text-destructive" : "text-muted-foreground"}`}
        disabled={pending} onClick={recording ? this.stop : this.start}>
        {recording ? <SquareIcon className="size-3 fill-current" /> : pending
          ? <LoaderCircleIcon className="size-4 animate-spin motion-reduce:animate-none" /> : <MicIcon className="size-4" />}
      </Button>
      {recording && <span className="text-xs tabular-nums" aria-label="Recording time">
        {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")} / 10:00
      </span>}
      <span role="status" className={phase === "transcribing" ? "text-xs text-muted-foreground" : "sr-only"}>
        {recording ? "Recording" : phase === "transcribing" ? "Transcribing…" : phase === "permission" ? "Waiting for microphone permission" : ""}
      </span>
      {phase !== "idle" && <Button aria-label="Cancel dictation" title="Cancel dictation" type="button" size="icon"
        variant="ghost" className="size-8 shrink-0 rounded-full text-muted-foreground" onClick={this.cancel}><XIcon className="size-4" /></Button>}
      {error && <span role="alert" className="basis-full text-xs text-destructive">{error}</span>}
    </div>;
  }

  private start = async (): Promise<void> => {
    if (this.cancellation) return;
    const cancellation = new AbortController();
    this.cancellation = cancellation;
    this.setState({ phase: "permission", seconds: 0, error: null });
    let stream: MediaStream | undefined;
    try {
      const mimeType = ["audio/webm;codecs=opus", "audio/mp4", "audio/ogg;codecs=opus"].find(type => MediaRecorder.isTypeSupported(type));
      if (!mimeType) {
        this.fail("This browser does not support a dictation recording format.");
        return;
      }
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (cancellation.signal.aborted) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      const recorder = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 64_000 });
      this.recording = recorder;
      const chunks: Blob[] = [];
      recorder.ondataavailable = ({ data }) => { if (data.size) chunks.push(data); };
      recorder.onstop = () => {
        if (cancellation.signal.aborted) return;
        const type = (recorder.mimeType || mimeType).split(";")[0];
        void this.transcribe(new Blob(chunks, { type }), cancellation.signal);
      };
      recorder.onerror = () => { if (!cancellation.signal.aborted) this.fail("Recording failed. Try again."); };
      recorder.start(1000);
      this.deadline = performance.now() + CaltraDictation.recordingLimitMs;
      this.timer = window.setInterval(this.tick, 1000);
      this.cutoff = window.setTimeout(this.stop, CaltraDictation.recordingLimitMs);
      document.addEventListener("visibilitychange", this.tick);
      this.setState({ phase: "recording" });
    } catch {
      stream?.getTracks().forEach(track => track.stop());
      if (!cancellation.signal.aborted) this.fail("Could not access the microphone. Check your browser permissions.");
    }
  };

  private tick = (): void => {
    const remaining = this.deadline - performance.now();
    if (remaining <= 0) this.stop();
    else this.setState({ seconds: Math.floor((CaltraDictation.recordingLimitMs - remaining) / 1000) });
  };

  private stop = (): void => {
    const recorder = this.recording;
    if (!recorder || recorder.state === "inactive") return;
    this.setState({ phase: "transcribing" });
    this.releaseRecording();
  };

  private async transcribe(audio: Blob, signal: AbortSignal): Promise<void> {
    try {
      // A device can stop the stream by itself, such as when its microphone is disconnected.
      this.releaseRecording();
      this.setState({ phase: "transcribing" });
      if (!audio.size) throw new Error("No audio was recorded. Try again.");
      const { text } = await this.props.client.transcribeDictation(this.props.sessionId, audio, signal);
      if (signal.aborted) return;
      if (!text.trim()) throw new Error("No speech was transcribed. Try again.");
      this.props.insert(text);
      this.cancel();
    } catch (error) {
      if (!signal.aborted) this.fail(error instanceof Error ? error.message : "Could not transcribe. Try again.");
    }
  }

  private cancel = (): void => { this.release(); this.setState({ phase: "idle", error: null }); };

  private fail(error: string): void {
    this.release();
    this.setState({ phase: "idle", error });
  }

  private release(): void {
    this.cancellation?.abort();
    this.cancellation = undefined;
    this.releaseRecording();
  }

  private releaseRecording(): void {
    document.removeEventListener("visibilitychange", this.tick);
    window.clearTimeout(this.cutoff);
    window.clearInterval(this.timer);
    this.cutoff = undefined;
    this.timer = undefined;
    const recorder = this.recording;
    this.recording = undefined;
    if (!recorder) return;
    if (recorder.state !== "inactive") recorder.stop();
    recorder.stream.getTracks().forEach(track => track.stop());
  }
}
