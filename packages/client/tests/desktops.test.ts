import { describe, expect, it } from "vitest";
import { CaltraClient } from "../src/client.js";
import { CaltraApiError } from "../src/error.js";

const lease = { leaseId: "61000000-0000-4000-8000-000000000001", expiresAt: 1848000000000.75 };
const control = { ...lease, grant: "one-time-grant", relayOrigin: "https://relay.example" };

function demo(respond: (action: string) => Response) {
  const calls: { path: string; input: unknown; keepalive: boolean }[] = [];
  const client = new CaltraClient({
    apiUrl: "https://api.example",
    authorizationCodeProvider: async () => "code",
    fetch: async (url, init) => {
      const path = new URL(url.toString()).pathname;
      if (path.endsWith("/auth/authenticate")) {
        return Response.json({ client_token: "client-token", expires_at: new Date(Date.now() + 600000).toISOString(), refresh_after: new Date(Date.now() + 500000).toISOString() });
      }
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer client-token");
      expect(init).toMatchObject({ method: "POST", cache: "no-store", redirect: "error" });
      calls.push({ path, input: JSON.parse(String(init?.body)), keepalive: init?.keepalive ?? false });
      return respond(path.split("/").at(-1)!);
    },
  });
  return { calls, desktops: client.desktops };
}

describe("authenticated session desktops", () => {
  it("binds status, screenshot and human control to the requested session only", async () => {
    const status = { enabled: true, ready: false, controlled: false };
    const screenshot = { screenshotBase64: "aW1hZ2U=" };
    const { calls, desktops } = demo(action => {
      switch (action) {
        case "status": return Response.json(status);
        case "screenshot": return Response.json(screenshot);
        case "watch":
        case "takeover": return Response.json(control);
        case "control":
        case "handback": return new Response(null, { status: 204 });
        case "renew": return Response.json(lease);
        case "release": return new Response(null, { status: 204 });
        default: throw new Error("Unexpected action");
      }
    });
    const id = "session/with spaces";
    await expect(desktops.status(id)).resolves.toEqual(status);
    await expect(desktops.screenshot(id)).resolves.toEqual(screenshot);
    await expect(desktops.watch(id)).resolves.toEqual(control);
    await expect(desktops.control(id, lease.leaseId)).resolves.toBeUndefined();
    await expect(desktops.handback(id, lease.leaseId)).resolves.toBeUndefined();
    await expect(desktops.takeover(id)).resolves.toEqual(control);
    await expect(desktops.renew(id, lease.leaseId)).resolves.toEqual(lease);
    await expect(desktops.release(id, lease.leaseId)).resolves.toBeUndefined();
    expect(calls).toEqual(["status", "screenshot", "watch", "control", "handback", "takeover", "renew", "release"].map(action => ({
      path: `/client/v1/sessions/session%2Fwith%20spaces/desktop/${action}`,
      input: ["control", "handback", "renew", "release"].includes(action) ? { leaseId: lease.leaseId } : {},
      keepalive: action === "release",
    })));
  });

  it("rejects a relay target containing credentials or a forwarding path", async () => {
    for (const relayOrigin of ["https://operator:password@relay.example", "https://relay.example/path"]) {
      const { desktops } = demo(() => Response.json({ ...control, relayOrigin }));
      await expect(desktops.takeover("test")).rejects.toThrow();
    }
  });

  it("propagates a failed lease renewal without issuing a new takeover", async () => {
    const { calls, desktops } = demo(() => Response.json({
      title: "Conflict", type: "about:blank", status: 409, code: "not_controller",
      detail: "Lease lost.", request_id: "request", retryable: false,
    }, { status: 409, headers: { "content-type": "application/problem+json" } }));
    const error = await desktops.renew("active", lease.leaseId).catch(caught => caught);
    expect(error).toBeInstanceOf(CaltraApiError);
    expect(error).toMatchObject({ status: 409, code: "not_controller" });
    expect(calls).toHaveLength(1);
  });
});
