import { z } from "zod";
import type { CaltraSessionTarget } from "./client.js";
import { CaltraSessionTurns, type CaltraWaitOptions } from "./turn.js";

export interface CaltraSessionMetadata extends CaltraSessionTarget {
  id: string;
  organizationId: string;
  principalId: string;
  /** A snapshot at lookup time. Resolve the same external ID again to refresh it. */
  status: "active" | "closed";
}

export interface CaltraSendInput {
  text: string;
  /** Supply a UUID generated before submission to retry safely after a lost response. */
  requestId?: string;
  signal?: AbortSignal;
}

export interface CaltraMessageListOptions {
  cursor?: string;
  limit?: number;
}

const MessagesSchema = z.object({
  id: z.uuid(),
  messages: z.object({
    data: z.array(z.object({
      id: z.uuid(),
      created_at: z.iso.datetime(),
      role: z.enum(["user", "assistant"]),
      status: z.enum(["streaming", "completed", "failed", "cancelled"]),
      text: z.string(),
    })),
    next_cursor: z.string().nullable(),
  }),
});

const SubmissionSchema = z.object({ messageId: z.uuid(), turnId: z.uuid() });

type SessionPost = (action: "read" | "submit" | "read-turn", body: object, signal?: AbortSignal) => Promise<unknown>;

/** Binds transcript, submission and turn operations to the resolved session. */
export class CaltraServerSession implements CaltraSessionMetadata {
  readonly id: string;
  readonly organizationId: string;
  readonly principalId: string;
  readonly workspaceId: string;
  readonly agentId: string;
  readonly externalId: string;
  readonly status: "active" | "closed";
  readonly turns: Pick<CaltraSessionTurns, "get">;
  readonly #turns: CaltraSessionTurns;
  readonly messages: { list: (options?: CaltraMessageListOptions) => Promise<CaltraMessagePage> };

  constructor(metadata: CaltraSessionMetadata, private readonly post: SessionPost) {
    this.id = metadata.id;
    this.organizationId = metadata.organizationId;
    this.principalId = metadata.principalId;
    this.workspaceId = metadata.workspaceId;
    this.agentId = metadata.agentId;
    this.externalId = metadata.externalId;
    this.status = metadata.status;
    this.#turns = new CaltraSessionTurns(this.id, (id, signal) => post("read-turn", { turn_id: id }, signal));
    this.turns = { get: id => this.#turns.get(id) };
    this.messages = { list: options => this.listMessages(options) };
  }

  private async listMessages({ cursor, limit }: CaltraMessageListOptions = {}) {
    const page = MessagesSchema.parse(await this.post("read", { cursor, limit }));
    if (page.id !== this.id) throw new Error("Caltra returned a transcript for a different session.");
    return {
      data: page.messages.data.map(({ created_at, id, role, status, text }) => ({
        id, role, status, text, createdAt: new Date(created_at),
      })),
      nextCursor: page.messages.next_cursor,
    };
  }

  /** Submit once and return the durable turn handle without waiting for execution. */
  async send({ text, requestId = crypto.randomUUID(), signal }: CaltraSendInput) {
    const ack = SubmissionSchema.parse(await this.post("submit", {
      text,
      request_id: requestId,
      // A concurrent submission could otherwise be steered into a different turn later.
      require_new_turn: true,
    }, signal));
    return {
      id: ack.turnId,
      sessionId: this.id,
      messageId: ack.messageId,
      requestId,
      wait: (options?: CaltraWaitOptions) => this.#turns.wait(ack.turnId, options),
    };
  }

  /** Submit a message and wait for that exact turn's terminal result. */
  async run({ text, requestId, ...options }: CaltraSendInput & CaltraWaitOptions) {
    return this.#turns.wait(async signal => (await this.send({ text, requestId, signal })).id, options);
  }
}

export interface CaltraMessagePage {
  data: {
    id: string;
    createdAt: Date;
    role: "user" | "assistant";
    status: "streaming" | "completed" | "failed" | "cancelled";
    text: string;
  }[];
  nextCursor: string | null;
}
