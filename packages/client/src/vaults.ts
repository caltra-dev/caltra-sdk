import { z } from "zod";
import type { CaltraClient } from "./client.js";
import { CaltraApiError } from "./error.js";
import { CaltraMemberBody } from "./members.js";
import type { CaltraMember } from "./types.js";

const MemberRole = z.enum(["user", "editor"]);
const Vault = z.strictObject({
  id: z.uuid(), name: z.string(), kind: z.enum(["personal", "company", "shared"]),
  role: z.enum(["owner", ...MemberRole.options]), created_at: z.string(),
}).transform(({ created_at, ...vault }) => ({ ...vault, createdAt: created_at }));
const VaultList = z.strictObject({ data: z.array(Vault), can_create_company: z.boolean() })
  .transform(page => ({ data: page.data, canCreateCompany: page.can_create_company }));

// A collection row never carries the password or the owner's private notes.
const ItemFields = z.strictObject({
  id: z.uuid(), vault_id: z.uuid(), label: z.string(), username: z.string(),
  urls: z.array(z.string()), created_at: z.string(),
});
const Item = ItemFields.transform(({ vault_id, created_at, ...item }) => ({
  ...item, vaultId: vault_id, createdAt: created_at,
}));
const Detail = ItemFields.extend({ notes: z.string().nullable() })
  .transform(({ vault_id, created_at, ...item }) => ({ ...item, vaultId: vault_id, createdAt: created_at }));

const CandidateFields = z.strictObject({
  tenant_principal_id: z.uuid(), tenant_user_id: z.uuid().nullable(),
  agent_identity_id: z.uuid().nullable(), display_name: z.string(),
});
const presentCandidate = (candidate: z.infer<typeof CandidateFields>) => ({
  tenantPrincipalId: candidate.tenant_principal_id, tenantUserId: candidate.tenant_user_id,
  agentIdentityId: candidate.agent_identity_id, displayName: candidate.display_name,
});
const Candidate = CandidateFields.transform(presentCandidate);
const Member = CandidateFields.extend({
  role: MemberRole, starts_at: z.string(), expires_at: z.string().nullable(),
}).transform(member => ({
  ...presentCandidate(member),
  role: member.role, startsAt: member.starts_at, expiresAt: member.expires_at,
}));

export type CaltraVault = z.infer<typeof Vault>;
export type CaltraVaultList = z.infer<typeof VaultList>;
export type CaltraVaultItem = z.infer<typeof Item>;
export type CaltraVaultItemDetail = z.infer<typeof Detail>;
export type CaltraVaultMemberCandidate = z.infer<typeof Candidate>;
export type CaltraVaultMember = z.infer<typeof Member>;
export type CaltraVaultMemberRole = z.infer<typeof MemberRole>;
export type CaltraVaultCreateInput = { name: string; kind?: "company" | "shared" };
export type CaltraVaultItemCreateInput = {
  label: string;
  username: string;
  password: string;
  urls?: string[];
  /** Owner only. Omit on update to preserve the current notes, or pass null to clear them. */
  notes?: string | null;
};
export type CaltraVaultItemUpdateInput = Partial<CaltraVaultItemCreateInput>;
type RequestOptions = { signal?: AbortSignal };

const problemCodes = new Set([
  "invalid_request", "invalid_token", "scope_denied", "resource_not_found", "request_conflict",
  "rate_limited", "internal_error", "invalid_response",
]);

/** Manages vaults in the current client workspace. Passwords are accepted only on item writes. */
export class CaltraVaultsClient {
  constructor(private readonly client: CaltraClient) {}

  list(options?: RequestOptions): Promise<CaltraVaultList> {
    return this.request("/vaults", VaultList, options);
  }

  get(id: string, options?: RequestOptions): Promise<CaltraVault> {
    return this.request(this.path(id), Vault, options);
  }

  create(input: CaltraVaultCreateInput, options?: RequestOptions): Promise<CaltraVault> {
    return this.request("/vaults", Vault, options, "POST", { name: input.name, kind: input.kind });
  }

  rename(id: string, name: string, options?: RequestOptions): Promise<CaltraVault> {
    return this.request(this.path(id), Vault, options, "PATCH", { name });
  }

  delete(id: string, options?: RequestOptions): Promise<void> {
    return this.request(this.path(id), undefined, options, "DELETE");
  }

  async listItems(id: string, options?: RequestOptions): Promise<CaltraVaultItem[]> {
    const page = await this.request(this.path(id, "/items"), z.strictObject({ data: z.array(Item) }), options);
    return page.data;
  }

  getItem(id: string, itemId: string, options?: RequestOptions): Promise<CaltraVaultItemDetail> {
    return this.request(this.path(id, "/items/" + z.uuid().parse(itemId)), Detail, options);
  }

  createItem(id: string, input: CaltraVaultItemCreateInput, options?: RequestOptions): Promise<CaltraVaultItem> {
    return this.request(this.path(id, "/items"), Item, options, "POST", this.itemBody(input));
  }

  /** Omit the password to keep it. A supplied replacement goes only to the scoped PATCH endpoint. */
  updateItem(id: string, itemId: string, input: CaltraVaultItemUpdateInput, options?: RequestOptions): Promise<CaltraVaultItem> {
    return this.request(this.path(id, "/items/" + z.uuid().parse(itemId)), Item, options, "PATCH", this.itemBody(input));
  }

  deleteItem(id: string, itemId: string, options?: RequestOptions): Promise<void> {
    return this.request(this.path(id, "/items/" + z.uuid().parse(itemId)), undefined, options, "DELETE");
  }

  async listMembers(id: string, options?: RequestOptions): Promise<CaltraVaultMember[]> {
    const page = await this.request(this.path(id, "/members"), z.strictObject({ data: z.array(Member) }), options);
    return page.data;
  }

  async listMemberCandidates(id: string, options?: RequestOptions): Promise<CaltraVaultMemberCandidate[]> {
    const page = await this.request(this.path(id, "/member-candidates"), z.strictObject({ data: z.array(Candidate) }), options);
    return page.data;
  }

  grantMember(id: string, member: CaltraMember, role: CaltraVaultMemberRole, options?: RequestOptions): Promise<void> {
    return this.request(this.path(id, "/members"), undefined, options, "PUT", { ...CaltraMemberBody.toWire(member), role });
  }

  revokeMember(id: string, member: CaltraMember, options?: RequestOptions): Promise<void> {
    return this.request(this.path(id, "/members"), undefined, options, "DELETE", CaltraMemberBody.toWire(member));
  }

  private path(id: string, suffix = "") {
    return `/vaults/${z.uuid().parse(id)}${suffix}`;
  }

  private itemBody({ label, username, password, notes, urls }: CaltraVaultItemUpdateInput) {
    return { label, username, password, notes, urls };
  }

  private request(path: string, schema: undefined, options: RequestOptions | undefined, method: string, body?: object): Promise<void>;
  private request<T>(path: string, schema: z.ZodType<T>, options?: RequestOptions, method?: string, body?: object): Promise<T>;
  private async request<T>(
    path: string, schema: z.ZodType<T> | undefined, options?: RequestOptions, method = "GET", body?: object,
  ): Promise<T | void> {
    try {
      options?.signal?.throwIfAborted();
      const init: RequestInit = { method, signal: options?.signal, cache: "no-store", redirect: "error" };
      if (body) {
        init.headers = { "content-type": "application/json" };
        init.body = JSON.stringify(body);
      }
      if (schema) return await this.client.requestResource(path, schema, init);
      await this.client.requestNoContent(path, init);
    } catch (error) {
      // Neither transport exceptions nor server problems are safe to display verbatim after a write.
      if (options?.signal?.aborted) throw new DOMException("Vault request aborted.", "AbortError");
      if (error instanceof CaltraApiError) {
        throw new CaltraApiError({
          code: problemCodes.has(error.code) ? error.code : "vault_request_failed",
          status: error.status, retryable: error.retryable === true, type: "about:blank",
          title: "Vault request failed", detail: "The vault request failed.", request_id: "",
        });
      }
      throw new Error("The vault request failed.");
    }
  }
}
