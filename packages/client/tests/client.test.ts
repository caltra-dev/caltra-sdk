import { describe, expect, it, vi } from "vitest";
import { CaltraApiError, CaltraClient } from "../src/index.js";

const sessionId = "40000000-0000-4000-8000-000000000001";
const agentIdentityId = "50000000-0000-4000-8000-000000000001";

describe("CaltraClient", () => {
  it("negotiates opaque password parts and only writes to the authenticated, non-redirecting vault route", async () => {
    const requestId = "40000000-0000-4000-8000-000000000002";
    const request = { id: requestId, status: "pending", vault_item_id: agentIdentityId, vault_name: "Accounts",
      username: "lea", label: "Scheduling", origins: ["https://example.test"], expires_at: "2030-01-01T00:00:00Z" };
    const part = { type: "vault_password_request", request_id: requestId };
    const password = "  fixture-only  ";
    const writes: unknown[] = [];
    let reflect = false;
    const client = new CaltraClient({ apiUrl: "https://api.example.test", authorizationCodeProvider: async () => "code", fetch: async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/auth/authenticate")) return Response.json({ client_token: "token",
        expires_at: new Date(Date.now()+600000).toISOString(), refresh_after: new Date(Date.now()+500000).toISOString() });
      if (path.endsWith("/messages")) {
        expect(new Headers(init?.headers).get("accept")).toContain("application/vnd.caltra.vault-password-requests+json");
        return Response.json({ data: [{ id: sessionId, created_at: request.expires_at, role: "assistant", status: "completed",
          text: "", parts: [part] }], next_cursor: null });
      }
      expect(path).toBe(`/client/v1/sessions/${sessionId}/vault-password-requests/${requestId}`);
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer token");
      expect(init).toMatchObject({ cache: "no-store", redirect: "error" });
      if (init?.method !== "POST") return Response.json(request);
      writes.push(JSON.parse(String(init.body)));
      if (reflect) return Response.json({ detail: password }, { status: 409 });
      return Response.json({ status: "updated", submission_message_id: agentIdentityId });
    } });
    expect((await client.listSessionMessages(sessionId)).data[0]?.parts).toEqual([part]);
    expect(await client.getVaultPasswordRequest(sessionId, requestId)).toEqual(request);
    await client.submitVaultPasswordRequest(sessionId, requestId, { password });
    reflect = true;
    await expect(client.submitVaultPasswordRequest(sessionId, requestId, { cancel: true })).rejects.toThrow("Vault password request failed.");
    expect(writes).toEqual([{ password }, { cancel: true }]);
  });

  it.each([undefined, true])("negotiates location support with attachment APIs that return capability %s", async capability => {
    const client = new CaltraClient({ apiUrl: "https://api.example.test", authorizationCodeProvider: async () => "code", fetch: async (input, init) => {
      if (String(input).endsWith("/auth/authenticate")) return Response.json({ client_token: "token", expires_at: new Date(Date.now()+600000).toISOString(), refresh_after: new Date(Date.now()+500000).toISOString() });
      expect(new Headers(init?.headers).get("accept")).toContain("application/vnd.caltra.photo-location.v1+json");
      return Response.json({ enabled: true, photo_location_enabled: capability });
    } });
    expect((await client.getAttachmentSettings(sessionId)).photo_location_enabled).toBe(capability);
  });

  it("resolves attachment downloads with the browser token and escapes resource IDs", async () => {
    const client = new CaltraClient({ apiUrl: "https://api.example.test", authorizationCodeProvider: async () => "code", fetch: async (input, init) => {
      if (String(input).endsWith("/auth/authenticate")) return Response.json({ client_token: "token", expires_at: new Date(Date.now()+600000).toISOString(), refresh_after: new Date(Date.now()+500000).toISOString() });
      expect(new URL(String(input)).pathname).toBe("/client/v1/sessions/session%2Fid/attachments/file%2Fid/download");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer token");
      return Response.json({ url: "https://storage.test/signed" });
    } });
    expect(await client.downloadAttachment("session/id", "file/id")).toEqual({ url: "https://storage.test/signed" });
  });
  it("adds host authentication headers to the default authorization request", async () => {
    const fetchImplementation = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      if (String(input) === "https://host.example.test/api/caltra/authorize") {
        const headers = new Headers(init?.headers);
        expect(headers.get("authorization")).toBe("Bearer host-token");
        expect(init).toMatchObject({
          body: JSON.stringify({ workspace_external_id: "organization-1" }),
          credentials: "same-origin",
          method: "POST",
        });
        return Response.json({ authorization_code: "cac_test" });
      }
      if (String(input).endsWith("/caltra/v1/auth/authenticate")) {
        return Response.json({
          client_token: "client-token",
          expires_at: new Date(Date.now() + 600_000).toISOString(),
          refresh_after: new Date(Date.now() + 540_000).toISOString(),
        });
      }
      return Response.json({ data: [], next_cursor: null });
    });
    const client = new CaltraClient({
      apiUrl: "https://api.example.test",
      authorizationHeadersProvider: async () => ({ authorization: "Bearer host-token" }),
      authorizationRoute: "https://host.example.test/api/caltra/authorize",
      fetch: fetchImplementation as typeof fetch,
      workspaceExternalId: "organization-1",
    });

    await expect(client.listSessions()).resolves.toEqual({ data: [], next_cursor: null });
  });

  it("keeps the browser receiver when using the global fetch implementation", async () => {
    const fetchImplementation = vi.fn(function (this: typeof globalThis, input: RequestInfo | URL) {
      expect(this).toBe(globalThis);
      if (input.toString().endsWith("/caltra/v1/auth/authenticate")) {
        return Promise.resolve(Response.json({
          client_token: "client-token",
          expires_at: new Date(Date.now() + 600_000).toISOString(),
          refresh_after: new Date(Date.now() + 540_000).toISOString(),
        }));
      }
      return Promise.resolve(Response.json({ data: [], next_cursor: null }));
    });
    vi.stubGlobal("fetch", fetchImplementation);

    try {
      const client = new CaltraClient({
        apiUrl: "https://api.example.test",
        authorizationCodeProvider: async () => "cac_test",
      });

      await expect(client.listSessions()).resolves.toEqual({ data: [], next_cursor: null });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("uses the browser token for session discovery", async () => {
    const fetchImplementation = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/caltra/v1/auth/authenticate")) {
        return Response.json({
          client_token: "client-token",
          expires_at: new Date(Date.now() + 600_000).toISOString(),
          refresh_after: new Date(Date.now() + 540_000).toISOString(),
        });
      }
      if (init?.method === "POST") {
        return Response.json({
          agent: { id: agentIdentityId, name: "Test agent" },
          auto_name: false,
          title: null,
          title_source: null,
          title_updated_at: null,
          agentIdentity: { id: agentIdentityId, name: "Support" },
          created_at: "2026-08-26T16:00:00.000Z",
          external_id: null,
          id: sessionId,
          status: "active",
          updated_at: "2026-08-26T16:00:00.000Z",
        }, { status: 201 });
      }
      return Response.json({ data: [], next_cursor: null });
    });
    const client = new CaltraClient({
      apiUrl: "https://api.example.test/",
      authorizationCodeProvider: async () => "cac_test",
      fetch: fetchImplementation as typeof fetch,
    });

    await client.listSessions({ cursor: "next", limit: 10 });

    const listUrl = fetchImplementation.mock.calls[1]![0] as URL;
    expect(listUrl.toString()).toBe(
      "https://api.example.test/client/v1/sessions?limit=10&cursor=next",
    );
    const listHeaders = fetchImplementation.mock.calls[1]![1]!.headers as Headers;
    expect(listHeaders.get("authorization")).toBe("Bearer client-token");
    expect(listHeaders.get("x-caltra-session-metadata")).toBe("true");
  });

  it("looks up the tenant user's stable session by external ID", async () => {
    const fetchImplementation = vi.fn(async (input: URL | RequestInfo) => {
      if (input.toString().endsWith("/caltra/v1/auth/authenticate")) {
        return Response.json({
          client_token: "client-token",
          expires_at: new Date(Date.now() + 600_000).toISOString(),
          refresh_after: new Date(Date.now() + 540_000).toISOString(),
        });
      }
      return Response.json({
        agent: { id: agentIdentityId, name: "Test agent" },
        auto_name: true,
        title: "Piria Assistant",
        title_source: "generated",
        title_updated_at: "2026-09-03T18:00:00.000Z",
          agentIdentity: { id: agentIdentityId, name: "Piria Assistant" },
        created_at: "2026-09-03T18:00:00.000Z",
        external_id: "primary",
        id: sessionId,
        status: "active",
        updated_at: "2026-09-03T18:00:00.000Z",
      });
    });
    const client = new CaltraClient({
      apiUrl: "https://api.example.test",
      authorizationCodeProvider: async () => "cac_test",
      fetch: fetchImplementation as typeof fetch,
    });

    await expect(client.sessions.get({ externalId: "primary" }))
      .resolves.toMatchObject({ id: sessionId, external_id: "primary" });
    expect(fetchImplementation.mock.calls[1]![1]).toMatchObject({
      body: JSON.stringify({ external_id: "primary" }),
      method: "POST",
    });
  });

  it("throws a structured Caltra error for RFC problem responses", async () => {
    const client = new CaltraClient({
      apiUrl: "https://api.example.test",
      authorizationCodeProvider: async () => "cac_test",
      fetch: (async (input) => input.toString().endsWith("/caltra/v1/auth/authenticate")
        ? Response.json({
          client_token: "client-token",
          expires_at: new Date(Date.now() + 600_000).toISOString(),
          refresh_after: new Date(Date.now() + 540_000).toISOString(),
        })
        : Response.json({
          code: "resource_not_found",
          detail: "The session is unavailable.",
          request_id: "request-1",
          retryable: false,
          status: 404,
          title: "Resource not found",
          type: "https://api.caltra.dev/problems/resource-not-found",
        }, { status: 404 })) as typeof fetch,
    });

    const error = await client.listSessionMessages(sessionId).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(CaltraApiError);
    expect(error).toMatchObject({
      code: "resource_not_found",
      requestId: "request-1",
      retryable: false,
      status: 404,
    });
  });
});

it("preserves a message request ID across retries", async () => {
  const bodies: unknown[] = [];
  const requestId = "60000000-0000-4000-8000-000000000001";
  const acknowledgement = { message_id: requestId, turn_id: "70000000-0000-4000-8000-000000000001" };
  const client = new CaltraClient({ apiUrl: "https://caltra.example", authorizationCodeProvider: async () => "code", fetch: async (input, init) => {
    if (String(input).endsWith("/auth/authenticate")) return Response.json({ client_token: "token", expires_at: new Date(Date.now()+600000).toISOString(), refresh_after: new Date(Date.now()+500000).toISOString() });
    expect(new Headers(init?.headers).get("accept")).toBe("application/vnd.caltra.queued-message+json");
    bodies.push(JSON.parse(String(init?.body)));
    return Response.json(acknowledgement, { status: 202 });
  } });
  await expect(client.sendMessage(sessionId, { text: "New flooring", requestId })).resolves.toEqual(acknowledgement);
  await expect(client.sendMessage(sessionId, { text: "New flooring", requestId, shouldSteer: false })).resolves.toEqual(acknowledgement);
  expect(bodies).toEqual([{ text: "New flooring", request_id: requestId }, { text: "New flooring", request_id: requestId }]);
  const context = { page: { resource: { type: "job", id: "job-1" } } };
  await client.sendMessage(sessionId, { text: "Explain this", context });
  expect(bodies.at(-1)).toEqual({ text: "Explain this", context });
});

it("sends a steering request and accepts a queued acknowledgement without a turn ID", async () => {
  const messageId = "70000000-0000-4000-8000-000000000001";
  const fetchImplementation = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith("/auth/authenticate")) return Response.json({
      client_token: "token", expires_at: new Date(Date.now() + 600_000).toISOString(),
      refresh_after: new Date(Date.now() + 500_000).toISOString(),
    });
    expect(new Headers(init?.headers).get("accept")).toBe("application/vnd.caltra.queued-message+json");
    expect(JSON.parse(String(init?.body))).toEqual({ text: "Use the latest estimate", should_steer: true });
    return Response.json({ message_id: messageId }, { status: 202 });
  });
  const client = new CaltraClient({
    apiUrl: "https://caltra.example", authorizationCodeProvider: async () => "code", fetch: fetchImplementation,
  });
  await expect(client.sendMessage(sessionId, {
    text: "Use the latest estimate", shouldSteer: true,
    modelSelection: { platformModelId: sessionId, reasoningLevel: "high" },
  })).rejects.toThrow("model selection");
  expect(fetchImplementation).not.toHaveBeenCalled();
  await expect(client.sendMessage(sessionId, { text: "Use the latest estimate", shouldSteer: true }))
    .resolves.toEqual({ message_id: messageId });
});

it("cancels with the browser token and decodes active and already-idle responses", async () => {
  const turnId = "60000000-0000-4000-8000-000000000001";
  let active = true;
  const fetchImplementation = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
    if (String(input).endsWith("/caltra/v1/auth/authenticate")) return Response.json({
      client_token: "client-token", expires_at: new Date(Date.now() + 600_000).toISOString(),
      refresh_after: new Date(Date.now() + 540_000).toISOString(),
    });
    expect(String(input)).toBe(`https://api.example.test/client/v1/sessions/${sessionId}/cancel`);
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer client-token");
    expect(init).toMatchObject({ method: "POST", body: "{}" });
    return Response.json({ turn_id: active ? turnId : null });
  });
  const client = new CaltraClient({ apiUrl: "https://api.example.test", authorizationCodeProvider: async () => "cac_test", fetch: fetchImplementation });
  await expect(client.cancelSession(sessionId)).resolves.toEqual({ turn_id: turnId });
  active = false;
  await expect(client.cancelSession(sessionId)).resolves.toEqual({ turn_id: null });
});

it("requests lightweight pages and fetches encoded tool details separately", async () => {
  const tool = { id: "call/with spaces", name: "demo.echo", status: "completed" };
  const fetchImplementation = vi.fn(async (input: URL | RequestInfo) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/auth/authenticate")) return Response.json({ client_token: "test-token", expires_at: new Date(Date.now()+600000).toISOString(), refresh_after: new Date(Date.now()+500000).toISOString() });
    if (url.pathname.endsWith("/messages")) {
      expect(url.searchParams.get("include_tools")).toBe("summary");
      expect(url.searchParams.get("limit")).toBe("20");
      return Response.json({ data: [{ id: agentIdentityId, role: "assistant", status: "completed", created_at: "2026-10-21T00:00:00Z", text: "", tool_calls: [tool] }], next_cursor: null });
    }
    expect(url.pathname).toBe(`/client/v1/sessions/${sessionId}/messages/${agentIdentityId}/tools/call%2Fwith%20spaces`);
    return Response.json({ ...tool, arguments: { text: "hello" }, result: "hello" });
  });
  const client = new CaltraClient({ apiUrl: "https://api.example.test", authorizationCodeProvider: async () => "test-code", fetch: fetchImplementation as typeof fetch });
  expect((await client.listSessionMessages(sessionId, { limit: 20 })).data[0].tool_calls).toEqual([tool]);
  expect(fetchImplementation).toHaveBeenCalledTimes(2);
  expect((await client.getSessionToolDetails(sessionId, agentIdentityId, tool.id)).result).toBe("hello");
  expect(new URL(String(fetchImplementation.mock.calls.at(-1)?.[0])).search).toBe("");
  await client.getSessionToolDetails(sessionId, agentIdentityId, tool.id, undefined, { includeImages: true });
  expect(new URL(String(fetchImplementation.mock.calls.at(-1)?.[0])).search).toBe("?include_images=true");
});

it("requests a fresh read only for matching completed legacy image receipts", async () => {
  const { toolMedia } = await import("../src/session_runtime.js");
  const receipt = { attachment_id: "file", name: "Drawing.png" };
  const call = { name: "read_attachment", arguments: { attachment_id: "file" }, status: "completed" };
  expect(toolMedia(receipt, call)?.hasImages).toBe(false);
  expect(toolMedia({ content: [{ type: "text", text: "Drawing.png" }], structuredContent: receipt }, call)?.hasImages).toBe(false);
  expect(toolMedia(receipt, { ...call, arguments: { attachment_id: "other" } })).toBeUndefined();
  expect(toolMedia(receipt, { ...call, name: "third_party" })).toBeUndefined();
  expect(toolMedia(receipt, { ...call, status: "failed" })).toBeUndefined();
  expect(toolMedia({ ...receipt, extra: true }, call)).toBeUndefined();
});
