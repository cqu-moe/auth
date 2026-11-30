import type { ApiSuccess } from "../../../../shared/api-response";
import { apiRequest } from "./http";

export type LoginMethod = "password" | "passkey" | "totp";

export interface AuthEntry {
  next: "login" | "register";
  methods?: LoginMethod[];
  invitationRequired?: boolean;
}

export async function getAuthEntry(email: string) {
  const body = await apiRequest<ApiSuccess<AuthEntry>>("/auth/entry", {
    method: "POST",
    body: JSON.stringify({ email }),
  });
  return body.data;
}
