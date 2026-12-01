import { APIError } from "better-auth/api";
import { base64Url } from "@better-auth/utils/base64";
import { createHash } from "@better-auth/utils/hash";

interface OAuthTokenRow {
  id: string;
}

type WhereValue = string | number | boolean | string[] | Date | number[] | null;
interface WhereField {
  field: string;
  value: WhereValue;
  operator?: "eq" | "ne" | "starts_with";
}

interface RefreshTokenRow extends OAuthTokenRow {
  userId: string;
  clientId: string;
  rotationReplayExpiresAt?: Date | null;
  sessionId?: string | null;
  revoked?: Date | null;
}

// Shared ban semantics: mirrors the admin plugin, where an expired ban is
// lazily lifted at session create and no longer counts as banned.
export function isBanned(user: {
  banned?: boolean | null;
  banExpires?: Date | string | null;
}): boolean {
  if (!user.banned) return false;
  return !user.banExpires || new Date(user.banExpires).getTime() > Date.now();
}

export interface OAuthTokenAdapter {
  findOne<T>(input: {
    model: string;
    where: WhereField[];
  }): Promise<T | null>;
  findMany<T>(input: {
    model: string;
    where: WhereField[];
    limit?: number;
  }): Promise<T[]>;
  update(input: {
    model: string;
    where: WhereField[];
    update: Record<string, unknown>;
  }): Promise<unknown>;
  deleteMany(input: {
    model: string;
    where: WhereField[];
  }): Promise<unknown>;
}

export async function hashStoredOAuthToken(token: string): Promise<string> {
  const digest = await createHash("SHA-256").digest(
    new TextEncoder().encode(token)
  );
  return base64Url.encode(new Uint8Array(digest), { padding: false });
}

// The provider stores the hash as the verification identifier and records the
// account in the authorization grant. Only use that persisted identity to scope
// the write fence; the provider still validates and consumes the grant.
export async function authorizationCodeOwner(db: D1Database, code: unknown) {
  if (typeof code !== "string" || !code) return null;
  return db.prepare(`SELECT CASE WHEN json_valid(value) THEN
    CASE WHEN json_extract(value,'$.type')='authorization_code' THEN json_extract(value,'$.userId') END
    END AS owner FROM verification WHERE identifier=?`).bind(await hashStoredOAuthToken(code)).first<string>("owner");
}

// The provider can still exchange an outstanding authorization code after the original session has ended.
export function deletePendingOAuthCodes(db: D1Database, userId: string) {
  return db.prepare(`DELETE FROM verification WHERE CASE WHEN json_valid(value) THEN
    json_extract(value,'$.type')='authorization_code' AND json_extract(value,'$.userId')=? ELSE 0 END`).bind(userId);
}

type RevocationScope =
  | { kind: "user"; userId: string }
  | { kind: "grant"; userId: string; clientId: string; grantId: string };

export async function revokeOAuthTokens(adapter: OAuthTokenAdapter, scope: RevocationScope): Promise<void> {
  const where: WhereField[] = [{ field: "userId", value: scope.userId }];
  if (scope.kind === "grant") {
    where.push({ field: "clientId", value: scope.clientId }, { field: "referenceId", value: scope.grantId });
  }
  await adapter.deleteMany({ model: "oauthAccessToken", where });
  for (;;) {
    const rows = await adapter.findMany<OAuthTokenRow>({
      model: "oauthRefreshToken",
      where: [...where, { field: "revoked", operator: "eq", value: null }],
      limit: 100,
    });
    if (rows.length === 0) break;
    const revokedAt = new Date();
    for (const row of rows) {
      await adapter.update({
        model: "oauthRefreshToken",
        where: [
          { field: "id", value: row.id },
          { field: "revoked", operator: "eq", value: null },
        ],
        update: { revoked: revokedAt },
      });
    }
  }
  // The grant outbox also sweeps access rows issued while the family was being revoked.
  if (scope.kind === "grant") await adapter.deleteMany({ model: "oauthAccessToken", where });
}

// Fail-closed gate for every refresh_token grant: a banned user must not be
// able to rotate surviving tokens (e.g. rows issued before the cascade
// existed). Mirrors the admin plugin: an expired ban counts as not banned.
export async function assertRefreshTokenUserNotBanned(
  adapter: OAuthTokenAdapter,
  refreshToken: unknown,
  rotationReplayClientId?: string,
  independentDeviceGrant = false
): Promise<string | undefined> {
  if (typeof refreshToken !== "string" || refreshToken.length === 0) return;
  const row = await adapter.findOne<RefreshTokenRow>({
    model: "oauthRefreshToken",
    where: [
      { field: "token", value: await hashStoredOAuthToken(refreshToken) },
    ],
  });
  if (!row?.userId) return;
  // The provider setting is global; only QuickLogin opts into response replay.
  if (row.revoked && row.rotationReplayExpiresAt &&
      row.rotationReplayExpiresAt.getTime() >= Date.now() &&
      (!rotationReplayClientId || row.clientId !== rotationReplayClientId)) {
    // Let native client validation and reuse detection retain their revocation semantics.
    await adapter.update({
      model: "oauthRefreshToken",
      where: [{ field: "id", value: row.id }],
      update: { rotationReplayExpiresAt: null, rotationReplayResponse: null },
    });
  }
  const user = await adapter.findOne<{
    banned?: boolean | null;
    banExpires?: Date | string | null;
  }>({
    model: "user",
    where: [{ field: "id", value: row.userId }],
  });
  const session = !independentDeviceGrant && row.sessionId ? await adapter.findOne<{ userId: string; expiresAt: Date }>({
    model: "session", where: [{ field: "id", value: row.sessionId }],
  }) : null;
  if (user && !isBanned(user) && (independentDeviceGrant ||
      session?.userId === row.userId && new Date(session.expiresAt).getTime() > Date.now())) return row.userId;
  throw new APIError("BAD_REQUEST", {
    code: "INVALID_GRANT",
    message: "invalid refresh token",
  });
}

export async function revokeSessionOAuthTokens(adapter: OAuthTokenAdapter, sessionId: string, quickloginClientId?: string) {
  for (;;) {
    const rows = await adapter.findMany<{ id: string }>({ model: "oauthRefreshToken", where: [
      { field: "sessionId", value: sessionId }, { field: "revoked", value: null },
      // Native sign-out still revokes this client's non-offline credentials.
      ...(quickloginClientId ? [{ field: "clientId", operator: "ne" as const, value: quickloginClientId }] : []),
    ], limit: 100 });
    if (!rows.length) return;
    for (const row of rows) await adapter.update({ model: "oauthRefreshToken", where: [{ field: "id", value: row.id }], update: { revoked: new Date() } });
  }
}

export async function clearDeviceTrust(adapter: OAuthTokenAdapter, userId: string) {
  for (const prefix of ["trust-device-", "2fa-"]) await adapter.deleteMany({ model: "verification", where: [
    { field: "value", value: userId }, { field: "identifier", operator: "starts_with", value: prefix },
  ] });
}
