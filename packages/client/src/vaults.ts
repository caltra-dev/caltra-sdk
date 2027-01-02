import { z } from "zod";
import type { CaltraClient } from "./client.js";
import { CaltraApiError } from "./error.js";
import { CaltraMemberBody } from "./members.js";
import type { CaltraMember } from "./types.js";

const MemberRole = z.literal("user");
const MemberGrant = z.union([
  z.strictObject({ tenantUserId: z.uuid(), confirmPasswordAccess: z.literal(true) }),
  z.strictObject({ agentIdentityId: z.uuid(), canManageItems: z.boolean().default(false) }),
]);
const Vault = z.strictObject({
  id: z.uuid(), name: z.string(), kind: z.enum(["personal", "company", "shared"]),
  role: z.enum(["owner", MemberRole.value]), created_at: z.string(),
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
const PasswordHistoryEntry = z.strictObject({ id: z.uuid(), replaced_at: z.string() })
  .transform(({ id, replaced_at }) => ({ id, replacedAt: replaced_at }));
const PasswordHistory = z.strictObject({ data: z.array(PasswordHistoryEntry) });
const RevealedPassword = z.strictObject({ password: z.string() });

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
  role: MemberRole, can_manage_items: z.boolean(), starts_at: z.string(), expires_at: z.string().nullable(),
}).transform(member => ({
  ...presentCandidate(member),
  role: member.role, canManageItems: member.can_manage_items, startsAt: member.starts_at, expiresAt: member.expires_at,
}));

export type CaltraVault = z.infer<typeof Vault>;
export type CaltraVaultList = z.infer<typeof VaultList>;
export type CaltraVaultItem = z.infer<typeof Item>;
export type CaltraVaultItemDetail = z.infer<typeof Detail>;
export type CaltraVaultPasswordHistoryEntry = z.infer<typeof PasswordHistoryEntry>;
export type CaltraVaultMemberCandidate = z.infer<typeof Candidate>;
export type CaltraVaultMember = z.infer<typeof Member>;
export type CaltraVaultMemberRole = z.infer<typeof MemberRole>;
export type CaltraVaultMemberGrant =
  | { tenantUserId: string; confirmPasswordAccess: true; canManageItems?: never; agentIdentityId?: never }
  | { agentIdentityId: string; canManageItems?: boolean; confirmPasswordAccess?: never; tenantUserId?: never };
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

/** Manages workspace vaults. Only an explicit reveal returns a plaintext password. */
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

  /** Lists prior versions in server order, newest first, with replacement times only. */
  async listPasswordHistory(id: string, itemId: string, options?: RequestOptions): Promise<CaltraVaultPasswordHistoryEntry[]> {
    const path = this.path(id, `/items/${z.uuid().parse(itemId)}/password-history`);
    const page = await this.request(path, PasswordHistory, options);
    return page.data;
  }

  /** Omit historyId for the current password. Keep the result out of caches and logs. */
  async revealPassword(id: string, itemId: string, historyId?: string, options?: RequestOptions): Promise<string> {
    const path = this.path(id, `/items/${z.uuid().parse(itemId)}/reveal-password`);
    const body = historyId === undefined ? {} : { history_id: z.uuid().parse(historyId) };
    const result = await this.request(path, RevealedPassword, options, "POST", body);
    return result.password;
  }

  /** Restore by reference using the exact set of origins the signed-in user confirmed. */
  async restorePassword(
    id: string, itemId: string, historyId: string, confirmedOrigins: readonly string[], options?: RequestOptions,
  ): Promise<CaltraVaultItem> {
    const path = this.path(id, `/items/${z.uuid().parse(itemId)}/restore-password`);
    return this.request(path, Item, options, "POST", {
      history_id: z.uuid().parse(historyId), confirmed_origins: confirmedOrigins,
    });
  }

  async listMembers(id: string, options?: RequestOptions): Promise<CaltraVaultMember[]> {
    const page = await this.request(this.path(id, "/members"), z.strictObject({ data: z.array(Member) }), options);
    return page.data;
  }

  async listMemberCandidates(id: string, options?: RequestOptions): Promise<CaltraVaultMemberCandidate[]> {
    const page = await this.request(this.path(id, "/member-candidates"), z.strictObject({ data: z.array(Candidate) }), options);
    return page.data;
  }

  /** Human grants expose passwords. Require explicit owner confirmation even from untyped callers. */
  async grantMember(
    id: string, member: CaltraVaultMemberGrant, role: CaltraVaultMemberRole = "user", options?: RequestOptions,
  ): Promise<void> {
    const grant = MemberGrant.parse(member);
    const body = "agentIdentityId" in grant
      ? { agent_identity_id: grant.agentIdentityId, can_manage_items: grant.canManageItems }
      : { tenant_user_id: grant.tenantUserId, confirm_password_access: grant.confirmPasswordAccess };
    return this.request(this.path(id, "/members"), undefined, options, "PUT", { ...body, role: MemberRole.parse(role) });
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
      const result = schema
        ? await this.client.requestResource(path, schema, init)
        : await this.client.requestNoContent(path, init);
      // A custom transport can complete despite cancellation. Discard late secrets as well.
      options?.signal?.throwIfAborted();
      return result;
    } catch (error) {
      // Transport errors and server problems can reflect secrets on writes and reveals.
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
