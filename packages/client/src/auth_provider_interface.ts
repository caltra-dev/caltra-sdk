/** Provides upstream credentials for a Caltra workspace exchange. */
export interface CaltraAuthProvider {
  /** Optional stable identity of the signed-in session, or null when signed out.
   * The client is scoped to one provider and workspace. Keep this key stable when its JWT rotates.
   */
  getSessionKey?: () => string | null;
  /** Get the upstream credential for exchange. Providers without a session key also use it to scope the cache. */
  getSessionToken(): Promise<string>;
  /** Exchange through the configured Caltra API origin and the provider's workspace selector. */
  exchange(apiUrl: string, token: string, fetchImplementation: typeof fetch): Promise<Response>;
}
