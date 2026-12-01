import { includeAuthAccount } from "./auth-reset-revision";
import type { BetterAuthPlugin } from "better-auth";
import { generateAuthenticationOptions, verifyAuthenticationResponse, type AuthenticationResponseJSON } from "@simplewebauthn/server";
import { base64 } from "@better-auth/utils/base64";
import { z } from "zod";
import { purposes, recordAuthenticationProof, type SecurityPurpose } from "./auth-strength";
import { holdPasskeyLegacyProof } from "./legacy-login";
import { issueSecondFactorChallenge, secondFactorMethods } from "./login-second-factor";
import type { Env } from "../types";
type StoredPasskey = { id: string; credentialID: string; publicKey: string; counter: number; userId: string };
import { passkey } from "@better-auth/passkey";
import { APIError, createAuthEndpoint, createAuthMiddleware, sessionMiddleware, getSessionFromCtx } from "better-auth/api";
import { deleteSessionCookie, expireCookie } from "better-auth/cookies";

// Registration uses the application's purpose-bound recent proof, rather than
// native session age. Anonymous registration remains explicitly disabled.
export function verifiedPasskey(baseURL: string, env?: Env) {
  const site = new URL(baseURL);
  return passkey({
    rpID: site.hostname,
    rpName: "CQU 统一认证",
    origin: site.origin,
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
    registration: {
      requireSession: false,
      resolveUser: async () => { throw new APIError("UNAUTHORIZED", { message: "请先登录" }); },
      afterVerification: async ({ ctx, verification, user, context }) => {
        const session = await getSessionFromCtx(ctx);
        if (!session || session.user.id !== user.id || session.session.id !== context || !verification.registrationInfo?.userVerified) {
          throw new APIError("FORBIDDEN", { message: "Passkey 必须验证本人身份，并绑定当前登录会话" });
        }
      },
    },
    authentication: {
      afterVerification: async ({ ctx, verification }) => {
        if (!verification.authenticationInfo.userVerified) throw new APIError("FORBIDDEN", { message: "Passkey 未完成用户验证" });
        // Keep the verified key identity for the session hook handling legacy mailboxes.
        const asserted = await ctx.context.adapter.findOne<StoredPasskey>({ model: "passkey", where: [{ field: "credentialID", value: ctx.body.response?.id }] });
        const factor = await pendingLoginFactor(ctx);
        if (factor) {
          if (!await ctx.context.internalAdapter.consumeVerificationValue(factor.token)) {
            throw new APIError("UNAUTHORIZED", { message: "登录请求已失效，请重试" });
          }
          await ctx.context.internalAdapter.deleteVerificationByIdentifier(`2fa-attempts-${factor.token}`);
          expireCookie(ctx, ctx.context.createAuthCookie("two_factor"));
        }
        if (env && asserted) await holdPasskeyLegacyProof(env, ctx, asserted.userId, asserted.id, factor?.token);
      },
    },
  });
}

/**
 * The native two-factor plugin only knows about TOTP. A registered passkey is
 * an equally strong factor, so password sign-in must stop for it as well.
 * Runs after native two-factor handling so TOTP accounts keep their challenge.
 */
type AuthEndpointContext = Parameters<typeof getSessionFromCtx>[0] & {
  context: { returned?: unknown; responseHeaders?: Headers };
};

export async function requirePasskeySecondFactor(ctx: AuthEndpointContext) {
  if (ctx.path !== "/sign-in/email" || ctx.context.returned instanceof APIError) return null;
  const pending = ctx.context.newSession;
  if (!pending) return null;
  const twoFactor = await ctx.context.adapter.findOne<{ verified: boolean }>({
    model: "twoFactor",
    where: [{ field: "userId", value: pending.user.id }],
  });

  const passkeys = await ctx.context.adapter.findMany<StoredPasskey>({
    model: "passkey",
    where: [{ field: "userId", value: pending.user.id }],
  });
  if (!twoFactor?.verified && !passkeys.length) return null;
  await ctx.context.internalAdapter.deleteSession(pending.session.token);
  ctx.context.setNewSession(null);
  deleteSessionCookie(ctx, true);
  await issueSecondFactorChallenge(ctx, pending.user.id);
  return ctx.json({ twoFactorRedirect: true, twoFactorMethods: await secondFactorMethods(ctx, pending.user.id) });
}

type LoginScope = { userId: string | null; factorToken: string | null };

async function pendingLoginFactor(ctx: AuthEndpointContext) {
  const cookie = ctx.context.createAuthCookie("two_factor");
  const token = await ctx.getSignedCookie(cookie.name, ctx.context.secret);
  if (!token) return null;
  const record = await ctx.context.internalAdapter.findVerificationValue(token);
  if (!record || record.expiresAt.getTime() <= Date.now()) {
    expireCookie(ctx, cookie);
    throw new APIError("UNAUTHORIZED", { code: "INVALID_TWO_FACTOR_COOKIE", message: "验证已过期，请重新登录" });
  }
  return { token, userId: record.value };
}

/** The native WebAuthn plugin stores and consumes the challenge. Attach the account
 * and pending login to that same record so its scope shares its lifetime. */
export async function bindPasskeyLogin(ctx: AuthEndpointContext, value: string) {
  const factor = await pendingLoginFactor(ctx);
  const email = ctx.request ? new URL(ctx.request.url).searchParams.get("email")?.trim().toLowerCase() : undefined;
  const account = email ? await ctx.context.internalAdapter.findUserByEmail(email) : null;
  if (email && (!account || (factor && factor.userId !== account.user.id))) {
    throw new APIError("UNAUTHORIZED", { message: "邮箱或 Passkey 不匹配" });
  }
  const challenge = JSON.parse(value);
  const scope: LoginScope = { userId: factor?.userId ?? account?.user.id ?? (challenge.userData?.id || null), factorToken: factor?.token ?? null };
  return JSON.stringify({ ...challenge, loginScope: scope });
}

export function passkeyLogin(): BetterAuthPlugin {
  return {
    id: "passkey-login",
    hooks: {
      after: [{
        matcher: ctx => ctx.path === "/passkey/generate-authenticate-options",
        handler: createAuthMiddleware(async ctx => {
          if (ctx.context.returned instanceof APIError || !ctx.request) return;
          const email = new URL(ctx.request.url).searchParams.get("email")?.trim().toLowerCase();
          const factor = await pendingLoginFactor(ctx);
          const userId = factor?.userId ?? (email ? (await ctx.context.internalAdapter.findUserByEmail(email))?.user.id : null);
          if (!userId) return;
          const keys = await ctx.context.adapter.findMany<{ credentialID: string }>({ model: "passkey", where: [{ field: "userId", value: userId }] });
          return ctx.json({ ...(ctx.context.returned as object), allowCredentials: keys.map(key => ({ type: "public-key", id: key.credentialID })) });
        }),
      }],
      before: [{
        matcher: ctx => ctx.path === "/passkey/verify-authentication",
        handler: createAuthMiddleware(async (ctx) => {
          const cookie = ctx.context.createAuthCookie("better-auth-passkey");
          const token = await ctx.getSignedCookie(cookie.name, ctx.context.secret);
          if (!token) return; // The native endpoint reports the missing challenge.
          const record = await ctx.context.internalAdapter.findVerificationValue(token);
          if (!record) return;
          const { loginScope: scope } = JSON.parse(record.value) as { loginScope?: LoginScope };
          if (!scope) throw new APIError("BAD_REQUEST", { message: "请重新开始 Passkey 登录" });
          const factor = await pendingLoginFactor(ctx);
          if (scope.factorToken !== (factor?.token ?? null)) {
            throw new APIError("UNAUTHORIZED", { message: "登录请求已变化，请重试" });
          }
          const key = await ctx.context.adapter.findOne<StoredPasskey>({
            model: "passkey", where: [{ field: "credentialID", value: ctx.body.response?.id }],
          });
          if (key) await includeAuthAccount(key.userId);
          if (scope.userId && key?.userId !== scope.userId) {
            throw new APIError("UNAUTHORIZED", { message: "邮箱或 Passkey 不匹配" });
          }
        }),
      }],
    },
  };
}

export async function enforcePasskeyRegistration(ctx: Parameters<typeof getSessionFromCtx>[0]) {
  if (!["/passkey/generate-register-options", "/passkey/verify-registration"].includes(ctx.path)) return;
  // Anonymous first-credential registration is authorized by its verified flow instead.
  if (ctx.path === "/passkey/generate-register-options" && ctx.query?.flowId) return;
  if (ctx.path === "/passkey/verify-registration" && typeof ctx.body?.flowId === "string") return;
  const session = await getSessionFromCtx(ctx);
  if (!session) throw new APIError("UNAUTHORIZED", { code: "SESSION_REQUIRED", message: "请先登录" });
  if (ctx.path === "/passkey/generate-register-options") ctx.query = { ...ctx.query, context: session.session.id };
  if (ctx.body?.createSession) throw new APIError("BAD_REQUEST", { message: "绑定 Passkey 不创建新会话" });
}

// Native passkey authentication creates a new login session. Step-up instead
// verifies a credential of the current account and leaves that session intact.
export function passkeyStepUp(baseURL: string): BetterAuthPlugin {
  const site = new URL(baseURL);
  return {
    id: "passkey-step-up",
    endpoints: {
      passkeyStepUpOptions: createAuthEndpoint("/security/passkey/options", {
        method: "POST", use: [sessionMiddleware], body: z.object({ purpose: z.enum(purposes) }),
      }, async ctx => {
        const session = ctx.context.session;
        const keys = await ctx.context.adapter.findMany<StoredPasskey>({ model: "passkey", where: [{ field: "userId", value: session.user.id }] });
        if (!keys.length) throw new APIError("BAD_REQUEST", { message: "尚未绑定 Passkey" });
        const options = await generateAuthenticationOptions({ rpID: site.hostname, userVerification: "required", allowCredentials: keys.map(key => ({ id: key.credentialID })) });
        const challengeId = crypto.randomUUID();
        await ctx.context.internalAdapter.createVerificationValue({
          identifier: `security-passkey:${challengeId}`, expiresAt: new Date(Date.now() + 300_000),
          value: JSON.stringify({ userId: session.user.id, sessionId: session.session.id, purpose: ctx.body.purpose, challenge: options.challenge }),
        });
        return ctx.json({ challengeId, options });
      }),
      passkeyStepUpComplete: createAuthEndpoint("/security/passkey/complete", {
        method: "POST", use: [sessionMiddleware], body: z.object({ challengeId: z.string(), response: z.custom<AuthenticationResponseJSON>(value => !!value && typeof value === "object" && "id" in value && "response" in value) }),
      }, async ctx => {
        const session = ctx.context.session;
        const row = await ctx.context.internalAdapter.consumeVerificationValue(`security-passkey:${ctx.body.challengeId}`);
        if (!row || row.expiresAt.getTime() <= Date.now()) throw new APIError("UNAUTHORIZED", { message: "Passkey 验证已过期，请重试" });
        const pending = JSON.parse(row.value) as { userId: string; sessionId: string; purpose: SecurityPurpose; challenge: string };
        if (pending.userId !== session.user.id || pending.sessionId !== session.session.id) throw new APIError("UNAUTHORIZED", { message: "验证会话不匹配" });
        const key = await ctx.context.adapter.findOne<StoredPasskey>({ model: "passkey", where: [{ field: "credentialID", value: ctx.body.response.id }, { field: "userId", value: session.user.id }] });
        if (!key) throw new APIError("UNAUTHORIZED", { message: "Passkey 不属于当前账号" });
        let result;
        try {
          result = await verifyAuthenticationResponse({ response: ctx.body.response, expectedChallenge: pending.challenge, expectedOrigin: site.origin, expectedRPID: site.hostname, credential: { id: key.credentialID, publicKey: base64.decode(key.publicKey), counter: key.counter }, requireUserVerification: true });
        } catch { throw new APIError("UNAUTHORIZED", { message: "Passkey 验证失败" }); }
        if (!result.verified) throw new APIError("UNAUTHORIZED", { message: "Passkey 验证失败" });
        const updated = await ctx.context.adapter.incrementOne({ model: "passkey", where: [{ field: "id", value: key.id }, { field: "userId", value: session.user.id }, { field: "counter", value: key.counter }], increment: { counter: result.authenticationInfo.newCounter - key.counter } });
        if (!updated) throw new APIError("UNAUTHORIZED", { message: "Passkey 已更改，请重试" });
        await recordAuthenticationProof(ctx.context, session, pending.purpose, true, "passkey");
        return ctx.json({ verified: true });
      }),
    },
  };
}
