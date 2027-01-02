import { describe, expect, it, vi } from "vitest";
import { CaltraApiError, CaltraClient, generateVaultPassword } from "../src/index.js";

const vaultId = "70000000-0000-4000-8000-000000000001";
const itemId = "50000000-0000-4000-8000-000000000001";
const historyId = "40000000-0000-4000-8000-000000000001";
const userId = "60000000-0000-4000-8000-000000000001";
const agentId = "80000000-0000-4000-8000-000000000001";
const principalId = "90000000-0000-4000-8000-000000000001";
const date = "2026-12-01T00:00:00Z";
const vault = { id: vaultId, kind: "shared", name: "Team", role: "owner", created_at: date };
const item = {
  id: itemId, vault_id: vaultId, label: "Shop", username: "Sam",
  urls: ["https://shop.example/login", "https://id.example"], created_at: date,
};
const candidate = {
  display_name: "Sam", tenant_principal_id: principalId, agent_identity_id: null, tenant_user_id: userId,
};
const base = "/client/v1/vaults";
const path = base + "/" + vaultId;

function fixture(...responses: (Response | Error)[]) {
  const calls: { path: string; method: string; body: unknown; init?: RequestInit }[] = [];
  const client = new CaltraClient({
    apiUrl: "https://caltra.example", authorizationCodeProvider: async () => "code",
    fetch: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/auth/authenticate")) {
        return Response.json({
          client_token: "test", expires_at: new Date(Date.now() + 600000).toISOString(),
          refresh_after: new Date(Date.now() + 500000).toISOString(),
        });
      }
      calls.push({
        path: url.pathname + url.search, method: init?.method ?? "GET",
        body: init?.body ? JSON.parse(String(init.body)) : undefined, init,
      });
      const response = responses.shift();
      if (!response) throw new Error("Unexpected request");
      if (response instanceof Error) throw response;
      return response;
    },
  });
  return { vaults: client.vaults, calls };
}

describe("workspace vault management", () => {
  it("uses the current workspace and exposes company creation capability separately from vault roles", async () => {
    const { vaults, calls } = fixture(
      Response.json({ data: [vault, { ...vault, kind: "personal", role: "user" }], can_create_company: true }),
      Response.json(vault), Response.json(vault), Response.json(vault), new Response(null, { status: 204 }),
    );
    const options = { signal: new AbortController().signal };
    const list = await vaults.list(options);
    expect(list.canCreateCompany).toBe(true);
    expect(list.data.map(entry => entry.role)).toEqual(["owner", "user"]);
    expect(list.data.map(entry => entry.kind)).toEqual(["shared", "personal"]);
    expect(await vaults.get(vaultId, options)).toMatchObject({ role: "owner", createdAt: date });
    await vaults.create({ name: "Office", kind: "company" }, options);
    await vaults.rename(vaultId, "Office", options);
    await vaults.delete(vaultId, options);
    expect(calls.map(({ method, path, body }) => [method, path, body])).toEqual([
      ["GET", base, undefined], ["GET", path, undefined], ["POST", base, { name: "Office", kind: "company" }],
      ["PATCH", path, { name: "Office" }], ["DELETE", path, undefined],
    ]);
    for (const call of calls) {
      expect(call.init?.signal).toBe(options.signal);
      expect(call.init?.cache).toBe("no-store");
      expect(call.init?.redirect).toBe("error");
      expect(new Headers(call.init?.headers).get("authorization")).toBe("Bearer test");
    }
  });

  it("keeps passwords out of item responses, preserves ordered URLs and distinguishes omitted fields from clearing notes", async () => {
    const { vaults, calls } = fixture(
      Response.json({ data: [item] }), Response.json({ ...item, notes: "private" }),
      Response.json(item), Response.json(item), Response.json(item), new Response(null, { status: 204 }),
    );
    expect(await vaults.listItems(vaultId)).toEqual([{
      id: itemId, vaultId, label: item.label, username: item.username, urls: item.urls, createdAt: date,
    }]);
    expect((await vaults.getItem(vaultId, itemId)).notes).toBe("private");
    const input = { label: item.label, username: item.username, urls: item.urls, notes: "private", password: "  synthetic  " };
    const created = await vaults.createItem(vaultId, { ...input, ...item });
    expect(created).not.toHaveProperty("password");
    expect(created).not.toHaveProperty("notes");
    await vaults.updateItem(vaultId, itemId, { label: "New" });
    await vaults.updateItem(vaultId, itemId, { notes: null, urls: [], password: "replacement" });
    await vaults.deleteItem(vaultId, itemId);
    const items = path + "/items";
    const detail = items + "/" + itemId;
    expect(calls.map(({ method, path, body }) => [method, path, body])).toEqual([
      ["GET", items, undefined], ["GET", detail, undefined], ["POST", items, input],
      ["PATCH", detail, { label: "New" }], ["PATCH", detail, { notes: null, urls: [], password: "replacement" }],
      ["DELETE", detail, undefined],
    ]);
  });

  it("lists version metadata, reveals only the selected password and restores by ID with confirmed origins", async () => {
    const previousId = "40000000-0000-4000-8000-000000000002";
    const earlier = "2026-11-30T00:00:00Z";
    const { vaults, calls } = fixture(
      Response.json({ data: [{ id: historyId, replaced_at: date }, { id: previousId, replaced_at: earlier }] }),
      Response.json({ password: "  current  " }), Response.json({ password: "previous" }),
      Response.json(item), Response.json({ ...item, urls: [] }),
    );
    const options = { signal: new AbortController().signal };
    expect(await vaults.listPasswordHistory(vaultId, itemId, options)).toEqual([
      { id: historyId, replacedAt: date }, { id: previousId, replacedAt: earlier },
    ]);
    expect(await vaults.revealPassword(vaultId, itemId, undefined, options)).toBe("  current  ");
    expect(await vaults.revealPassword(vaultId, itemId, historyId, options)).toBe("previous");
    const origins = ["https://shop.example", "https://id.example"] as const;
    const restored = await vaults.restorePassword(vaultId, itemId, historyId, origins, options);
    expect(restored).toMatchObject({ id: itemId, vaultId, urls: item.urls, createdAt: date });
    expect(restored).not.toHaveProperty("password");
    await vaults.restorePassword(vaultId, itemId, previousId, [], options);
    const detail = path + "/items/" + itemId;
    expect(calls.map(({ method, path, body }) => [method, path, body])).toEqual([
      ["GET", detail + "/password-history", undefined],
      ["POST", detail + "/reveal-password", {}],
      ["POST", detail + "/reveal-password", { history_id: historyId }],
      ["POST", detail + "/restore-password", { history_id: historyId, confirmed_origins: origins }],
      ["POST", detail + "/restore-password", { history_id: previousId, confirmed_origins: [] }],
    ]);
    for (const { init } of calls) {
      expect(init?.signal).toBe(options.signal);
      expect(init?.cache).toBe("no-store");
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test");
    }
  });

  it("redacts malformed history, reveal and restore responses while retaining conflict status", async () => {
    const secret = "synthetic-test-secret";
    const { vaults } = fixture(
      Response.json({ data: [{ id: historyId, replaced_at: date, password: secret }] }),
      Response.json({ password: secret, extra: secret }), new Error(secret),
      Response.json({ ...item, password: secret }),
      Response.json({ code: "request_conflict", detail: secret, request_id: secret }, { status: 409 }),
    );
    const errors = await Promise.allSettled([
      vaults.listPasswordHistory(vaultId, itemId), vaults.revealPassword(vaultId, itemId),
      vaults.revealPassword(vaultId, itemId, historyId), vaults.restorePassword(vaultId, itemId, historyId, []),
      vaults.restorePassword(vaultId, itemId, historyId, []),
    ]);
    for (const result of errors) {
      expect(result.status).toBe("rejected");
      if (result.status === "rejected") {
        expect(String(result.reason)).not.toContain(secret);
        expect(JSON.stringify(result.reason)).not.toContain(secret);
      }
    }
    expect(errors[4]).toMatchObject({ reason: { status: 409, code: "request_conflict" } });
  });

  it("rejects invalid history IDs before dispatch and drops a reveal cancelled during body parsing", async () => {
    const controller = new AbortController();
    const response = Response.json({ password: "synthetic" });
    const { vaults, calls } = fixture(response);
    await expect(vaults.revealPassword(vaultId, itemId, "")).rejects.toThrow();
    await expect(vaults.restorePassword(vaultId, itemId, "invalid", [])).rejects.toThrow();
    expect(calls).toHaveLength(0);
    vi.spyOn(response, "json").mockImplementation(async () => {
      controller.abort("private reason");
      return { password: "synthetic" };
    });
    await expect(vaults.revealPassword(vaultId, itemId, undefined, { signal: controller.signal }))
      .rejects.toMatchObject({ name: "AbortError", message: "Vault request aborted." });
  });

  it("keeps user and agent identities distinct in candidate, membership and grant operations", async () => {
    const agent = { ...candidate, tenant_user_id: null, agent_identity_id: agentId, display_name: "Assistant" };
    const { vaults, calls } = fixture(
      Response.json({ data: [candidate, agent] }),
      Response.json({ data: [candidate, agent].map(record => ({
        ...record, role: "user", can_manage_items: record === agent, starts_at: date, expires_at: null,
      })) }),
      new Response(null, { status: 204 }),
      new Response(null, { status: 204 }),
      new Response(null, { status: 204 }), new Response(null, { status: 204 }),
    );
    const candidates = await vaults.listMemberCandidates(vaultId);
    expect(candidates[1]).toEqual({
      tenantPrincipalId: principalId, tenantUserId: null, agentIdentityId: agentId, displayName: "Assistant",
    });
    expect(await vaults.listMembers(vaultId)).toEqual([
      { ...candidates[0], role: "user", canManageItems: false, startsAt: date, expiresAt: null },
      { ...candidates[1], role: "user", canManageItems: true, startsAt: date, expiresAt: null },
    ]);
    await vaults.grantMember(vaultId, { tenantUserId: userId, confirmPasswordAccess: true });
    const signal = new AbortController().signal;
    await vaults.grantMember(vaultId, { agentIdentityId: agentId });
    await vaults.grantMember(vaultId, { agentIdentityId: agentId, canManageItems: true }, "user", { signal });
    expect(calls[4]?.init?.signal).toBe(signal);
    await vaults.revokeMember(vaultId, { tenantUserId: userId });
    const members = path + "/members";
    expect(calls.map(({ method, path, body }) => [method, path, body])).toEqual([
      ["GET", path + "/member-candidates", undefined], ["GET", members, undefined],
      ["PUT", members, { tenant_user_id: userId, role: "user", confirm_password_access: true }],
      ["PUT", members, { agent_identity_id: agentId, role: "user", can_manage_items: false }],
      ["PUT", members, { agent_identity_id: agentId, role: "user", can_manage_items: true }],
      ["DELETE", members, { tenant_user_id: userId }],
    ]);
  });

  it("requires explicit password confirmation for humans and forbids it for agents", async () => {
    const { vaults, calls } = fixture();
    // @ts-expect-error Old fill-only grants must fail before dispatch.
    await expect(vaults.grantMember(vaultId, { tenantUserId: userId })).rejects.toThrow();
    // @ts-expect-error Only literal true confirms password access.
    await expect(vaults.grantMember(vaultId, { tenantUserId: userId, confirmPasswordAccess: false })).rejects.toThrow();
    // @ts-expect-error Agents cannot receive password access.
    await expect(vaults.grantMember(vaultId, { agentIdentityId: agentId, confirmPasswordAccess: true })).rejects.toThrow();
    // @ts-expect-error No grant may target both a human and an agent.
    await expect(vaults.grantMember(vaultId, { tenantUserId: userId, agentIdentityId: agentId, confirmPasswordAccess: true })).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });

  it.each(["owner", "editor"])("rejects %s as an explicit membership on grants and reads", async role => {
    const { vaults, calls } = fixture(
      Response.json({ data: [{ ...candidate, role, can_manage_items: false, starts_at: date, expires_at: null }] }),
    );
    // @ts-expect-error Untyped consumers can still supply obsolete or owner roles at runtime.
    await expect(vaults.grantMember(vaultId, { tenantUserId: userId, confirmPasswordAccess: true }, role)).rejects.toThrow();
    expect(calls).toHaveLength(0);
    await expect(vaults.listMembers(vaultId)).rejects.toThrow("The vault request failed.");
  });

  it("discards reflected response fields, problem extensions, malformed JSON and transport errors", async () => {
    const secret = "sentinel-must-not-escape";
    const { vaults } = fixture(
      Response.json({ ...item, password: secret }),
      Response.json({ code: "scope_denied", detail: secret, title: secret, request_id: secret, extra: secret }, { status: 403 }),
      new Response("bad json " + secret), new Error(secret),
    );
    const input = { label: "Shop", username: "sam", password: secret };
    for (let index = 0; index < 4; index++) {
      const failure = await vaults.createItem(vaultId, input).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      if (index === 1) {
        expect(failure).toBeInstanceOf(CaltraApiError);
        expect(failure).toMatchObject({ status: 403, code: "scope_denied" });
      }
      expect(String(failure)).not.toContain(secret);
      expect(JSON.stringify(failure)).not.toContain(secret);
    }
  });

  it("skips cancelled reads without surfacing the caller's abort reason", async () => {
    const controller = new AbortController();
    const { vaults, calls } = fixture();
    controller.abort("private reason");
    await expect(vaults.list({ signal: controller.signal })).rejects.toMatchObject({
      name: "AbortError", message: "Vault request aborted.",
    });
    expect(calls).toHaveLength(0);
  });

  it("asks Web Crypto for fresh bytes when a generated password lacks a character class", () => {
    const random = vi.spyOn(crypto, "getRandomValues")
      .mockImplementationOnce(buffer => (buffer as Uint8Array).fill(0) as typeof buffer)
      .mockImplementationOnce(buffer => {
        (buffer as Uint8Array).set([0, 26, 52, 63]);
        return buffer;
      });
    try {
      expect(generateVaultPassword()).toEqual("Aa0_" + "A".repeat(20));
      expect(random).toHaveBeenCalledTimes(2);
    } finally {
      random.mockRestore();
    }
  });
});
