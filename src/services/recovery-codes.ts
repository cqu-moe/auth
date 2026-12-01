import { commitCredentialChange, type RevokeGrants } from "./credential-change";
import type { BetterAuthPlugin, GenericEndpointContext, User } from "better-auth";
import { APIError, createAuthEndpoint, getSessionFromCtx, sessionMiddleware } from "better-auth/api";
import { expireCookie, setSessionCookie } from "better-auth/cookies";
import { symmetricDecrypt } from "better-auth/crypto";
import { z } from "zod";
import type { Env } from "../types";
import { legacyResetChallenge } from "./legacy-login";
import { recordAuthenticationProof } from "./auth-strength";
import { securityEvent } from "./security-events";
import { validateProof, type PasswordSafetyProof } from "./password-login";

const hex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const randomHex = (length: number) => hex(crypto.getRandomValues(new Uint8Array(length)));
async function codeHash(salt: string, code: string) {
  return hex(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(salt + ":" + code))),
  );
}
export function clearRecoveryCodes(db: D1Database, userId: string) {
  return [
    db.prepare("DELETE FROM account_recovery_code WHERE userId=?").bind(userId),
    db.prepare("DELETE FROM recovery_code_delivery WHERE userId=?").bind(userId),
  ];
}
export async function newRecoveryCodes(db: D1Database, userId: string, legacy?: string[]) {
  const codes =
    legacy ?? Array.from({ length: 10 }, () => randomHex(10).toUpperCase().match(/.{5}/g)!.join("-"));
  const entries = await Promise.all(
    codes.map(async (code) => {
      const salt = randomHex(16);
      return db
        .prepare("INSERT INTO account_recovery_code (id,userId,salt,digest) VALUES (?,?,?,?)")
        .bind(crypto.randomUUID(), userId, salt, await codeHash(salt, code));
    }),
  );
  return { codes, statements: [...clearRecoveryCodes(db, userId), ...entries] };
}

type LegacyFactor = { id: string; userId: string; backupCodes: string; verified: number };
type RecoveryCrypto = { context: Pick<GenericEndpointContext["context"], "secretConfig"> };

export async function migrateRecoveryCodes(
  env: Env,
  ctx: RecoveryCrypto,
  userId: string,
) {
  const db = env.DATABASE;
  const factor = await db
    .prepare(
      "SELECT id,userId,backupCodes,verified FROM twoFactor WHERE userId=? AND backupCodes<>'' AND backupCodes<>'[]'",
    )
    .bind(userId)
    .first<LegacyFactor>();
  if (factor) await migrateLegacyFactor(db, ctx, factor);
}

export async function migratePendingRecoveryCodes(env: Env, scheduledTime: number, getCrypto: () => Promise<RecoveryCrypto>) {
  const db = env.DATABASE;
  const { results } = await db.prepare(`SELECT id,userId,backupCodes,verified FROM twoFactor
    WHERE backupCodes<>'' AND backupCodes<>'[]' ORDER BY backupCodesLastAttempt,id LIMIT 20`).all<LegacyFactor>();
  if (!results.length) return;
  const ctx = await getCrypto();
  for (const factor of results) {
    try {
      await migrateLegacyFactor(db, ctx, factor);
    } catch {
      await db.prepare("UPDATE twoFactor SET backupCodesLastAttempt=max(backupCodesLastAttempt,?) WHERE id=? AND backupCodes=?")
        .bind(scheduledTime, factor.id, factor.backupCodes).run();
      console.warn("Recovery code migration deferred", { factorId: factor.id });
    }
  }
}

async function migrateLegacyFactor(db: D1Database, ctx: RecoveryCrypto, factor: LegacyFactor) {
  const userId = factor.userId;
  const existing: unknown = factor.verified
    ? JSON.parse(await symmetricDecrypt({ key: ctx.context.secretConfig, data: factor.backupCodes }))
    : [];
  if (!Array.isArray(existing) || !existing.every((code) => typeof code === "string"))
    throw new Error("Invalid legacy recovery code group");
  const group = await newRecoveryCodes(db, userId, existing);
  try {
    await db.batch([
      db
        .prepare(
          "UPDATE auth_model_revision SET revision=CASE WHEN EXISTS(SELECT 1 FROM twoFactor WHERE id=? AND backupCodes=?) THEN revision ELSE NULL END WHERE id=1",
        )
        .bind(factor.id, factor.backupCodes),
      ...(factor.verified ? group.statements : []),
      db.prepare("UPDATE twoFactor SET backupCodes='' WHERE id=?").bind(factor.id),
      ...(factor.verified
        ? [db.prepare("INSERT INTO recovery_code_delivery(userId,reason) VALUES (?,'legacy')").bind(userId)]
        : []),
    ]);
  } catch (error) {
    if (!(error instanceof Error && error.message.includes("auth_model_revision.revision"))) throw error;
  }
}

/** A match only authorizes the mutation bundle if that exact unused row still exists at commit. */
export async function spendRecoveryCode(
  env: Env,
  ctx: GenericEndpointContext,
  user: User,
  code: string,
  detail: string,
  extra: D1PreparedStatement[] = [],
) {
  await migrateRecoveryCodes(env, ctx, user.id);
  const db = env.DATABASE;
  const { results } = await db
    .prepare("SELECT id,salt,digest FROM account_recovery_code WHERE userId=?")
    .bind(user.id)
    .all<{ id: string; salt: string; digest: string }>();
  const matches = await Promise.all(
    results.map(async (row) => ((await codeHash(row.salt, code.trim())) === row.digest ? row.id : null)),
  );
  const id = matches.find(Boolean);
  const invalid = () =>
    new APIError("UNAUTHORIZED", { code: "INVALID_BACKUP_CODE", message: "恢复码无效或已使用" });
  if (!id) throw invalid();
  const event = securityEvent(env, {
    userId: user.id,
    email: user.email,
    type: "recovery_code_used",
    detail,
  });
  try {
    await db.batch([
      db
        .prepare(
          "UPDATE auth_model_revision SET revision=CASE WHEN EXISTS(SELECT 1 FROM account_recovery_code WHERE id=? AND userId=?) THEN revision ELSE NULL END WHERE id=1",
        )
        .bind(id, user.id),
      db.prepare("DELETE FROM account_recovery_code WHERE id=?").bind(id),
      ...extra,
      event.statement,
    ]);
  } catch (error) {
    if (error instanceof Error && error.message.includes("auth_model_revision.revision")) throw invalid();
    throw error;
  }
  await event.notify();
}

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

export async function deliverPendingRecoveryCodes(env: Env, ctx: GenericEndpointContext, userId: string, passkey: boolean) {
  await migrateRecoveryCodes(env, ctx, userId);
  const pending = await env.DATABASE.prepare("SELECT reason FROM recovery_code_delivery WHERE userId=?")
    .bind(userId)
    .first<{ reason: string }>();
  if (!pending || (pending.reason === "new_passkey" && !passkey)) return;
  const { codes, statements } = await newRecoveryCodes(env.DATABASE, userId);
  try {
    await env.DATABASE.batch([
      env.DATABASE.prepare(
        "UPDATE auth_model_revision SET revision=CASE WHEN EXISTS(SELECT 1 FROM recovery_code_delivery WHERE userId=? AND reason=?) THEN revision ELSE NULL END WHERE id=1",
      ).bind(userId, pending.reason),
      ...statements,
    ]);
  } catch (error) {
    if (error instanceof Error && error.message.includes("auth_model_revision.revision")) return;
    throw error;
  }
  return codes;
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
