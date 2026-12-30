"use client";

import {
  MessageNotSentError,
  type AppendMessage,
  type AssistantRuntime,
  type ThreadMessage,
  useExternalStoreRuntime,
} from "@assistant-ui/react";
import { CaltraApiError, CaltraMessageNotSentError, type CaltraMessageContext, type CaltraSessionRuntime } from "@caltra/client";
import { useCallback, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { modelSelectionFromContext } from "./model_context.js";
import { MessageProjection } from "./message_projection.js";
import { CaltraAttachmentAdapter } from "./attachment_adapter.js";
import { defaultPhotoLongEdge, type CaltraPhotoUploadOptions } from "./photo_upload.js";
/** Maps an already-started Caltra session runtime into assistant-ui. Never starts or stops it. */
export interface AssistantUiRuntimeOptions {
  /** Disable submission and defer the empty welcome while caller-owned controls initialize. */
  initializing?: boolean;
  /** Surface submitted answers as a data part while the host manages open questions separately. */
  questionParts?: boolean;
  /** Expose authorized request references to a registered password card renderer. */
  vaultPasswordParts?: boolean;
  compactionParts?: boolean;
  /** Group available turn activity without exposing it as assistant answer text. */
  turnActivity?: boolean;
  /** Evaluated synchronously for each send, never for transcript rendering. */
  getContext?: () => CaltraMessageContext | undefined;
  /** Normalize JPEG and HEIC photos before staging their upload. */
  photoUpload?: CaltraPhotoUploadOptions;
  /** Consume the user's one-time choice to read embedded GPS for the next JPEG or HEIC upload. */
  takePhotoLocationConsent?: () => boolean;
  /** Read embedded GPS when the browser has already granted geolocation permission. */
  automaticPhotoLocation?: boolean;
}

export function useAssistantUiRuntime(store: CaltraSessionRuntime, { getContext, initializing = false, questionParts = false, vaultPasswordParts = false, compactionParts = false, turnActivity = false, photoUpload, takePhotoLocationConsent, automaticPhotoLocation }: AssistantUiRuntimeOptions = {}): AssistantRuntime {
  const runtimeRef = useRef<AssistantRuntime | null>(null);
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const maxPhotoLongEdge = photoUpload && (photoUpload.maxLongEdge ?? defaultPhotoLongEdge);
  const attachmentAdapter = useMemo(() => new CaltraAttachmentAdapter(store), [store]);
  useLayoutEffect(() => {
    const automatic = automaticPhotoLocation ? new AbortController() : undefined;
    attachmentAdapter.configurePhotos(maxPhotoLongEdge, takePhotoLocationConsent, automatic?.signal);
    return () => automatic?.abort();
  }, [attachmentAdapter, maxPhotoLongEdge, takePhotoLocationConsent, automaticPhotoLocation]);
  const uploading = useSyncExternalStore(attachmentAdapter.subscribe, attachmentAdapter.isSendBlocked, attachmentAdapter.isSendBlocked);

  const onNew = useCallback(async (message: AppendMessage) => {
    const text = message.content
      .filter((part): part is Extract<typeof part, { type: "text" }> => part.type === "text")
      .map((part) => part.text)
      .join("\n");
    const attachments = message.attachments?.map(attachment => ({ id: attachment.id, name: attachment.name,
      media_type: attachment.contentType ?? "application/octet-stream", size_bytes: attachment.file?.size ?? 0 }));
    if (text === "" && !attachments?.length) throw new Error("A message or attachment is required.");
    const shouldSteer = message.steer === true;
    const modelSelection = shouldSteer ? undefined : modelSelectionFromContext(runtimeRef.current?.thread.getModelContext());
    try {
      await store.send(text, { context: getContext?.(), modelSelection, attachments, shouldSteer });
    } catch (error) {
      // Only definite rejections can safely return input to the native draft.
      if (error instanceof CaltraMessageNotSentError ||
        (error instanceof CaltraApiError && error.status >= 400 && error.status < 500 && error.status !== 408)) {
        throw new MessageNotSentError(error.message);
      }
      throw error;
    }
  }, [store, getContext]);

  const projection = useMemo(() => new MessageProjection(store.getMessageKey, { questionParts, vaultPasswordParts, compactionParts, turnActivity }),
    [store, questionParts, vaultPasswordParts, compactionParts, turnActivity]);
  // Keep the native reply anchor after submission while the accepted input is
  // waiting for a worker. The native Cancel control still uses the run state.
  const hasPendingReply = snapshot.session?.has_pending_input === true && snapshot.messages.at(-1)?.role === "user";
  const hasActiveReply = snapshot.isRunning || hasPendingReply;
  const messageRepository = useMemo(() => projection.repository(snapshot.messages, hasActiveReply),
    [projection, snapshot.messages, hasActiveReply]);
  const runtime = useExternalStoreRuntime<ThreadMessage>({
    // Let the viewport initialize against the transcript as soon as it arrives.
    // Composer controls can still be loading when the first row is measured.
    isLoading: !snapshot.historyLoaded || snapshot.session === null || (initializing && !store.restoredHistory && snapshot.messages.length === 0),
    isRunning: snapshot.isRunning,
    hasEarlier: snapshot.hasOlderMessages,
    // Caltra owns cursors/errors; assistant-ui owns loading state and prepend anchoring.
    onLoadEarlier: () => store.loadOlder().catch(() => undefined),
    isSendDisabled: !(snapshot.sendReady ?? snapshot.connection === "connected") || uploading || initializing,
    adapters: { attachments: snapshot.attachmentsEnabled ? attachmentAdapter : undefined },
    messageRepository,
    onNew,
    // assistant-ui calls this from its native Cancel primitive. The store exposes
    // failures via the existing alert; avoid an unhandled event-handler rejection.
    onCancel: async () => { await store.cancel().catch(() => undefined); },
  });

  runtimeRef.current = runtime;
  return runtime;
}

export { useCaltraReasoning, useCaltraReasoningMessages } from "./use_reasoning.js";
export type { CaltraPhotoUploadOptions } from "./photo_upload.js";
export type { CountedToolMessage, TurnActivity } from "./message_projection.js";
export type { AssistantAttachment } from "./attachment_references.js";
