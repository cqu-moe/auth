import { deletePendingOAuthCodes } from "./oauth-tokens";
import type { BetterAuthPlugin, GenericEndpointContext } from "better-auth";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { base64 } from "@better-auth/utils/base64";
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { z } from "zod";
import type { Env } from "../types";
import { createAccountFlow, flowState, ownedFlow } from "./account-flows";
import { clearRecoveryCodes, spendRecoveryCode } from "./recovery-codes";
import { bumpAccountRevision, includeAuthAccount, isAccountRevisionConflict, authResetRevision } from "./auth-reset-revision";
import { securityEvent } from "./security-events";
import type { RevokeGrants } from "./credential-change";

const denied = () =>
  new APIError("FORBIDDEN", {
    code: "PASSKEY_RECOVERY_UNAVAILABLE",
    message: "无法完成 Passkey 找回，请联系 support@cqu.moe",
  });
export function passkeyRecovery(env: Env): BetterAuthPlugin {
  const db = env.DATABASE;
  return {
    id: "passkey-recovery",
    endpoints: {
      requestPasskeyRecovery: createAuthEndpoint(
        "/passkey-recovery/requests",
        { method: "POST", body: z.object({ email: z.email() }) },
        async (ctx) => {
          const email = ctx.body.email.trim().toLowerCase();
          const user = await db
            .prepare(
              `SELECT u.id FROM user u WHERE u.email=? AND u.emailVerified=1
        AND EXISTS(SELECT 1 FROM passkey WHERE userId=u.id)
        AND NOT EXISTS(SELECT 1 FROM account WHERE userId=u.id AND providerId='credential' AND password IS NOT NULL)`,
            )
            .bind(email)
            .first<{ id: string }>();
          if (!user) throw denied();
          return ctx.json({
            data: await createAccountFlow(env, ctx, { purpose: "passkey_recovery", email, userId: user.id }),
          });
        },
      ),
      authorizePasskeyRecovery: createAuthEndpoint(
        "/passkey-recovery/authorize",
        { method: "POST", body: z.object({ flowId: z.string(), recoveryCode: z.string().min(1).max(128) }) },
        async (ctx) => {
          const flow = await ownedFlow(env, ctx, ctx.body.flowId, "passkey_recovery");
          if (flow.stage !== "email_verified" || !flow.userId) throw denied();
          const user = await ctx.context.internalAdapter.findUserById(flow.userId);
          if (!user?.emailVerified || user.email !== flow.email) throw denied();
          const expiresAt = Date.now() + 900_000;
          await spendRecoveryCode(env, ctx, user, ctx.body.recoveryCode, "用于找回 Passkey", [
            db
              .prepare(
                `UPDATE auth_model_revision SET revision=CASE WHEN EXISTS(SELECT 1 FROM account_flow f JOIN user u ON u.id=f.userId
          WHERE f.id=? AND f.email=u.email AND u.emailVerified=1 AND f.stage='email_verified' AND f.expiresAt>unixepoch('subsec')*1000)
          AND NOT EXISTS (SELECT 1 FROM account WHERE userId=? AND providerId='credential' AND password IS NOT NULL)
          THEN revision ELSE NULL END WHERE id=1`,
              )
              .bind(flow.id, user.id),
            db
              .prepare("UPDATE account_flow SET stage='bind_passkey',expiresAt=? WHERE id=?")
              .bind(expiresAt, flow.id),
          ]);
          return ctx.json({ data: flowState({ ...flow, expiresAt, stage: "bind_passkey" }) });
        },
      ),
    },
  };
}

/** Verified flow and its browser cookie authorize one WebAuthn enrollment. */
export async function recoverPasskeyCeremony(
  env: Env,
  request: Request,
  ctx: GenericEndpointContext,
  flowId: string,
  revoke: RevokeGrants,
) {
  const db = env.DATABASE;
  const flow = await ownedFlow(env, ctx, flowId, "passkey_recovery");
  if (flow.stage !== "bind_passkey" || !flow.userId) throw denied();
  const site = new URL(env.BETTER_AUTH_URL);
  const userId = flow.userId;
  await includeAuthAccount(userId);
  const identifier = "flow-passkey:" + flow.id;
  if (ctx.path === "/passkey/generate-register-options") {
    const options = await generateRegistrationOptions({
      rpName: "CQU 统一认证",
      rpID: site.hostname,
      userName: flow.email,
      userID: Uint8Array.from(new TextEncoder().encode(userId)),
      attestationType: "none",
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
    });
    await ctx.context.internalAdapter.deleteVerificationByIdentifier(identifier);
    await ctx.context.internalAdapter.createVerificationValue({
      identifier,
      value: options.challenge,
      expiresAt: new Date(Math.min(flow.expiresAt, Date.now() + 300_000)),
    });
    return ctx.json(options);
  }
  const row = await ctx.context.internalAdapter.consumeVerificationValue(identifier);
  if (!row || row.expiresAt.getTime() <= Date.now()) throw denied();
  const response = ctx.body?.response as RegistrationResponseJSON;
  const verified = await verifyRegistrationResponse({
    response,
    expectedChallenge: row.value,
    expectedOrigin: site.origin,
    expectedRPID: site.hostname,
    requireUserVerification: true,
  }).catch(() => null);
  if (!verified?.verified || !verified.registrationInfo?.userVerified) throw denied();
  const { credential, credentialDeviceType, credentialBackedUp, aaguid } = verified.registrationInfo;
  const expected = await authResetRevision(db, request);
  const event = securityEvent(env, {
    userId,
    email: flow.email,
    type: "passkey_recovered",
    detail: "旧 Passkey 和整组旧恢复码已作废。",
  });
  const writes = [
    bumpAccountRevision(db, userId, expected),
    db
      .prepare(
        `UPDATE auth_model_revision SET revision=CASE WHEN EXISTS(
      SELECT 1 FROM account_flow f JOIN user u ON u.id=f.userId WHERE f.id=? AND u.email=f.email AND u.emailVerified=1
      AND f.stage='bind_passkey' AND f.expiresAt>unixepoch('subsec')*1000 AND NOT EXISTS(SELECT 1 FROM account WHERE userId=u.id AND providerId='credential' AND password IS NOT NULL))
      THEN revision ELSE NULL END WHERE id=1`,
      )
      .bind(flow.id),
    db.prepare("DELETE FROM passkey WHERE userId=?").bind(userId),
    db
      .prepare(
        "INSERT INTO passkey(id,userId,name,credentialID,publicKey,counter,deviceType,backedUp,transports,createdAt,aaguid) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
      )
      .bind(
        crypto.randomUUID(),
        userId,
        String(ctx.body.name ?? "Passkey").slice(0, 100),
        credential.id,
        base64.encode(credential.publicKey),
        credential.counter,
        credentialDeviceType,
        Number(credentialBackedUp),
        response.response.transports?.join(",") ?? "",
        new Date().toISOString(),
        aaguid,
      ),
    ...clearRecoveryCodes(db, userId),
    db.prepare("INSERT INTO recovery_code_delivery(userId,reason) VALUES(?,'new_passkey')").bind(userId),
    db
      .prepare(
        "DELETE FROM oauthAccessToken WHERE userId=? OR refreshId IN (SELECT id FROM oauthRefreshToken WHERE userId=?)",
      )
      .bind(userId, userId),
    deletePendingOAuthCodes(db, userId),
    db.prepare("DELETE FROM oauthRefreshToken WHERE userId=?").bind(userId),
    db.prepare("DELETE FROM session WHERE userId=?").bind(userId),
    db.prepare("DELETE FROM verification WHERE authUserId=? OR value=?").bind(userId, userId),
    db.prepare("DELETE FROM account_flow WHERE userId=?").bind(userId),
    event.statement,
  ];
  await revoke(userId, ctx.context);
  try {
    await db.batch(writes);
  } catch (error) {
    if (isAccountRevisionConflict(error) || (error instanceof Error && error.message.includes("auth_model_revision.revision"))) throw denied();
    throw error;
  }
  await event.notify();
  return ctx.json({ status: true, next: "sign_in_with_new_passkey" });
}
