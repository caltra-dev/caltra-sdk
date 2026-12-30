# `@caltra/server`

The server-only Caltra SDK. Keep its API key in trusted backend code and never ship it to a browser.

## Server sessions

Use an environment server key with `agents:provision` for the workspace. An existing
hosted agent owned by a workspace identity is enough to start a conversation.

```ts
import { CaltraServerClient } from "@caltra/server";

const client = new CaltraServerClient({ apiKey: config.caltraApiKey });
const session = await client.sessions.get({
  workspaceId,
  agentId,
  externalId: "support:ticket-123",
});
const result = await session.run({ text: "Summarize the support request." });
console.log(result.text);
```

Authorize the caller in your application before resolving a session. Choose a stable
`externalId` for each conversation within a workspace and agent. Calling `get`
again resolves the same session with refreshed metadata, including `id`, `workspaceId`,
`organizationId`, `principalId` and `status`. Closed sessions support history reads.

### Submit now and wait later

```ts
// Store this UUID alongside the input before sending so a network retry can reuse it.
const input = { text: "Which question is still open?", requestId: crypto.randomUUID() };
const turn = await session.send(input);
const answer = await turn.wait({ timeoutMs: 60_000, pollIntervalMs: 1_000 });

// In another process, resolve the same session and load the saved turn ID.
const saved = await session.turns.get(turn.id);
const sameAnswer = await saved.wait();

const page = await session.messages.list({ limit: 25 });
if (page.nextCursor) {
  const older = await session.messages.list({ cursor: page.nextCursor, limit: 25 });
}
```

`send` returns the acknowledged turn ID, session ID, message ID and request ID.
Reusing a request UUID with the same text in the same session returns the same
submission. Omit it to generate a fresh UUID on each call. A session accepts one new
turn at a time. A concurrent submission raises `CaltraServerError` with code
`turn_in_progress` (HTTP 409). Use independent sessions for concurrent runs.

`wait` polls the submitted turn ID directly. A completed result contains `id`,
`sessionId`, `status` and `text`, the visible text of the last completed assistant
message or `null` when absent. Failed and cancelled turns throw `CaltraTurnError`
with `turnId`, `sessionId` and `status`. Transcript pages contain `data` in chronological
order. Use `nextCursor` for older messages until it is `null`.

Both `run` and `wait` accept `timeoutMs` (default 120,000), `pollIntervalMs` (default
1,000) and an optional `signal`. The deadline for `run` includes submission. An abort
or a local `TimeoutError` stops waiting while the remote turn can continue. Resume
with the saved turn ID, or retry with the same request ID if the submission response
was lost.

### Provision a workspace-owned agent

To create a workspace identity, the key also needs `agent-identities:provision`.
Use `createIfMissing` to opt into provisioning. Omit it for lookup only.

```ts
const identity = await client.agentIdentities.get({
  workspaceId,
  owner: { system: true },
  externalId: "support",
  createIfMissing: { name: "Support", instructions: "Help resolve support tickets." },
});
const agent = await client.agents.get({
  workspaceId,
  owner: { agentIdentityExternalId: identity.externalId },
  externalId: "triage",
  createIfMissing: { name: "Triage" },
});
const agentId = agent.id;
```

The [runnable smoke example](https://github.com/caltra-dev/caltra-sdk/blob/main/packages/server/examples/session.ts) provisions or reuses one test
identity and hosted agent, opens a new session and runs two model turns. Use a
dedicated test workspace with a configured model. After building the server
package, supply `CALTRA_API_URL`, `CALTRA_API_KEY` and `CALTRA_WORKSPACE_ID` through your
server environment and run `CALTRA_PROVISION_SMOKE=true node packages/server/examples/session.ts`
from the repository root on Node 24+. The example prints only the session and turn
IDs on success.

### Live voice settings (development preview)

An environment key with `agents:provision` can configure a hosted runtime's Live model independently of its reasoning model:

```ts
const target = { workspaceId, agentId };
const live = await caltra.agents.getLiveSettings(target);
// Present live.models to your operator and use their selected model ID.
await caltra.agents.updateLiveSettings({
  ...target,
  settings: { enabled: true, platformModelId: selectedLiveModelId, voice: "marin" },
});
```

Set `liveModel` to `"gpt-live-1.2"`, `"gemini-live-1"`, or `"gemini-live-duplex-1"` to switch models. Voices are specific to each model. For example, use `"marin"` for GPT Live or `"Kore"` for Gemini Live. The response includes `liveModel`, `videoEnabled`, and `availableLiveModels`. A model with `available: false` lacks provider configuration in the current environment. Older APIs may omit these fields, which read as `null`, `false`, and `[]`.

Either model can accept camera sharing when `videoEnabled` is set and the caller opts in. To change only the camera policy or GPT Live's reply timing, send those settings together or individually.

```ts
await caltra.agents.updateLiveSettings({ ...target, settings: { videoEnabled: true, speechEagerness: "low" } });
```

For GPT Live 1.2, browser calls that negotiate video run with provider recording disabled, even when the caller leaves the camera off.

Choose `low` for more time to finish, `medium` for the default or `high` for earlier replies. Changes apply to new calls. Older servers may omit `live.speechEagerness` on reads.

Full updates require explicit `enabled`, `platformModelId` and `voice` fields. Enabling requires an eligible model and voice; disabling may retain saved choices. Disabling ends active calls through server recovery. Model and voice changes apply to new calls. These methods preserve reasoning defaults and other capabilities, and never return provider credentials. They require the API version containing the Live settings endpoints; they are not yet published in a package release.

```ts
import { CaltraServerClient } from "@caltra/server";

const caltra = new CaltraServerClient({ apiKey: config.caltraApiKey });

const workspace = await caltra.workspaces.get({
  externalId: piriaOrganization.id,
  createIfMissing: { name: piriaOrganization.name },
});

await caltra.agents.get({
  owner: { tenantUserExternalId: user.id },
  workspaceId: workspace.id,
  createIfMissing: {
    name: "Piria Assistant",
  },
});
```

Create an origin-bound client authorization for an authenticated product user without exposing the
Caltra API key or client token to browser code:

```ts
const authorization = await caltra.clientAuthorizations.create({
  origin: config.customerWebOrigin,
  tenantUser: {
    externalId: user.id,
    firstName: user.firstName,
    lastName: user.lastName,
  },
  workspace: {
    externalId: organization.id,
    createIfMissing: { name: organization.name },
  },
});

return { authorization_code: authorization.authorizationCode };
```

Fastify applications can install that authorization bridge at the default
`/api/caltra/authorize` route. The host callback remains responsible for authenticating its user,
authorizing the requested workspace, and running any application-specific provisioning:

```ts
import caltraFastify from "@caltra/server/fastify";

await app.register(caltraFastify, {
  client: caltra,
  resolveIdentity: async (request, { requestedWorkspaceExternalId }) => {
    const user = await piriaAuth.resolve(request);
    if (!user || !await memberships.hasAccess(user.id, requestedWorkspaceExternalId)) return null;
    return {
      firstName: user.firstName,
      lastName: user.lastName,
      userExternalId: user.id,
      workspaceExternalId: requestedWorkspaceExternalId,
    };
  },
});
```

Structured names are optional. When supplied, they synchronize the Caltra tenant identity; omitted
fields preserve the names already stored in Caltra.

Without `createIfMissing`, `workspaces.get()` returns `null` when the external ID is unknown. With
`createIfMissing`, concurrent calls converge on the same workspace for the API key's Caltra
environment. The same external ID in another environment identifies a separate workspace.

Use `workspaces.update({ externalId, name })` to rename an existing workspace. Omitted fields keep
their stored values, and an unknown external ID throws a `resource_not_found` error. It requires
`client_tokens:create` and Caltra API 0.2.121 or later.

Use `browserEnabled: true` or `browserEnabled: false` on `agents.get` to change only the hosted runtime’s browser grant. Omit `capabilities` when patching browser access. Passing an explicit capability list replaces all grants, including `sandbox` when omitted from that list. Sandbox grants allow commands, text file operations and desktop control within a hosted session.

Agent provisioning requires `agents:provision`. It creates or reuses the user’s hosted agent without creating an agent identity. Add `syncName` to update an existing agent’s display name; creation is idempotent for the same workspace and user. Caltra must expose the agent provisioning API before deploying this SDK version to consumers.

Use `caltra.agentIdentities.get(...)` when you need a separate identity with its own instructions and access relationships. That operation requires `agent-identities:provision`.


### Isolating application instances

```ts
const caltra = new CaltraServerClient({
  apiKey: process.env.CALTRA_API_KEY!,
  workspaceNamespace: "myapp-local",
});
```

The API key determines access scope. There is no environment selector in the SDK
or server/client API. Create the appropriate key in Caltra's environment settings;
the integration supplies only that key. Obsolete environment fields are rejected.

`workspaceNamespace` optionally prefixes workspace external IDs as `namespace:externalId`.
Use distinct namespaces for development instances and previews sharing a key.
Browser workspace IDs and host-application authorization checks stay unchanged.

### Hosted-agent model policy

An environment server key with `agents:provision` can manage a hosted agent in an active workspace belonging to that key's organization and environment:

```ts
const policy = await server.agents.getModelPolicy({ workspaceId, agentId });
await server.agents.updateModelPolicy({
  workspaceId,
  agentId,
  default: { platformModelId, reasoningLevel: "high" },
  allowedChoices: [
    { platformModelId, reasoningLevel: null },
    { platformModelId, reasoningLevel: "high" },
  ],
});
```

`default: null` restores workspace/organization inheritance. Omit `default` to preserve it. `allowedChoices` replaces the additional model/reasoning pairs; omit it to preserve the list or pass `[]` to clear it. Duplicate pairs are collapsed. `reasoningLevel: null` means automatic reasoning, not every supported effort. Reads return `inheritsModelPolicy`, `default` (null when inherited), `effectiveDefault` (null when unavailable), and `allowedChoices`.

Updates are atomic. Every explicit model must be active with an active route, and a non-null reasoning level must be supported by every active route. Invalid choices return `400 invalid_model_policy`; malformed bodies return `400 invalid_request`. Invalid, expired, or revoked keys return 401, missing scope or inaccessible workspaces return 403, and absent, inactive, external, or wrong-workspace agents return 404. Errors are `CaltraServerError` instances.

Defaults apply to future sessions only. Existing sessions retain their original default, which stays selectable independently of the additional choices. Clearing additional choices does not alter recorded turns or an in-progress reply. Per-message model selection remains authorized against the session's currently available choices when a new turn is submitted.

The wire endpoints are `GET` and `PATCH /server/v1/workspaces/{workspace_id}/agents/{agent_id}/model-policy`. Keep server keys on your trusted server; browser client tokens cannot manage policy.

## Capability settings (0.10.0+)

The methods below are available from `@caltra/server@0.10.0`. They configure saved runtime choices and environment creation defaults; they do not grant permission to a user or agent identity. The API key requires `agents:provision` in the selected environment.

```ts
const page = await server.capabilitySettings.list({
  workspaceId,
  target: { kind: "agent", id: runtimeId },
});

await server.capabilitySettings.update({
  workspaceId,
  target: { kind: "agent", id: runtimeId },
  changes: [{ capabilityId, enabled: true, mode: "summary" }],
});

await server.capabilitySettings.update({
  workspaceId,
  target: { kind: "environment", id: environmentId },
  changes: [{ capabilityId, mode: "on_demand" }],
  applyToExistingRuntimes: true,
});
```

- New runtimes copy the environment defaults. Existing runtimes keep their saved values unless an environment update explicitly applies to existing runtimes.
- New sessions copy their runtime's loading choices. Existing session loading does not change when a runtime or environment default changes.
- `on_demand`, `summary`, and `full_definition` are concrete modes. Null/inherit is rejected.
- Omission preserves each field. Disabling a runtime capability does not discard its loading choice.
- Enablement is controlled by the runtime; session targets accept only loading changes.
- Bulk application is environment-only and atomic. It patches only submitted fields on non-revoked hosted runtimes in that environment. Reads return `runtimeCount`; updates return `affectedRuntimes`.
- `agents.get` also accepts `capabilityLoading` patches when creating or looking up a runtime. Omission preserves saved settings.

The HTTP endpoints remain `/server/v1/workspaces/{workspace_id}/capability-loading/read` and `/set` for compatibility. Model-policy inheritance is separate and unchanged.

Agent delegation uses these same controls. Query `capabilitySettings.list` with `query: "Agent delegation"`, select the platform-managed capability, and update its `enabled` and `mode` fields. The runtime Overview toggle edits that same record. The acting user or agent identity still needs the capability permission and Use access to a target identity with an eligible default runtime; configuring the runtime never grants either permission. Delegated sessions and their asynchronous result messages are managed by Caltra.
