// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { CaltraSessionRuntime, type CaltraVaultPasswordRequest } from "@caltra/client";
import { CaltraChat } from "../src/ui/chat.js";
import { VaultPasswordCard } from "../src/ui/vault_password_card.js";

beforeAll(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollTo = vi.fn();
});
afterEach(cleanup);

const requestId = "40000000-0000-4000-8000-000000000001";
const target: CaltraVaultPasswordRequest = {
  id: requestId, status: "pending", vault_item_id: "item", vault_name: "Accounts", username: "lea",
  label: "Scheduling", origins: ["https://first.example", "https://second.example"], expires_at: new Date(Date.now() + 60000).toISOString(),
};

it("verifies the target, keeps the composer private and clears the field before the receipt arrives", async () => {
  const verified = Promise.withResolvers<CaltraVaultPasswordRequest>();
  const receipt = Promise.withResolvers<{ status: "updated"; submission_message_id: string }>();
  const client = {
    openSessionEvents: vi.fn(async () => ({
      async *[Symbol.asyncIterator]() { await new Promise(() => undefined); },
      close: vi.fn(async () => undefined),
    })),
    listSessionMessages: vi.fn(async () => ({ data: [{ id: "assistant", role: "assistant", status: "completed", text: "Update this login",
      parts: [{ type: "vault_password_request", request_id: requestId }], created_at: new Date().toISOString() }], next_cursor: null })),
    getSessionById: vi.fn(async (id: string) => ({ id })),
    sendMessage: vi.fn(),
    getVaultPasswordRequest: vi.fn(() => verified.promise),
    submitVaultPasswordRequest: vi.fn(() => receipt.promise),
  };
  const session = new CaltraSessionRuntime(client as never, "private");
  render(<CaltraChat runtime={session} />);
  await act(async () => session.start());
  await waitFor(() => expect(client.getVaultPasswordRequest).toHaveBeenCalledWith("private", requestId, expect.any(AbortSignal)));
  expect(screen.queryByLabelText("New password")).toBeNull();
  await act(async () => verified.resolve(target));
  for (const value of [target.vault_name, target.username, target.label, ...target.origins]) expect(screen.getByText(value)).toBeTruthy();
  const draft = screen.getByRole<HTMLTextAreaElement>("textbox");
  fireEvent.change(draft, { target: { value: "Leave my draft alone" } });
  const field = screen.getByLabelText<HTMLInputElement>("New password");
  const confirmation = screen.getByLabelText<HTMLInputElement>("Confirm new password");
  expect(confirmation.type).toBe("password");
  expect(confirmation.name).toBe("");
  expect(confirmation.form).toBeNull();
  expect(field.type).toBe("password");
  expect(field.form).toBeNull();
  expect(field.name).toBe("");
  const secret = " preserved spaces ";
  fireEvent.input(field, { target: { value: secret } });
  fireEvent.keyDown(field, { key: "Enter" });
  expect(client.submitVaultPasswordRequest).not.toHaveBeenCalled();
  fireEvent.input(confirmation, { target: { value: secret.trim() } });
  fireEvent.click(screen.getByRole("button", { name: "OK" }));
  expect(screen.getByRole("alert").id).toBe(confirmation.getAttribute("aria-describedby"));
  expect(confirmation.getAttribute("aria-invalid")).toBe("true");
  expect(document.activeElement).toBe(confirmation);
  expect(client.submitVaultPasswordRequest).not.toHaveBeenCalled();
  fireEvent.keyDown(confirmation, { key: "Enter" });
  expect(client.submitVaultPasswordRequest).not.toHaveBeenCalled();
  fireEvent.input(confirmation, { target: { value: secret } });
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Show password confirmation" }));
  expect(confirmation.type).toBe("text");
  expect(field.type).toBe("password");
  fireEvent.click(screen.getByRole("button", { name: "Show new password" }));
  expect(field.type).toBe("text");
  expect(confirmation.value).toBe(secret);
  expect(confirmation.outerHTML).not.toContain(secret);
  expect(field.outerHTML).not.toContain(secret);
  expect(JSON.stringify(session.getSnapshot())).not.toContain(secret);
  fireEvent.keyDown(field, { key: "Enter" });
  expect(field.value).toBe("");
  expect(confirmation.value).toBe("");
  expect(confirmation.type).toBe("password");
  expect(field.type).toBe("password");
  expect(client.submitVaultPasswordRequest).toHaveBeenCalledExactlyOnceWith("private", requestId, { password: secret }, expect.any(AbortSignal));
  expect(screen.queryByLabelText("New password")).toBeNull();
  await act(async () => receipt.resolve({ status: "updated", submission_message_id: "receipt" }));
  expect(screen.getByText("Password updated")).toBeTruthy();
  await waitFor(() => expect(client.listSessionMessages).toHaveBeenCalledTimes(2));
  expect(client.sendMessage).not.toHaveBeenCalled();
  expect(draft.value).toBe("Leave my draft alone");
  expect(JSON.stringify(session.getSnapshot())).not.toContain(secret);
  await session.stop();
});

it("cancels without sending the field, then rechecks a conflict before allowing further entry", async () => {
  const submitVaultPasswordRequest = vi.fn().mockRejectedValue(new Error("reflected value"));
  const getVaultPasswordRequest = vi.fn().mockResolvedValueOnce({ ...target, origins: [] }).mockResolvedValueOnce({ ...target, status: "stale" });
  const session = new CaltraSessionRuntime({ submitVaultPasswordRequest, getVaultPasswordRequest } as never, "private");
  render(<VaultPasswordCard session={session} requestId={requestId} locale="it" />);
  const field = await screen.findByLabelText<HTMLInputElement>("Nuova password");
  const confirmation = screen.getByLabelText<HTMLInputElement>("Conferma nuova password");
  expect(screen.getByText("Nessun sito")).toBeTruthy();
  fireEvent.input(field, { target: { value: "reflected value" } });
  fireEvent.input(confirmation, { target: { value: "different value" } });
  fireEvent.click(screen.getByRole("button", { name: "OK" }));
  expect(screen.getByRole("alert").textContent).toContain("non coincidono");
  fireEvent.click(screen.getByRole("button", { name: "Mostra conferma password" }));
  fireEvent.click(screen.getByRole("button", { name: "Annulla" }));
  expect(field.value).toBe("");
  expect(confirmation.value).toBe("");
  expect(confirmation.type).toBe("password");
  expect(submitVaultPasswordRequest).toHaveBeenCalledExactlyOnceWith("private", requestId, { cancel: true }, expect.any(AbortSignal));
  expect((await screen.findByRole("alert")).textContent).not.toContain("reflected value");
  fireEvent.click(screen.getByRole("button", { name: "Verifica di nuovo" }));
  await screen.findByText(/dati di accesso/);
  expect(screen.queryByLabelText("Nuova password")).toBeNull();
});

it("closes and wipes a pending field when the authorized expiry passes", async () => {
  const session = new CaltraSessionRuntime({ getVaultPasswordRequest: vi.fn().mockResolvedValue({
    ...target, expires_at: new Date(Date.now() + 1000).toISOString(),
  }) } as never, "one");
  render(<VaultPasswordCard session={session} requestId={requestId} />);
  const field = await screen.findByLabelText<HTMLInputElement>("New password");
  fireEvent.input(field, { target: { value: "temporary" } });
  const confirmation = screen.getByLabelText<HTMLInputElement>("Confirm new password");
  fireEvent.input(confirmation, { target: { value: "temporary" } });
  fireEvent.click(screen.getByRole("button", { name: "Show password confirmation" }));
  await screen.findByText("Password request expired", {}, { timeout: 2500 });
  expect(confirmation.value).toBe("");
  expect(confirmation.type).toBe("password");
  expect(field.value).toBe("");
  expect(screen.queryByLabelText("New password")).toBeNull();
});

it("clears the detached password input when switching sessions and does not reopen a settled request", async () => {
  const first = new CaltraSessionRuntime({ getVaultPasswordRequest: vi.fn().mockResolvedValue(target) } as never, "one");
  const second = new CaltraSessionRuntime({ getVaultPasswordRequest: vi.fn().mockResolvedValue({ ...target, status: "cancelled" }) } as never, "two");
  const view = render(<VaultPasswordCard session={first} requestId={requestId} />);
  const field = await screen.findByLabelText<HTMLInputElement>("New password");
  fireEvent.input(field, { target: { value: "fixture" } });
  const confirmation = screen.getByLabelText<HTMLInputElement>("Confirm new password");
  fireEvent.input(confirmation, { target: { value: "fixture" } });
  fireEvent.click(screen.getByRole("button", { name: "Show new password" }));
  view.rerender(<VaultPasswordCard session={second} requestId={requestId} />);
  expect(field.value).toBe("");
  expect(confirmation.value).toBe("");
  expect(field.type).toBe("password");
  await screen.findByText("Password request cancelled");
  expect(screen.queryByLabelText("New password")).toBeNull();
});
