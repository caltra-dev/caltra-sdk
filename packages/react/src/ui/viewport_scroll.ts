import type { CaltraSessionRuntime } from "@caltra/client";
import { useMemo, useState } from "react";
import type { ThreadProps } from "./upstream/components/assistant-ui/elements/thread.aui.js";
import { useIsomorphicLayoutEffect } from "./upstream/components/assistant-ui/utils/useIsomorphicLayoutEffect.js";

/** Saves the native viewport's reading position with the corresponding cached transcript. */
export function useCachedViewportProps(session: CaltraSessionRuntime, props: ThreadProps["viewportProps"]): ThreadProps["viewportProps"] {
  const entry = session.historyEntry;
  const restoration = useMemo(() => {
    const top = session.restoredHistory ? entry?.readScroll() : undefined;
    return top === undefined ? undefined : { top };
  }, [session, entry]);
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  const [resumed, setResumed] = useState<{ viewport: HTMLDivElement; restoration: { top: number } }>();

  useIsomorphicLayoutEffect(() => {
    if (!viewport || !entry) return;
    let restored = restoration === undefined;
    let frame: number | undefined;
    let resize: ResizeObserver | undefined;
    let mutations: MutationObserver | undefined;

    const restoreTop = () => {
      // The viewport can mount before assistant-ui projects the transcript, or
      // while the whole chat is hidden. Wait until it can lay out the messages.
      if (!restoration || restored || !viewport.clientHeight ||
        !viewport.querySelector('[data-slot="aui_message-group"] > *')) return;
      viewport.scrollTo({ top: restoration.top, behavior: "instant" });
      restored = true;
      resize?.disconnect();
      mutations?.disconnect();
      // Let the native controller measure the scroll and initial resize before
      // restoring the caller's autoScroll option. This also covers a saved top of 0.
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => setResumed({ viewport, restoration }));
      });
    };

    const rememberScroll = () => {
      if (!restored || !viewport.isConnected || !viewport.clientHeight) return;
      const top = Math.max(0, viewport.scrollTop);
      const footer = viewport.querySelector<HTMLElement>(".aui-thread-viewport-footer");
      // Match the native viewport's bottom tolerance and sticky-footer inset.
      const inset = footer ? footer.offsetHeight + (parseFloat(getComputedStyle(footer).marginTop) || 0) : 0;
      entry.writeScroll(viewport.scrollHeight - viewport.clientHeight - inset - top <= 1 ? undefined : top);
    };

    restoreTop();
    if (!restored) {
      resize = new ResizeObserver(restoreTop);
      resize.observe(viewport);
      if (viewport.firstElementChild) resize.observe(viewport.firstElementChild);
      mutations = new MutationObserver(restoreTop);
      mutations.observe(viewport, { childList: true, subtree: true });
    }
    viewport.addEventListener("scroll", rememberScroll, { passive: true });
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      resize?.disconnect();
      mutations?.disconnect();
      // A detached or hidden viewport can report scrollTop=0 during cleanup.
      viewport.removeEventListener("scroll", rememberScroll);
    };
  }, [entry, viewport, restoration]);

  const pauseFollow = restoration !== undefined && (resumed?.restoration !== restoration || resumed.viewport !== viewport);
  return useMemo(() => {
    if (!entry) return props;
    return {
      ...props,
      ref: setViewport,
      ...(restoration && { scrollToBottomOnInitialize: false }),
      ...(pauseFollow && { autoScroll: false, scrollToBottomOnThreadSwitch: false }),
    };
  }, [entry, props, restoration, pauseFollow]);
}
