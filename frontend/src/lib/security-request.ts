import { flowReturnHeaders } from "./post-login-redirect";
import { TURNSTILE_TOKEN_HEADER } from "../../../shared/turnstile";

export class SecurityRequestError extends Error {
  constructor(message: string, readonly code?: string, readonly status?: number) { super(message); }
}

export async function securityRequest<T>(path: string, body?: unknown, method = body === undefined ? "GET" : "POST", headers?: Record<string, string>): Promise<T> {
  const response = await fetch("/api/v1/auth/" + path, {
    method, cache: "no-store", headers: body === undefined ? headers : { "Content-Type":"application/json", ...flowReturnHeaders("/api/v1/auth/" + path), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    const problem = await response.json().catch(() => null);
    if (problem?.code === "SUDO_REQUIRED") window.dispatchEvent(new Event("auth:sudo-ended"));
    throw new SecurityRequestError(problem?.message ?? problem?.detail ?? "操作未完成，请重试", problem?.code, response.status);
  }
  return response.json();
}

export function requestPasskeyRecovery(email: string, token: string) {
  return securityRequest<{ data: { flowId: string; stage: string; resendAt?: string } }>(
    "passkey-recovery/requests", { email }, "POST", { [TURNSTILE_TOKEN_HEADER]: token },
  );
}
