"use client";

import type { CaltraSessionRuntime, CaltraVaultPasswordRequest } from "@caltra/client";
import { LockKeyhole } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { Button } from "./upstream/components/ui/button.js";

const labels = {
  en: {
    title: "Update vault password", vault: "Vault", username: "Username", sites: "Sites", none: "No sites",
    password: "New password", cancel: "Cancel", loading: "Checking password request…", saving: "Saving…",
    privacy: "Caltra sends the password directly to the vault. The agent receives only the outcome.",
    updated: "Password updated", cancelled: "Password request cancelled", expired: "Password request expired",
    stale: "The login has changed. Ask for a new request.", unavailable: "Couldn’t verify this password request.",
    failed: "Couldn’t confirm the update. Check the request before trying again.", retry: "Check again",
  },
  it: {
    title: "Aggiorna la password nel vault", vault: "Vault", username: "Nome utente", sites: "Siti", none: "Nessun sito",
    password: "Nuova password", cancel: "Annulla", loading: "Verifica della richiesta…", saving: "Salvataggio…",
    privacy: "Caltra invia la password direttamente al vault. L’agente riceve solo l’esito.",
    updated: "Password aggiornata", cancelled: "Richiesta di password annullata", expired: "Richiesta di password scaduta",
    stale: "I dati di accesso sono cambiati. Chiedi una nuova richiesta.", unavailable: "Impossibile verificare la richiesta di password.",
    failed: "Impossibile confermare la modifica. Verifica la richiesta prima di riprovare.", retry: "Verifica di nuovo",
  },
};

type CardState = { status: "loading" | "saving" | "unavailable" | "failed" }
  | { status: Exclude<CaltraVaultPasswordRequest["status"], "pending"> }
  | { status: "pending"; target: CaltraVaultPasswordRequest };

/** The transcript provides only an ID. Verify the destination afresh before mounting the private field. */
export function VaultPasswordCard({ requestId, session, locale = "en" }: {
  requestId: string;
  session: CaltraSessionRuntime;
  locale?: "en" | "it";
}) {
  const copy = labels[locale];
  const title = useId();
  const input = useRef<HTMLInputElement>(null);
  const lifetime = useRef<AbortController | null>(null);
  const [state, setState] = useState<CardState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);

  useLayoutEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    setState({ status: "loading" });
    void session.getVaultPasswordRequest(requestId, controller.signal).then(target => {
      if (controller.signal.aborted) return;
      setState(target.status === "pending" ? { status: "pending", target } : { status: target.status });
    }).catch(() => {
      if (!controller.signal.aborted) setState({ status: "unavailable" });
    });
    return () => controller.abort();
  }, [session, requestId, attempt]);

  const target = state.status === "pending" ? state.target : undefined;
  useLayoutEffect(() => {
    const field = input.current;
    if (!field || !target) return;
    const clear = () => { field.value = ""; };
    // Clear the detached element too, including when a host hides the chat or swaps sessions.
    const expiry = setTimeout(() => {
      clear();
      setState({ status: "expired" });
    }, Math.max(0, Date.parse(target.expires_at) - Date.now()));
    window.addEventListener("pagehide", clear);
    return () => {
      clearTimeout(expiry);
      window.removeEventListener("pagehide", clear);
      clear();
    };
  }, [target]);

  function settle(cancel: boolean) {
    const field = input.current;
    const signal = lifetime.current?.signal;
    if (!field || !target || !signal || signal.aborted || field.disabled) return;
    if (Date.parse(target.expires_at) <= Date.now()) {
      field.value = "";
      setState({ status: "expired" });
      return;
    }
    if (!cancel && !field.reportValidity()) return;
    // Keep the uncontrolled value out of React, the composer and its optimistic transcript.
    const reply = cancel ? { cancel: true as const } : { password: field.value };
    field.value = "";
    field.disabled = true;
    setState({ status: "saving" });
    void session.submitVaultPasswordRequest(requestId, reply, signal).then(receipt => {
      if (!signal.aborted) setState({ status: receipt.status });
    }).catch(() => {
      // A lost response can mean a successful write. Re-read before allowing a fresh password.
      if (!signal.aborted) setState({ status: "failed" });
    });
  }

  if (!target) {
    const failed = state.status === "unavailable" || state.status === "failed";
    return <div role={failed ? "alert" : "status"} className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
      {state.status !== "pending" && copy[state.status]}
      {failed && <Button type="button" variant="outline" onClick={() => setAttempt(value => value + 1)}>{copy.retry}</Button>}
    </div>;
  }

  return <section aria-labelledby={title} className="w-full min-w-0 rounded-2xl border border-foreground/10 bg-background p-3 text-sm wrap-anywhere">
    <h3 id={title} className="flex items-center gap-2 font-medium">
      <LockKeyhole className="size-4 shrink-0" aria-hidden />{copy.title}
    </h3>
    <p className="mt-2 font-medium"><bdi>{target.label}</bdi></p>
    <dl className="mt-1 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
      <dt className="text-muted-foreground">{copy.vault}</dt><dd><bdi>{target.vault_name}</bdi></dd>
      <dt className="text-muted-foreground">{copy.username}</dt><dd><bdi>{target.username}</bdi></dd>
      <dt className="text-muted-foreground">{copy.sites}</dt>
      <dd>{target.origins.length ? <ul>{target.origins.map(origin => <li key={origin}><bdi dir="ltr">{origin}</bdi></li>)}</ul> : copy.none}</dd>
    </dl>
    <label className="mt-3 block font-medium">{copy.password}
      <input ref={input} type="password" autoComplete="off" spellCheck={false} required maxLength={4096}
        className="mt-1 block min-h-10 w-full rounded-lg bg-muted/60 px-3 py-2 text-base outline-none focus-visible:ring-1 focus-visible:ring-ring sm:text-sm"
        onKeyDown={event => {
          event.stopPropagation();
          if (event.key === "Enter" && !event.nativeEvent.isComposing) {
            event.preventDefault();
            settle(false);
          }
        }} onCopy={event => event.preventDefault()} onCut={event => event.preventDefault()} />
    </label>
    <p className="mt-2 text-muted-foreground">{copy.privacy}</p>
    <div className="mt-2 flex flex-wrap justify-end gap-2">
      <Button type="button" variant="ghost" className="pointer-coarse:h-11" onClick={() => settle(true)}>{copy.cancel}</Button>
      <Button type="button" className="min-w-16 rounded-full pointer-coarse:h-11" onClick={() => settle(false)}>OK</Button>
    </div>
  </section>;
}
