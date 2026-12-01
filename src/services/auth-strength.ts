import type { AuthContext, BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint, getSessionFromCtx, sessionMiddleware } from "better-auth/api";
import type { Env } from "../types";
import { validateProof, verifySudoPassword, type PasswordSafetyProof } from "./password-login";
import { securityOptions } from "./account-security-options";
import { z } from "zod";

export const purposes = ["password", "email", "mfa", "sudo", "admin"] as const;
export type SecurityPurpose = typeof purposes[number];
type SecuritySession = { user: { id: string; twoFactorEnabled?: boolean | null }; session: { id: string; expiresAt: Date } };
const scope = (purpose: string) => ["password", "email", "mfa"].includes(purpose) ? "sudo" : purpose;
const prefix = (sessionId: string, purpose: string) => `security-proof:${sessionId}:${scope(purpose)}`;

/** Run after the target revision bump, in the transaction that changes authority. */
export function requireAdminAuthorityAtCommit(db: D1Database, actor: SecuritySession, targetId: string, expected: number) {
  return db.prepare(`UPDATE auth_model_revision SET revision = CASE WHEN EXISTS (
    SELECT 1 FROM session s JOIN user u ON u.id = s.userId
    WHERE (u.id = ? OR u.authRevision <= ?) AND s.id = ? AND s.userId = ?
      AND julianday(s.expiresAt) > julianday('now')
      AND instr(',' || u.role || ',', ',superAdmin,') > 0
      AND (coalesce(u.banned, 0) = 0 OR julianday(u.banExpires) <= julianday('now')))
    AND EXISTS (SELECT 1 FROM user WHERE id = ?)
    AND (SELECT count(DISTINCT identifier) FROM verification WHERE identifier IN (?, ?)
      AND julianday(expiresAt) > julianday('now')
      AND (value = ? OR CASE WHEN json_valid(value) THEN json_extract(value, '$.userId') END = ?)) = 2
    THEN revision ELSE NULL END WHERE id = 1`).bind(targetId, expected, actor.session.id, actor.user.id,
      targetId, prefix(actor.session.id, "admin"), prefix(actor.session.id, "strong"), actor.user.id, actor.user.id);
}

export async function getSudo(context: Pick<AuthContext, "internalAdapter">, session: SecuritySession) {
  const row = await context.internalAdapter.findVerificationValue(prefix(session.session.id, "sudo"));
  if (!row || row.expiresAt.getTime() <= Date.now()) return null;
  const data = JSON.parse(row.value) as { userId: string; method: "password" | "passkey" | "recovery-code"; strong: boolean };
  return data.userId === session.user.id ? { ...data, expiresAt: row.expiresAt } : null;
}


export async function hasAuthenticationProof(context: Pick<AuthContext, "internalAdapter">, session: SecuritySession, purpose: string, method?: "password" | "passkey"): Promise<boolean> {
  const row = await context.internalAdapter.findVerificationValue(prefix(session.session.id, purpose));
  if (!row || row.expiresAt.getTime() <= Date.now()) return false;
  // Existing short-lived proofs remain valid on upgrade, but cannot stand in
  // for a UV Passkey when a password-free operation specifically requires it.
  if (row.value === session.user.id) return method !== "passkey";
  try {
    const proof = JSON.parse(row.value) as { userId: string; method: string };
    return proof.userId === session.user.id && (!method || proof.method === method);
  } catch { return false; }
}

export async function recordAuthenticationProof(context: Pick<AuthContext, "internalAdapter">, session: SecuritySession, purpose: SecurityPurpose | "strong", strong: boolean, method: "password" | "passkey" | "recovery-code" = "password"): Promise<void> {
  const entries: Array<{ purpose: string; expiresAt: Date }> = [{ purpose, expiresAt: purpose === "strong" ? session.session.expiresAt : new Date(Date.now() + (scope(purpose) === "sudo" ? 900_000 : 300_000)) }];
  if (strong && purpose !== "strong") entries.push({ purpose: "strong", expiresAt: session.session.expiresAt });
  // Admin admission is session-long; an explicit admin step-up additionally
  // needs its distinct five-minute proof for sensitive admin operations.
  for (const entry of entries) {
    const identifier = prefix(session.session.id, entry.purpose);
    await context.internalAdapter.deleteVerificationByIdentifier(identifier);
    await context.internalAdapter.createVerificationValue({ identifier, value: JSON.stringify({ userId: session.user.id, method, strong }), expiresAt: entry.expiresAt });
  }
}

export function sensitivePurpose(path: string): SecurityPurpose | null {
  if (["/admin/set-role", "/admin/set-user-password", "/admin/reset-authentication", "/admin/oauth2/create-client", "/admin/oauth2/update-client"].includes(path)) return "admin";
  if (path.startsWith("/security/email-changes")) return "sudo";
  if (["/security/overview", "/security/events", "/list-sessions", "/revoke-session", "/revoke-sessions", "/revoke-other-sessions", "/passkey/list-user-passkeys"].includes(path)) return "sudo";
  if (path === "/change-password" || path === "/set-password") return "password";
  if (["/change-email", "/email-otp/request-email-change", "/email-otp/change-email"].includes(path)) return "email";
  if (["/passkey/generate-register-options", "/passkey/verify-registration", "/passkey/delete-passkey", "/passkey/update-passkey", "/two-factor/enable", "/two-factor/disable", "/two-factor/get-totp-uri", "/two-factor/generate-backup-codes", "/security/passkey/two-factor/generate-backup-codes"].includes(path)) return "mfa";
  return null;
}

export async function enforceAuthenticationStrength(ctx: Parameters<typeof getSessionFromCtx>[0]): Promise<void> {
  let purpose = sensitivePurpose(ctx.path);
  // The admin plugin also accepts role assignment through these bodies.
  if ((ctx.path === "/admin/create-user" && (ctx.body?.role != null || ctx.body?.data?.role !== undefined)) ||
      (ctx.path === "/admin/update-user" && Object.prototype.hasOwnProperty.call(ctx.body?.data ?? {}, "role"))) {
    purpose = "admin";
  }
  if (ctx.path === "/two-factor/verify-totp") {
    const session = await getSessionFromCtx(ctx);
    if (session) {
      const factor = await ctx.context.adapter.findOne<{ verified?: boolean }>({ model: "twoFactor", where: [{ field: "userId", value: session.user.id }] });
      if (factor?.verified === false) purpose = "mfa";
    }
  }
  // Native stop-impersonating restores the signed original administrator session.
  let administrative = ctx.path.startsWith("/admin/") && ctx.path !== "/admin/stop-impersonating";
  const oauthMutation = ["/oauth2/create-client", "/oauth2/update-client", "/oauth2/client/rotate-secret", "/oauth2/delete-client"].includes(ctx.path);
  if (!purpose && !administrative && !oauthMutation) return;
  const session = await getSessionFromCtx(ctx);
  if (!session) return; // Native endpoint retains its normal unauthenticated error.
  // An administrator may also own the client and reach the same write through
  // the provider's owner endpoints. Ordinary client owners keep their policy.
  if (oauthMutation && (session.user as { role?: string }).role?.split(",").some(role => ["admin", "superAdmin"].includes(role.trim()))) {
    administrative = true;
    purpose = "admin";
  }
  if (administrative && !await hasAuthenticationProof(ctx.context, session, "strong")) {
    throw new APIError("FORBIDDEN", { code: "STRONG_AUTH_REQUIRED", message: "管理功能需要强认证" });
  }
  if (purpose && !await hasAuthenticationProof(ctx.context, session, purpose)) {
    throw new APIError("FORBIDDEN", { code: purpose === "admin" ? "RECENT_AUTH_REQUIRED" : "SUDO_REQUIRED", message: "请重新验证身份后继续" });
  }
}

export function authenticationStrength(env: Env, verifyFactor: (headers: Headers, method: "totp" | "backup-code", code: string) => Promise<void>): BetterAuthPlugin {
  return {
    id: "authentication-strength",
    endpoints: {
      securityChallenge: createAuthEndpoint("/security/challenge", {
        method: "POST", use: [sessionMiddleware],
        body: z.object({ password: z.string(), purpose: z.enum(purposes) }),
      }, async (ctx) => {
        const session = ctx.context.session as SecuritySession;
        const safety = ctx.body.purpose === "admin" ? null : await verifySudoPassword(env, ctx, session.user.id);
        if (!safety) await ctx.context.password.checkPassword(session.user.id, ctx);
        const passkey = await ctx.context.adapter.findOne({ model: "passkey", where: [{ field: "userId", value: session.user.id }] });
        if (!session.user.twoFactorEnabled && !passkey) {
          if (ctx.body.purpose === "admin") throw new APIError("FORBIDDEN", { code: "MFA_SETUP_REQUIRED", message: "请先在安全设置中启用二次验证" });
          await recordAuthenticationProof(ctx.context, session, ctx.body.purpose, false);
          return ctx.json({ verified: true });
        }
        const challenge = crypto.randomUUID();
        await ctx.context.internalAdapter.createVerificationValue({
          identifier: `security-challenge:${challenge}`,
          value: JSON.stringify({ userId: session.user.id, sessionId: session.session.id, purpose: ctx.body.purpose, safety }),
          expiresAt: new Date(Date.now() + 300_000),
        });
        return ctx.json({ verified: false, challenge });
      }),
      securityComplete: createAuthEndpoint("/security/complete", {
        method: "POST", use: [sessionMiddleware],
        body: z.object({ challenge: z.string(), method: z.enum(["totp", "backup-code"]), code: z.string() }),
      }, async (ctx) => {
        const session = ctx.context.session as SecuritySession;
        const row = await ctx.context.internalAdapter.consumeVerificationValue(`security-challenge:${ctx.body.challenge}`);
        if (!row || row.expiresAt.getTime() <= Date.now()) throw new APIError("UNAUTHORIZED", { message: "验证已过期，请重新输入密码" });
        const challenge = JSON.parse(row.value) as { userId: string; sessionId: string; purpose: SecurityPurpose; safety?: PasswordSafetyProof };
        if (challenge.userId !== session.user.id || challenge.sessionId !== session.session.id ||
            (ctx.body.method === "totp" && !session.user.twoFactorEnabled)) throw new APIError("UNAUTHORIZED", { message: "验证会话不匹配" });
        if (challenge.safety) await validateProof(env.DATABASE, challenge.safety, session.user.id);
        await verifyFactor(new Headers(ctx.headers), ctx.body.method, ctx.body.code);
        await recordAuthenticationProof(ctx.context, session, challenge.purpose, true, ctx.body.method === "backup-code" ? "recovery-code" : "password");
        return ctx.json({ verified: true });
      }),
      securityOverview: createAuthEndpoint("/security/overview", { method: "GET", use: [sessionMiddleware] }, async ctx => {
        ctx.setHeader("Cache-Control", "no-store");
        const { user } = ctx.context.session;
        const [credential, keys, factor] = await Promise.all([
          ctx.context.internalAdapter.findCredentialAccount(user.id),
          ctx.context.adapter.count({ model: "passkey", where: [{ field: "userId", value: user.id }] }),
          ctx.context.adapter.findOne<{ verified: boolean }>({ model: "twoFactor", where: [{ field: "userId", value: user.id }] }),
        ]);
        const recoveryCodesRemaining = await env.DATABASE.prepare("SELECT count(*) AS n FROM account_recovery_code WHERE userId=?").bind(user.id).first<number>("n") ?? 0;
        const hasPassword = !!credential?.password;
        const sudo = await getSudo(ctx.context, ctx.context.session);
        if (!sudo) throw new APIError("FORBIDDEN", { code: "SUDO_REQUIRED", message: "请重新验证身份" });
        const totpEnabled = !!factor?.verified;
        return ctx.json({ data: {
          email: user.email, sudoMethod: sudo.method, recoveryCodesRemaining, hasPassword,
          passkeyCount: keys, totpEnabled, ...securityOptions(hasPassword, keys, totpEnabled, (user as { role?: string }).role),
        } });
      }),
      securityStatus: createAuthEndpoint("/security/status", { method: "GET", use: [sessionMiddleware], query: z.object({ purpose: z.enum(purposes).optional() }) }, async (ctx) => {
        ctx.setHeader("Cache-Control", "no-store");
        const sudo = await getSudo(ctx.context, ctx.context.session);
        const userId = ctx.context.session.user.id;
        const [account, key] = await Promise.all([ctx.context.internalAdapter.findCredentialAccount(userId),
          ctx.context.adapter.findOne({ model: "passkey", where: [{ field: "userId", value: userId }] })]);
        const methods = [...(account?.password ? ["password"] : []), ...(key ? ["passkey"] : []), ...((ctx.context.session.user as SecuritySession["user"]).twoFactorEnabled ? ["totp"] : [])];
        return ctx.json({ expiresAt: sudo?.expiresAt.toISOString() ?? null, methods, strong: await hasAuthenticationProof(ctx.context, ctx.context.session, "strong"), verified: !!ctx.query.purpose && await hasAuthenticationProof(ctx.context, ctx.context.session, ctx.query.purpose) });
      }),
    },
    rateLimit: [{ pathMatcher: (path) => path.startsWith("/security/") && path !== "/security/status", window: 60, max: 10 }],
  };
}
