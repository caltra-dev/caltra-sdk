import { z } from "zod";

// Only this opaque reference belongs in cached history. The target is a separate authorized read.
export const VaultPasswordRequestPartSchema = z.object({
  type: z.literal("vault_password_request"),
  request_id: z.uuid(),
}).strict();

export const VaultPasswordRequestSchema = z.object({
  id: z.uuid(),
  status: z.enum(["pending", "updated", "cancelled", "expired", "stale"]),
  vault_item_id: z.uuid(),
  vault_name: z.string(),
  label: z.string(),
  username: z.string(),
  origins: z.array(z.string()),
  expires_at: z.iso.datetime({ offset: true }),
}).strict();

export const VaultPasswordReceiptSchema = z.object({
  status: z.enum(["updated", "cancelled"]),
  submission_message_id: z.uuid(),
}).strict();

export type CaltraVaultPasswordRequestPart = z.infer<typeof VaultPasswordRequestPartSchema>;
export type CaltraVaultPasswordRequest = z.infer<typeof VaultPasswordRequestSchema>;
export type CaltraVaultPasswordReceipt = z.infer<typeof VaultPasswordReceiptSchema>;
export type CaltraVaultPasswordReply = { password: string } | { cancel: true };
