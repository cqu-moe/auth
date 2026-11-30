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

export async function verifyQuickloginBearer(request: Request, env: Env): Promise<{
  userId: string;
  clientId: string;
  grantId: string;
  deviceId: string | null;
}> {
  try {
    const { authority } = await verifyAuthAccessTokenRequest(request, env);
    // The official client/scope check and the live grant assertion both live in currentDeviceAuthority.
    if (authority.kind !== "quicklogin") fail("FORBIDDEN");
    return { userId: authority.user.id, clientId: authority.client.clientId, ...authority.grant };
  } catch (error) {
    if (error instanceof QuickloginAccountClientError && error.code === "DEVICE_REVOKED") fail("DEVICE_REVOKED");
    if (error instanceof QuickloginDeviceAuthError) throw error;
    fail("UNAUTHORIZED");
  }
}
