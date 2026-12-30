import type { CaltraApiError } from "./error.js";
import { toolMedia, type CaltraSessionTransport } from "./session_runtime.js";
import { ToolResource } from "./tool_resource.js";
import type { CaltraSessionMessage, CaltraToolCall } from "./types.js";

export type CaltraToolMessage = {
  messageId: string; count: number; status: CaltraSessionMessage["status"]; toolCalls?: readonly CaltraToolCall[];
};
type Summaries = { summaries: ReadonlyMap<string, CaltraToolCall[]>; loading: boolean; error: Error | null };
type Detail = { details?: CaltraToolCall; loading: boolean; error: Error | null };
const emptySummaries: Summaries = { summaries: new Map(), loading: false, error: null };
const emptyDetail: Detail = { loading: false, error: null };

/** Session-local resource identity is independent of disclosure ownership, transcript
 * pagination, and provisional lifecycle hints. Full payloads stay out of transcript history. */
export class ToolRuntime {
  private readonly turns = new Map<string, ToolResource<Summaries>>();
  private readonly calls = new Map<string, ToolResource<Detail>>();
  private paused = false;
  private supportsStreams?: boolean;

  negotiate(streams: boolean | undefined) {
    this.supportsStreams = streams;
    for (const resource of this.turns.values()) resource.negotiate(streams);
    for (const resource of this.calls.values()) resource.negotiate(streams);
  }

  constructor(private readonly client: CaltraSessionTransport, private readonly sessionId: string,
    private readonly summaries: (ids: readonly string[], signal: AbortSignal) =>
      Promise<{ message_id: string; tool_calls: CaltraToolCall[] }[]>,
    private readonly delay: (attempt: number) => Promise<void>,
    private readonly invalidate: (error: CaltraApiError, signal: AbortSignal) => Promise<void>,
    private readonly checkIdentity: () => void) {}

  summary(turnId: string, messages: readonly CaltraToolMessage[], live: boolean, counted: (id: string) => boolean) {
    const ids = messages.map(message => message.messageId);
    const key = turnId || JSON.stringify(ids);
    let resource = this.turns.get(key);
    if (!resource) {
      resource = new ToolResource(emptySummaries, this.delay, this.invalidate, this.checkIdentity);
      resource.negotiate(this.supportsStreams);
      resource.setPaused(this.paused);
      this.turns.set(key, resource);
    }
    const owner = resource;
    const needed = messages.filter(message => (message.toolCalls?.length ?? 0) < message.count
      || (message.status !== "streaming" && message.toolCalls?.some(call => call.status === "running") && counted(message.messageId)))
      .map(message => message.messageId);
    const revision = JSON.stringify([live, messages.map(message => [message.messageId, message.status, message.count]), needed]);
    const open = this.client.openSessionToolSummaryEvents?.bind(this.client);
    return owner.view({
      key: revision,
      stream: turnId && live && open ? signal => owner.consume(
        open(this.sessionId, turnId, { signal }), signal, ({ data }) => {
          const summaries = new Map(data.data.map(row => [row.message_id, row.tool_calls]));
          owner.publish({ summaries, loading: false, error: null }, data.terminal);
          return data.terminal;
        }) : undefined,
      read: needed.length && this.client.listSessionToolSummaries ? async signal => {
        const rows = await this.summaries(needed, signal);
        const summaries = new Map(owner.getSnapshot().summaries);
        // Some older APIs omit empty groups. Keep them eligible for the next
        // session update while the call is still materializing.
        for (const id of needed) summaries.set(id, []);
        for (const row of rows) summaries.set(row.message_id, row.tool_calls);
        return { summaries, loading: false, error: null };
      } : undefined,
    });
  }

  cachedDetail(messageId: string, toolId: string, status?: CaltraToolCall["status"]) {
    const details = this.calls.get(JSON.stringify([messageId, toolId]))?.getSnapshot().details;
    // A scoped image belongs only to its active disclosure, never to a future subscription.
    if (details && toolMedia(details.result, details)) return undefined;
    if (details && (status === undefined || details.status === status || status === "running")) return details;
    return undefined;
  }

  detail(messageId: string, toolId: string, status?: CaltraToolCall["status"], embedded?: CaltraToolCall) {
    const key = JSON.stringify([messageId, toolId]);
    let resource = this.calls.get(key);
    if (!resource) {
      resource = new ToolResource<Detail>(embedded ? { ...emptyDetail, details: embedded } : emptyDetail,
        this.delay, this.invalidate, this.checkIdentity,
        state => toolMedia(state.details?.result, state.details) ? emptyDetail : undefined);
      resource.negotiate(this.supportsStreams);
      resource.setPaused(this.paused);
      this.calls.set(key, resource);
    }
    const owner = resource;
    const lifecycle = embedded && embedded.status !== "running" ? embedded.status : status ?? embedded?.status;
    const open = this.client.openSessionToolDetailEvents?.bind(this.client);
    const read = async (signal: AbortSignal) => {
      if (!this.client.getSessionToolDetails) throw new Error("This transport does not support tool details.");
      const details = await this.client.getSessionToolDetails(this.sessionId, messageId, toolId, signal, { includeImages: true });
      if (details.id !== toolId) throw new Error("Caltra returned a different tool call.");
      return { details, loading: false, error: null };
    };
    return owner.view({
      key: lifecycle ?? "unknown",
      embedded: embedded?.arguments !== undefined && embedded.status !== "running" ? { ...emptyDetail, details: embedded } : undefined,
      stream: lifecycle === "running" && open ? async signal => {
        let receipt = false;
        await owner.consume(open(this.sessionId, messageId, toolId, { signal }), signal, ({ data }) => {
          const details = data.tool_call;
          const terminal = details.status !== "running";
          // A stream supplies receipts only. Close it before reading the selected image on demand.
          if (terminal && toolMedia(details.result, details)?.hasImages === false) {
            receipt = true;
            return true;
          }
          owner.publish({ details, loading: false, error: null }, terminal);
          return terminal;
        });
        if (receipt && !signal.aborted) {
          const snapshot = await read(signal);
          if (!signal.aborted) owner.publish(snapshot, true);
        }
      } : undefined,
      read,
      isTerminal: state => !!state.details && state.details.status !== "running",
    });
  }

  reconcile() {
    for (const resource of this.turns.values()) {
      const current = resource.getSnapshot().summaries;
      if ([...current.values()].some(calls => !calls.length || calls.some(call => call.status === "running"))) {
        resource.reconcile();
      }
    }
    for (const resource of this.calls.values()) {
      if (resource.getSnapshot().details?.status === "running") resource.reconcile();
    }
  }

  setPaused(paused: boolean) {
    this.paused = paused;
    for (const resource of this.turns.values()) resource.setPaused(paused);
    for (const resource of this.calls.values()) resource.setPaused(paused);
  }

  clear() {
    this.supportsStreams = undefined;
    for (const resource of this.turns.values()) resource.dispose(emptySummaries);
    for (const resource of this.calls.values()) resource.dispose(emptyDetail);
    this.turns.clear();
    this.calls.clear();
  }
}
