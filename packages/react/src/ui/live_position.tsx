"use client";
import { useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { useThreadText } from "./upstream/lib/thread-i18n.js";

export type LivePoint = { x: number; y: number };
type Drag = {
  id: number;
  start: LivePoint;
  grab: LivePoint;
  target: Element;
  moved: boolean;
};

const topRight = { x: 1, y: 0 };
const interactiveSelector = "button, a[href], input, select, textarea, [role='button'], [contenteditable], [data-live-photo-location]";
const arrows = new Map([
  ["ArrowUp", { x: 0, y: -0.5 }],
  ["ArrowDown", { x: 0, y: 0.5 }],
  ["ArrowLeft", { x: -0.5, y: 0 }],
  ["ArrowRight", { x: 0.5, y: 0 }],
]);

/** Move the preview and controls as one unit. Fractional coordinates keep the
 * selected position when the composer, call surface or chat panel resizes. */
export function LivePosition({ children, video, selected, onSnap }: {
  children: ReactNode; video: boolean; selected?: LivePoint; onSnap(position: LivePoint): void;
}) {
  const t = useThreadText();
  const position = selected ?? (video ? topRight : { x: 0.5, y: 1 });
  const [dragPosition, setDragPosition] = useState<LivePoint>();
  const { x, y } = dragPosition ?? position;
  const drag = useRef<Drag | undefined>(undefined);
  const suppressClick = useRef(false);

  const start = (event: PointerEvent<HTMLDivElement>) => {
    if (drag.current || !event.isPrimary || event.button !== 0 || !(event.target instanceof Element)) return;
    suppressClick.current = false;
    const control = event.target.closest(interactiveSelector);
    if (control && !control.hasAttribute("data-live-drag")) return;
    const surface = event.currentTarget;
    const frame = surface.getBoundingClientRect();
    const target = control ?? surface;
    // Capture on the expand button itself so a stationary click still reaches it.
    target.setPointerCapture(event.pointerId);
    drag.current = {
      id: event.pointerId,
      start: { x: event.clientX, y: event.clientY },
      grab: { x: event.clientX - frame.left, y: event.clientY - frame.top },
      target,
      moved: false,
    };
  };

  const move = (event: PointerEvent<HTMLDivElement>, snap: boolean) => {
    const active = drag.current;
    if (!active || active.id !== event.pointerId) return;
    if (!active.moved && Math.hypot(event.clientX - active.start.x, event.clientY - active.start.y) < 4) return;
    active.moved = true;
    suppressClick.current = true;

    const surface = event.currentTarget;
    const region = surface.parentElement!.getBoundingClientRect();
    const frame = surface.getBoundingClientRect();
    // Both pointer coordinates and rectangles include host CSS zoom. A fraction
    // of the available travel also works in resized and scaled side panels.
    const axis = (distance: number, travel: number, previous: number) => {
      if (travel <= 0) return previous;
      const fraction = Math.max(0, Math.min(1, distance / travel));
      return snap ? Math.round(2 * fraction) / 2 : fraction;
    };
    const next = {
      x: axis(event.clientX - region.left - active.grab.x, region.width - frame.width, position.x),
      y: axis(event.clientY - region.top - active.grab.y, region.height - frame.height, position.y),
    };
    if (snap) onSnap(next);
    else setDragPosition(next);
  };

  const stop = (event: PointerEvent<HTMLDivElement>, snap: boolean) => {
    if (drag.current?.id !== event.pointerId) return;
    if (snap) move(event, true);
    drag.current = undefined;
    setDragPosition(undefined);
  };

  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const active = drag.current;
    if (event.key === "Escape" && active) {
      event.preventDefault();
      event.stopPropagation();
      drag.current = undefined;
      suppressClick.current = true;
      if (active.target.hasPointerCapture(active.id)) active.target.releasePointerCapture(active.id);
      setDragPosition(undefined);
      return;
    }
    if (event.target !== event.currentTarget || active || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const direction = arrows.get(event.key);
    if (!direction) return;
    event.preventDefault();
    onSnap({
      x: Math.max(0, Math.min(1, position.x + direction.x)),
      y: Math.max(0, Math.min(1, position.y + direction.y)),
    });
  };

  return <div
    className="caltra-live-position"
    role="group"
    aria-label={t("Move call with the arrow keys")}
    aria-keyshortcuts="ArrowUp ArrowDown ArrowLeft ArrowRight"
    tabIndex={0}
    data-dragging={dragPosition ? "" : undefined}
    data-bottom-right={x === 1 && y === 1 ? "" : undefined}
    style={{
      left: `${x * 100}%`,
      top: `${y * 100}%`,
      transform: `translate(${-x * 100}%, ${-y * 100}%)`,
    }}
    onPointerDown={start}
    onPointerMove={event => move(event, false)}
    onPointerUp={event => stop(event, true)}
    onPointerCancel={event => stop(event, false)}
    onLostPointerCapture={event => stop(event, false)}
    onKeyDown={keyDown}
    onDragStart={event => event.preventDefault()}
    onTouchEnd={event => {
      // Chrome can omit the click on a tap immediately after a swipe. Handle
      // expansion here and cancel the synthetic click so it cannot hit the modal.
      if (!(event.target instanceof Element)) return;
      const expand = event.target.closest<HTMLButtonElement>("[data-live-drag]");
      if (!expand) return;
      event.preventDefault();
      if (!event.touches.length && !suppressClick.current) expand.click();
    }}
    onClickCapture={event => {
      if (!suppressClick.current || event.detail === 0) return;
      suppressClick.current = false;
      event.preventDefault();
      event.stopPropagation();
    }}
    onClick={event => {
      if (!(event.target instanceof Element) || event.target.closest(interactiveSelector)) return;
      // Traverse adjacent positions so the uncovered preview can move with a single tap.
      const next = position.x + (position.y === 0.5 ? 0.5 : -0.5);
      if (next >= 0 && next <= 1) onSnap({ x: next, y: position.y });
      else onSnap(position.y === 1 ? topRight : { x: position.x, y: position.y + 0.5 });
    }}
  >{children}</div>;
}
