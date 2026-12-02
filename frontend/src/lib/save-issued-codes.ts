import { securityRequest } from "./security-request";

import type { paths } from "../../../shared/api-types.generated";

type GenerateResponse = paths["/api/v1/auth/two-factor/generate-backup-codes"]["post"]["responses"][200]["content"]["application/json"];
type IssuedCodes = Pick<GenerateResponse, "backupCodes" | "recoveryCodeOwnerId">;
export type MayIssueCodes = IssuedCodes | { backupCodes?: never; recoveryCodeOwnerId?: never };
export type Delivery = IssuedCodes & { id: number; source: "login" | "settings"; done: (saved: boolean) => void };
let deliveryId = 0;
let receiver: ((delivery: Delivery) => void) | undefined;

export function subscribeToCodeDelivery(receive: (delivery: Delivery) => void) {
  receiver = receive;
  return () => { receiver = undefined; };
}

// Reserve the order before waiting for a write or session refresh.
export function beginCodeDelivery(source: Delivery["source"] = "settings") {
  const id = ++deliveryId;
  return (batch: IssuedCodes) => new Promise<boolean>(done => {
    if (receiver) receiver({ ...batch, id, source, done });
    else done(false);
  });
}

// A settings card can unmount while the server is issuing codes or the user is saving them.
const regenerations = new Map<string, Promise<boolean>>();

export function pendingCodeRegeneration(userId: string | undefined) {
  return userId ? regenerations.get(userId) : undefined;
}

export function regenerateRecoveryCodes(userId: string): Promise<boolean> {
  const pending = regenerations.get(userId);
  if (pending) return pending;
  const deliver = beginCodeDelivery();
  const task = securityRequest<GenerateResponse>("two-factor/generate-backup-codes", {}).then(deliver);
  regenerations.set(userId, task);
  const clear = () => { regenerations.delete(userId); };
  void task.then(clear, clear);
  return task;
}
