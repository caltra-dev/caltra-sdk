import { z } from "zod";
import type { CaltraClient } from "./client.js";

const Status = z.object({
  enabled: z.boolean(),
  ready: z.boolean(),
  controlled: z.boolean(),
}).strict();
const Screenshot = z.object({ screenshotBase64: z.string().min(1) }).strict();
const Lease = z.object({ leaseId: z.uuid(), expiresAt: z.number().positive() }).strict();
const Control = Lease.extend({
  grant: z.string().min(1),
  // Only relay origins make sense here. Never put a grant on an arbitrary URL supplied as an origin.
  relayOrigin: z.url().refine(value => {
    const url = new URL(value);
    return url.origin === value && (url.protocol === "https:" || url.protocol === "http:");
  }),
});

export type CaltraDesktopStatus = z.infer<typeof Status>;
export type CaltraDesktopScreenshot = z.infer<typeof Screenshot>;
export type CaltraDesktopLease = z.infer<typeof Lease>;
export type CaltraDesktopControl = z.infer<typeof Control>;

/** Authenticated, tenant-scoped controls. The session chooses the VM and the provider never receives a client token. */
export class CaltraDesktopsClient {
  constructor(private readonly client: CaltraClient) {}

  /** Inspect availability without starting or waking the VM. */
  status(sessionId: string): Promise<CaltraDesktopStatus> {
    return this.client.requestResource(this.endpoint(sessionId, "status"), Status, this.request());
  }

  /** Fetch a single PNG snapshot. Keep the image out of persistent storage. */
  screenshot(sessionId: string): Promise<CaltraDesktopScreenshot> {
    return this.client.requestResource(this.endpoint(sessionId, "screenshot"), Screenshot, this.request(undefined, 45_000));
  }

  /** Open the session desktop for viewing. Watching leaves the agent free to act. */
  watch(sessionId: string): Promise<CaltraDesktopControl> {
    return this.client.requestResource(this.endpoint(sessionId, "watch"), Control, this.request(undefined, 45_000));
  }

  /** Reserve exclusive input on this viewer’s existing socket. */
  control(sessionId: string, leaseId: string): Promise<void> {
    return this.client.requestNoContent(this.endpoint(sessionId, "control"), this.request(leaseId));
  }

  /** Return input to the agent without closing the existing viewer. */
  handback(sessionId: string, leaseId: string): Promise<void> {
    return this.client.requestNoContent(this.endpoint(sessionId, "handback"), this.request(leaseId));
  }

  /** Reserve exclusive input. Forward the single-use grant to the relay over the socket, never in a URL. */
  takeover(sessionId: string): Promise<CaltraDesktopControl> {
    return this.client.requestResource(this.endpoint(sessionId, "takeover"), Control, this.request(undefined, 45_000));
  }

  /** Renew the current session's lease before expiresAt (Unix milliseconds). */
  renew(sessionId: string, leaseId: string): Promise<CaltraDesktopLease> {
    return this.client.requestResource(this.endpoint(sessionId, "renew"), Lease, this.request(leaseId));
  }

  /** Best effort during page close. The lease ID prevents a stale tab releasing a newer lease. */
  release(sessionId: string, leaseId: string): Promise<void> {
    return this.client.requestNoContent(this.endpoint(sessionId, "release"), { ...this.request(leaseId), keepalive: true });
  }

  private endpoint(sessionId: string, action: string): string {
    return `/sessions/${encodeURIComponent(sessionId)}/desktop/${action}`;
  }

  private request(leaseId?: string, timeout = 10_000): RequestInit {
    return {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ leaseId }),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(timeout),
    };
  }
}
