import { z } from "zod";
import { CaltraServerError } from "../error.js";
import { CaltraServerSession } from "./session.js";

export interface CaltraSessionTarget {
  workspaceId: string;
  agentId: string;
  /** A stable application key scoped to this agent. */
  externalId: string;
}

const SessionSchema = z.object({
  id: z.uuid(),
  organization_id: z.uuid(),
  workspace_id: z.uuid(),
  principal_id: z.uuid(),
  status: z.enum(["active", "closed"]),
});

/** Opens application sessions with the server key's workspace authority. */
export class CaltraSessionsClient {
  readonly #apiKey: string;

  constructor(
    apiKey: string,
    private readonly apiUrl: string,
    private readonly fetchImplementation: typeof fetch,
  ) {
    this.#apiKey = apiKey;
  }

  /** Resolves or creates the same session for each (workspace, agent, external ID). */
  async get({ workspaceId, agentId, externalId }: CaltraSessionTarget): Promise<CaltraServerSession> {
    const base = `${this.apiUrl}/server/v1/workspaces/${encodeURIComponent(workspaceId)}/application-sessions`;
    const post = async (action: string, body: object, signal?: AbortSignal): Promise<unknown> => {
      signal?.throwIfAborted();
      const response = await this.fetchImplementation(`${base}/${action}`, {
        method: "POST",
        headers: { authorization: `Bearer ${this.#apiKey}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal,
      });
      if (!response.ok) {
        const problem = await CaltraServerError.fromResponse(response);
        signal?.throwIfAborted();
        throw problem;
      }
      return response.json();
    };
    const session = SessionSchema.parse(await post("get", { agent_id: agentId, external_id: externalId }));
    if (session.workspace_id !== workspaceId) throw new Error("Caltra returned a session for a different workspace.");
    return new CaltraServerSession({
      id: session.id,
      workspaceId,
      agentId,
      externalId,
      organizationId: session.organization_id,
      principalId: session.principal_id,
      status: session.status,
    }, (action, body, signal) => post(action, { ...body, session_id: session.id }, signal));
  }
}
