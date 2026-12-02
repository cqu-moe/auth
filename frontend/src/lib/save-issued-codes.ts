import { securityRequest } from "./security-request";

export type Delivery = { id: number; codes: string[]; ownerId?: string; done: () => void };
let deliveryId = 0;

function deliverCodes(id: number, codes: string[], ownerId?: string): Promise<void> {
  return new Promise(done => window.dispatchEvent(new CustomEvent<Delivery>(
    "auth:save-recovery-codes", { detail: { id, codes, ownerId, done } },
  )));
}

export function saveIssuedCodes(codes: string[]): Promise<void> {
  return deliverCodes(++deliveryId, codes);
}

// A settings card can unmount while the server is issuing codes or the user is saving them.
const regenerations = new Map<string, Promise<number>>();

export function pendingCodeRegeneration(userId: string | undefined) {
  return userId ? regenerations.get(userId) : undefined;
}

export function regenerateRecoveryCodes(userId: string): Promise<number> {
  const pending = regenerations.get(userId);
  if (pending) return pending;
  // Factor replacement can issue a newer batch while the regeneration response is in transit.
  const id = ++deliveryId;
  const task = securityRequest<{ backupCodes: string[] }>("two-factor/generate-backup-codes", {})
    .then(async ({ backupCodes }) => {
      await deliverCodes(id, backupCodes, userId);
      return backupCodes.length;
    });
  regenerations.set(userId, task);
  const clear = () => { regenerations.delete(userId); };
  void task.then(clear, clear);
  return task;
}
