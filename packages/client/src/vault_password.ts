/** Generates a new password entirely on the device. Never persist it in an application cache. */
export function generateVaultPassword(): string {
  // A 64-character alphabet gives every character exactly four possible byte values.
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const bytes = new Uint8Array(24);
  let password: string;
  do {
    crypto.getRandomValues(bytes);
    password = Array.from(bytes, byte => alphabet[byte & 63]).join("");
  } while (!/[a-z]/.test(password) || !/[A-Z]/.test(password) || !/[0-9]/.test(password) || !/[-_]/.test(password));
  return password;
}
