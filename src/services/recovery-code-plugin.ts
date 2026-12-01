import type { BetterAuthPlugin, GenericEndpointContext } from "better-auth";
import { APIError, createAuthEndpoint, getSessionFromCtx, sessionMiddleware } from "better-auth/api";
import { expireCookie, setSessionCookie } from "better-auth/cookies";
import { z } from "zod";
import type { Env } from "../types";
import { recordAuthenticationProof } from "./auth-strength";
import { commitCredentialChange, type RevokeGrants } from "./credential-change";
import { legacyResetChallenge } from "./legacy-login";
import { validateProof, type PasswordSafetyProof } from "./password-login";
import { deliverPendingRecoveryCodes, newRecoveryCodes, spendRecoveryCode } from "./recovery-codes";

export async function loginRecoveryCodes(env: Env, ctx: GenericEndpointContext) {
  const login = ctx.context.newSession;
  if (
    !login ||
    ![
      "/sign-in/email",
      "/passkey/verify-authentication",
      "/two-factor/verify-totp",
      "/two-factor/verify-backup-code",
    ].includes(ctx.path)
  )
    return;
  return deliverPendingRecoveryCodes(env, ctx, login.user.id, ctx.path === "/passkey/verify-authentication");
}

export function recoveryCodes(env: Env, request: Request, revoke: RevokeGrants): BetterAuthPlugin {
  const db = env.DATABASE;
  const generate = async (ctx: GenericEndpointContext) => {
    const user = ctx.context.session!.user;
    const factor = await db
      .prepare(
        "SELECT EXISTS(SELECT 1 FROM passkey WHERE userId=?) OR EXISTS(SELECT 1 FROM twoFactor WHERE userId=? AND verified=1) AS present",
      )
      .bind(user.id, user.id)
      .first<number>("present");
    if (!factor)
      throw new APIError("CONFLICT", {
        code: "STRONG_FACTOR_REQUIRED",
        message: "请先绑定 Passkey 或身份验证器",
      });
    const group = await newRecoveryCodes(db, user.id);
    await commitCredentialChange(
      env,
      request,
      ctx,
      revoke,
      [db.prepare("UPDATE twoFactor SET backupCodes='' WHERE userId=?").bind(user.id), ...group.statements],
      { userId: user.id, email: user.email, type: "recovery_codes_generated" },
      false,
    );
    return ctx.json({ status: true, backupCodes: group.codes });
  };
  const options = {
    method: "POST" as const,
    use: [sessionMiddleware],
    body: z.object({ password: z.string().optional() }),
  };
  return {
    id: "account-recovery-codes",
    endpoints: {
      generateBackupCodes: createAuthEndpoint("/two-factor/generate-backup-codes", options, generate),
      passkeyGenerateBackupCodes: createAuthEndpoint(
        "/security/passkey/two-factor/generate-backup-codes",
        options,
        generate,
      ),
      verifyBackupCode: createAuthEndpoint(
        "/two-factor/verify-backup-code",
        {
          method: "POST",
          body: z.object({
            code: z.string().min(1).max(128),
            disableSession: z.boolean().optional(),
            trustDevice: z.boolean().optional(),
          }),
        },
        async (ctx) => {
          const cookie = ctx.context.createAuthCookie("two_factor");
          const token = await ctx.getSignedCookie(cookie.name, ctx.context.secret);
          if (!token) {
            const current = await getSessionFromCtx(ctx);
            if (!current || !ctx.body.disableSession)
              throw new APIError("UNAUTHORIZED", {
                code: "INVALID_TWO_FACTOR_COOKIE",
                message: "请重新登录",
              });
            await spendRecoveryCode(env, ctx, current.user, ctx.body.code, "用于重新验证身份");
            return ctx.json({ user: current.user });
          }
          const pending = await db
            .prepare(
              "SELECT value,passwordLoginProof FROM verification WHERE identifier=? AND julianday(expiresAt)>julianday(?)",
            )
            .bind(token, new Date(Date.now()).toISOString())
            .first<{ value: string; passwordLoginProof: string | null }>();
          if (!pending?.passwordLoginProof)
            throw new APIError("UNAUTHORIZED", {
              code: "INVALID_TWO_FACTOR_COOKIE",
              message: "请重新输入密码",
            });
          if (!await legacyResetChallenge(env, ctx, pending.value)) await validateProof(
            db,
            JSON.parse(pending.passwordLoginProof) as PasswordSafetyProof,
            pending.value,
          );
          const user = await ctx.context.internalAdapter.findUserById(pending.value);
          if (!user) throw new APIError("UNAUTHORIZED", { message: "登录请求已失效" });
          await spendRecoveryCode(env, ctx, user, ctx.body.code, "用于找回二次验证", [
            db
              .prepare(
                "UPDATE auth_model_revision SET revision=CASE WHEN EXISTS(SELECT 1 FROM verification WHERE identifier=? AND value=? AND julianday(expiresAt)>julianday('now')) THEN revision ELSE NULL END WHERE id=1",
              )
              .bind(token, user.id),
            db
              .prepare("DELETE FROM verification WHERE identifier IN (?,?)")
              .bind(token, "2fa-attempts-" + token),
          ]);
          const session = await ctx.context.internalAdapter.createSession(user.id);
          if (!session) throw new APIError("UNAUTHORIZED", { message: "登录请求已失效" });
          await setSessionCookie(ctx, { user, session });
          expireCookie(ctx, cookie);
          await recordAuthenticationProof(ctx.context, { user, session }, "sudo", true, "recovery-code");
          return ctx.json({ user, token: session.token, next: "replace_factor" });
        },
      ),
    },
  };
}
