"use client";

import { useThreadText, type ThreadLabel } from "./upstream/lib/thread-i18n.js";

/** Keeps the consent label visible and directly associated with its keyboard-operable control. */
export function PhotoLocationControl({ label, checked, onChange, overVideo = false }: {
  label: ThreadLabel;
  checked: boolean;
  onChange: (checked: boolean) => void;
  overVideo?: boolean;
}) {
  const t = useThreadText();
  return <label className={`inline-flex min-h-11 items-center gap-2 rounded-lg px-2 text-sm ${overVideo ? "pointer-events-auto bg-black/80 text-white" : ""}`}>
    <input type="checkbox" checked={checked} onChange={event => onChange(event.target.checked)}
      className="size-4 shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2" />
    <span>{t(label)}</span>
  </label>;
}
