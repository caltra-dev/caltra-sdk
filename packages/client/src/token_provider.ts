import type { CaltraAuthProvider } from "./auth_provider_interface.js";
import { z } from "zod";
import { CaltraApiError } from "./error.js";
import type { CaltraAuthorizationCodeProvider, CaltraTokenConfiguration } from "./types.js";

const TokenConfigurationSchema = z.object({
  client_token: z.string().min(1),
  expires_at: z.iso.datetime(),
  workspace_id: z.uuid().optional(),
  refresh_after: z.iso.datetime(),
}).strict();

/** Keeps a short-lived Caltra token in memory for the current browser session. */
export class CaltraClientTokenProvider {
  private configuration?: CaltraTokenConfiguration;
  private session?: string;
  private pending?: Promise<CaltraTokenConfiguration>;
  private invalidation = 0;

  constructor(
    private readonly apiUrl: string,
    private readonly fetchImplementation: typeof fetch,
    private readonly provider: CaltraAuthorizationCodeProvider | CaltraAuthProvider,
    private readonly syncIdentity?: () => void,
    private readonly tokenReplaced?: (workspaceChanged: boolean) => void,
    private readonly onInvalidated?: () => void,
  ) {}

  /** A transcript cannot grant itself access beyond the token refresh boundary. */
  hasCurrentToken(identity?: string | null): boolean {
    return this.session === identity && !!this.configuration && Date.now() < this.configuration.refreshAfter.getTime();
  }

  async getToken(): Promise<string> {
    return (await this.getConfiguration()).clientToken;
  }

  invalidate(): void {
    this.invalidation++;
    this.clearToken();
    this.onInvalidated?.();
  }

  private clearToken(): void {
    this.configuration = undefined;
    this.pending = undefined;
  }

  async getConfiguration(): Promise<CaltraTokenConfiguration> {
    const provider = typeof this.provider === "function" ? undefined : this.provider;
    let sessionToken: string | undefined;
    let sessionKey: string | null | undefined;
    if (provider?.getSessionKey) {
      this.syncIdentity?.();
      sessionKey = provider.getSessionKey();
    } else if (provider) {
      // Unkeyed providers need independent identity reads. A logout racing
      // the read must invalidate it before it can create a fresh exchange.
      const invalidation = this.invalidation;
      try {
        sessionToken = await provider.getSessionToken();
      } catch (error) {
        if (invalidation === this.invalidation) {
          this.invalidate();
          this.tokenReplaced?.(true);
        }
        throw error;
      }
      if (invalidation !== this.invalidation) throw new Error("The Caltra session changed while signing in.");
      sessionKey = sessionToken;
    }
    if (this.session !== (sessionKey ?? undefined)) {
      // The first successful binding belongs to the viewer requesting it. Fence prior unkeyed
      // resources at the next identity read, including when a previous token has already expired.
      const replacing = this.session !== undefined && Boolean(this.configuration || this.pending);
      if (provider && !provider.getSessionKey && this.session !== undefined) this.tokenReplaced?.(true);
      this.session = sessionKey ?? undefined;
      if (replacing) this.invalidate();
      else this.clearToken();
    }
    if (sessionKey === null) throw new Error("Sign in to access this workspace.");
    if (this.configuration && Date.now() < this.configuration.refreshAfter.getTime()) {
      return this.configuration;
    }
    if (this.pending) return await this.pending;

    const pending = this.authenticate(sessionToken).then(result => {
      if (this.pending !== pending || (provider?.getSessionKey && provider.getSessionKey() !== sessionKey)) {
        throw new Error("The session changed while authorizing the Caltra workspace.");
      }
      const previous = this.configuration;
      this.configuration = result;
      if (previous) this.tokenReplaced?.(previous.workspaceId !== result.workspaceId);
      return result;
    }).finally(() => {
      if (this.pending === pending) this.pending = undefined;
    });
    this.pending = pending;
    return await pending;
  }

  private async authenticate(session?: string): Promise<CaltraTokenConfiguration> {
    const response = typeof this.provider !== "function"
      ? await this.provider.exchange(this.apiUrl, session ?? await this.provider.getSessionToken(), this.fetchImplementation)
      : await this.fetchImplementation(
      `${this.apiUrl}/caltra/v1/auth/authenticate`,
      {
        body: JSON.stringify({ authorization_code: await this.provider() }),
        headers: { "content-type": "application/json" },
        method: "POST",
      },
    );
    if (!response.ok) throw await CaltraApiError.fromResponse(response);
    const value = TokenConfigurationSchema.parse(await response.json());
    const configuration = {
      ...(value.workspace_id ? { workspaceId: value.workspace_id } : {}),
      clientToken: value.client_token,
      expiresAt: new Date(value.expires_at),
      refreshAfter: new Date(value.refresh_after),
    };
    if (configuration.refreshAfter >= configuration.expiresAt) {
      throw new Error("Caltra returned an invalid client-token refresh window.");
    }
    return configuration;
  }
}
