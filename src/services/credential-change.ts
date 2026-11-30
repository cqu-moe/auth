import { deletePendingOAuthCodes } from "./oauth-tokens";
import type { GenericEndpointContext } from "better-auth";
import { APIError } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import type { Env } from "../types";
import { authResetRevision, advanceAuthResetRevision } from "./auth-reset-revision";
import { securityEvent, type SecurityEventInput } from "./security-events";

export type RevokeGrants = (userId: string, context: object) => Promise<void>;
export async function commitCredentialChange(
  env: Env,
  request: Request,
  ctx: GenericEndpointContext,
  revoke: RevokeGrants,
  writes: D1PreparedStatement[],
  eventInput: SecurityEventInput,
  rotate: boolean,
) {
  const current = ctx.context.session;
  if (!current || current.user.id !== eventInput.userId) throw new APIError("UNAUTHORIZED");
  const { user, session } = current;
  const db = env.DATABASE;
  const expected = await authResetRevision(db, request);
  const event = securityEvent(env, eventInput);
  const now = new Date(Date.now());
  const fresh = {
    ...session,
    id: crypto.randomUUID(),
    token: crypto.randomUUID() + crypto.randomUUID(),
    expiresAt: new Date(now.getTime() + ctx.context.sessionConfig.expiresIn * 1000),
    createdAt: now,
    updatedAt: now,
  };
  const batch = [
    db
      .prepare(
        `UPDATE auth_reset_revision SET revision=CASE WHEN revision=? AND EXISTS (
      SELECT 1 FROM session s JOIN verification v ON v.identifier='security-proof:'||s.id||':sudo'
      WHERE s.id=? AND s.userId=? AND julianday(s.expiresAt)>julianday('now') AND julianday(v.expiresAt)>julianday('now')
      AND json_extract(v.value,'$.userId')=s.userId) THEN revision+1 ELSE NULL END WHERE id=1`,
      )
      .bind(expected, session.id, user.id),
    ...writes,
    event.statement,
  ];
  if (rotate) {
    batch.push(
      db
        .prepare(
          "DELETE FROM oauthAccessToken WHERE userId=? OR refreshId IN (SELECT id FROM oauthRefreshToken WHERE userId=?)",
        )
        .bind(user.id, user.id),
      deletePendingOAuthCodes(db, user.id),
      db.prepare("DELETE FROM oauthRefreshToken WHERE userId=?").bind(user.id),
      db
        .prepare(
          "DELETE FROM verification WHERE (authUserId=? AND identifier NOT LIKE 'reset-password:%' AND identifier NOT LIKE 'password-reset-authorization:%') OR (value=? AND (identifier LIKE 'trust-device-%' OR identifier LIKE '2fa-%'))",
        )
        .bind(user.id, user.id),
      db
        .prepare(
          `INSERT INTO session(id,userId,token,createdAt,updatedAt,expiresAt,ipAddress,userAgent,browserNoticeMarker)
           SELECT ?,userId,?,?,?,?,ipAddress,userAgent,browserNoticeMarker FROM session WHERE id=? AND userId=?`,
        )
        .bind(
          fresh.id,
          fresh.token,
          now.toISOString(),
          now.toISOString(),
          fresh.expiresAt.toISOString(),
          session.id,
          user.id,
        ),
      db.prepare("DELETE FROM session WHERE userId=? AND id!=?").bind(user.id, fresh.id),
    );
    await revoke(user.id, ctx.context);
  }
  try {
    await db.batch(batch);
  } catch (error) {
    if (error instanceof Error && error.message.includes("auth_reset_revision.revision"))
      throw new APIError("CONFLICT", { code: "AUTH_STATE_CHANGED", message: "认证状态已变化，请重新验证" });
    throw error;
  }
  advanceAuthResetRevision(request, expected + 1);
  if (rotate) {
    const updated = await ctx.context.internalAdapter.findUserById(user.id);
    if (!updated) throw new APIError("UNAUTHORIZED");
    await setSessionCookie(ctx, { session: fresh, user: updated });
  }
  ctx.setHeader("Cache-Control", "no-store");
  await event.notify();
  return fresh;
}
