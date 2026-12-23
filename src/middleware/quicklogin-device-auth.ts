import type { Env } from "../types";
import { verifyAuthAccessTokenRequest } from "../services/auth-access-token";
import { QuickloginAccountClientError } from "../services/quicklogin/account-client";

type DeviceAuthErrorCode = "UNAUTHORIZED" | "FORBIDDEN" | "DEVICE_REVOKED";

export class QuickloginDeviceAuthError extends Error {
  constructor(public readonly code: DeviceAuthErrorCode) {
    super(code);
    this.name = "QuickloginDeviceAuthError";
  }
}

function fail(code: DeviceAuthErrorCode): never {
  throw new QuickloginDeviceAuthError(code);
}

export async function verifyQuickloginPrincipal(request: Request, env: Env) {
  try {
    const { authority } = await verifyAuthAccessTokenRequest(request, env);
    // The official client/scope check and the live grant assertion both live in currentDeviceAuthority.
    if (authority.kind !== "quicklogin") fail("FORBIDDEN");
    return { userId: authority.user.id, clientId: authority.client.clientId, ...authority.grant, device: authority.device };
  } catch (error) {
    if (error instanceof QuickloginAccountClientError && error.code === "DEVICE_REVOKED") fail("DEVICE_REVOKED");
    if (error instanceof QuickloginDeviceAuthError) throw error;
    fail("UNAUTHORIZED");
  }
}

export async function verifyQuickloginBearer(request: Request, env: Env) {
  const { device: _device, ...principal } = await verifyQuickloginPrincipal(request, env);
  return principal;
}
