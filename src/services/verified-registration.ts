import type { BetterAuthPlugin, GenericEndpointContext } from "better-auth";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { base64 } from "@better-auth/utils/base64";
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { z } from "zod";
import type { Env } from "../types";
import { createAccountFlow, ownedFlow, type AccountFlow } from "./account-flows";
import { checkNewPassword } from "./password-policy";
import { parsePresetItems, isInvitationRequired, isManualOnlyEntitlementItem } from "./entitlements";
import { assertGenericEntitlementWriteAllowed } from "./quicklogin/quota-admin";
import { newRecoveryCodes } from "./recovery-codes";
import { recordNewBrowserLogin } from "./browser-notices";
import { securityEvent } from "./security-events";
import { normalizeInvitationCode } from "./registration-invitations";

/**
 * Registration for the central account model. A visitor creates an
 * application bound to the starting browser, proves the mailbox there, and
 * returns to that browser to set the first credential.
 *
 * The account, its credential, entitlements, the invitation use, the audit
 * event and the first ordinary session are written in one D1 batch. Its first
 * statement is a guard that decides whether the batch commits at all.
 */

const passkeyChallengePrefix = "registration-passkey:";
const passkeyChallengeSeconds = 300;

type RegistrationInvitation = { code: string; preset: string | null };
type VerifiedRegistration = { flow: AccountFlow; invitation: RegistrationInvitation | null };
type ResolvedPreset = {
  name: string | null;
  /** The stored content, re-checked by the commit guard. */
  items: string | null;
  validated: { subsystem: string; capability: string; value: string }[];
};
type PasskeyRecord = {
  credentialId: string;
  publicKey: Uint8Array;
  counter: number;
  deviceType: string;
  backedUp: boolean;
  transports: string[];
  aaguid: string;
  name: string;
};
type PendingPasskeyChallenge = { browserHash: string; challenge: string };

const invalid = (code: string, message: string) => new APIError("BAD_REQUEST", { code, message });
const flowExpired = () => invalid("FLOW_EXPIRED", "申请无效或已过期，请重新开始注册");
const registrationRequired = () => invalid("REGISTRATION_FLOW_REQUIRED", "请先验证注册邮箱");
const stateChanged = () =>
  new APIError("CONFLICT", { code: "AUTH_STATE_CHANGED", message: "注册状态已变化，请重新开始" });
const passkeyFailed = () => invalid("PASSKEY_VERIFICATION_FAILED", "Passkey 验证失败，请重试");

const invitationCodeSchema = z
  .string()
  .trim()
  .transform((value) => normalizeInvitationCode(value))
  .refine((code): code is string => code !== null, "邀请码格式不正确");
const registrationNameSchema = z.string().trim().min(1).max(80);
const registrationEmailSchema = z.string().trim().toLowerCase().pipe(z.email());

function invitationError(code: "INVALID_INVITATION" | "INVITATION_REQUIRED") {
  return new APIError("CONFLICT", {
    code,
    message: code === "INVITATION_REQUIRED" ? "注册需要邀请码" : "邀请码无效、已使用或已过期",
  });
}

function emailUnavailable() {
  return new APIError("CONFLICT", { code: "EMAIL_UNAVAILABLE", message: "此邮箱已注册，请返回登录" });
}

/** Reads the invitation as it is now, so a refusal can be explained. */
async function currentInvitation(db: D1Database, rawCode: unknown) {
  const code = normalizeInvitationCode(rawCode);
  if (!code) return { code: null, preset: null, valid: false } as const;
  const row = await db
    .prepare(
      "SELECT preset FROM registration_invitation " +
        "WHERE code = ? AND used_at IS NULL AND revoked_at IS NULL " +
        "AND claim_token IS NULL AND expires_at > ?",
    )
    .bind(code, new Date().toISOString())
    .first<{ preset: string | null }>();
  if (!row) return { code: null, preset: null, valid: false } as const;
  return { code, preset: row.preset, valid: true } as const;
}

async function rejectTakenEmail(db: D1Database, email: string) {
  if (await db.prepare("SELECT 1 FROM user WHERE email = ? LIMIT 1").bind(email).first()) {
    throw emailUnavailable();
  }
}

/**
 * Re-reads the application before every write. The browser cookie, the stage,
 * the expiry and the invitation policy are checked again, so a page left open
 * cannot act after its application was superseded or the policy changed.
 */
async function requireVerifiedRegistration(env: Env, ctx: GenericEndpointContext, flowId: unknown) {
  if (typeof flowId !== "string" || !flowId) throw registrationRequired();
  const flow = await ownedFlow(env, ctx, flowId, "registration");
  await rejectTakenEmail(env.DATABASE, flow.email);
  // The application carries the id the account will receive. It was chosen
  // when the application started and is the user handle inside every
  // Passkey challenge issued for it.
  if (flow.stage !== "email_verified") {
    throw new APIError("CONFLICT", { code: "EMAIL_NOT_VERIFIED", message: "请先验证邮箱" });
  }
  const invitation = flow.invitation ? await currentInvitation(env.DATABASE, flow.invitation) : null;
  if (flow.invitation && !invitation?.valid) throw invitationError("INVALID_INVITATION");
  if (!invitation && (await isInvitationRequired(env.DATABASE))) {
    throw invitationError("INVITATION_REQUIRED");
  }
  return {
    flow,
    invitation: invitation?.valid ? { code: invitation.code, preset: invitation.preset } : null,
  };
}

/**
 * Reads and validates the preset the account will receive. Every rule that
 * governs a manual grant also applies here. The stored content travels into the
 * commit guard, so an edit made between this read and the submit cannot leave
 * the account with a mix of old and new items.
 */
async function resolvePreset(db: D1Database, invitation: RegistrationInvitation | null) {
  const name =
    invitation?.preset ??
    (
      await db
        .prepare("SELECT value FROM entitlement_config WHERE key = 'default_preset'")
        .first<{ value: string | null }>()
    )?.value ??
    null;
  if (!name) return { name: null, items: null, validated: [] };
  const row = await db
    .prepare("SELECT items FROM entitlement_preset WHERE name = ?")
    .bind(name)
    .first<{ items: string }>();
  const items = row ? parsePresetItems(row.items) : null;
  const validated = !items || items.some(isManualOnlyEntitlementItem) ? [] : items;
  assertGenericEntitlementWriteAllowed(validated);
  return { name, items: row?.items ?? null, validated };
}

/**
 * The guard never changes the revision, so an unrelated login is never
 * rejected. Every time comparison uses the database clock inside the batch.
 * When a condition fails the CASE yields NULL, the NOT NULL constraint aborts
 * the batch, and D1 rolls back every statement in it.
 */
function registrationGuard(
  db: D1Database,
  input: {
    flowId: string;
    email: string;
    userId: string;
    invitationCode: string | null;
    preset: ResolvedPreset;
  },
) {
  // With a code: it is unused, unrevoked, unclaimed and unexpired. Without
  // one: registration is open at commit time, even if it was closed since the
  // application started.
  const invitationCondition =
    "(? IS NOT NULL AND EXISTS (SELECT 1 FROM registration_invitation WHERE code = ? " +
    "AND used_at IS NULL AND revoked_at IS NULL AND claim_token IS NULL " +
    "AND julianday(expires_at) > julianday('now')) " +
    "OR ? IS NULL AND EXISTS (SELECT 1 FROM entitlement_config " +
    "WHERE key = 'invitation_required' AND value = '0'))";
  return db
    .prepare(
      "UPDATE auth_model_revision SET revision = CASE WHEN EXISTS (" +
        "SELECT 1 FROM account_flow WHERE id = ? AND purpose = 'registration' " +
        "AND stage = 'email_verified' AND email = ? AND userId IS NULL " +
        "AND expiresAt > unixepoch('subsec') * 1000" +
        ") AND NOT EXISTS (SELECT 1 FROM user WHERE email = ? OR id = ?) " +
        "AND " +
        invitationCondition +
        " " +
        "AND coalesce((SELECT preset FROM registration_invitation WHERE code=?), " +
        "(SELECT value FROM entitlement_config WHERE key='default_preset')) IS ? " +
        "AND (SELECT items FROM entitlement_preset WHERE name=?) IS ? " +
        "THEN revision ELSE NULL END WHERE id = 1",
    )
    .bind(
      input.flowId,
      input.email,
      input.email,
      input.userId,
      input.invitationCode,
      input.invitationCode,
      input.invitationCode,
      input.invitationCode,
      input.preset.name,
      input.preset.name,
      input.preset.items,
    );
}

/** The browser-facing user record, without internal fields. */
function registrationUser(user: {
  id: string;
  email: string;
  name: string;
  emailVerified: boolean;
  createdAt: Date;
  updatedAt: Date;
}) {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    emailVerified: user.emailVerified,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
}

function backupCodes(result: { backupCodes?: string[] }) {
  return result.backupCodes?.length ? { backupCodes: result.backupCodes } : {};
}

/** Creates the account and its first session in one guarded batch. */
async function commitRegistration(
  env: Env,
  ctx: GenericEndpointContext,
  input: {
    registration: VerifiedRegistration;
    name: string;
    password?: string;
    passkey?: PasskeyRecord;
  },
) {
  const db = env.DATABASE;
  const { flow } = input.registration;
  const invitationCode = input.registration.invitation?.code ?? null;
  const userId = flow.id;
  const preset = await resolvePreset(db, input.registration.invitation);
  const now = new Date();
  const nowIso = now.toISOString();
  const passwordHash = input.password === undefined ? null : await ctx.context.password.hash(input.password);
  const recovery = input.passkey ? await newRecoveryCodes(db, userId) : null;
  const sessionId = crypto.randomUUID();
  const sessionToken = crypto.randomUUID() + crypto.randomUUID();
  const sessionExpiresAt = new Date(now.getTime() + ctx.context.sessionConfig.expiresIn * 1000);
  const headers = ctx.request?.headers;
  const event = securityEvent(env, {
    userId,
    email: flow.email,
    type: input.passkey ? "passkey_added" : "password_added",
    detail: input.passkey ? "注册时绑定了首把 Passkey，并生成首组恢复码。" : "注册时设置了登录密码。",
  });

  const statements: D1PreparedStatement[] = [
    registrationGuard(db, {
      flowId: flow.id,
      email: flow.email,
      userId,
      invitationCode,
      preset,
    }),
    db
      .prepare(
        "INSERT INTO user(id, name, email, emailVerified, createdAt, updatedAt, role) " +
          "SELECT ?, ?, ?, 1, ?, ?, 'user' WHERE NOT EXISTS (SELECT 1 FROM user WHERE email = ? OR id = ?)",
      )
      .bind(userId, input.name, flow.email, nowIso, nowIso, flow.email, userId),
    ...(passwordHash
      ? [
          db
            .prepare(
              "INSERT INTO account(id, accountId, providerId, userId, password, createdAt, updatedAt) " +
                "SELECT ?, ?, 'credential', ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM user WHERE id = ?)",
            )
            .bind(crypto.randomUUID(), userId, userId, passwordHash, nowIso, nowIso, userId),
        ]
      : []),
    ...(input.passkey
      ? [
          db
            .prepare(
              "INSERT INTO passkey(id, name, userId, credentialID, publicKey, counter, deviceType, backedUp, transports, createdAt, aaguid) " +
                "SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM user WHERE id = ?)",
            )
            .bind(
              crypto.randomUUID(),
              input.passkey.name,
              userId,
              input.passkey.credentialId,
              base64.encode(input.passkey.publicKey),
              input.passkey.counter,
              input.passkey.deviceType,
              Number(input.passkey.backedUp),
              input.passkey.transports.join(","),
              nowIso,
              input.passkey.aaguid,
              userId,
            ),
        ]
      : []),
    ...(recovery?.statements ?? []),
    ...preset.validated.map((item) =>
      db
        .prepare(
          "INSERT INTO user_entitlement(user_id, subsystem, capability, value) " +
            "SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM user WHERE id = ?)",
        )
        .bind(userId, item.subsystem, item.capability, item.value, userId),
    ),
    ...(invitationCode
      ? [
          db
            .prepare(
              "UPDATE registration_invitation SET used_at = ?, used_by_user_id = ? " +
                "WHERE code = ? AND used_at IS NULL AND revoked_at IS NULL AND claim_token IS NULL " +
                "AND julianday(expires_at) > julianday('now')",
            )
            .bind(nowIso, userId, invitationCode),
        ]
      : []),
    // Every application for this address ends here, whether verified or not.
    db
      .prepare(
        "UPDATE account_flow SET stage = 'completed', expiresAt = ? " +
          "WHERE email = ? AND purpose = 'registration'",
      )
      .bind(Date.now(), flow.email),
    // The audit event commits together with the account it describes.
    event.statement,
    db
      .prepare(
        "INSERT INTO session(id, userId, token, createdAt, updatedAt, expiresAt, ipAddress, userAgent) " +
          "SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM user WHERE id = ?)",
      )
      .bind(
        sessionId,
        userId,
        sessionToken,
        nowIso,
        nowIso,
        sessionExpiresAt.toISOString(),
        headers?.get("cf-connecting-ip") ?? "",
        headers?.get("user-agent") ?? "",
        userId,
      ),
  ];

  try {
    await db.batch(statements);
  } catch (error) {
    if (error instanceof Error && error.message.includes("auth_model_revision.revision")) {
      throw stateChanged();
    }
    throw error;
  }
  const user = await ctx.context.internalAdapter.findUserById(userId);
  const session = user ? await ctx.context.internalAdapter.findSession(sessionToken) : null;
  if (!user || !session) throw stateChanged();
  ctx.setHeader("Cache-Control", "no-store");
  await setSessionCookie(ctx, { user, session: session.session });
  await recordNewBrowserLogin(env, ctx, {
    userId, sessionId, email: flow.email, ip: headers?.get("cf-connecting-ip"),
    userAgent: headers?.get("user-agent"),
  });
  await event.notify();
  return { user: registrationUser(user), backupCodes: recovery?.codes };
}

/** Stores one server-side challenge bound to the application and its browser. */
async function createPasskeyChallenge(env: Env, ctx: GenericEndpointContext, flow: AccountFlow) {
  const site = new URL(env.BETTER_AUTH_URL);
  const userHandle = new TextEncoder().encode(flow.id);
  const userHandleBuffer = new Uint8Array(new ArrayBuffer(userHandle.byteLength));
  userHandleBuffer.set(userHandle);
  const options = await generateRegistrationOptions({
    rpName: "CQU 统一认证",
    rpID: site.hostname,
    userID: userHandleBuffer,
    userName: flow.email,
    userDisplayName: flow.email,
    attestationType: "none",
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
  });
  // Replacing the record invalidates the challenge issued before it.
  await ctx.context.internalAdapter.deleteVerificationByIdentifier(passkeyChallengePrefix + flow.id);
  await ctx.context.internalAdapter.createVerificationValue({
    identifier: passkeyChallengePrefix + flow.id,
    value: JSON.stringify({
      browserHash: flow.browserHash,
      challenge: options.challenge,
    } satisfies PendingPasskeyChallenge),
    expiresAt: new Date(Math.min(flow.expiresAt, Date.now() + passkeyChallengeSeconds * 1000)),
  });
  ctx.setHeader("Cache-Control", "no-store");
  return options;
}

/**
 * Consumes the challenge exactly once. The identifier is derived from the
 * application, so a response made for another application or browser cannot
 * be exchanged here, and a replay finds no row.
 */
async function consumePasskeyChallenge(env: Env, ctx: GenericEndpointContext, flowId: string) {
  const registration = await requireVerifiedRegistration(env, ctx, flowId);
  const consumed = await ctx.context.internalAdapter.consumeVerificationValue(
    passkeyChallengePrefix + flowId,
  );
  if (!consumed) throw invalid("PASSKEY_CHALLENGE_REQUIRED", "Passkey 申请已过期，请重新开始");
  const pending = JSON.parse(consumed.value) as PendingPasskeyChallenge;
  if (pending.browserHash !== registration.flow.browserHash) throw flowExpired();
  return { pending, registration };
}

export function verifiedRegistration(env: Env): BetterAuthPlugin {
  const db = env.DATABASE;
  return {
    id: "verified-registration",
    endpoints: {
      createRegistrationRequest: createAuthEndpoint(
        "/registration/requests",
        {
          method: "POST",
          body: z.object({
            email: registrationEmailSchema,
            invitationCode: invitationCodeSchema.optional(),
          }),
        },
        async (ctx) => {
          const required = await isInvitationRequired(db);
          const invitation = ctx.body.invitationCode
            ? await currentInvitation(db, ctx.body.invitationCode)
            : null;
          // A required invitation is checked before any mail is sent.
          if (required && !invitation?.valid) {
            throw invitationError(ctx.body.invitationCode ? "INVALID_INVITATION" : "INVITATION_REQUIRED");
          }
          if (ctx.body.invitationCode && !invitation?.valid) throw invitationError("INVALID_INVITATION");
          const state = await createAccountFlow(env, ctx, {
            purpose: "registration",
            email: ctx.body.email,
            invitation: invitation?.code ?? null,
          });
          ctx.setHeader("Cache-Control", "no-store");
          return ctx.json({ data: state });
        },
      ),
      signUpEmail: createAuthEndpoint(
        "/sign-up/email",
        {
          method: "POST",
          metadata: { noStore: true },
          body: z.object({
            email: registrationEmailSchema,
            password: z.string().min(1).max(128),
            name: registrationNameSchema,
            flowId: z.string().min(1),
            invitationCode: invitationCodeSchema.optional(),
          }),
        },
        async (ctx) => {
          const registration = await requireVerifiedRegistration(env, ctx, ctx.body.flowId);
          if (registration.flow.email !== ctx.body.email) {
            throw new APIError("CONFLICT", { code: "EMAIL_MISMATCH", message: "邮箱与注册申请不一致" });
          }
          if (ctx.body.invitationCode && registration.invitation?.code !== ctx.body.invitationCode) {
            throw invitationError("INVALID_INVITATION");
          }
          await checkNewPassword(ctx, ctx.body.password);
          const result = await commitRegistration(env, ctx, {
            registration,
            name: ctx.body.name,
            password: ctx.body.password,
          });
          return ctx.json({ token: null, user: result.user });
        },
      ),
    },
  };
}

/**
 * Enrolls the first Passkey for a verified registration application. It runs
 * from the shared enrollment hook, so the native session-bound enrollment
 * route keeps its own handler.
 */
export async function registerPasskeyCeremony(env: Env, ctx: GenericEndpointContext, flowId: string) {
  if (ctx.path === "/passkey/generate-register-options") {
    const registration = await requireVerifiedRegistration(env, ctx, flowId);
    return ctx.json(await createPasskeyChallenge(env, ctx, registration.flow));
  }
  const response = ctx.body?.response as RegistrationResponseJSON | undefined;
  if (!response || typeof response !== "object" || !("response" in response)) throw passkeyFailed();
  const { pending, registration } = await consumePasskeyChallenge(env, ctx, flowId);
  let verification: Awaited<ReturnType<typeof verifyRegistrationResponse>>;
  try {
    verification = await verifyRegistrationResponse({
      response,
      expectedOrigin: new URL(env.BETTER_AUTH_URL).origin,
      expectedRPID: new URL(env.BETTER_AUTH_URL).hostname,
      expectedChallenge: pending.challenge,
      requireUserVerification: true,
    });
  } catch {
    throw passkeyFailed();
  }
  if (!verification.verified || !verification.registrationInfo?.userVerified) throw passkeyFailed();
  const { credential, credentialDeviceType, credentialBackedUp, aaguid } = verification.registrationInfo;
  const requestedName = typeof ctx.body?.name === "string" ? ctx.body.name.trim() : "";
  const result = await commitRegistration(env, ctx, {
    registration,
    name: "Passkey 用户",
    passkey: {
      credentialId: credential.id,
      publicKey: credential.publicKey,
      counter: credential.counter,
      deviceType: credentialDeviceType,
      backedUp: credentialBackedUp,
      transports: response.response.transports ?? [],
      aaguid,
      name: requestedName ? requestedName.slice(0, 100) : "Passkey",
    },
  });
  return ctx.json({ verified: true, user: result.user, ...backupCodes(result) });
}
