import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { CaltraClient, ClerkAuthProvider } from "../src/index.js";

it("opens a workspace once across concurrent requests and switches authority with the Clerk session", async () => {
  let session: string | null = "first-session";
  const workspace = { createIfMissing: { key: "personal", name: "Personal" } };
  const providerId = randomUUID();
  const ids = [randomUUID(), randomUUID()];
  const fetchImplementation = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    expect(url).toBe("https://api.example/caltra/v1/auth/clerk/exchange");
    expect(JSON.parse(String(init?.body))).toEqual({ provider_id: providerId, workspace: { create_if_missing: workspace.createIfMissing } });
    const token = new Headers(init?.headers).get("authorization");
    return Response.json({ client_token: "short-lived", workspace_id: ids[token === "Bearer first-session" ? 0 : 1],
      expires_at: new Date(Date.now() + 60000).toISOString(), refresh_after: new Date(Date.now() + 30000).toISOString() });
  });
  const client = new CaltraClient({ auth: new ClerkAuthProvider({ providerId, workspace, getToken: async () => session }),
    apiUrl: "https://api.example", fetch: fetchImplementation });
  expect(await Promise.all([client.connectWorkspace(),client.connectWorkspace()])).toEqual([{id:ids[0]},{id:ids[0]}]);
  session = null;
  await expect(client.connectWorkspace()).rejects.toThrow(/Sign in/);
  expect(fetchImplementation).toHaveBeenCalledTimes(1);
  session = "second-session";
  expect(await client.connectWorkspace()).toEqual({id:ids[1]});
  expect(fetchImplementation).toHaveBeenCalledTimes(2);
});

it("caches by Clerk session, refreshes on use, and obtains a fresh JWT for exchange", async () => {
  vi.useFakeTimers();
  try {
    let sessionId: string | null = "session-one";
    let jwt = "jwt-one";
    const workspaceId = randomUUID();
    const getToken = vi.fn(async () => jwt);
    const exchange = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${jwt}`);
      return Response.json({
        client_token: `caltra-${jwt}`,
        workspace_id: workspaceId,
        expires_at: new Date(Date.now() + 600_000).toISOString(),
        refresh_after: new Date(Date.now() + 540_000).toISOString(),
      });
    });
    const client = new CaltraClient({
      auth: new ClerkAuthProvider({ providerId: randomUUID(), workspace: { id: workspaceId }, getToken, getSessionId: () => sessionId }),
      fetch: exchange,
    });

    await Promise.all([client.connectWorkspace(), client.connectWorkspace()]);
    jwt = "jwt-rotated";
    vi.advanceTimersByTime(60_000);
    await client.connectWorkspace();
    expect(getToken).toHaveBeenCalledTimes(1);
    expect(exchange).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(480_000);
    expect(exchange).toHaveBeenCalledTimes(1);
    await Promise.all([client.connectWorkspace(), client.connectWorkspace()]);
    expect(getToken).toHaveBeenCalledTimes(2);
    expect(exchange).toHaveBeenCalledTimes(2);

    sessionId = null;
    await expect(client.connectWorkspace()).rejects.toThrow(/Sign in/);
    expect(exchange).toHaveBeenCalledTimes(2);
    sessionId = "session-two";
    jwt = "jwt-two";
    await client.connectWorkspace();
    expect(getToken).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});

it("discards a pending exchange from a previous Clerk session for all callers", async () => {
  let sessionId = "session-one";
  let resolveFirst!: (value: Response) => void;
  const workspaceId = randomUUID();
  const response = () => Response.json({
    client_token: "caltra-token",
    workspace_id: workspaceId,
    expires_at: new Date(Date.now() + 600_000).toISOString(),
    refresh_after: new Date(Date.now() + 540_000).toISOString(),
  });
  const exchange = vi.fn()
    .mockImplementationOnce(() => new Promise<Response>(resolve => { resolveFirst = resolve; }))
    .mockImplementationOnce(async () => response());
  const client = new CaltraClient({
    auth: new ClerkAuthProvider({ providerId: randomUUID(), workspace: { id: workspaceId },
      getToken: async () => sessionId, getSessionId: () => sessionId }),
    fetch: exchange,
  });
  const first = expect(client.connectWorkspace()).rejects.toThrow(/session changed/i);
  const duplicate = expect(client.connectWorkspace()).rejects.toThrow(/session changed/i);
  await Promise.resolve();
  sessionId = "session-two";
  await expect(client.connectWorkspace()).resolves.toEqual({ id: workspaceId });
  resolveFirst(response());
  await Promise.all([first, duplicate]);
  await client.connectWorkspace();
  expect(exchange).toHaveBeenCalledTimes(2);
});
