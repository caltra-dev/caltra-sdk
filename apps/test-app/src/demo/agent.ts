import type { CaltraClient, CaltraSession } from "@caltra/client";
import { z } from "zod";

export type DemoRuntime = "hosted" | "codex";

const DemoAgentSchema = z.object({ id: z.uuid(), name: z.string() });

/** Loads the runtime owned by the demo user and keeps the two real chat histories separate. */
export class DemoAgent {
  static async resolve(client: CaltraClient, runtime: DemoRuntime) {
    if (runtime === "hosted") return client.agents.get();
    const response = await fetch(`${import.meta.env.BASE_URL}api/codex-agent`, { method: "POST" });
    if (!response.ok) throw new Error(`Could not set up the Codex demo assistant (HTTP ${response.status}).`);
    return DemoAgentSchema.parse(await response.json());
  }

  static async sessions(client: CaltraClient, agentId: string | undefined): Promise<CaltraSession[]> {
    const limit = 100;
    if (!agentId) return (await client.listSessions({ limit })).data;

    const sessions: CaltraSession[] = [];
    let cursor: string | undefined;
    // The shared list interleaves owned runtimes. Apply the limit after selecting this runtime.
    do {
      const page = await client.listSessions({ limit, cursor });
      sessions.push(...page.data.filter(session => session.agent.id === agentId));
      cursor = page.next_cursor ?? undefined;
    } while (cursor && sessions.length < limit);
    return sessions.slice(0, limit);
  }
}
