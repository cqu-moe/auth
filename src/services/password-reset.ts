import { deletePendingOAuthCodes } from "./oauth-tokens";
import { securityEvent } from "./security-events";
import type { Env } from "../types";
import type { BetterAuthPlugin, GenericEndpointContext, User } from "better-auth";
import { APIError, createAuthEndpoint, originCheck } from "better-auth/api";
import { createCookieGetter } from "better-auth/cookies";
import { generateId } from "@better-auth/core/utils/id";
import { z } from "zod";
import { authResetRevision } from "./auth-reset-revision";

/**
 * Link-based password reset for an existing password.
 *
 * The native Better Auth flow lets any browser holding the email token set a
 * password. Here the token only identifies the reset; the browser that opens
 * the email must explicitly continue, which binds a separate signed cookie to
 * that browser. Both the token and the bound cookie are required to write.
 */
export const PASSWORD_RESET_TOKEN_TTL_SECONDS = 30 * 60;
export const PASSWORD_RESET_RESEND_SECONDS = 60;
const AUTHORIZATION_COOKIE = "password_reset";
const AUTHORIZATION_IDENTIFIER_PREFIX = "password-reset-authorization:";
const resetIdentifier = (token: string) => `reset-password:${token}`;
// The cookie carries "<token>:<nonce>"; the stored row carries "<userId>:<token>".
const cookieValue = (token: string, nonce: string) => `${token}:${nonce}`;
const authorizationValue = (userId: string, token: string) => `${userId}:${token}`;

type CookieContext = { context: { options: Parameters<typeof createCookieGetter>[0] } };

/** Inherits the session cookie's host-only, Secure, HttpOnly and SameSite=Lax guarantees. */
function resetCookie(ctx: CookieContext, maxAge: number) {
  const createCookie = createCookieGetter(ctx.context.options);
  return createCookie(AUTHORIZATION_COOKIE, { ...createCookie("session_token").attributes, maxAge });
}

export async function sha1Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * HIBP Pwned Passwords k-anonymity range lookup. Only the first five SHA-1
 * characters leave the Worker; the candidate password itself is never sent.
 */
export async function passwordIsCompromised(password: string): Promise<boolean> {
  const hash = await sha1Hex(password);
  const prefix = hash.slice(0, 5).toUpperCase();
  const suffix = hash.slice(5).toUpperCase();
  let entries: string[];
  try {
    const response = await fetch(`https://api.pwnedpasswords.com/range/${prefix}`, {
      headers: { "user-agent": "CQU-Auth-Password-Check", "Add-Padding": "true" },
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new Error(`HIBP responded ${response.status}`);
    entries = (await response.text()).split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  } catch {
    // Timeouts, network failures and non-2xx responses all mean "not checked".
    throw unavailable();
  }
  if (!entries.length || entries.some(entry => !/^[0-9A-F]{35}:[0-9]+$/.test(entry))) throw unavailable();
  return entries.some(entry => entry.startsWith(suffix + ":") && Number(entry.slice(36)) > 0);
}

type ResetVerification = { id?: string; identifier: string; value: string; expiresAt: Date };

function unavailable() {
  return new APIError("SERVICE_UNAVAILABLE", { code: "PASSWORD_CHECK_UNAVAILABLE", message: "密码安全检测暂不可用，请稍后重试或使用 Passkey 登录" });
}

async function findLiveReset(ctx: { context: { internalAdapter: { findVerificationValue(id: string): Promise<ResetVerification | null> } } }, token: string) {
  const verification = await ctx.context.internalAdapter.findVerificationValue(resetIdentifier(token));
  if (!verification || verification.expiresAt.getTime() <= Date.now()) {
    throw new APIError("UNAUTHORIZED", { code: "INVALID_TOKEN", message: "重置链接无效或已过期，请重新申请" });
  }
  return verification;
}

/** The mailbox must be the account's currently verified address. */
async function requireVerifiedUser<T extends { emailVerified: boolean | number | null }>(
  ctx: { context: { internalAdapter: { findUserById(id: string): Promise<T | null> } } }, userId: string) {
  const user = await ctx.context.internalAdapter.findUserById(userId);
  if (!user || !(user.emailVerified === true || user.emailVerified === 1)) {
    throw new APIError("BAD_REQUEST", { code: "EMAIL_NOT_VERIFIED", message: "登录邮箱尚未验证，无法通过邮件重置密码" });
  }
  return user;
}

async function requireCredentialPassword(ctx: { context: { internalAdapter: { findCredentialAccount(userId: string): Promise<{ password?: string | null } | null> } } }, userId: string) {
  const account = await ctx.context.internalAdapter.findCredentialAccount(userId);
  if (!account?.password) {
    throw new APIError("BAD_REQUEST", { code: "PASSWORD_NOT_SET", message: "该账号未设置密码，请使用 Passkey 登录" });
  }
  return account;
}

async function findAuthorization(ctx: CookieContext & { getSignedCookie(key: string, secret: string): Promise<string | false | null>; context: { secret: string } }, token: string) {
  const value = await ctx.getSignedCookie(resetCookie(ctx, 0).name, ctx.context.secret);
  if (!value) return null;
  const [authorizedToken, nonce] = value.split(":");
  if (authorizedToken !== token || !nonce) return null;
  return nonce;
}

/** Returns the remaining cooldown when a previous message is already available. */
export async function issuePasswordReset(db: D1Database, ctx: GenericEndpointContext, user: User, redirectTo = "/recover") {
  const send = ctx.context.options.emailAndPassword?.sendResetPassword;
  if (!send) throw new APIError("BAD_REQUEST", { code: "RESET_PASSWORD_DISABLED", message: "无法发送密码重置邮件" });
  const now = Date.now();
  const token = generateId(24);
  const created = new Date(now).toISOString();
  const expires = new Date(now + PASSWORD_RESET_TOKEN_TTL_SECONDS * 1000).toISOString();
  const earliest = new Date(now - PASSWORD_RESET_RESEND_SECONDS * 1000).toISOString();
  // Select and reserve the per-account send slot in the same D1 statement.
  const issued = await db.prepare(`INSERT INTO verification
    (id, identifier, value, expiresAt, createdAt, updatedAt, authUserId)
    SELECT ?, ?, u.id, ?, ?, ?, u.id FROM user u
    WHERE u.id = ? AND u.email = ? AND u.emailVerified = 1
      AND EXISTS (SELECT 1 FROM account WHERE userId = u.id AND providerId = 'credential' AND password IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM verification WHERE value = u.id
        AND identifier LIKE 'reset-password:%' AND julianday(createdAt) > julianday(?))`)
    .bind(crypto.randomUUID(), resetIdentifier(token), expires, created, created, user.id, user.email, earliest).run();
  if (!issued.meta.changes) {
    const latest = await db.prepare("SELECT max(createdAt) AS sent FROM verification WHERE value = ? AND identifier LIKE 'reset-password:%'")
      .bind(user.id).first<{ sent: string | null }>();
    if (!latest?.sent) return 0;
    const remaining = Math.max(1, Math.ceil((Date.parse(latest.sent) - now) / 1000) + PASSWORD_RESET_RESEND_SECONDS);
    return remaining;
  }
  const callbackURL = encodeURIComponent(redirectTo || "/recover");
  const url = `${ctx.context.baseURL}/reset-password/${token}?callbackURL=${callbackURL}`;
  await ctx.context.runInBackgroundOrAwait(send(
    { user, url, token },
    ctx.request,
  ));
  return 0;
}

export function passwordReset(env: Env, request: Request, revokeDeviceGrants: (userId: string, context: object) => Promise<void>): BetterAuthPlugin {
  const db = env.DATABASE;
  return {
    id: "password-reset",
    endpoints: {
      requestPasswordReset: createAuthEndpoint("/request-password-reset", {
        method: "POST",
        body: z.object({
          email: z.email(),
          redirectTo: z.string().optional(),
        }),
        use: [originCheck((ctx) => ctx.body.redirectTo)],
        metadata: {
          openapi: {
            operationId: "requestPasswordReset",
            description: "Send a password reset email to the user",
            responses: { "200": { description: "Success", content: { "application/json": { schema: { type: "object", properties: { status: { type: "boolean" }, message: { type: "string" }, retryAfter: { type: "number" } } } } } } },
          },
        },
      }, async ctx => {
        if (!ctx.context.options.emailAndPassword?.sendResetPassword) {
          throw new APIError("BAD_REQUEST", { message: "Reset password isn't enabled", code: "RESET_PASSWORD_DISABLED" });
        }
        const { email, redirectTo } = ctx.body;
        const found = await ctx.context.internalAdapter.findUserByEmail(email, { includeAccounts: true });
        if (!found || !found.user.emailVerified ||
          !found.accounts.some(account => account.providerId === "credential" && account.password)) {
          // Unknown, unverified and Passkey-only accounts all get the same generic answer.
          generateId(24);
          await ctx.context.internalAdapter.findVerificationValue("dummy-verification-token");
          return ctx.json({ status: true, message: "If this email exists in our system, check your email for the reset link" });
        }
        const { user } = found;
        const remaining = await issuePasswordReset(db, ctx, user, redirectTo);
        if (remaining > 0) {
          ctx.setHeader("Retry-After", String(remaining));
          throw new APIError("TOO_MANY_REQUESTS", { code: "PASSWORD_RESET_RATE_LIMITED", message: `请在 ${remaining} 秒后重试`, retryAfter: remaining });
        }
        return ctx.json({ status: true, message: "If this email exists in our system, check your email for the reset link", retryAfter: PASSWORD_RESET_RESEND_SECONDS });
      }),

      requestPasswordResetCallback: createAuthEndpoint("/reset-password/:token", {
        method: "GET",
        operationId: "resetPasswordCallback",
        query: z.object({ callbackURL: z.string().optional() }),
        use: [originCheck((ctx) => ctx.query.callbackURL)],
        metadata: {
          openapi: {
            operationId: "resetPasswordCallback",
            description: "Redirects the user to the callback URL with the token",
            parameters: [
              { name: "token", in: "path", required: true, description: "The token to reset the password", schema: { type: "string" } },
              { name: "callbackURL", in: "query", required: true, description: "The URL to redirect the user to reset the password", schema: { type: "string" } },
            ],
            responses: { "200": { description: "Success", content: { "application/json": { schema: { type: "object", properties: { token: { type: "string" } } } } } } },
          },
        },
      }, async ctx => {
        ctx.setHeader("Cache-Control", "no-store");
        ctx.setHeader("Referrer-Policy", "no-referrer");
        const { token } = ctx.params;
        const callbackURL = ctx.query.callbackURL;
        if (!token || !callbackURL) throw ctx.redirect(redirectError(ctx, callbackURL));
        const verification = await ctx.context.internalAdapter.findVerificationValue(resetIdentifier(token));
        if (!verification || verification.expiresAt.getTime() <= Date.now()) throw ctx.redirect(redirectError(ctx, callbackURL));
        // Reading the email only hands the token to the page; it grants nothing.
        throw ctx.redirect(redirectCallback(ctx, callbackURL, { token }));
      }),

      resetPassword: createAuthEndpoint("/reset-password", {
        method: "POST",
        operationId: "resetPassword",
        query: z.object({ token: z.string().optional() }).optional(),
        body: z.object({
          newPassword: z.string(),
          token: z.string().optional(),
        }),
        metadata: {
          openapi: {
            operationId: "resetPassword",
            description: "Reset the password for a user",
            responses: { "200": { description: "Success", content: { "application/json": { schema: { type: "object", properties: { status: { type: "boolean" } } } } } } },
          },
        },
      }, async ctx => {
        const bound = await ctx.getSignedCookie(resetCookie(ctx, 0).name, ctx.context.secret);
        const token = ctx.body.token || ctx.query?.token || (bound && bound.split(":")[0]);
        if (!token) throw new APIError("BAD_REQUEST", { code: "INVALID_TOKEN", message: "重置链接无效或已过期，请重新申请" });
        const { newPassword } = ctx.body;
        if (Array.from(newPassword).length < 15) throw new APIError("BAD_REQUEST", { code: "PASSWORD_TOO_SHORT", message: "新密码至少需要 15 个字符" });
        if (newPassword.length > ctx.context.password.config.maxPasswordLength) throw new APIError("BAD_REQUEST", { code: "PASSWORD_TOO_LONG", message: "新密码过长" });

        const verification = await findLiveReset(ctx, token);
        const nonce = await findAuthorization(ctx, token);
        if (!nonce) throw new APIError("UNAUTHORIZED", { code: "PASSWORD_RESET_OPEN_REQUIRED", message: "请先在打开邮件的浏览器中继续重置密码" });
        const authorization = await ctx.context.internalAdapter.findVerificationValue(AUTHORIZATION_IDENTIFIER_PREFIX + nonce);
        // The authorization must have been issued to this token in this browser.
        if (!authorization || authorization.value !== authorizationValue(verification.value, token) || authorization.expiresAt.getTime() <= Date.now()) {
          throw new APIError("UNAUTHORIZED", { code: "PASSWORD_RESET_OPEN_REQUIRED", message: "重置授权已失效，请重新打开邮件" });
        }
        const user = await requireVerifiedUser(ctx, verification.value);
        await requireCredentialPassword(ctx, user.id);
        // The same checks and effects apply whether or not the candidate equals
        // the current password; a compliant current password is simply allowed.
        if (await passwordIsCompromised(newPassword)) {
          throw new APIError("BAD_REQUEST", { code: "PASSWORD_COMPROMISED", message: "该密码已出现在泄露数据库中，请更换密码" });
        }
        const hashedPassword = await ctx.context.password.hash(newPassword);
        const userId = user.id;
        const expected = await authResetRevision(db, request);
        const now = new Date().toISOString();
        // One D1 batch: the revision fence doubles as the single-use claim. It
        // only advances while this exact link and this browser's authorization
        // are still live, so a concurrent or replayed submission finds nothing
        // to update and the whole batch is rejected.
        const event = securityEvent(env, { userId, email: user.email, type: "password_reset" });
        const statements = [
          event.statement,
          db.prepare(`UPDATE auth_reset_revision SET revision = CASE WHEN revision = ?
            AND EXISTS (SELECT 1 FROM user WHERE id = ? AND emailVerified = 1)
            AND EXISTS (SELECT 1 FROM account WHERE userId = ? AND providerId = 'credential' AND password IS NOT NULL)
            AND EXISTS (SELECT 1 FROM verification WHERE identifier = ? AND value = ? AND julianday(expiresAt) > julianday('now'))
            AND EXISTS (SELECT 1 FROM verification WHERE identifier = ? AND value = ? AND julianday(expiresAt) > julianday('now'))
            THEN revision + 1 ELSE NULL END WHERE id = 1`).bind(
            expected, userId, userId, resetIdentifier(token), userId, AUTHORIZATION_IDENTIFIER_PREFIX + nonce, authorizationValue(userId, token)),
          // This link, every sibling link, every browser authorization and the
          // device-trust markers (the same rows clearDeviceTrust removes).
          db.prepare(`DELETE FROM verification WHERE (value = ? AND (identifier LIKE 'reset-password:%' OR identifier LIKE 'trust-device-%' OR identifier LIKE '2fa-%')) OR (identifier LIKE 'password-reset-authorization:%' AND instr(value, ? || ':') = 1)`).bind(userId, userId),
          db.prepare("DELETE FROM oauthAccessToken WHERE userId = ? OR refreshId IN (SELECT id FROM oauthRefreshToken WHERE userId = ?)").bind(userId, userId),
          deletePendingOAuthCodes(db, userId),
          db.prepare("DELETE FROM oauthRefreshToken WHERE userId = ?").bind(userId),
          db.prepare("DELETE FROM session WHERE userId = ?").bind(userId),
          db.prepare("UPDATE account SET password = ?, updatedAt = ? WHERE userId = ? AND providerId = 'credential'").bind(hashedPassword, now, userId),
        ];
        await revokeDeviceGrants(userId, ctx.context);
        try { await db.batch(statements); }
        catch (error) {
          if (error instanceof Error && error.message.includes("auth_reset_revision.revision")) {
            throw new APIError("UNAUTHORIZED", { code: "INVALID_TOKEN", message: "重置链接已被使用或已失效，请重新申请" });
          }
          throw error;
        }
        await event.notify();
        const expired = resetCookie(ctx, 0);
        await ctx.setSignedCookie(expired.name, "", ctx.context.secret, expired.attributes);
        return ctx.json({ status: true });
      }),

      passwordResetOpen: createAuthEndpoint("/password-reset/open", {
        method: "POST",
        body: z.object({ token: z.string().min(1) }),
        metadata: {
          openapi: {
            operationId: "passwordResetOpen",
            description: "Bind a password reset to the browser that opened the email",
            responses: { "200": { description: "Success", content: { "application/json": { schema: { type: "object", properties: { status: { type: "boolean" }, expiresAt: { type: "string" } } } } } } },
          },
        },
      }, async ctx => {
        const verification = await findLiveReset(ctx, ctx.body.token);
        const user = await requireVerifiedUser(ctx, verification.value);
        await requireCredentialPassword(ctx, user.id);
        const nonce = generateId(32);
        await ctx.context.internalAdapter.createVerificationValue({
          identifier: AUTHORIZATION_IDENTIFIER_PREFIX + nonce,
          value: authorizationValue(user.id, ctx.body.token),
          // The authorization never outlives the email it came from.
          expiresAt: verification.expiresAt,
        });
        const cookie = resetCookie(ctx, Math.max(0, Math.floor((verification.expiresAt.getTime() - Date.now()) / 1000)));
        await ctx.setSignedCookie(cookie.name, cookieValue(ctx.body.token, nonce), ctx.context.secret, cookie.attributes);
        ctx.setHeader("Cache-Control", "no-store");
        return ctx.json({ status: true, expiresAt: verification.expiresAt.toISOString() });
      }),
    },
  };
}

function redirectError(ctx: { context: { baseURL: string } }, callbackURL?: string) {
  return redirectCallback(ctx, callbackURL || "/recover", { error: "INVALID_TOKEN" });
}

function redirectCallback(ctx: { context: { baseURL: string } }, callbackURL: string, query: Record<string, string>) {
  const url = new URL("/recover", ctx.context.baseURL);
  const requested = new URL(callbackURL, ctx.context.baseURL);
  const continuation = requested.searchParams.get("redirect");
  if (continuation && requested.origin === url.origin) url.searchParams.set("redirect", continuation);
  if (query.token) url.hash = new URLSearchParams({ token: query.token }).toString();
  else if (query.error) url.searchParams.set("error", query.error);
  return url.href;
}
