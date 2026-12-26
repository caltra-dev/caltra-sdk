import { strict as assert } from "node:assert";
import { CaltraServerClient, CaltraServerError } from "@caltra/server";

/** Exercises the installed package against a dedicated test workspace using synthetic text only. */
class SessionSmoke {
  static async run({ CALTRA_API_URL, CALTRA_API_KEY, CALTRA_WORKSPACE_ID, CALTRA_PROVISION_SMOKE }: NodeJS.ProcessEnv) {
    if (CALTRA_PROVISION_SMOKE !== "true" || !CALTRA_API_URL || !CALTRA_API_KEY || !CALTRA_WORKSPACE_ID) {
      throw new Error("Provide the API URL, server key and workspace ID and opt in with CALTRA_PROVISION_SMOKE=true.");
    }
    const client = new CaltraServerClient({ apiKey: CALTRA_API_KEY, apiUrl: CALTRA_API_URL });
    const workspaceId = CALTRA_WORKSPACE_ID;
    const identity = await client.agentIdentities.get({
      workspaceId,
      owner: { system: true },
      externalId: "caltra-sdk-session-smoke",
      createIfMissing: { name: "SDK session test", instructions: "Answer in one short sentence." },
    });
    const agent = await client.agents.get({
      workspaceId,
      owner: { agentIdentityExternalId: identity.externalId },
      externalId: "caltra-sdk-session-smoke",
      createIfMissing: { name: "SDK session test" },
    });

    const target = { workspaceId, agentId: agent.id, externalId: crypto.randomUUID() };
    const session = await client.sessions.get(target);
    assert.equal(session.status, "active");
    const input = { text: "What is two plus three?", requestId: crypto.randomUUID() };
    const turn = await session.send(input);
    assert.equal((await session.send(input)).id, turn.id);
    const first = await turn.wait();
    assert.ok(first.text);
    const second = await session.run({ text: "What is six plus one?" });
    assert.ok(second.text);
    assert.notEqual(second.id, first.id);

    const reopened = await client.sessions.get(target);
    assert.equal(reopened.id, session.id);
    const saved = await reopened.turns.get(turn.id);
    assert.deepEqual(await saved.wait(), first);
    const last = await reopened.messages.list({ limit: 1 });
    assert.equal(last.data[0]?.text, second.text);
    assert.ok(last.nextCursor);
    const older = await reopened.messages.list({ cursor: last.nextCursor });
    assert.equal(older.data.filter(message => message.id === turn.messageId).length, 1);
    console.log(JSON.stringify({ sessionId: session.id, firstTurnId: first.id, secondTurnId: second.id }));
  }
}

SessionSmoke.run(process.env).catch(error => {
  // Avoid printing credentials, provider payloads, or transcript text on failure.
  if (error instanceof CaltraServerError) console.error(error.status, error.code, error.requestId);
  else console.error(error.name, error.stack?.split("\n").find((line: string) => line.includes(" at ")));
  process.exitCode = 1;
});
