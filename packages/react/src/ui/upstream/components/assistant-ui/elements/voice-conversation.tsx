"use client";

import { useEffect, useId, useRef, useState, type ComponentProps, type MouseEvent, type PointerEvent, type ReactNode } from "react";
import { MicIcon, MicOffIcon, PhoneOffIcon, SwitchCameraIcon, VideoIcon, VideoOffIcon } from "lucide-react";
import { cn } from "../../../lib/utils.js";
import { useThreadText } from "../../../lib/thread-i18n.js";
import { ghostButton, mono, paper } from "./surfaces.js";
import { clamp } from "../utils/range.js";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../ui/tooltip.js";

export type VoiceMode = "connecting" | "listening" | "thinking" | "speaking";

export interface VoiceTurn {
  id: string;
  role: "user" | "assistant";
  text: string;
}

const CAPTION: Record<VoiceMode, string> = {
  connecting: "Connecting",
  listening: "Listening",
  thinking: "Thinking",
  speaking: "Speaking",
};

const HINT: Record<VoiceMode, string> = {
  connecting: "Opening the mic",
  listening: "Listening for you",
  thinking: "Working on it",
  speaking: "Playing the reply",
};

export function VoiceConversation({
  mode,
  amplitude,
  transcript,
  muted,
  onToggleMute,
  onInterrupt,
  onEnd,
  video,
  onToggleVideo,
  videoStream,
  previewOverlay,
  onSwitchCamera,
  videoNotice,
  videoBlocked = false,
  showStatusText = true,
  connectionLabel,
  layout = "card",
  className,
  ...props
}: Omit<
  ComponentProps<"div">,
  | "children"
  | "mode"
  | "amplitude"
  | "transcript"
  | "muted"
  | "onToggleMute"
  | "onInterrupt"
  | "onEnd"
  | "onToggleVideo"
> & {
  mode: VoiceMode;
  amplitude: number;
  transcript: readonly VoiceTurn[];
  muted?: boolean;
  onToggleMute?: () => void;
  onInterrupt?: () => void;
  onEnd?: () => void;
  /** Camera state; omit when the call cannot carry video, which hides the video button. */
  video?: "off" | "starting" | "on";
  /** Omit to show the video button disabled, e.g. while the call is still connecting. */
  onToggleVideo?: () => void;
  /** Self-preview shown above the call controls while the camera runs. */
  videoStream?: MediaStream | null;
  /** Local camera feedback layered over the self-preview while the stream is visible. */
  previewOverlay?: ReactNode;
  /** Shown on the preview when the device has more than one camera. */
  onSwitchCamera?: () => void;
  /** Short camera problem, shown as a brief tooltip on the video button and announced once. */
  videoNotice?: string | null;
  /** Greys out the video button (no camera); presses then only show `videoNotice`. */
  videoBlocked?: boolean;
  /** Keep the status accessible while allowing a dot-only visual presentation. */
  showStatusText?: boolean;
  /** Compact calls show the pending status beneath the signal. A camera overlay can own it instead. */
  connectionLabel?: string | null;
  /** The compact composer layout shares the existing chat transcript. */
  layout?: "card" | "composer";
}) {
  const compact = layout === "composer";
  const t = useThreadText();
  const smokeFilter = useId();
  const level = clamp(amplitude, 0, 1);
  const active = mode === "listening" || mode === "speaking";
  const canInterrupt = mode === "speaking" && onInterrupt !== undefined;
  const videoActive = video === "on" || video === "starting";

  return (
    <div
      data-slot="voice-conversation"
      className={cn(
        compact
          ? "flex shrink-0 items-center justify-center gap-2"
          : cn(paper, "flex w-full max-w-xs flex-col items-center gap-4 rounded-[28px] px-5 py-5"),
        className,
      )}

      {...props}
    >
      {videoStream && <SelfPreview stream={videoStream} compact={compact} onSwitchCamera={onSwitchCamera}>{previewOverlay}</SelfPreview>}
      {compact ? (
        <span className="caltra-voice-signal" data-mode={mode} data-muted={muted || undefined} aria-hidden={!connectionLabel || undefined}>
          <span className="caltra-voice-signal__body" aria-hidden="true" style={{ transform: `scale(${0.63 + (active ? Math.sqrt(level) * 0.37 : 0)})` }}>
            <svg viewBox="0 0 64 64" focusable="false">
              <defs>
                <filter id={smokeFilter} x="-25%" y="-25%" width="150%" height="150%">
                  <feTurbulence type="fractalNoise" baseFrequency=".048" numOctaves="3" seed="7" result="noise" />
                  <feDisplacementMap in="SourceGraphic" in2="noise" scale="14" xChannelSelector="R" yChannelSelector="G" />
                  <feGaussianBlur stdDeviation=".75" />
                </filter>
              </defs>
              <g filter={`url(#${smokeFilter})`} fill="none">
                <g className="caltra-voice-signal__plume">
                  <path d="M-8 56 C14 55 54 45 28 31 S24 12 60 1" stroke="#41e4c2" strokeWidth="9" opacity=".75" />
                  <path d="M-6 60 C19 49 50 46 27 30 S26 10 63 -2" stroke="#c2fff0" strokeWidth="2.6" />
                </g>
                <g className="caltra-voice-signal__wisp">
                  <path d="M13 75 C48 50 11 37 37 26 S57 11 50 -8" stroke="#9f91fb" strokeWidth="6" opacity=".85" />
                  <path d="M10 75 C51 48 14 37 39 26 S60 10 50 -8" stroke="#e1dfff" strokeWidth="1.6" />
                </g>
              </g>
            </svg>
          </span>
          {connectionLabel && <span className="caltra-voice-connection" role="status">{connectionLabel}</span>}
        </span>
      ) : (
        <button
          type="button"
          onClick={onInterrupt}
          disabled={!canInterrupt}
          aria-label="Interrupt the assistant"
          data-mode={mode}
          data-muted={muted || undefined}
          className="focus-visible:ring-foreground/20 relative flex size-24 shrink-0 items-center justify-center rounded-full outline-none focus-visible:ring-1 disabled:cursor-default"
        >
          <span
            aria-hidden
            className={cn(
              "absolute rounded-full transition-[transform,opacity] duration-200 ease-out motion-reduce:transition-none",
              mode === "speaking"
                ? "bg-blue-500/12 dark:bg-blue-400/15"
                : "bg-foreground/[0.05]",
          )}
          style={{
            width: "6rem",
            height: "6rem",
            transform: `scale(${active ? 0.72 + level * 0.28 : 0.62})`,
            opacity: active ? 1 : 0.5,
          }}
        />
        <span
          aria-hidden
          className={cn(
            "absolute rounded-full transition-[transform,opacity] duration-150 ease-out motion-reduce:transition-none",
            mode === "speaking"
              ? "bg-blue-500/20 dark:bg-blue-400/25"
              : "bg-foreground/[0.08]",
          )}
          style={{
            width: "4.25rem",
            height: "4.25rem",
            transform: `scale(${active ? 0.8 + level * 0.22 : 0.7})`,
          }}
        />
        <span
          aria-hidden
          className={cn(
            "relative rounded-full transition-[transform,background-color] duration-150 ease-out motion-reduce:transition-none",
            "size-10",
            mode === "connecting" && "bg-foreground/20 animate-pulse",
            mode === "listening" && "bg-foreground/80",
            mode === "thinking" && "bg-foreground/30 animate-pulse",
            mode === "speaking" && "bg-blue-500 dark:bg-blue-400",
          )}
          style={{ transform: `scale(${active ? 0.9 + level * 0.2 : 0.85})` }}
        />
      </button>
      )}

      {connectionLabel === undefined && <div className={showStatusText ? "flex flex-col items-center gap-1" : "sr-only"} role="status">
        <span className="text-[13.5px] font-medium">{!showStatusText && muted ? "Microphone muted" : CAPTION[mode]}</span>
        {showStatusText && <span className={cn(mono, "text-muted-foreground")}>
          {muted ? "Mic off" : canInterrupt ? "Tap to interrupt" : HINT[mode]}
        </span>}
      </div>}

      {!compact && <div className="flex min-h-[4.5rem] w-full flex-col gap-1.5">
        {transcript.map((turn) => (
          <div
            key={turn.id}
            className="fade-in slide-in-from-bottom-1 animate-in fill-mode-both flex gap-2 text-xs leading-relaxed duration-300"
          >
            <span
              className={cn(
                mono,
                "w-8 shrink-0",
                turn.role === "user"
                  ? "text-muted-foreground"
                  : "text-blue-500/70 dark:text-blue-400/70",
              )}
            >
              {turn.role === "user" ? "you" : "ai"}
            </span>
            <span
              className={cn(
                "min-w-0 flex-1 break-words",
                turn.role === "user"
                  ? "text-muted-foreground"
                  : "text-foreground/80",
              )}
            >
              {turn.text}
            </span>
          </div>
        ))}
      </div>}

      <div className="flex shrink-0 items-center gap-2">
        <button
          type="button"
          aria-label={
            muted ? t("Turn the microphone on") : t("Turn the microphone off")
          }
          aria-pressed={muted}
          onClick={onToggleMute}
          disabled={!onToggleMute}
          className={cn(
            ghostButton,
            "disabled:pointer-events-none disabled:opacity-30",
            compact ? "size-11" : "size-10",
            muted && "bg-foreground/[0.08] text-foreground/90",
          )}
        >
          {muted ? (
            <MicOffIcon className={compact ? "size-5" : "size-4"} />
          ) : (
            <MicIcon className={compact ? "size-5" : "size-4"} />
          )}
        </button>
        {video && <VideoButton
          video={video}
          compact={compact}
          onToggle={onToggleVideo}
          notice={videoNotice ?? null}
          blocked={videoBlocked}
        />}
        <button
          type="button"
          aria-label={t("End the call")}
          onClick={onEnd}
          disabled={!onEnd}
          className={cn("flex items-center justify-center rounded-full bg-red-500/90 text-white transition-[opacity,scale] duration-150 hover:opacity-90 active:scale-[0.96] disabled:pointer-events-none disabled:opacity-30 motion-reduce:transition-none", compact ? "size-11" : "size-10")}
        >
          <PhoneOffIcon className={compact ? "size-5" : "size-4"} />
        </button>
      </div>
    </div>
  );
}

/** How long a tooltip opened by a tap or by a new camera problem stays up. */
const NOTICE_MS = 3500;

/**
 * Start/Stop video. A camera problem is a tooltip on this button rather than a notice in the
 * chat: it opens briefly when the problem appears, on mouse hover, keyboard focus and tap, and
 * the reason stays linked through aria-describedby. Base UI tooltips open on mouse hover and
 * keyboard focus only, so taps and the brief automatic opening drive the open state here.
 * A greyed button uses aria-disabled rather than `disabled`, which would block hover, focus and tap.
 */
function VideoButton({ video, compact, onToggle, notice, blocked }: {
  video: "off" | "starting" | "on"; compact: boolean; onToggle?: () => void; notice: string | null; blocked: boolean;
}) {
  const t = useThreadText();
  const active = video === "on" || video === "starting";
  const unusable = blocked || !onToggle;
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  // Tracked from mouse pointer events because touch browsers keep :hover on a tapped element.
  const mouseOver = useRef(false);
  const pointer = useRef<string>("mouse");
  const descriptionId = useId();
  const triggerId = useId();
  const show = (brief: boolean) => {
    clearTimeout(timer.current);
    setOpen(true);
    if (brief) timer.current = setTimeout(() => {
      // A mouse resting on the button or keyboard focus keeps it; leaving or blurring closes it.
      if (!mouseOver.current && !button.current?.matches(":focus-visible")) setOpen(false);
    }, NOTICE_MS);
  };
  const hide = () => { clearTimeout(timer.current); setOpen(false); };
  // Open once each time a new problem appears, e.g. when pressing Start video finds no camera.
  useEffect(() => {
    if (notice) show(true); else hide();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [notice]);
  useEffect(() => () => clearTimeout(timer.current), []);
  const press = (event: MouseEvent<HTMLButtonElement>) => {
    if (!unusable) { onToggle?.(); return; }
    event.preventDefault();
    if (notice) show(true);
  };
  const enter = (event: PointerEvent<HTMLButtonElement>) => {
    pointer.current = event.pointerType;
    if (event.pointerType !== "mouse") return;
    mouseOver.current = true;
    // The trigger can remain focused after a failed camera request. Reopen
    // its explanation on mouse reentry even without another focus event.
    if (notice) show(false);
  };
  const leave = (event: PointerEvent<HTMLButtonElement>) => { if (event.pointerType === "mouse") { mouseOver.current = false; hide(); } };
  const label = active ? t("Stop video") : t("Start video");
  const icon = active
    ? <VideoIcon className={compact ? "size-5" : "size-4"} />
    : <VideoOffIcon className={compact ? "size-5" : "size-4"} />;
  return (
    <Tooltip
      open={open && notice !== null}
      disabled={!notice}
      // A controlled tooltip needs to know its trigger to position itself.
      triggerId={triggerId}
      onOpenChange={(next, details) => {
        // After a tap the browser sends compatibility mouse events; their mouseleave must not close a tapped tooltip.
        if (!next && details.reason === "trigger-hover" && pointer.current !== "mouse") return;
        if (!next) hide();
        else if (notice && (details.reason === "trigger-hover" || details.reason === "trigger-focus")) show(false);
      }}
    >
      <TooltipTrigger
        id={triggerId}
        closeOnClick={false}
        render={
          <button
            ref={button}
            type="button"
            aria-label={label}
            aria-pressed={active}
            aria-busy={video === "starting"}
            aria-disabled={unusable && notice ? true : undefined}
            aria-describedby={notice ? descriptionId : undefined}
            data-blocked={blocked || undefined}
            onClick={press}
            onPointerEnter={enter}
            onPointerDown={(event) => { pointer.current = event.pointerType; }}
            onPointerLeave={leave}
            onBlur={hide}
            disabled={unusable && !notice}
            className={cn(
              ghostButton,
              "disabled:pointer-events-none disabled:opacity-30",
              // Only the icon fades so the focus ring stays visible on a greyed button.
              "aria-disabled:cursor-default aria-disabled:hover:bg-transparent dark:aria-disabled:hover:bg-transparent aria-disabled:active:scale-100 aria-disabled:[&>svg]:opacity-30",
              compact ? "size-11" : "size-10",
              active && "bg-foreground/[0.08] text-foreground/90",
            )}
          />
        }
      >
        {icon}
      </TooltipTrigger>
      <span id={descriptionId} role="status" className="sr-only">{notice}</span>
      <TooltipContent side="top" sideOffset={6}>{notice}</TooltipContent>
    </Tooltip>
  );
}

/** Small muted self-view of the shared camera; the stream itself is owned by the Live call. */
export function SelfPreview({ stream, compact, onSwitchCamera, children }: {
  stream: MediaStream | null; compact: boolean; onSwitchCamera?: () => void; children?: ReactNode;
}) {
  const t = useThreadText();
  const video = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const element = video.current;
    if (!element) return;
    // autoPlay starts the muted preview once the stream is attached.
    element.srcObject = stream;
    return () => { element.srcObject = null; };
  }, [stream]);
  return (
    <div data-slot="voice-conversation-preview" className={cn("relative h-28 shrink-0 overflow-hidden rounded-2xl bg-black", compact ? "w-50" : "w-full")}>
      <video ref={video} muted playsInline autoPlay aria-label={t("Your camera")} className="size-full object-contain md:object-cover" />
      {children}
      {onSwitchCamera && <button
        type="button"
        aria-label={t("Switch camera")}
        onClick={onSwitchCamera}
        className="absolute right-1.5 bottom-1.5 flex size-8 items-center justify-center rounded-full bg-black/55 text-white transition-opacity hover:opacity-90"
      >
        <SwitchCameraIcon className="size-4" />
      </button>}
    </div>
  );
}
