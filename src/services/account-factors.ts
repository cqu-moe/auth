import type { BetterAuthPlugin, GenericEndpointContext } from "better-auth";
import { APIError, createAuthEndpoint, getSessionFromCtx, sessionMiddleware } from "better-auth/api";
import { generateRandomString, symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import { createOTP } from "@better-auth/utils/otp";
import { base64 } from "@better-auth/utils/base64";
import { verifyRegistrationResponse, type RegistrationResponseJSON } from "@simplewebauthn/server";
import { z } from "zod";
import type { Env } from "../types";
import { hasManagementRole } from "./account-security-options";
import { getSudo } from "./auth-strength";
import { commitCredentialChange, type RevokeGrants } from "./credential-change";
import { clearRecoveryCodes, newRecoveryCodes } from "./recovery-codes";

async function factorState(env: Env, ctx: GenericEndpointContext) {
  const session = await getSessionFromCtx(ctx);
  if (!session) throw new APIError("UNAUTHORIZED");
  const sudo = await getSudo(ctx.context, session);
  if (!sudo) throw new APIError("FORBIDDEN", { code: "SUDO_REQUIRED", message: "请先验证身份" });
  const userId = session.user.id;
  const state = await env.DATABASE.prepare(
    `SELECT
    (SELECT count(*) FROM passkey WHERE userId=?) AS keys,
    EXISTS(SELECT 1 FROM twoFactor WHERE userId=? AND verified=1) AS totp,
    EXISTS(SELECT 1 FROM account WHERE userId=? AND providerId='credential' AND password IS NOT NULL) AS password`,
  )
    .bind(userId, userId, userId)
    .first<{ keys: number; totp: number; password: number }>();
  if (!state) throw new APIError("UNAUTHORIZED");
  return { ...state, sudo, user: session.user };
}

async function bindFactor(
  env: Env,
  request: Request,
  revoke: RevokeGrants,
  ctx: GenericEndpointContext,
  kind: "passkey" | "totp",
  mutations: D1PreparedStatement[],
) {
  const state = await factorState(env, ctx);
  const db = env.DATABASE;
  const { user } = state;
  const first = !state.keys && !state.totp;
  const recovery = state.sudo.method === "recovery-code";
  const group = first || recovery ? await newRecoveryCodes(db, user.id) : null;
  const writes: D1PreparedStatement[] = [];
  if (recovery && kind === "passkey")
    writes.push(db.prepare("DELETE FROM passkey WHERE userId=?").bind(user.id));
  writes.push(...mutations, ...(group?.statements ?? []));
  await commitCredentialChange(
    env,
    request,
    ctx,
    revoke,
    writes,
    {
      userId: user.id,
      email: user.email,
      type: kind === "passkey" ? "passkey_added" : state.totp ? "totp_changed" : "totp_added",
      detail: group ? (recovery ? "已换发整组恢复码。" : "已生成首组恢复码。") : undefined,
    },
    !!group,
  );
  return group ? { backupCodes: group.codes, sessionRotated: true } : {};
}

function factorRemovalReason(state: Awaited<ReturnType<typeof factorState>>, kind: "passkey" | "totp") {
  if (!state.password && kind === "passkey" && state.keys === 1) return "请保留至少一把可独立登录的 Passkey";
  if (state.keys + state.totp !== 1) return null;
  if (hasManagementRole((state.user as { role?: string }).role)) return "管理员须保留至少一种强认证方式";
  if (!state.password) return "请保留可用的登录方式";
  if (!state.sudo.strong || state.sudo.method === "recovery-code") return "请先使用原有强因子重新验证身份";
  return null;
}

async function removeFactor(
  env: Env,
  request: Request,
  revoke: RevokeGrants,
  ctx: GenericEndpointContext,
  keyId?: string,
) {
  const state = await factorState(env, ctx);
  const db = env.DATABASE;
  const { user } = state;
  if (
    keyId
      ? !(await db.prepare("SELECT id FROM passkey WHERE id=? AND userId=?").bind(keyId, user.id).first())
      : !state.totp
  )
    throw new APIError("NOT_FOUND", { code: "FACTOR_NOT_FOUND", message: "找不到该认证器" });
  const last = state.keys + state.totp === 1;
  const reason = factorRemovalReason(state, keyId ? "passkey" : "totp");
  if (reason) throw new APIError("CONFLICT", { code: "LAST_STRONG_FACTOR", message: reason });
  if (last && ctx.body.confirm !== true)
    throw new APIError("CONFLICT", {
      code: "CONFIRM_PASSWORD_ONLY",
      message: "移除后，仅凭密码即可登录。请确认继续。",
    });
  const writes = keyId
    ? [db.prepare("DELETE FROM passkey WHERE id=? AND userId=?").bind(keyId, user.id)]
    : [
        db.prepare("DELETE FROM twoFactor WHERE userId=?").bind(user.id),
        db.prepare("UPDATE user SET twoFactorEnabled=0 WHERE id=?").bind(user.id),
      ];
  if (last) writes.push(...clearRecoveryCodes(db, user.id));
  await commitCredentialChange(
    env,
    request,
    ctx,
    revoke,
    writes,
    {
      userId: user.id,
      email: user.email,
      type: keyId ? "passkey_removed" : "totp_removed",
      detail: last ? "已作废全部恢复码。" : undefined,
    },
    true,
  );
  return { status: true, sessionRotated: true };
}

export async function finishTotpEnrollment(
  env: Env,
  request: Request,
  revoke: RevokeGrants,
  ctx: GenericEndpointContext,
) {
  const state = await factorState(env, ctx);
  const identifier = "totp-enrollment:" + ctx.body.enrollmentId;
  const row = await ctx.context.internalAdapter.findVerificationValue(identifier);
  if (!row || row.expiresAt.getTime() <= Date.now())
    throw new APIError("BAD_REQUEST", { message: "配置已过期，请重新开始" });
  const pending = JSON.parse(row.value);
  if (pending.sessionId !== ctx.context.session!.session.id || pending.userId !== state.user.id)
    throw new APIError("FORBIDDEN");
  const secret = await symmetricDecrypt({ key: ctx.context.secretConfig, data: pending.secret });
  if (!(await createOTP(secret).verify(ctx.body.code)))
    throw new APIError("UNAUTHORIZED", { code: "INVALID_CODE", message: "验证码不正确" });
  const db = env.DATABASE;
  const result = await bindFactor(env, request, revoke, ctx, "totp", [
    db
      .prepare(
        "UPDATE auth_reset_revision SET revision=CASE WHEN EXISTS (SELECT 1 FROM verification WHERE id=? AND julianday(expiresAt)>julianday('now')) THEN revision ELSE NULL END WHERE id=1",
      )
      .bind(row.id),
    db.prepare("DELETE FROM verification WHERE id=?").bind(row.id),
    db.prepare("DELETE FROM twoFactor WHERE userId=?").bind(state.user.id),
    db
      .prepare("INSERT INTO twoFactor(id,userId,secret,backupCodes,verified) VALUES(?,?,?,'',1)")
      .bind(crypto.randomUUID(), state.user.id, pending.secret),
    db.prepare("UPDATE user SET twoFactorEnabled=1 WHERE id=?").bind(state.user.id),
  ]);
  return ctx.json({ status: true, ...result });
}

export function accountFactors(env: Env, request: Request, revoke: RevokeGrants): BetterAuthPlugin {
  const db = env.DATABASE;
  const enable = async (ctx: GenericEndpointContext) => {
    const { user } = await factorState(env, ctx);
    const secret = generateRandomString(32);
    const enrollmentId = crypto.randomUUID();
    await ctx.context.internalAdapter.createVerificationValue({
      identifier: "totp-enrollment:" + enrollmentId,
      expiresAt: new Date(Date.now() + 900_000),
      value: JSON.stringify({
        userId: user.id,
        sessionId: ctx.context.session!.session.id,
        secret: await symmetricEncrypt({ key: ctx.context.secretConfig, data: secret }),
      }),
    });
    ctx.setHeader("Cache-Control", "no-store");
    return ctx.json({
      method: "totp",
      enrollmentId,
      totpURI: createOTP(secret).url("auth.cqu.moe", user.email),
    });
  };
  const setup = {
    method: "POST" as const,
    use: [sessionMiddleware],
    body: z.object({ method: z.literal("totp").optional(), password: z.string().optional() }),
  };
  const remove = {
    method: "POST" as const,
    use: [sessionMiddleware],
    body: z.object({ confirm: z.boolean().optional(), password: z.string().optional() }),
  };
  const disable = async (ctx: GenericEndpointContext) =>
    ctx.json(await removeFactor(env, request, revoke, ctx));
  return {
    id: "account-factors",
    endpoints: {
      listPasskeys: createAuthEndpoint(
        "/passkey/list-user-passkeys",
        { method: "GET", use: [sessionMiddleware] },
        async ctx => {
          const state = await factorState(env, ctx);
          const keys = await ctx.context.adapter.findMany<Record<string, unknown>>({
            model: "passkey", where: [{ field: "userId", value: state.user.id }],
          });
          const deleteDisabledReason = factorRemovalReason(state, "passkey");
          ctx.setHeader("Cache-Control", "no-store");
          return ctx.json(keys.map(key => ({
            ...key, allowedActions: deleteDisabledReason ? ["rename"] : ["rename", "delete"], deleteDisabledReason,
          })));
        },
      ),
      enableTwoFactor: createAuthEndpoint("/two-factor/enable", setup, enable),
      passkeyEnableTwoFactor: createAuthEndpoint("/security/passkey/two-factor/enable", setup, enable),
      disableTwoFactor: createAuthEndpoint("/two-factor/disable", remove, disable),
      passkeyDisableTwoFactor: createAuthEndpoint("/security/passkey/two-factor/disable", remove, disable),
      deletePasskey: createAuthEndpoint(
        "/passkey/delete-passkey",
        {
          method: "POST",
          use: [sessionMiddleware],
          body: z.object({ id: z.string().min(1), confirm: z.boolean().optional() }),
        },
        async (ctx) => ctx.json(await removeFactor(env, request, revoke, ctx, ctx.body.id)),
      ),
      updatePasskey: createAuthEndpoint(
        "/passkey/update-passkey",
        {
          method: "POST",
          use: [sessionMiddleware],
          body: z.object({ id: z.string(), name: z.string().trim().min(1).max(100) }),
        },
        async (ctx) => {
          const user = ctx.context.session.user;
          const key = await ctx.context.adapter.findOne<Record<string, unknown>>({
            model: "passkey",
            where: [
              { field: "id", value: ctx.body.id },
              { field: "userId", value: user.id },
            ],
          });
          if (!key) throw new APIError("NOT_FOUND");
          await commitCredentialChange(
            env,
            request,
            ctx,
            revoke,
            [
              db
                .prepare("UPDATE passkey SET name=? WHERE id=? AND userId=?")
                .bind(ctx.body.name, ctx.body.id, user.id),
            ],
            { userId: user.id, email: user.email, type: "passkey_changed" },
            false,
          );
          return ctx.json({ passkey: { ...key, name: ctx.body.name } });
        },
      ),
      verifyPasskeyRegistration: createAuthEndpoint(
        "/passkey/verify-registration",
        {
          method: "POST",
          use: [sessionMiddleware],
          body: z.object({
            response: z.custom<RegistrationResponseJSON>(
              (v) => !!v && typeof v === "object" && "response" in v,
            ),
            name: z.string().max(100).optional(),
            createSession: z.literal(false).optional(),
          }),
        },
        async (ctx) => {
          const active = ctx.context.session;
          const token = await ctx.getSignedCookie(
            ctx.context.createAuthCookie("better-auth-passkey").name,
            ctx.context.secret,
          );
          const row = token && (await ctx.context.internalAdapter.consumeVerificationValue(token));
          if (!row || row.expiresAt.getTime() <= Date.now())
            throw new APIError("BAD_REQUEST", { message: "Passkey 验证已过期" });
          const data = JSON.parse(row.value);
          if (
            data.type !== "registration" ||
            data.context !== active.session.id ||
            data.userData?.id !== active.user.id
          )
            throw new APIError("FORBIDDEN", { message: "绑定申请不属于当前会话" });
          const site = new URL(env.BETTER_AUTH_URL);
          const verification = await verifyRegistrationResponse({
            response: ctx.body.response,
            expectedOrigin: site.origin,
            expectedRPID: site.hostname,
            expectedChallenge: data.expectedChallenge,
            requireUserVerification: true,
          }).catch(() => null);
          if (!verification?.verified || !verification.registrationInfo?.userVerified)
            throw new APIError("BAD_REQUEST", { message: "Passkey 验证失败" });
          const { credential, credentialDeviceType, credentialBackedUp, aaguid } =
            verification.registrationInfo;
          const id = crypto.randomUUID();
          const name = ctx.body.name ?? "Passkey";
          const extra = await bindFactor(env, request, revoke, ctx, "passkey", [
            db
              .prepare(
                `INSERT INTO passkey
        (id,name,userId,credentialID,publicKey,counter,deviceType,backedUp,transports,createdAt,aaguid) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
              )
              .bind(
                id,
                name,
                active.user.id,
                credential.id,
                base64.encode(credential.publicKey),
                credential.counter,
                credentialDeviceType,
                Number(credentialBackedUp),
                ctx.body.response.response.transports?.join(",") ?? "",
                new Date().toISOString(),
                aaguid,
              ),
          ]);
          return ctx.json({ id, name, userId: active.user.id, credentialID: credential.id, ...extra });
        },
      ),
    },
  };
}
