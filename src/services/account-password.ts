import type { BetterAuthPlugin, GenericEndpointContext } from "better-auth";
import { APIError, createAuthEndpoint, sessionMiddleware } from "better-auth/api";
import { z } from "zod";
import type { Env } from "../types";
import { getSudo } from "./auth-strength";
import { commitCredentialChange, type RevokeGrants } from "./credential-change";
import { passwordIsCompromised } from "./password-reset";

export async function checkNewPassword(ctx: GenericEndpointContext, password: string) {
  if (Array.from(password).length < 15)
    throw new APIError("BAD_REQUEST", { code: "PASSWORD_TOO_SHORT", message: "新密码至少需要 15 个字符" });
  if (password.length > ctx.context.password.config.maxPasswordLength)
    throw new APIError("BAD_REQUEST", { code: "PASSWORD_TOO_LONG", message: "新密码过长" });
  if (await passwordIsCompromised(password))
    throw new APIError("BAD_REQUEST", {
      code: "PASSWORD_COMPROMISED",
      message: "该密码已出现在泄露库中，请更换密码",
    });
}

export function accountPassword(env: Env, request: Request, revoke: RevokeGrants): BetterAuthPlugin {
  const db = env.DATABASE;
  async function change(ctx: GenericEndpointContext, passkeyOnly: boolean, remove = false) {
    const active = ctx.context.session;
    if (!active) throw new APIError("UNAUTHORIZED");
    const { user } = active;
    const sudo = await getSudo(ctx.context, active);
    if (!sudo || (passkeyOnly && sudo.method !== "passkey"))
      throw new APIError("FORBIDDEN", {
        code: "SUDO_REQUIRED",
        message: passkeyOnly ? "请使用 Passkey 重新验证身份" : "请重新验证身份",
      });
    const account = await ctx.context.internalAdapter.findCredentialAccount(user.id);
    if (!account?.password && sudo.method !== "passkey")
      throw new APIError("FORBIDDEN", {
        code: "PASSKEY_AUTH_REQUIRED",
        message: "请使用已有 Passkey 设置首个密码",
      });
    // Older API clients may also send the current password. Honour that assertion.
    if (ctx.body?.currentPassword !== undefined && (!account?.password ||
        !await ctx.context.password.verify({ hash: account.password, password: ctx.body.currentPassword }))) {
      throw new APIError("BAD_REQUEST", { code: "INVALID_PASSWORD", message: "当前密码不正确" });
    }
    const writes = [
      db
        .prepare(
          "DELETE FROM verification WHERE (value=? AND identifier LIKE 'reset-password:%') OR (identifier LIKE 'password-reset-authorization:%' AND instr(value,? || ':')=1)",
        )
        .bind(user.id, user.id),
    ];
    if (remove) {
      const key = await db.prepare("SELECT id FROM passkey WHERE userId=?").bind(user.id).first();
      if (
        !key ||
        !account?.password ||
        ((user as { role?: string }).role ?? "user")
          .split(",")
          .some((role) => ["admin", "superAdmin"].includes(role.trim()))
      )
        throw new APIError("CONFLICT", {
          code: "PASSWORD_REMOVAL_FORBIDDEN",
          message: "当前账号无法删除密码",
        });
      writes.push(db.prepare("DELETE FROM account WHERE id=? AND userId=?").bind(account.id, user.id));
    } else {
      await checkNewPassword(ctx, ctx.body.newPassword);
      const hash = await ctx.context.password.hash(ctx.body.newPassword);
      const now = new Date().toISOString();
      writes.push(
        account
          ? db
              .prepare("UPDATE account SET password=?,updatedAt=? WHERE id=? AND userId=?")
              .bind(hash, now, account.id, user.id)
          : db
              .prepare(
                "INSERT INTO account(id,userId,accountId,providerId,password,createdAt,updatedAt) VALUES(?,?,?,'credential',?,?,?)",
              )
              .bind(crypto.randomUUID(), user.id, user.id, hash, now, now),
      );
    }
    const fresh = await commitCredentialChange(
      env,
      request,
      ctx,
      revoke,
      writes,
      {
        userId: user.id,
        email: user.email,
        type: remove ? "password_removed" : account?.password ? "password_changed" : "password_added",
      },
      true,
    );
    return { status: true, user, token: fresh.token };
  }
  const body = z.object({
    newPassword: z.string(),
    currentPassword: z.string().optional(),
    revokeOtherSessions: z.boolean().optional(),
  });
  return {
    id: "account-password",
    endpoints: {
      changePassword: createAuthEndpoint(
        "/change-password",
        { method: "POST", use: [sessionMiddleware], body },
        async (ctx) => ctx.json(await change(ctx, false)),
      ),
      passkeyChangePassword: createAuthEndpoint(
        "/security/passkey/change-password",
        { method: "POST", use: [sessionMiddleware], body },
        async (ctx) => ctx.json(await change(ctx, true)),
      ),
      deleteSecurityPassword: createAuthEndpoint(
        "/security/password",
        { method: "DELETE", use: [sessionMiddleware], body: z.object({ confirm: z.literal(true) }) },
        async (ctx) => ctx.json({ data: { status: (await change(ctx, true, true)).status } }),
      ),
    },
  };
}
