import { checkNewPassword } from "./password-policy";
import { clearRecoveryCodes } from "./recovery-codes";
import { securityEvent } from "./security-events";
import type { Env } from "../types";
import type { BetterAuthPlugin, GenericEndpointContext } from "better-auth";
import { APIError, createAuthEndpoint, sessionMiddleware } from "better-auth/api";
import { generateRandomString } from "better-auth/crypto";
import { z } from "zod";
import { bumpAccountRevision, authResetRevision } from "./auth-reset-revision";
import { hasAuthenticationProof } from "./auth-strength";

export function administratorRecovery(
  env: Env,
  request: Request,
  revokeDeviceGrants: (userId: string, context: object) => Promise<void>,
): BetterAuthPlugin {
  const db = env.DATABASE;
  async function replacePassword(ctx: GenericEndpointContext, targetId: string, suppliedPassword?: string) {
    const actor = ctx.context.session;
    if (!actor) throw new APIError("UNAUTHORIZED");
    // Match the existing user:set-password permission: ordinary admins may
    // list and ban accounts, but only superAdmin may replace credentials.
    const user = await ctx.context.internalAdapter.findUserById(actor.user.id);
    if (
      !(user as { role?: string } | null)?.role?.split(",").includes("superAdmin") ||
      !(await hasAuthenticationProof(ctx.context, actor, "strong")) ||
      !(await hasAuthenticationProof(ctx.context, actor, "admin"))
    ) {
      throw new APIError("FORBIDDEN", { message: "需要管理员权限及近期强认证" });
    }
    const target = await ctx.context.internalAdapter.findUserById(targetId);
    if (!target) throw new APIError("NOT_FOUND", { message: "用户不存在" });
    const expected = await authResetRevision(db, request);
    const resetAll = suppliedPassword === undefined;
    const password = suppliedPassword ?? generateRandomString(32, "a-z", "A-Z", "0-9");
    await checkNewPassword(ctx, password);
    const hash = await ctx.context.password.hash(password);
    const now = new Date().toISOString();
    const proof = (purpose: string) => `security-proof:${actor.session.id}:${purpose}`;
    const previous = await ctx.context.internalAdapter.findCredentialAccount(target.id);
    const event = securityEvent(env, {
      userId: target.id,
      actorId: actor.user.id,
      email: target.email,
      type: resetAll ? "admin_recovery" : previous?.password ? "password_changed" : "password_added",
      detail: resetAll ? undefined : "管理员为你设置了登录密码。",
    });
    const statements = [
      bumpAccountRevision(db, target.id, expected),
      db
        .prepare(
          `UPDATE auth_model_revision SET revision = CASE WHEN EXISTS (SELECT 1 FROM session s JOIN user u ON u.id = s.userId
              WHERE (u.id = ? OR u.authRevision <= ?) AND s.id = ? AND s.userId = ? AND julianday(s.expiresAt) > julianday('now')
              AND instr(',' || u.role || ',', ',superAdmin,') > 0
              AND (coalesce(u.banned, 0) = 0 OR julianday(u.banExpires) <= julianday('now')))
            AND EXISTS (SELECT 1 FROM user WHERE id = ?)
            AND (SELECT count(DISTINCT identifier) FROM verification WHERE identifier IN (?, ?)
              AND julianday(expiresAt) > julianday('now')
              AND (value = ? OR CASE WHEN json_valid(value) THEN json_extract(value, '$.userId') END = ?)) = 2
            THEN revision ELSE NULL END WHERE id = 1`,
        )
        .bind(
          target.id,
          expected,
          actor.session.id,
          actor.user.id,
          target.id,
          proof("admin"),
          proof("strong"),
          actor.user.id,
          actor.user.id,
        ),
      db
        .prepare(
          "DELETE FROM verification WHERE identifier IN (SELECT '2fa-attempts-' || identifier FROM verification WHERE value = ? AND identifier LIKE '2fa-%')",
        )
        .bind(target.id),
      db
        .prepare(
          `DELETE FROM verification WHERE authUserId = ? OR value = ?
            OR CASE WHEN json_valid(value) THEN json_extract(value, '$.userId') END = ?
            OR CASE WHEN json_valid(value) THEN json_extract(value, '$.userData.id') END = ?
            OR CASE WHEN json_valid(value) THEN json_extract(value, '$.sessionId') END IN (SELECT id FROM session WHERE userId = ?)
            OR identifier IN (?, ?, ?)
            OR (identifier LIKE 'security-proof:%' AND EXISTS (SELECT 1 FROM session s WHERE s.userId = ?
              AND instr(verification.identifier, 'security-proof:' || s.id || ':') = 1))`,
        )
        .bind(
          target.id,
          target.id,
          target.id,
          target.id,
          target.id,
          `email-verification-otp-${target.email}`,
          `forget-password-otp-${target.email}`,
          `sign-in-otp-${target.email}`,
          target.id,
        ),
      db
        .prepare(
          "DELETE FROM oauthAccessToken WHERE userId = ? OR refreshId IN (SELECT id FROM oauthRefreshToken WHERE userId = ?)",
        )
        .bind(target.id, target.id),
      db.prepare("DELETE FROM oauthRefreshToken WHERE userId = ?").bind(target.id),
      db.prepare("DELETE FROM session WHERE userId = ?").bind(target.id),
      ...(resetAll
        ? [
            db.prepare("DELETE FROM passkey WHERE userId = ?").bind(target.id),
            ...clearRecoveryCodes(db, target.id),
            db.prepare("DELETE FROM twoFactor WHERE userId = ?").bind(target.id),
            db
              .prepare("UPDATE user SET twoFactorEnabled = 0, updatedAt = ? WHERE id = ?")
              .bind(now, target.id),
          ]
        : []),
      db.prepare("DELETE FROM account_flow WHERE userId=?").bind(target.id),
      db
        .prepare(
          "UPDATE account SET password = ?, accessToken = NULL, refreshToken = NULL, idToken = NULL, updatedAt = ? WHERE userId = ? AND providerId = 'credential'",
        )
        .bind(hash, now, target.id),
      db
        .prepare(
          "INSERT INTO account (id, accountId, providerId, userId, password, createdAt, updatedAt) SELECT ?, ?, 'credential', ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM account WHERE userId = ? AND providerId = 'credential')",
        )
        .bind(crypto.randomUUID(), target.id, target.id, hash, now, now, target.id),
      event.statement,
    ];
    await revokeDeviceGrants(target.id, ctx.context);
    try {
      await db.batch(statements);
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("constraint")) throw error;
      throw new APIError("CONFLICT", {
        code: "RECOVERY_NOT_APPLIED",
        message: "重置未生效，请重新验证后重试",
      });
    }
    ctx.setHeader("Cache-Control", "no-store");
    await event.notify();
    return password;
  }
  return {
    id: "administrator-recovery",
    endpoints: {
      resetAuthentication: createAuthEndpoint(
        "/admin/reset-authentication",
        {
          method: "POST",
          use: [sessionMiddleware],
          body: z.object({ userId: z.string().min(1) }),
        },
        async (ctx) => ctx.json({ status: true, password: await replacePassword(ctx, ctx.body.userId) }),
      ),
      setUserPassword: createAuthEndpoint(
        "/admin/set-user-password",
        {
          method: "POST",
          use: [sessionMiddleware],
          body: z.object({ userId: z.string().min(1), newPassword: z.string() }),
        },
        async (ctx) => {
          await replacePassword(ctx, ctx.body.userId, ctx.body.newPassword);
          return ctx.json({ status: true });
        },
      ),
    },
  };
}
