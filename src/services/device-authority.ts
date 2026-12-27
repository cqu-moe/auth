import { isBanned } from "./account-status";
import { subsystemForAccessToken } from "./entitlements";
import { introspectionUser, type introspectionClaims } from "./oauth-introspection";
import type { OAuthTokenAdapter } from "./oauth-tokens";
import type { Env } from "../types";
import { QuickloginAccountClient } from "./quicklogin/account-client";
import { DEVICE_SCOPE, type DeviceGrantView } from "./quicklogin/contracts";

interface DeviceUser {
  id: string; name: string; email: string; image?: string | null; role?: string | null;
  banned?: boolean | null; banExpires?: Date | string | null;
}
interface DeviceClient { clientId: string; disabled?: boolean | null; skipConsent?: boolean | null; metadata?: Record<string, unknown> | null }

/**
 * `quicklogin` is returned only after the Account DO confirmed the live grant in this call.
 * Callers that need the grant must take it from this result instead of asserting again.
 */
export type DeviceAuthority =
  | { kind: "oauth"; user: DeviceUser; client: DeviceClient; claims?: Awaited<ReturnType<typeof introspectionClaims>> }
  | { kind: "quicklogin"; device?: DeviceGrantView; user: DeviceUser; client: DeviceClient; grant: { grantId: string; deviceId: string | null } };

/** Call only after cryptographic/native token validation. JWTs need no access row. */
export async function currentDeviceAuthority(adapter: OAuthTokenAdapter, payload: Record<string, unknown>, env: Env, purpose?: "introspection"): Promise<DeviceAuthority | null> {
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
  const id = payload.sub;
  const readUser = () => adapter.findOne<DeviceUser>({ model: "user", where: [{ field: "id", value: id }] });
  if (purpose === "introspection" && clientId !== env.QUICKLOGIN_CLIENT_ID && client.skipConsent) {
    const subsystem = subsystemForAccessToken({ user: { id }, metadata: client.metadata });
    if (subsystem) {
      const live = await introspectionUser(env.DATABASE, id, subsystem, readUser);
      return live && { kind: "oauth", client, ...live };
    }
  }
  const user = await readUser();
  if (!user || isBanned(user)) return null;
  if (deviceGrant) {
    const grant = await new QuickloginAccountClient(env).assertGrant(user.id, deviceGrant, clientId);
    return { kind: "quicklogin", user, client, device: grant.device, grant: { grantId: grant.grantId, deviceId: grant.deviceId } };
  }
  return { kind: "oauth", user, client };
}
