"use client";
import type { CaltraClient } from "@caltra/client";
import { type RefObject, useEffect } from "react";

/** How often activity is reported while the person is engaged. */
export const BROWSER_ACTIVITY_INTERVAL_MS = 30_000;
/** A discrete signal (click into the browser, pointer entering it, input on the page) counts this long. */
export const BROWSER_ACTIVITY_SIGNAL_MS = 60_000;
/**
 * A browser that stays focused or under the pointer keeps counting for at most this long after the
 * last discrete signal, so a person who walked away does not keep it alive forever.
 */
export const BROWSER_ACTIVITY_STEADY_MS = 10 * 60_000;
/** Interval timers can fire a little early, so a report counts as due slightly before the interval. */
const REPORT_SLACK_MS = 2_000;

/**
 * Reports human activity on a live browser view. The live view is a cross-origin iframe, so input
 * inside it is invisible to this page; what the page can see is focus moving into the iframe, the
 * pointer entering it, the tab becoming visible, and input on the page itself. Those signals, and
 * steady focus or hover for a bounded time after them, count as activity while the tab is visible.
 */
export function useBrowserActivity(client: CaltraClient, browserProfileId: string,
  iframe: RefObject<HTMLIFrameElement | null>, enabled: boolean) {
  useEffect(() => {
    if (!enabled) return;
    let lastSignal = Date.now();
    let lastSent = 0;
    let pointerInside = false;
    const visible = () => document.visibilityState === "visible";
    const focused = () => document.hasFocus() && iframe.current !== null && document.activeElement === iframe.current;
    const engaged = (now: number) => visible() && (now - lastSignal < BROWSER_ACTIVITY_SIGNAL_MS
      || ((focused() || pointerInside) && now - lastSignal < BROWSER_ACTIVITY_STEADY_MS));
    const report = (now = Date.now()) => {
      if (!engaged(now) || now - lastSent < BROWSER_ACTIVITY_INTERVAL_MS - REPORT_SLACK_MS) return;
      lastSent = now;
      // Best effort: a missed report only brings the idle timeout closer.
      void client.browserProfiles.recordActivity(browserProfileId).catch(() => undefined);
    };
    const signal = () => { lastSignal = Date.now(); report(lastSignal); };
    // Focus moving into the iframe blurs this window; activeElement settles after the event.
    const onBlur = () => { setTimeout(() => { if (focused()) signal(); }, 0); };
    const onVisibility = () => { if (visible()) signal(); };
    const onEnter = () => { pointerInside = true; signal(); };
    const onLeave = () => { pointerInside = false; };
    const element = iframe.current;
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", signal);
    document.addEventListener("visibilitychange", onVisibility);
    document.addEventListener("pointerdown", signal);
    document.addEventListener("keydown", signal);
    element?.addEventListener("pointerenter", onEnter);
    element?.addEventListener("pointerleave", onLeave);
    // Opening the live view is itself a signal.
    report();
    const timer = setInterval(() => report(), BROWSER_ACTIVITY_INTERVAL_MS);
    return () => {
      clearInterval(timer);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", signal);
      document.removeEventListener("visibilitychange", onVisibility);
      document.removeEventListener("pointerdown", signal);
      document.removeEventListener("keydown", signal);
      element?.removeEventListener("pointerenter", onEnter);
      element?.removeEventListener("pointerleave", onLeave);
    };
  }, [client, browserProfileId, iframe, enabled]);
}
