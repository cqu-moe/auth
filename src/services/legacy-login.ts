import { defineRequestState } from "@better-auth/core/context";
import type { BetterAuthPlugin, GenericEndpointContext } from "better-auth";
import { APIError, createAuthEndpoint, createAuthMiddleware } from "better-auth/api";
import { deleteSessionCookie, expireCookie, setSessionCookie } from "better-auth/cookies";
import { generateId } from "@better-auth/core/utils/id";
import { z } from "zod";
import type { Env } from "../types";
import { createAccountFlow, ownedFlow } from "./account-flows";
import { recordNewBrowserLogin } from "./browser-notices";
import { recordAuthenticationProof } from "./auth-strength";
import { deliverPendingRecoveryCodes } from "./recovery-codes";
import { issuePasswordReset } from "./password-reset";
import {
  checkPasswordSafety,
  recordLoginProof,
  type PasswordResetReason,
  type PasswordSafetyProof,
} from "./password-login";
import { issueSecondFactorChallenge, secondFactorMethods } from "./login-second-factor";

const secondFactorPaths = new Set([
  "/two-factor/verify-totp",
  "/two-factor/verify-backup-code",
  "/passkey/verify-authentication",
]);
const pendingPrefix = "legacy-login:";
const pendingTtlMs = 600_000;

type StoredUser = {
  id: string;
  email: string;
  emailVerified: boolean | number | null;
  createdAt: Date;
  updatedAt: Date;
  name: string;
  image?: string | null;
  banned?: boolean | number | null;
  banExpires?: string | Date | null;
};
type PasswordProof = {
  kind: "password";
  proof: PasswordSafetyProof;
  resetRequired?: PasswordResetReason;
  totpId?: string | null;
};
type Factor = { method: "totp" | "passkey"; id: string } | { method: "recovery-code" };
type LegacyLoginProof = (PasswordProof | { kind: "passkey"; resetRequired?: undefined }) & {
  factor?: Factor;
};
// Only turn a completed factor into a mail flow when the session hook actually refused its row.
const vetoed = defineRequestState(() => false);
const blockedSession = defineRequestState<{
  userId: string;
  proof: LegacyLoginProof;
  challenge?: string;
} | null>(() => null);

function expired(): APIError {
  return new APIError("CONFLICT", { code: "FLOW_EXPIRED", message: "申请无效或已过期，请重新开始" });
}

function changed(): APIError {
  return new APIError("CONFLICT", { code: "AUTH_STATE_CHANGED", message: "账号状态已变化，请重新登录" });
}

/** Accepts both the adapter's boolean and the raw D1 integer. */
function emailIsVerified(user: { emailVerified: boolean | number | null }) {
  return user.emailVerified === true || user.emailVerified === 1;
}

function isBanned(user: { banned?: boolean | number | null; banExpires?: string | Date | null }) {
  return !!user.banned && (!user.banExpires || new Date(user.banExpires).getTime() > Date.now());
}

/** Holds the verified first factor for the second step without issuing a session. */
async function holdPendingProof(env: Env, token: string, userId: string, proof: PasswordProof) {
  const now = new Date();
  await env.DATABASE.prepare(
    `INSERT INTO verification(id,identifier,value,expiresAt,createdAt,updatedAt,authUserId)
    VALUES (?,?,?,?,?,?,?)`,
  )
    .bind(
      crypto.randomUUID(),
      pendingPrefix + token,
      JSON.stringify(proof),
      new Date(now.getTime() + pendingTtlMs).toISOString(),
      now.toISOString(),
      now.toISOString(),
      userId,
    )
    .run();
}

async function pendingPassword(env: Env, ctx: GenericEndpointContext, userId: string) {
  const token = await ctx.getSignedCookie(
    ctx.context.createAuthCookie("two_factor").name,
    ctx.context.secret,
  );
  if (!token) return null;
  const row = await env.DATABASE.prepare(
    `SELECT value FROM verification WHERE identifier=? AND authUserId=?
    AND julianday(expiresAt)>julianday('now')`,
  )
    .bind(pendingPrefix + token, userId)
    .first<{ value: string }>();
  return row ? { token, proof: JSON.parse(row.value) as PasswordProof } : null;
}

export async function legacyResetChallenge(env: Env, ctx: GenericEndpointContext, userId: string) {
  const pending = await pendingPassword(env, ctx, userId);
  if (!pending?.proof.resetRequired) return false;
  const proof = pending.proof.proof;
  const matches = await env.DATABASE.prepare(
    `SELECT 1 FROM account a JOIN user u ON u.id=a.userId
    WHERE a.id=? AND a.userId=? AND a.passwordVersion=? AND u.emailVerified=0`,
  )
    .bind(proof.id, userId, proof.passwordVersion)
    .first();
  if (!matches) throw changed();
  return true;
}

async function unverifiedLegacyUser(ctx: GenericEndpointContext, userId: string) {
  const user = (await ctx.context.internalAdapter.findUserById(userId)) as StoredUser | null;
  if (!user?.email || emailIsVerified(user)) return null;
  if (isBanned(user)) throw new APIError("FORBIDDEN", { code: "BANNED", message: "账号已被封禁" });
  return user;
}

/** Opens the flow and mails the registered address. The response carries no session. */
async function openLegacyFlow(
  env: Env,
  ctx: GenericEndpointContext,
  user: StoredUser,
  proof: LegacyLoginProof,
) {
  const data = await createAccountFlow(env, ctx, {
    purpose: "legacy_login",
    email: user.email,
    userId: user.id,
    loginProof: JSON.stringify(proof),
  });
  deleteSessionCookie(ctx, true);
  ctx.setHeader("Cache-Control", "no-store");
  return { emailVerificationRequired: true, ...data };
}

/**
 * `databaseHooks.session.create.before`: when the request is completing a
 * second factor for a legacy account, refuse the row. `createSession` then
 * returns null and the native endpoint throws before touching cookies.
 */
export async function blockLegacySession(env: Env, ctx: GenericEndpointContext, userId: string) {
  if (!secondFactorPaths.has(ctx.path ?? "")) return;
  if ((await blockedSession.get())?.userId === userId) {
    await vetoed.set(true);
    return false;
  }
  if (!(await unverifiedLegacyUser(ctx, userId))) return;
  const pending = await pendingPassword(env, ctx, userId);
  if (!pending || ctx.path === "/passkey/verify-authentication") throw changed();
  if (ctx.path === "/two-factor/verify-totp" && !pending.proof.totpId) throw changed();
  const factor: Factor =
    ctx.path === "/two-factor/verify-totp"
      ? { method: "totp", id: pending.proof.totpId! }
      : { method: "recovery-code" };
  await vetoed.set(true);
  await blockedSession.set({ userId, challenge: pending.token, proof: { ...pending.proof, factor } });
  return false;
}

export function legacyLogin(env: Env): BetterAuthPlugin {
  return {
    id: "legacy-email-login",
    hooks: {
      before: [
        {
          matcher: (ctx) => ctx.path === "/sign-in/email",
          handler: createAuthMiddleware(async (ctx) => {
            if (typeof ctx.body?.email !== "string" || typeof ctx.body?.password !== "string") return;
            const email = ctx.body.email.trim().toLowerCase();
            const found = (await ctx.context.internalAdapter.findUserByEmail(email))?.user as
              | StoredUser
              | undefined;
            // Only a genuinely unverified legacy account takes this path. Reading
            // emailVerified strictly keeps verified accounts on the native flow.
            if (!found || emailIsVerified(found)) return;
            if (isBanned(found)) throw new APIError("FORBIDDEN", { code: "BANNED", message: "账号已被封禁" });
            const record = await env.DATABASE.prepare(
              `SELECT id, userId, password, passwordVersion, passwordExposed, passwordCleanAt
            FROM account WHERE userId=? AND providerId='credential' AND password IS NOT NULL`,
            )
              .bind(found.id)
              .first<{
                id: string;
                userId: string;
                password: string;
                passwordVersion: number;
                passwordExposed: number;
                passwordCleanAt: number | null;
              }>();
            if (
              !record ||
              !(await ctx.context.password
                .verify({ hash: record.password, password: ctx.body.password })
                .catch(() => false))
            ) {
              throw new APIError("UNAUTHORIZED", {
                code: "INVALID_EMAIL_OR_PASSWORD",
                message: "邮箱或密码不正确",
              });
            }
            // A short or leaked password is recorded on the flow, not mailed yet:
            // the reset mail requires a verified mailbox, which this flow proves.
            const outcome = await checkPasswordSafety(env.DATABASE, ctx, record, true);
            const loginProof: PasswordProof =
              "resetRequired" in outcome
                ? {
                    kind: "password",
                    proof: {
                      id: record.id,
                      userId: record.userId,
                      passwordVersion: record.passwordVersion,
                      checkedAt: null,
                    },
                    resetRequired: outcome.resetRequired,
                  }
                : { kind: "password", proof: outcome.proof };
            const methods = await secondFactorMethods(ctx, found.id);
            if (!methods.length) return openLegacyFlow(env, ctx, found, loginProof);

            // The native challenge record is written under the same proof check
            // as an ordinary password sign-in, so record what was just verified.
            await recordLoginProof(loginProof.proof);
            const challenge = await issueSecondFactorChallenge(ctx, found.id);
            const totpId = await env.DATABASE.prepare(
              "SELECT id FROM twoFactor WHERE userId=? AND verified=1",
            )
              .bind(found.id)
              .first<string>("id");
            await holdPendingProof(env, challenge, found.id, { ...loginProof, totpId });
            ctx.setHeader("Cache-Control", "no-store");
            return ctx.json({ twoFactorRedirect: true, twoFactorMethods: methods });
          }),
        },
      ],
      after: [
        {
          matcher: (ctx) => secondFactorPaths.has(ctx.path ?? ""),
          handler: createAuthMiddleware(async (ctx) => {
            const pending = await blockedSession.get();
            if (!pending || !(await vetoed.get())) return;
            const user = await unverifiedLegacyUser(ctx, pending.userId);
            if (!user) throw expired();
            if (pending.challenge) {
              const consumed = await env.DATABASE.prepare(
                "DELETE FROM verification WHERE identifier=? AND authUserId=?",
              )
                .bind(pendingPrefix + pending.challenge, user.id)
                .run();
              if (!consumed.meta.changes) throw changed();
              expireCookie(ctx, ctx.context.createAuthCookie("two_factor"));
            }
            return ctx.json(await openLegacyFlow(env, ctx, user, pending.proof));
          }),
        },
      ],
    },
    endpoints: {
      completeLegacyLogin: createAuthEndpoint(
        "/flows/:flowId/complete-login",
        { method: "POST", body: z.object({}).optional(), metadata: { noStore: true } },
        async (ctx) => {
          const flow = await ownedFlow(env, ctx, ctx.params.flowId, "legacy_login");
          if (flow.stage !== "email_verified")
            throw new APIError("FORBIDDEN", { code: "EMAIL_NOT_VERIFIED", message: "请先完成邮箱验证" });
          const proof = JSON.parse(flow.loginProof ?? "null") as LegacyLoginProof | null;
          if (!proof || !flow.userId)
            throw new APIError("UNAUTHORIZED", { code: "LOGIN_PROOF_REQUIRED", message: "请重新登录" });
          const user = await unverifiedLegacyUser(ctx, flow.userId);
          if (!user || user.email !== flow.email) throw expired();
          const db = env.DATABASE;
          const password = proof.kind === "password" ? proof.proof : null;
          const factor = proof.factor;
          const hasFactor =
            "(EXISTS(SELECT 1 FROM passkey WHERE userId=u.id) OR EXISTS(SELECT 1 FROM twoFactor WHERE userId=u.id AND verified=1))";
          const factorGuard =
            factor?.method === "passkey"
              ? "EXISTS(SELECT 1 FROM passkey WHERE id=? AND userId=u.id)"
              : factor?.method === "totp"
                ? "EXISTS(SELECT 1 FROM twoFactor WHERE id=? AND userId=u.id AND verified=1)"
                : factor
                  ? hasFactor
                  : "NOT " + hasFactor;
          if (proof.kind === "passkey" && factor?.method !== "passkey") throw changed();
          const guard = db
            .prepare(
              `UPDATE auth_reset_revision SET revision=CASE WHEN EXISTS(
          SELECT 1 FROM account_flow f JOIN user u ON u.id=f.userId
          WHERE f.id=? AND f.loginProof=? AND f.purpose='legacy_login' AND f.stage='email_verified'
            AND f.expiresAt>unixepoch('subsec')*1000 AND u.id=? AND u.email=f.email AND u.emailVerified=0
            AND (NOT COALESCE(u.banned,0) OR julianday(u.banExpires)<=julianday('now'))
            AND ${factorGuard}
            AND (? IS NULL OR EXISTS(SELECT 1 FROM account a WHERE a.id=? AND a.userId=u.id AND a.providerId='credential'
              AND a.password IS NOT NULL AND a.passwordVersion=? AND (? OR (a.passwordExposed=0 AND
                (? IS NOT NULL OR a.passwordCleanAt>(unixepoch('subsec')*1000-604800000))))))
          ) THEN revision ELSE NULL END WHERE id=1`,
            )
            .bind(
              flow.id,
              flow.loginProof,
              user.id,
              ...(factor && "id" in factor ? [factor.id] : []),
              password?.id ?? null,
              password?.id ?? null,
              password?.passwordVersion ?? null,
              Number(Boolean(proof.resetRequired)),
              password?.checkedAt ?? null,
            );
          const verifiedUser = { ...user, emailVerified: true };
          const token = generateId(32);
          const sessionId = generateId(32);
          const createdAt = new Date();
          const expiresAt = new Date(createdAt.getTime() + ctx.context.sessionConfig.expiresIn * 1000);
          const headers = ctx.headers ?? ctx.request?.headers;
          const sessionRow = {
            id: sessionId,
            token,
            userId: user.id,
            expiresAt,
            createdAt,
            updatedAt: createdAt,
            ipAddress: headers?.get("cf-connecting-ip") ?? "",
            userAgent: headers?.get("user-agent") ?? "",
          };
          const statements = [
            guard,
            db
              .prepare("UPDATE user SET emailVerified=1,updatedAt=? WHERE id=?")
              .bind(createdAt.toISOString(), user.id),
            db.prepare("DELETE FROM account_flow WHERE id=?").bind(flow.id),
          ];
          if (!proof.resetRequired) {
            statements.push(
              db
                .prepare(
                  "INSERT INTO session(id,expiresAt,token,createdAt,updatedAt,ipAddress,userAgent,userId) VALUES(?,?,?,?,?,?,?,?)",
                )
                .bind(
                  sessionId,
                  expiresAt.toISOString(),
                  token,
                  createdAt.toISOString(),
                  createdAt.toISOString(),
                  sessionRow.ipAddress,
                  sessionRow.userAgent,
                  user.id,
                ),
            );
            if (password?.checkedAt)
              statements.push(
                db
                  .prepare("UPDATE account SET passwordCleanAt=max(coalesce(passwordCleanAt,0),?) WHERE id=?")
                  .bind(password.checkedAt, password.id),
              );
          }
          try {
            await db.batch(statements);
          } catch (error) {
            if (error instanceof Error && error.message.includes("auth_reset_revision.revision"))
              throw changed();
            throw error;
          }
          ctx.setHeader("Cache-Control", "no-store");
          if (proof.resetRequired) {
            // The mailbox is now verified, so the ordinary reset mail may go out.
            const wait = await issuePasswordReset(
              env.DATABASE,
              ctx,
              verifiedUser as Parameters<typeof issuePasswordReset>[2],
            );
            ctx.setHeader("Retry-After", String(wait || 60));
            return ctx.json({
              data: {
                status: true,
                next: "password_reset_required",
                reason: proof.resetRequired,
                retryAfter: wait || 60,
              },
            });
          }
          const login = {
            session: sessionRow,
            user: verifiedUser as Parameters<typeof setSessionCookie>[1]["user"],
          };
          const recovery = factor?.method === "recovery-code";
          if (factor)
            await recordAuthenticationProof(
              ctx.context,
              login,
              recovery ? "sudo" : "strong",
              true,
              factor.method === "totp" ? "password" : factor.method,
            );
          await recordNewBrowserLogin(env, ctx, {
            userId: user.id,
            email: user.email,
            sessionId,
            ip: sessionRow.ipAddress,
            userAgent: sessionRow.userAgent,
          });
          const backupCodes = await deliverPendingRecoveryCodes(
            env,
            ctx,
            user.id,
            factor?.method === "passkey",
          );
          await setSessionCookie(ctx, login);
          return ctx.json({
            data: { status: true, next: recovery ? "replace_factor" : "session", backupCodes },
          });
        },
      ),
    },
  };
}

/** The native WebAuthn handler has verified user presence, UV and the challenge. */
export async function holdPasskeyLegacyProof(
  env: Env,
  ctx: GenericEndpointContext,
  userId: string,
  keyId: string,
  challenge?: string,
) {
  if (!(await unverifiedLegacyUser(ctx, userId))) return;
  const pending = challenge ? await pendingPassword(env, ctx, userId) : null;
  if (challenge && pending?.token !== challenge) throw changed();
  const base = pending?.proof ?? { kind: "passkey" as const };
  await blockedSession.set({
    userId,
    challenge,
    proof: { ...base, factor: { method: "passkey", id: keyId } },
  });
}
