"use client";
import { useAui } from "@assistant-ui/react";
import { ArrowUpIcon, LoaderCircleIcon, MicIcon, SquareIcon, XIcon } from "lucide-react";
import { Component, createContext, createRef, useContext, useEffect, useState } from "react";
import type { CaltraClient } from "@caltra/client";
import { Button } from "./upstream/components/ui/button.js";
import { DictationWaveform } from "./dictation_waveform.js";

type DictationAccess = { client: CaltraClient; sessionId: string };

type Props = DictationAccess & { insert(text: string, send: boolean): boolean };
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
  private sendWhenReady = false;
  private readonly container = createRef<HTMLDivElement>();
  private readonly activeBar = createRef<HTMLDivElement>();
  private scope: Element | null = null;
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
    return <CaltraDictation {...access} insert={(text, send) => {
      const composer = api.composer();
      const draft = composer.getState().text;
      composer.setText(draft && !/\s$/u.test(draft) ? `${draft} ${text}` : draft + text);
      if (!send) return true;
      if (!composer.getState().canSend) return false;
      composer.send();
      return true;
    }} />;
  }

  componentDidMount(): void {
    this.scope = this.container.current?.closest(".aui-composer-root, [data-caltra-dictation-scope]") ?? null;
    this.scope?.addEventListener("keydown", this.handleEnter, true);
  }

  componentDidUpdate(_previousProps: Props, previousState: State): void {
    // When the mic is replaced by the recording controls, keep the keyboard in the composer.
    if (previousState.phase !== "recording" && this.state.phase === "recording" && document.activeElement === document.body) {
      this.activeBar.current?.focus();
    }
  }

  componentWillUnmount(): void {
    this.scope?.removeEventListener("keydown", this.handleEnter, true);
    this.release();
  }

  render() {
    const { phase, seconds, error } = this.state;
    const stream = phase === "recording" ? this.recording?.stream : undefined;
    const active = phase !== "idle";
    return <div ref={this.container} data-caltra-dictation-active={active ? phase : undefined}
      className={active ? "flex w-full min-w-0 flex-1" : "flex min-w-0 flex-wrap items-center gap-1.5"}>
      {active ? <div ref={this.activeBar} role="group" aria-label="Dictation recording" tabIndex={-1}
        className="flex min-h-10 w-full min-w-0 items-center gap-1 rounded-lg border border-foreground/15 bg-muted/70 px-1.5 outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <Button aria-label="Cancel dictation" title="Cancel dictation" type="button" size="icon" variant="ghost"
          className="size-8 shrink-0 rounded-md text-muted-foreground" onClick={this.cancel}><XIcon className="size-4" /></Button>
        {stream ? <>
          <DictationWaveform stream={stream} />
          <span className="shrink-0 px-1 text-[11px] tabular-nums text-muted-foreground" aria-label="Recording time" title="10-minute recording limit">
            {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
          </span>
          <span role="status" className="sr-only">Recording</span>
          <Button aria-label="Stop dictation" title="Stop and keep as draft" type="button" size="icon" variant="ghost"
            className="size-8 shrink-0 rounded-md text-destructive" onClick={this.stop}><SquareIcon className="size-3 fill-current" /></Button>
          <Button aria-label="Send dictation" title="Transcribe and send" type="button" size="icon"
            className="size-8 shrink-0 rounded-md" onClick={this.send}><ArrowUpIcon className="size-4" /></Button>
        </> : <span role="status" className="flex min-w-0 flex-1 items-center gap-2 text-xs text-muted-foreground">
          <LoaderCircleIcon className="size-4 shrink-0 animate-spin motion-reduce:animate-none" />
          {phase === "transcribing" ? "Transcribing…" : "Waiting for microphone…"}
        </span>}
      </div> : <>
        <Button aria-label="Dictate" title="Dictate" type="button" size="icon" variant="ghost"
          className="size-8 shrink-0 rounded-md text-muted-foreground" onClick={this.start}><MicIcon className="size-4" /></Button>
        {error && <span role="alert" className="basis-full text-xs text-destructive">{error}</span>}
      </>}
    </div>;
  }

  private handleEnter = (event: Event): void => {
    if (!(event instanceof KeyboardEvent) || this.state.phase === "idle" || event.key !== "Enter"
      || event.isComposing || event.keyCode === 229 || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return;
    const target = event.target;
    if (!(target instanceof Element) || (target !== this.activeBar.current && !target.matches(".aui-composer-input"))) return;
    // The native composer must not submit the old draft while transcription is still pending.
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat && this.state.phase === "recording") this.send();
  };

  private start = async (): Promise<void> => {
    if (this.cancellation) return;
    const cancellation = new AbortController();
    this.cancellation = cancellation;
    this.sendWhenReady = false;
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
        void this.transcribe(new Blob(chunks, { type }), cancellation.signal, this.sendWhenReady);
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

  private stop = (): void => this.finish(false);

  private send = (): void => this.finish(true);

  private finish(send: boolean): void {
    const recorder = this.recording;
    if (!recorder || recorder.state === "inactive") return;
    this.sendWhenReady = send;
    this.setState({ phase: "transcribing" });
    this.releaseRecording();
  }

  private async transcribe(audio: Blob, signal: AbortSignal, send: boolean): Promise<void> {
    try {
      // A device can stop the stream by itself, such as when its microphone is disconnected.
      this.releaseRecording();
      this.setState({ phase: "transcribing" });
      if (!audio.size) throw new Error("No audio was recorded. Try again.");
      const { text } = await this.props.client.transcribeDictation(this.props.sessionId, audio, signal);
      if (signal.aborted) return;
      if (!text.trim()) throw new Error("No speech was transcribed. Try again.");
      const submitted = this.props.insert(text, send);
      if ((!send || !submitted) && (document.activeElement === document.body || this.activeBar.current?.contains(document.activeElement))) {
        this.scope?.querySelector<HTMLElement>(".aui-composer-input")?.focus();
      }
      this.release();
      this.setState({ phase: "idle", error: submitted ? null : "Your transcript is in the draft. Send it when the composer is ready." });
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
