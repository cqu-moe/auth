import { isBanned, type OAuthTokenAdapter } from "./oauth-tokens";
import type { Env } from "../types";
import { QuickloginAccountClient } from "./quicklogin/account-client";
import { DEVICE_SCOPE } from "./quicklogin/contracts";

interface DeviceUser {
  id: string; name: string; email: string; image?: string | null; role?: string | null;
  banned?: boolean | null; banExpires?: Date | string | null;
}
interface DeviceClient { clientId: string; disabled?: boolean | null; skipConsent?: boolean | null; metadata?: Record<string, unknown> | null }

/** Call only after cryptographic/native token validation. JWTs need no access row. */
export async function currentDeviceAuthority(adapter: OAuthTokenAdapter, payload: Record<string, unknown>, env: Env) {
  const clientId = payload.azp ?? payload.client_id;
  if (typeof payload.sub !== "string" || typeof clientId !== "string") return null;
  const [session, client] = await Promise.all([
    typeof payload.sid === "string" && payload.sid ? adapter.findOne<{ userId: string; expiresAt: Date }>({ model: "session", where: [{ field: "id", value: payload.sid }] }) : null,
    adapter.findOne<DeviceClient>({ model: "oauthClient", where: [{ field: "clientId", value: clientId }] }),
  ]);
  const expiresAt = session ? new Date(session.expiresAt).getTime() : NaN;
  if (!client || client.disabled) return null;
  const scopes = new Set(typeof payload.scope === "string" ? payload.scope.split(/\s+/) : []);
  const deviceGrant = clientId === env.QUICKLOGIN_CLIENT_ID && client.metadata?.quickloginOfficial === true &&
    scopes.has(DEVICE_SCOPE) && scopes.has("offline_access") && typeof payload.ql_grant === "string" && payload.ql_grant;
  // Old session-bound tokens must refresh; only native offline tokens may omit sid.
  if (payload.sid !== undefined ? !session || session.userId !== payload.sub || !Number.isFinite(expiresAt) || expiresAt <= Date.now() : !deviceGrant) return null;
  const user = await adapter.findOne<DeviceUser>({ model: "user", where: [{ field: "id", value: payload.sub }] });
  if (!user || isBanned(user)) return null;
  if (deviceGrant) await new QuickloginAccountClient(env).assertGrant(user.id, deviceGrant, clientId);
  return { user, client };
}
