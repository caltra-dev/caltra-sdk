export class WebRtcNetworkError extends Error {}

type BrowserConnection = EventTarget & { readonly type?: string };

export function browserOffline(): boolean {
  return globalThis.navigator?.onLine === false;
}

/** Ignore bandwidth estimates and RTT changes. These can fluctuate on the same network. */
export function observeNetwork(changed: () => void): () => void {
  const window = globalThis.window;
  const connection = (globalThis.navigator as (Navigator & { connection?: BrowserConnection }) | undefined)?.connection;
  let type = connection?.type;
  const connectionChanged = () => {
    if (connection?.type === type) return;
    type = connection?.type;
    changed();
  };
  window?.addEventListener?.('online', changed);
  window?.addEventListener?.('offline', changed);
  connection?.addEventListener?.('change', connectionChanged);
  return () => {
    window?.removeEventListener?.('online', changed);
    window?.removeEventListener?.('offline', changed);
    connection?.removeEventListener?.('change', connectionChanged);
  };
}

export function waitForNetwork(signal: AbortSignal, timeoutMs?: number): Promise<void> {
  signal.throwIfAborted();
  if (!browserOffline()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const finish = (error?: unknown) => {
      remove();
      signal.removeEventListener('abort', cancelled);
      clearTimeout(timeout);
      if (error) reject(error);
      else resolve();
    };
    const changed = () => { if (!browserOffline()) finish(); };
    const cancelled = () => finish(signal.reason);
    const remove = observeNetwork(changed);
    const timeout = timeoutMs === undefined ? undefined : setTimeout(() => finish(new WebRtcNetworkError()), timeoutMs);
    signal.addEventListener('abort', cancelled, { once: true });
    changed();
  });
}

export function networkDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      signal.removeEventListener('abort', cancel);
      resolve();
    }, milliseconds);
    const cancel = () => {
      clearTimeout(timeout);
      reject(signal.reason);
    };
    signal.addEventListener('abort', cancel, { once: true });
  });
}

/** Detach from a browser promise that has no AbortSignal parameter. */
export async function untilAborted<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  let cancel!: () => void;
  const cancelled = new Promise<never>((_resolve, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
  });
  try { return await Promise.race([operation, cancelled]); }
  finally { signal.removeEventListener('abort', cancel); }
}

/** With non-trickle signaling, wait for the final batch and submit the browser's current SDP. */
export function gatherWebRtcOffer(peer: RTCPeerConnection, offer: RTCSessionDescriptionInit, signal: AbortSignal, applied: () => void, allowPartial: boolean): Promise<string> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    let localApplied = false;
    let finalCandidate = false;
    let finished = false;
    const complete = (partial = false) => {
      if (!localApplied || (!partial && !finalCandidate && peer.iceGatheringState !== 'complete')) return false;
      const sdp = peer.localDescription?.sdp;
      // Offline browsers can report completion without creating any usable candidate.
      finish(!browserOffline() && sdp && /^a=candidate:/m.test(sdp) ? sdp : undefined, new WebRtcNetworkError());
      return true;
    };
    const stateChanged = () => { complete(); };
    const finish = (sdp?: string, error?: unknown) => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      peer.removeEventListener('icegatheringstatechange', stateChanged);
      peer.removeEventListener('icecandidate', candidate);
      signal.removeEventListener('abort', cancel);
      if (sdp !== undefined) resolve(sdp);
      else reject(error);
    };
    const candidate = (event: RTCPeerConnectionIceEvent) => {
      if (event.candidate !== null) return;
      finalCandidate = true;
      complete();
    };
    const cancel = () => finish(undefined, signal.reason);
    const timeout = setTimeout(() => {
      if (!complete(allowPartial)) finish(undefined, new WebRtcNetworkError());
    }, 3_500);
    // Observe both completion signals before setLocalDescription can emit either of them.
    peer.addEventListener('icegatheringstatechange', stateChanged);
    peer.addEventListener('icecandidate', candidate);
    signal.addEventListener('abort', cancel, { once: true });
    void Promise.resolve().then(() => { if (!finished) return peer.setLocalDescription(offer); }).then(() => {
      if (finished) return;
      applied();
      localApplied = true;
      complete();
    }, error => finish(undefined, error));
  });
}

/** Fetch cannot reliably report its cause, so only known transport errors enter this path. */
export function webRtcRequestInterrupted(error: unknown): boolean {
  return error instanceof DOMException && ['NetworkError', 'TimeoutError'].includes(error.name)
    || error instanceof TypeError && /^(failed to fetch|fetch failed|load failed|network request failed|networkerror when attempting to fetch resource\.?)/i.test(error.message);
}
