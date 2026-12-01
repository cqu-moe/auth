import { defineRequestState } from "@better-auth/core/context";
import type { GenericEndpointContext } from "better-auth";
import { APIError } from "better-auth/api";
import type { Env } from "../types";
import { issuePasswordReset } from "./password-reset";
import { passwordIsCompromised } from "./pwned-passwords";
import { includeAuthAccount } from "./auth-reset-revision";

const gracePeriod = 7 * 24 * 60 * 60 * 1000;
type Credential = { id: string; userId: string; passwordVersion: number; passwordExposed: number; passwordCleanAt: number | null };
export type PasswordSafetyProof = Pick<Credential, "id" | "userId" | "passwordVersion"> & { checkedAt: number | null };
const loginCredential = defineRequestState<Credential | null>(() => null);
const loginProof = defineRequestState<PasswordSafetyProof | null>(() => null);
const secondSteps = new Set(["/two-factor/verify-totp", "/two-factor/verify-backup-code", "/passkey/verify-authentication"]);

function changed() {
  return new APIError("CONFLICT", { code: "AUTH_STATE_CHANGED", message: "密码状态已变化，请重新登录" });
}

async function limitPassword(env: Env, purpose: "login" | "sudo", key: string) {
  const result = await env.PASSWORD_ATTEMPTS.limit({ key: purpose + ":" + key });
  if (!result.success) throw new APIError("TOO_MANY_REQUESTS", {
    code: "PASSWORD_RATE_LIMITED", message: "密码提交次数过多，请在 60 秒后重试", retryAfter: 60,
  }, { "Retry-After": "60" });
}

export async function verifySudoPassword(env: Env, ctx: GenericEndpointContext, userId: string) {
  await limitPassword(env, "sudo", userId);
  const credential = await env.DATABASE.prepare(`SELECT id, userId, passwordVersion, passwordExposed, passwordCleanAt
    FROM account WHERE userId = ? AND providerId = 'credential' AND password IS NOT NULL`).bind(userId).first<Credential>();
  await ctx.context.password.checkPassword(userId, ctx);
  if (!credential) throw changed();
  const outcome = await checkPasswordSafety(env.DATABASE, ctx, credential);
  // Without deferReset a reset requirement throws before reaching here.
  if (!("proof" in outcome)) throw changed();
  return outcome.proof;
}

export async function startPasswordAttempt(env: Env, ctx: GenericEndpointContext) {
  if (ctx.path === "/sign-in/email" && typeof ctx.body?.email === "string") {
    const email = ctx.body.email.trim().toLowerCase();
    const credential = await env.DATABASE.prepare(`SELECT a.id, a.userId, a.passwordVersion, a.passwordExposed, a.passwordCleanAt
      FROM account a JOIN user u ON u.id = a.userId WHERE u.email = ? AND a.providerId = 'credential' AND a.password IS NOT NULL`)
      .bind(email).first<Credential>();
    if (credential) await includeAuthAccount(credential.userId);
    await limitPassword(env, "login", credential?.userId ?? email);
    await loginCredential.set(credential);
  } else if (secondSteps.has(ctx.path)) {
    const token = await ctx.getSignedCookie(ctx.context.createAuthCookie("two_factor").name, ctx.context.secret);
    if (!token) return;
    const row = await env.DATABASE.prepare("SELECT passwordLoginProof FROM verification WHERE identifier = ? AND julianday(expiresAt) > julianday('now')")
      .bind(token).first<{ passwordLoginProof: string | null }>();
    if (row?.passwordLoginProof) {
      const proof = JSON.parse(row.passwordLoginProof) as PasswordSafetyProof;
      await includeAuthAccount(proof.userId);
      await loginProof.set(proof);
    }
  }
}

export type PasswordResetReason = "short" | "exposed";

async function requireReset(db: D1Database, ctx: GenericEndpointContext, userId: string, reason: PasswordResetReason): Promise<never> {
  const user = await ctx.context.internalAdapter.findUserById(userId);
  if (!user?.emailVerified) throw changed();
  const wait = await issuePasswordReset(db, ctx, user);
  throw new APIError("FORBIDDEN", { code: "PASSWORD_RESET_REQUIRED", message: reason === "short" ? "当前密码少于 15 个字符，请通过邮件重置密码" : "当前密码已出现在泄露库中，请通过邮件重置密码", retryAfter: wait || 60 });
}

/** Called after native password verification, immediately before a session can be created. */
export async function checkLoginBeforeSession(db: D1Database, ctx: GenericEndpointContext, userId: string) {
  if (ctx.path !== "/sign-in/email") {
    if (secondSteps.has(ctx.path)) {
      const proof = await loginProof.get();
      if (proof) await validateProof(db, proof, userId);
    }
    return;
  }
  const credential = await loginCredential.get();
  if (!credential || credential.userId !== userId) throw changed();
  const outcome = await checkPasswordSafety(db, ctx, credential);
  if (!("proof" in outcome)) throw changed();
  await loginProof.set(outcome.proof);
}

export type PasswordSafety = { proof: PasswordSafetyProof } | { resetRequired: PasswordResetReason };

/**
 * Checks the password against the length and breach policies. Normally a
 * failure mails a reset link and throws. With `deferReset` the outcome is only
 * reported, so an unverified legacy account can prove its mailbox before any
 * reset mail goes out; the caller must then refuse the sign-in itself.
 */
export async function checkPasswordSafety(db: D1Database, ctx: GenericEndpointContext, credential: Credential, deferReset = false): Promise<PasswordSafety> {
  const { userId } = credential;
  const password = ctx.body.password as string;
  const fail = async (reason: PasswordResetReason): Promise<PasswordSafety> => {
    if (deferReset) return { resetRequired: reason };
    return await requireReset(db, ctx, userId, reason);
  };
  if (Array.from(password).length < 15) return await fail("short");
  let checkedAt: number | null = null;
  let exposed = false;
  try {
    exposed = await passwordIsCompromised(password);
    checkedAt = Date.now();
  } catch (error) {
    if (!(error instanceof APIError) || error.body?.code !== "PASSWORD_CHECK_UNAVAILABLE") throw error;
    if (credential.passwordExposed) return await fail("exposed");
    if (!credential.passwordCleanAt || credential.passwordCleanAt <= Date.now() - gracePeriod) throw error;
  }
  if (exposed) {
    const marked = await db.prepare("UPDATE account SET passwordCleanAt = NULL, passwordExposed = 1 WHERE id = ? AND passwordVersion = ?")
      .bind(credential.id, credential.passwordVersion).run();
    if (!marked.meta.changes) throw changed();
    return await fail("exposed");
  }
  if (credential.passwordExposed) return await fail("exposed");
  const proof = { id: credential.id, userId, passwordVersion: credential.passwordVersion, checkedAt };
  await validateProof(db, proof, userId);
  return { proof };
}

/** The legacy-email plugin verifies the password itself and records the same proof. */
export async function recordLoginProof(proof: PasswordSafetyProof) {
  await loginProof.set(proof);
}

export async function validateProof(db: D1Database, proof: PasswordSafetyProof, userId: string) {
  if (proof.userId !== userId) throw changed();
  const row = await db.prepare("SELECT passwordCleanAt FROM account WHERE id = ? AND userId = ? AND passwordVersion = ? AND passwordExposed = 0")
    .bind(proof.id, userId, proof.passwordVersion).first<{ passwordCleanAt: number | null }>();
  if (!row) throw changed();
  if (proof.checkedAt === null && (!row.passwordCleanAt || row.passwordCleanAt <= Date.now() - gracePeriod)) {
    throw new APIError("SERVICE_UNAVAILABLE", { code: "PASSWORD_CHECK_UNAVAILABLE", message: "密码安全检测暂不可用，请稍后重试或使用 Passkey 登录" });
  }
}

export async function passwordProofFields(path: string | undefined, identifier: string, value: string) {
  if (path !== "/sign-in/email" || !identifier.startsWith("2fa-") || identifier.startsWith("2fa-attempts-")) return {};
  const proof = await loginProof.get();
  if (!proof || proof.userId !== value) throw changed();
  return { passwordLoginProof: JSON.stringify(proof) };
}

export async function finishPasswordLogin(db: D1Database, ctx: GenericEndpointContext & { context: { returned?: unknown } }) {
  const login = ctx.context.newSession;
  if (!login || ctx.context.returned instanceof APIError || (ctx.path !== "/sign-in/email" && !secondSteps.has(ctx.path))) return;
  const proof = await loginProof.get();
  if (!proof || proof.checkedAt === null) return;
  const saved = await db.prepare(`UPDATE account SET passwordCleanAt = max(coalesce(passwordCleanAt, 0), ?)
    WHERE id = ? AND userId = ? AND passwordVersion = ? AND passwordExposed = 0`)
    .bind(proof.checkedAt, proof.id, login.user.id, proof.passwordVersion).run();
  if (!saved.meta.changes) {
    await ctx.context.internalAdapter.deleteSession(login.session.token);
    throw changed();
  }
}
