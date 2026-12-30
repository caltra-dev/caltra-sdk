"use client";

import type { CaltraSessionRuntime, CaltraVaultPasswordRequest } from "@caltra/client";
import { EyeIcon, EyeOffIcon, LockKeyhole } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { Button } from "./upstream/components/ui/button.js";

const labels = {
  en: {
    title: "Update vault password", vault: "Vault", username: "Username", sites: "Sites", none: "No sites",
    password: "New password", cancel: "Cancel", loading: "Checking password request…", saving: "Saving…",
    confirm: "Confirm new password", mismatch: "Passwords don’t match. Enter the same password in both fields.",
    show: "Show new password", hide: "Hide new password",
    showConfirm: "Show password confirmation", hideConfirm: "Hide password confirmation",
    privacy: "Caltra sends the password directly to the vault. The agent receives only the outcome.",
    updated: "Password updated", cancelled: "Password request cancelled", expired: "Password request expired",
    stale: "The login has changed. Ask for a new request.", unavailable: "Couldn’t verify this password request.",
    failed: "Couldn’t confirm the update. Check the request before trying again.", retry: "Check again",
  },
  it: {
    title: "Aggiorna la password nel vault", vault: "Vault", username: "Nome utente", sites: "Siti", none: "Nessun sito",
    password: "Nuova password", cancel: "Annulla", loading: "Verifica della richiesta…", saving: "Salvataggio…",
    confirm: "Conferma nuova password", mismatch: "Le password non coincidono. Inserisci la stessa password in entrambi i campi.",
    show: "Mostra nuova password", hide: "Nascondi nuova password",
    showConfirm: "Mostra conferma password", hideConfirm: "Nascondi conferma password",
    privacy: "Caltra invia la password direttamente al vault. L’agente riceve solo l’esito.",
    updated: "Password aggiornata", cancelled: "Richiesta di password annullata", expired: "Richiesta di password scaduta",
    stale: "I dati di accesso sono cambiati. Chiedi una nuova richiesta.", unavailable: "Impossibile verificare la richiesta di password.",
    failed: "Impossibile confermare la modifica. Verifica la richiesta prima di riprovare.", retry: "Verifica di nuovo",
  },
};

type CardState = { status: "loading" | "saving" | "unavailable" | "failed" }
  | { status: Exclude<CaltraVaultPasswordRequest["status"], "pending"> }
  | { status: "pending"; target: CaltraVaultPasswordRequest };

/** The transcript provides only an ID. Verify the destination afresh before mounting the private fields. */
export function VaultPasswordCard({ requestId, session, locale = "en" }: {
  requestId: string;
  session: CaltraSessionRuntime;
  locale?: "en" | "it";
}) {
  const copy = labels[locale];
  const title = useId();
  const input = useRef<HTMLInputElement>(null);
  const confirmation = useRef<HTMLInputElement>(null);
  const [visible, setVisible] = useState({ password: false, confirm: false });
  const [mismatch, setMismatch] = useState(false);
  const lifetime = useRef<AbortController | null>(null);
  const [state, setState] = useState<CardState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);

  useLayoutEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    setVisible({ password: false, confirm: false });
    setMismatch(false);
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
    const repeat = confirmation.current;
    if (!field || !repeat || !target) return;
    // Capture both elements now so cleanup also wipes detached nodes during a session swap.
    const clear = () => {
      field.value = repeat.value = "";
      field.type = repeat.type = "password";
    };
    const hide = () => {
      clear();
      setVisible({ password: false, confirm: false });
      setMismatch(false);
    };
    const expiry = setTimeout(() => {
      clear();
      setState({ status: "expired" });
    }, Math.max(0, Date.parse(target.expires_at) - Date.now()));
    window.addEventListener("pagehide", hide);
    return () => {
      clearTimeout(expiry);
      window.removeEventListener("pagehide", hide);
      clear();
    };
  }, [target]);

  function settle(cancel: boolean) {
    const field = input.current;
    const repeat = confirmation.current;
    const signal = lifetime.current?.signal;
    if (!field || !repeat || !target || !signal || signal.aborted || field.disabled) return;
    if (Date.parse(target.expires_at) <= Date.now()) {
      setState({ status: "expired" });
      return;
    }
    if (!cancel) {
      if (!field.reportValidity() || !repeat.reportValidity()) return;
      if (field.value !== repeat.value) {
        setMismatch(true);
        repeat.focus();
        return;
      }
    }
    // Keep the uncontrolled value out of React, the composer and its optimistic transcript.
    const reply = cancel ? { cancel: true as const } : { password: field.value };
    field.value = repeat.value = "";
    field.type = repeat.type = "password";
    field.disabled = repeat.disabled = true;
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
    {(["password", "confirm"] as const).map(key => {
      const confirming = key === "confirm";
      const action = confirming ? (visible.confirm ? copy.hideConfirm : copy.showConfirm) : (visible.password ? copy.hide : copy.show);
      const id = `${title}-${key}`;
      return <div key={key} className="mt-3">
        <label htmlFor={id} className="block font-medium">{copy[key]}</label>
        <div className="mt-1 flex min-w-0 items-center rounded-lg bg-muted/60 focus-within:ring-1 focus-within:ring-ring">
          <input id={id} ref={confirming ? confirmation : input} type={visible[key] ? "text" : "password"}
            autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false} required maxLength={4096}
            data-private="" data-ph-no-capture="" data-dd-privacy="mask"
            aria-invalid={confirming && mismatch} aria-describedby={confirming && mismatch ? `${title}-error` : undefined}
            className="min-h-11 min-w-0 flex-1 bg-transparent px-3 py-2 text-base outline-none sm:text-sm"
            onInput={() => setMismatch(false)}
            onKeyDown={event => {
              event.stopPropagation();
              if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                settle(false);
              }
            }} onCopy={event => event.preventDefault()} onCut={event => event.preventDefault()} />
          <Button type="button" className="size-11" size="icon" variant="ghost" aria-label={action} title={action}
            aria-controls={id} onClick={() => setVisible(current => ({ ...current, [key]: !current[key] }))}>
            {visible[key] ? <EyeOffIcon aria-hidden /> : <EyeIcon aria-hidden />}
          </Button>
        </div>
      </div>;
    })}
    {mismatch && <p role="alert" id={`${title}-error`} className="mt-1 text-destructive">{copy.mismatch}</p>}
    <p className="mt-2 text-muted-foreground">{copy.privacy}</p>
    <div className="mt-2 flex flex-wrap justify-end gap-2">
      <Button type="button" variant="ghost" className="pointer-coarse:h-11" onClick={() => settle(true)}>{copy.cancel}</Button>
      <Button type="button" className="min-w-16 rounded-full pointer-coarse:h-11" onClick={() => settle(false)}>OK</Button>
    </div>
  </section>;
}
