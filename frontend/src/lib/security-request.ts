import { flowReturnHeaders } from "./post-login-redirect";
import { TURNSTILE_TOKEN_HEADER } from "../../../shared/turnstile";

export class SecurityRequestError extends Error {
  constructor(message: string, readonly code?: string) { super(message); }
}

export async function securityRequest<T>(path: string, body?: unknown, method = body === undefined ? "GET" : "POST", headers?: Record<string, string>): Promise<T> {
  const response = await fetch("/api/v1/auth/" + path, {
    method, cache: "no-store", headers: body === undefined ? headers : { "Content-Type":"application/json", ...flowReturnHeaders("/api/v1/auth/" + path), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) {
    if (result.code === "SUDO_REQUIRED") window.dispatchEvent(new Event("auth:sudo-ended"));
    throw new SecurityRequestError(result.message ?? result.detail ?? "操作未完成，请重试", result.code);
  }
  return result;
}

export function requestPasskeyRecovery(email: string, token: string) {
  return securityRequest<{ data: { flowId: string; stage: string; resendAt?: string } }>(
    "passkey-recovery/requests", { email }, "POST", { [TURNSTILE_TOKEN_HEADER]: token },
  );
}
