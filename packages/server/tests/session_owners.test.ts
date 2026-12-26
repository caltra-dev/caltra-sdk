import { expect, it } from "vitest";
import { CaltraServerClient } from "../src/index.js";

it("rejects ambiguous provisioning authority before contacting the backend", async () => {
  const client = new CaltraServerClient({ apiKey: "test", fetch: async () => { throw new Error("Unexpected request"); } });
  const input = {
    workspaceId: crypto.randomUUID(), externalId: "orders",
    owner: { tenantUserExternalId: "user", system: true, agentIdentityExternalId: "support" },
  };
  // JavaScript clients can pass both owner selectors at once.
  // @ts-expect-error The public owner union should reject this at compile time too.
  await expect(client.agentIdentities.get(input)).rejects.toThrow(TypeError);
  // @ts-expect-error The agent owner must also be unambiguous.
  await expect(client.agents.get(input)).rejects.toThrow(TypeError);
});

it("provisions a workspace identity and resolves its hosted agent without synchronizing optional settings", async () => {
  const workspaceId = crypto.randomUUID();
  const identity = { external_id: "orders", id: crypto.randomUUID(), name: "Order assistant" };
  const agent = { id: crypto.randomUUID(), name: identity.name };
  const calls: unknown[] = [];
  const client = new CaltraServerClient({ apiKey: "test", fetch: async (url, init) => {
    calls.push({ path: new URL(String(url)).pathname, body: JSON.parse(String(init?.body)) });
    return Response.json(calls.length === 1 ? identity : agent);
  } });
  const result = await client.agentIdentities.get({
    workspaceId, externalId: identity.external_id, owner: { system: true },
    createIfMissing: { instructions: "Resolve orders.", name: identity.name },
  });
  const createIfMissing = { name: result.name, extra: "local only" };
  await expect(client.agents.get({
    workspaceId, owner: { agentIdentityExternalId: result.externalId }, createIfMissing, externalId: "support",
  })).resolves.toEqual(agent);
  expect(calls).toEqual([
    {
      path: `/server/v1/workspaces/${workspaceId}/agent-identities/get`,
      body: {
        owner: { system: true }, external_id: identity.external_id,
        create_if_missing: { instructions: "Resolve orders.", name: identity.name, description: "" },
      },
    },
    {
      path: `/server/v1/workspaces/${workspaceId}/agents/get`,
      body: { owner: { agent_identity_external_id: identity.external_id }, external_id: "support", create_if_missing: { name: agent.name } },
    },
  ]);
});
