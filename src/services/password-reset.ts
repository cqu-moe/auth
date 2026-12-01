import { QuickloginAccountClient } from "./quicklogin/account-client";
import { checkNewPassword } from "./password-policy";
import { deletePendingOAuthCodes } from "./oauth-tokens";
import { securityEvent } from "./security-events";
import type { Env } from "../types";
import type { BetterAuthPlugin, GenericEndpointContext, User } from "better-auth";
import { APIError, createAuthEndpoint, originCheck } from "better-auth/api";
import { createCookieGetter } from "better-auth/cookies";
import { generateId } from "@better-auth/core/utils/id";
import { z } from "zod";
import { bumpAccountRevision, isAccountRevisionConflict, authResetRevision } from "./auth-reset-revision";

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

type ResetVerification = { id: string; identifier: string; value: string; expiresAt: Date };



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
  const id = crypto.randomUUID();
  const [issued] = await db.batch([
    db.prepare(`INSERT INTO verification (id,identifier,value,expiresAt,createdAt,updatedAt,authUserId)
      SELECT ?,?,u.id,?,?,?,u.id FROM user u
      WHERE u.id=? AND u.email=? AND u.emailVerified=1
        AND EXISTS(SELECT 1 FROM account WHERE userId=u.id AND providerId='credential' AND password IS NOT NULL)
        AND NOT EXISTS(SELECT 1 FROM account_email_cooldown WHERE recipient=u.email AND purpose='password_reset' AND resendAt>?)`)
      .bind(id, resetIdentifier(token), expires, created, created, user.id, user.email, now),
    db.prepare(`INSERT INTO account_email_cooldown(recipient,purpose,reservation,resendAt)
      SELECT ?,'password_reset',?,? WHERE EXISTS(SELECT 1 FROM verification WHERE id=?)
      ON CONFLICT(recipient,purpose) DO UPDATE SET reservation=excluded.reservation,resendAt=excluded.resendAt`)
      .bind(user.email, id, now + PASSWORD_RESET_RESEND_SECONDS * 1000, id),
  ]);
  if (!issued.meta.changes) {
    const resendAt = await db.prepare("SELECT resendAt FROM account_email_cooldown WHERE recipient=? AND purpose='password_reset'")
      .bind(user.email).first<number>("resendAt");
    return Math.max(0, Math.ceil(((resendAt ?? now) - now) / 1000));
  }
  const callbackURL = encodeURIComponent(redirectTo || "/recover");
  const url = `${ctx.context.baseURL}/reset-password/${token}?callbackURL=${callbackURL}`;
  try {
    await send({ user, url, token }, ctx.request);
  } catch {
    await db.batch([
      db.prepare("DELETE FROM verification WHERE id=?").bind(id),
      db.prepare("DELETE FROM account_email_cooldown WHERE recipient=? AND purpose='password_reset' AND reservation=?").bind(user.email, id),
    ]);
    throw new APIError("SERVICE_UNAVAILABLE", { code: "EMAIL_DELIVERY_FAILED", message: "邮件发送失败，请重试" });
  }
  return 0;
}

export function passwordReset(env: Env, request: Request): BetterAuthPlugin {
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
        const requestId = ctx.headers?.get("x-auth-reset-request");
        const token = ctx.body.token || ctx.query?.token || (requestId && bound && bound.split(":")[0]);
        if (!token) throw new APIError("BAD_REQUEST", { code: "INVALID_TOKEN", message: "重置链接无效或已过期，请重新申请" });
        const { newPassword } = ctx.body;
        const verification = await findLiveReset(ctx, token);
        if (requestId && requestId !== verification.id) {
          throw new APIError("UNAUTHORIZED", { code: "PASSWORD_RESET_OPEN_REQUIRED", message: "此表单的重置授权已变更，请重新打开对应邮件" });
        }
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
        await checkNewPassword(ctx, newPassword);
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
          bumpAccountRevision(db, userId, expected),
          event.statement,
          db.prepare(`UPDATE auth_model_revision SET revision = CASE WHEN EXISTS (SELECT 1 FROM user WHERE id = ? AND email = ? AND emailVerified = 1)
            AND EXISTS (SELECT 1 FROM account WHERE userId = ? AND providerId = 'credential' AND password IS NOT NULL)
            AND EXISTS (SELECT 1 FROM verification WHERE identifier = ? AND value = ? AND julianday(expiresAt) > julianday('now'))
            AND EXISTS (SELECT 1 FROM verification WHERE identifier = ? AND value = ? AND julianday(expiresAt) > julianday('now'))
            THEN revision ELSE NULL END WHERE id = 1`).bind(
            userId, user.email, userId, resetIdentifier(token), userId, AUTHORIZATION_IDENTIFIER_PREFIX + nonce, authorizationValue(userId, token)),
          // This link, every sibling link, every browser authorization and the
          // device-trust markers (the same rows clearDeviceTrust removes).
          db.prepare(`DELETE FROM verification WHERE (value = ? AND (identifier LIKE 'reset-password:%' OR identifier LIKE 'trust-device-%' OR identifier LIKE '2fa-%')) OR (identifier LIKE 'password-reset-authorization:%' AND instr(value, ? || ':') = 1)`).bind(userId, userId),
          db.prepare("DELETE FROM oauthAccessToken WHERE userId = ? OR refreshId IN (SELECT id FROM oauthRefreshToken WHERE userId = ?)").bind(userId, userId),
          deletePendingOAuthCodes(db, userId),
          db.prepare("DELETE FROM oauthRefreshToken WHERE userId = ?").bind(userId),
          db.prepare("DELETE FROM session WHERE userId = ?").bind(userId),
          db.prepare("UPDATE account SET password = ?, updatedAt = ? WHERE userId = ? AND providerId = 'credential'").bind(hashedPassword, now, userId),
        ];
        const devices = env.QUICKLOGIN_CLIENT_ID ? new QuickloginAccountClient(env) : null;
        if (devices) {
          await devices.watchPasswordReset(userId, verification.expiresAt.getTime());
          statements.push(db.prepare("UPDATE user SET quickloginPasswordResetRevision=authRevision WHERE id=?").bind(userId));
        }
        try { await db.batch(statements); }
        catch (error) {
          if (isAccountRevisionConflict(error) || (error instanceof Error && error.message.includes("auth_model_revision.revision"))) {
            throw new APIError("UNAUTHORIZED", { code: "INVALID_TOKEN", message: "重置链接已被使用或已失效，请重新申请" });
          }
          throw error;
        }
        // The DO also checks on every device operation and at the link deadline.
        // A missed wake-up cannot undo the password or extend the old authorization.
        if (devices) await devices.syncPasswordReset(userId).catch(() => {
          console.warn("QuickLogin password reset notification deferred");
        });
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
            responses: { "200": { description: "Success", content: { "application/json": { schema: { type: "object", properties: { status: { type: "boolean" }, expiresAt: { type: "string" }, requestId: { type: "string" } } } } } } },
          },
        },
      }, async ctx => {
        const verification = await findLiveReset(ctx, ctx.body.token);
        const user = await requireVerifiedUser(ctx, verification.value);
        await requireCredentialPassword(ctx, user.id);
        const nonce = generateId(32);
        const expected = await authResetRevision(db, request);
        const now = new Date().toISOString();
        const issued = await db.prepare(`INSERT INTO verification(id,identifier,value,expiresAt,createdAt,updatedAt,authUserId)
          SELECT ?,?,?,v.expiresAt,?,?,u.id FROM verification v JOIN user u ON u.id=v.value
          WHERE v.id=? AND v.identifier=? AND julianday(v.expiresAt)>julianday('now')
            AND u.id=? AND u.email=? AND u.emailVerified=1 AND u.authRevision<=?`)
          .bind(crypto.randomUUID(), AUTHORIZATION_IDENTIFIER_PREFIX + nonce, authorizationValue(user.id, ctx.body.token),
            now, now, verification.id, resetIdentifier(ctx.body.token), user.id, user.email, expected).run();
        if (!issued.meta.changes) throw new APIError("UNAUTHORIZED", { code: "INVALID_TOKEN", message: "重置链接无效或已过期，请重新申请" });
        const cookie = resetCookie(ctx, Math.max(0, Math.floor((verification.expiresAt.getTime() - Date.now()) / 1000)));
        await ctx.setSignedCookie(cookie.name, cookieValue(ctx.body.token, nonce), ctx.context.secret, cookie.attributes);
        ctx.setHeader("Cache-Control", "no-store");
        return ctx.json({ status: true, requestId: verification.id, expiresAt: verification.expiresAt.toISOString() });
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
