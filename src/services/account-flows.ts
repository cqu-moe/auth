import { returnTargetHeader, sanitizePostLoginRedirect } from "../../shared/post-login-redirect";
import type { BetterAuthPlugin, GenericEndpointContext } from "better-auth";
import { APIError, createAuthEndpoint, getSessionFromCtx } from "better-auth/api";
import { parseCookies } from "better-auth/cookies";
import { secondFactorMethods } from "./login-second-factor";
import { generateRandomString } from "better-auth/crypto";
import { Resend } from "resend";
import { z } from "zod";
import type { Env } from "../types";
import { getSudo } from "./auth-strength";

export type FlowPurpose = "registration" | "change_email" | "passkey_recovery" | "legacy_login";
export type AccountFlow = {
  id: string;
  purpose: FlowPurpose;
  stage: string;
  browserHash: string;
  email: string;
  targetEmail: string | null;
  userId: string | null;
  sessionId: string | null;
  invitation: string | null;
  loginProof: string | null;
  returnTo: string | null;
  expiresAt: number;
};
const missing = () =>
  new APIError("BAD_REQUEST", { code: "FLOW_EXPIRED", message: "申请无效或已过期，请重新开始" });
const hex = (bytes: ArrayBuffer) =>
  Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
async function hash(value: string) {
  return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}
async function ownerToken(ctx: GenericEndpointContext, flow: AccountFlow) {
  const cookie = ctx.context.createAuthCookie("flow-" + flow.id);
  const token = await ctx.getSignedCookie(cookie.name, ctx.context.secret);
  return token && (await hash(token)) === flow.browserHash ? token : null;
}

export async function ownedFlow(env: Env, ctx: GenericEndpointContext, id: string, purpose?: FlowPurpose) {
  const flow = await env.DATABASE.prepare("SELECT * FROM account_flow WHERE id=? AND expiresAt>?")
    .bind(id, Date.now())
    .first<AccountFlow>();
  if (!flow || (purpose && purpose !== flow.purpose) || !(await ownerToken(ctx, flow))) throw missing();
  if (flow.sessionId) {
    const session = await getSessionFromCtx(ctx);
    if (!session || session.session.id !== flow.sessionId || session.user.id !== flow.userId) throw missing();
    if (!(await getSudo(ctx.context, session)))
      throw new APIError("FORBIDDEN", { code: "SUDO_REQUIRED", message: "请重新验证身份" });
  }
  return flow;
}

type MailStatus = { resendAt: number | null; emailSent?: boolean };

export function flowState(flow: AccountFlow, mail?: MailStatus) {
  return {
    flowId: flow.id,
    purpose: flow.purpose,
    stage: flow.stage,
    expiresAt: new Date(flow.expiresAt).toISOString(),
    ...(flow.purpose === "registration" ? { email: flow.email } : {}),
    ...(flow.purpose === "change_email" ? { targetEmail: flow.targetEmail } : {}),
    ...(mail?.resendAt ? { resendAt: new Date(mail.resendAt).toISOString() } : {}),
    ...(mail?.emailSent !== undefined && flow.purpose === "registration" ? { emailSent: mail.emailSent } : {}),
  };
}

export async function createAccountFlow(
  env: Env,
  ctx: GenericEndpointContext,
  input: Pick<AccountFlow, "purpose" | "email"> &
    Partial<Pick<AccountFlow, "targetEmail" | "userId" | "sessionId" | "invitation" | "loginProof">>,
) {
  const db = env.DATABASE;
  const id = crypto.randomUUID();
  const token = generateRandomString(40);
  let returnTo: string | null = null;
  const header = ctx.headers?.get(returnTargetHeader);
  if (header && input.purpose !== "change_email" && header.length <= 8192) {
    try { returnTo = sanitizePostLoginRedirect(decodeURIComponent(header)); } catch { /* Ignore invalid navigation hints. */ }
  }
  const flow: AccountFlow = {
    id,
    userId: null,
    sessionId: null,
    targetEmail: null,
    invitation: null,
    loginProof: null,
    returnTo,
    ...input,
    stage: input.purpose === "change_email" ? "awaiting_old_email" : "awaiting_email",
    browserHash: await hash(token),
    expiresAt: Date.now() + (input.purpose === "change_email" ? 3600_000 : 1800_000),
  };
  const insert = db
    .prepare(
      "INSERT INTO account_flow(id,purpose,stage,browserHash,email,targetEmail,userId,sessionId,invitation,loginProof,returnTo,expiresAt) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
    )
    .bind(
      id,
      flow.purpose,
      flow.stage,
      flow.browserHash,
      flow.email,
      flow.targetEmail,
      flow.userId,
      flow.sessionId,
      flow.invitation,
      flow.loginProof,
      flow.returnTo,
      flow.expiresAt,
    );
  await db.batch([
    ...((input.purpose === "change_email" || input.purpose === "legacy_login") && input.userId
      ? [db.prepare("DELETE FROM account_flow WHERE userId=? AND purpose=?").bind(input.userId, input.purpose)]
      : []),
    insert,
  ]);
  const cookie = ctx.context.createAuthCookie("flow-" + id, { maxAge: 25 * 3600 });
  await ctx.setSignedCookie(cookie.name, token, ctx.context.secret, cookie.attributes);
  return flowState(flow, await sendFlowEmail(env, ctx, flow));
}

function proofRecipient(flow: AccountFlow) {
  return flow.stage === "awaiting_new_email" ? flow.targetEmail! : flow.email;
}

async function mailStatus(db: D1Database, flow: AccountFlow): Promise<MailStatus> {
  const row = await db.prepare(`SELECT
    (SELECT resendAt FROM account_email_cooldown WHERE recipient=? AND purpose=?) AS resendAt,
    EXISTS(SELECT 1 FROM account_email_proof WHERE flowId=? AND stage=? AND expiresAt>?) AS emailSent`)
    .bind(proofRecipient(flow), flow.purpose, flow.id, flow.stage, Date.now())
    .first<{ resendAt: number | null; emailSent: number }>();
  return { resendAt: row?.resendAt ?? null, emailSent: Boolean(row?.emailSent) };
}

async function sendFlowEmail(env: Env, ctx: GenericEndpointContext, flow: AccountFlow) {
  if (!["awaiting_email", "awaiting_old_email", "awaiting_new_email"].includes(flow.stage)) throw missing();
  const db = env.DATABASE;
  const now = Date.now();
  const recipient = proofRecipient(flow);
  const token = generateRandomString(40);
  const tokenHash = await hash(token);
  const code = flow.purpose === "registration" ? generateRandomString(8, "A-Z", "0-9") : null;
  const expires = flow.purpose === "change_email" ? flow.expiresAt : now + 1800_000;
  // Replacing an application invalidates its proofs, while the mailbox cooldown survives.
  const codeHash = code ? await hash(ctx.context.secret + ":" + flow.id + ":" + code) : null;
  const [reservation] = await db.batch([
    db
      .prepare(
        `INSERT INTO account_email_cooldown(recipient,purpose,reservation,resendAt)
      SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM account_flow WHERE id=? AND stage=? AND expiresAt>?)
      ON CONFLICT(recipient,purpose) DO UPDATE SET reservation=excluded.reservation,resendAt=excluded.resendAt
      WHERE account_email_cooldown.resendAt<=?`,
      )
      .bind(recipient, flow.purpose, tokenHash, now + 60_000, flow.id, flow.stage, now, now),
    db
      .prepare(
        `INSERT INTO account_email_proof(tokenHash,flowId,stage,purpose,recipient,codeHash,issuedAt,expiresAt)
      SELECT ?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM account_email_cooldown WHERE recipient=? AND purpose=? AND reservation=?)`,
      )
      .bind(
        tokenHash,
        flow.id,
        flow.stage,
        flow.purpose,
        recipient,
        codeHash,
        now,
        expires,
        recipient,
        flow.purpose,
        tokenHash,
      ),
    db
      .prepare(
        `UPDATE account_flow SET expiresAt=? WHERE id=? AND stage=? AND
      EXISTS(SELECT 1 FROM account_email_proof WHERE tokenHash=?)`,
      )
      .bind(expires, flow.id, flow.stage, tokenHash),
  ]);
  if (!reservation.meta.changes) {
    const status = await mailStatus(db, flow);
    if (status.resendAt && status.resendAt > now) return status;
    throw missing();
  }
  flow.expiresAt = expires;
  const url = new URL("/verify-email", env.BETTER_AUTH_URL);
  url.hash = new URLSearchParams({ token }).toString();
  const purpose = {
    registration: "确认注册邮箱",
    change_email: "确认更换登录邮箱",
    legacy_login: "验证登录邮箱",
    passkey_recovery: "确认找回 Passkey",
  }[flow.purpose];
  const detail = flow.stage === "awaiting_old_email" ? "拟换入的新邮箱为 " + flow.targetEmail + "。" : "";
  const text = [
    purpose,
    detail,
    url.href,
    code && "如在其他设备上打开邮件，请在原注册页面输入验证码 " + code + "。",
  ]
    .filter(Boolean)
    .join("\n\n");
  try {
    const { error } = await new Resend(env.AUTH_RESEND_API_KEY).emails.send({
      from: env.AUTH_EMAIL_FROM?.trim() || "CQU Auth <noreply@auth.cqu.moe>",
      to: recipient,
      subject: purpose,
      text,
    });
    if (error) throw new Error();
  } catch {
    await db.batch([
      db.prepare("DELETE FROM account_email_proof WHERE tokenHash=?").bind(tokenHash),
      db
        .prepare("DELETE FROM account_email_cooldown WHERE recipient=? AND purpose=? AND reservation=?")
        .bind(recipient, flow.purpose, tokenHash),
    ]);
    throw new APIError("SERVICE_UNAVAILABLE", {
      code: "EMAIL_DELIVERY_FAILED",
      message: "邮件发送失败，请重试",
    });
  }
  return { resendAt: now + 60_000, emailSent: true };
}

type Proof = { tokenHash: string; proofStage: string; codeHash: string | null; attempts: number };
async function findProof(env: Env, token: string) {
  const now = Date.now();
  const row = await env.DATABASE.prepare(
    `SELECT f.*,p.stage AS proofStage,p.tokenHash,p.attempts,p.codeHash
    FROM account_flow f JOIN account_email_proof p ON p.flowId=f.id
    WHERE p.tokenHash=? AND p.stage=f.stage AND p.expiresAt>? AND f.expiresAt>?`,
  )
    .bind(await hash(token), now, now)
    .first<AccountFlow & Proof>();
  if (!row) throw missing();
  return row;
}

export function accountFlows(env: Env): BetterAuthPlugin {
  const db = env.DATABASE;
  return {
    id: "account-flows",
    endpoints: {
      resumeAuthEntry: createAuthEndpoint("/entry/resume", {
        method: "GET", query: z.object({ from: z.enum(["register", "two-factor"]) }),
      }, async ctx => {
        ctx.setHeader("Cache-Control", "no-store");
        if (ctx.query.from === "two-factor") {
          const token = await ctx.getSignedCookie(ctx.context.createAuthCookie("two_factor").name, ctx.context.secret);
          const row = token && await ctx.context.internalAdapter.findVerificationValue(token);
          if (row && row.expiresAt.getTime() > Date.now()) {
            const methods = await secondFactorMethods(ctx, row.value);
            if (methods.length) return ctx.json({ data: { next: "two-factor", methods } });
          }
        } else {
          const prefix = ctx.context.createAuthCookie("flow-").name;
          const names = parseCookies(ctx.headers?.get("cookie") ?? "").keys();
          const ids = Array.from(names).filter(name => name.startsWith(prefix)).map(name => name.slice(prefix.length));
          if (ids.length) {
            const flows = await db.prepare(`SELECT * FROM account_flow WHERE purpose='registration'
              AND expiresAt>? AND id IN (SELECT value FROM json_each(?)) ORDER BY rowid DESC`)
              .bind(Date.now(), JSON.stringify(ids)).all<AccountFlow>();
            for (const flow of flows.results) {
              if (await ownerToken(ctx, flow)) return ctx.json({ data: { next: "registration", flowId: flow.id } });
            }
          }
        }
        return ctx.json({ data: { next: "login" } });
      }),
      accountFlowStatus: createAuthEndpoint("/flows/:flowId", { method: "GET" }, async (ctx) => {
        const flow = await ownedFlow(env, ctx, ctx.params.flowId);
        const mail = flow.stage.startsWith("awaiting_") ? await mailStatus(db, flow) : undefined;
        ctx.setHeader("Cache-Control", "no-store");
        return ctx.json({ data: flowState(flow, mail) });
      }),
      resendAccountFlow: createAuthEndpoint("/flows/:flowId/resend", { method: "POST" }, async (ctx) => {
        const flow = await ownedFlow(env, ctx, ctx.params.flowId);
        return ctx.json({ data: flowState(flow, await sendFlowEmail(env, ctx, flow)) });
      }),
      previewEmailProof: createAuthEndpoint(
        "/email-proofs/preview",
        { method: "POST", body: z.object({ token: z.string().max(128) }) },
        async (ctx) => {
          const flow = await findProof(env, ctx.body.token);
          ctx.setHeader("Cache-Control", "no-store");
          return ctx.json({
            data: {
              purpose: flow.purpose,
              stage: flow.stage,
              canConfirm: flow.purpose !== "registration" || Boolean(await ownerToken(ctx, flow)),
              ...(flow.stage === "awaiting_old_email" ? { targetEmail: flow.targetEmail } : {}),
            },
          });
        },
      ),
      confirmEmailProof: createAuthEndpoint(
        "/email-proofs/confirm",
        {
          method: "POST",
          body: z.union([
            z.object({ token: z.string().max(128) }).strict(),
            z.object({ flowId: z.string(), code: z.string().max(32) }).strict(),
          ]),
        },
        async (ctx) => {
          const now = Date.now();
          let flow: AccountFlow;
          let proofHash: string;
          let owner: string | null;
          if ("token" in ctx.body) {
            const proof = await findProof(env, ctx.body.token);
            owner = await ownerToken(ctx, proof);
            if (proof.purpose === "registration" && !owner)
              throw new APIError("FORBIDDEN", {
                code: "ORIGINAL_BROWSER_REQUIRED",
                message: "请在原浏览器输入邮件中的验证码",
              });
            flow = proof;
            proofHash = proof.tokenHash;
          } else {
            flow = await ownedFlow(env, ctx, ctx.body.flowId, "registration");
            owner = await ownerToken(ctx, flow);
            const codeHash = await hash(
              ctx.context.secret + ":" + flow.id + ":" + ctx.body.code.trim().toUpperCase(),
            );
            // Each still-live mail can confirm this application. A wrong guess
            // counts against every code it was compared with, never its link.
            const eligible = "flowId=? AND stage=? AND expiresAt>? AND attempts<5";
            const args = [flow.id, flow.stage, now];
            const [, matched] = await db.batch<{ tokenHash: string }>([
              db.prepare(`UPDATE account_email_proof SET attempts=attempts+1 WHERE ${eligible}
                AND NOT EXISTS(SELECT 1 FROM account_email_proof WHERE ${eligible} AND codeHash=?)`)
                .bind(...args,...args,codeHash),
              db.prepare(`SELECT tokenHash FROM account_email_proof WHERE ${eligible} AND codeHash=? LIMIT 1`)
                .bind(...args,codeHash),
            ]);
            const proof = matched.results[0];
            if (!proof || typeof proof.tokenHash !== "string")
              throw new APIError("BAD_REQUEST", { code: "INVALID_CODE", message: "验证码无效或已过期" });
            proofHash = proof.tokenHash;
          }
          const nextStage = flow.stage === "awaiting_old_email" ? "awaiting_new_email"
            : flow.stage === "awaiting_new_email" ? "ready_to_commit" : "email_verified";
          const expires = flow.purpose === "registration" ? now + 86400_000 : flow.expiresAt;
          const updated = await db
            .prepare(
              `UPDATE account_flow SET stage=?,expiresAt=? WHERE id=? AND stage=? AND expiresAt>unixepoch('subsec')*1000
        AND EXISTS(SELECT 1 FROM account_email_proof WHERE tokenHash=? AND flowId=? AND stage=? AND expiresAt>unixepoch('subsec')*1000 AND (?=0 OR attempts<5))`,
            )
            .bind(nextStage, expires, flow.id, flow.stage, proofHash, flow.id, flow.stage, "token" in ctx.body ? 0 : 1)
            .run();
          if (!updated.meta.changes) throw missing();
          flow.stage = nextStage;
          flow.expiresAt = expires;
          if (nextStage === "awaiting_new_email") await sendFlowEmail(env, ctx, flow);
          if (owner && flow.purpose === "registration") {
            // The entire credential-setup window begins when the mailbox is confirmed, including after resends.
            const cookie = ctx.context.createAuthCookie("flow-" + flow.id, { maxAge: 24 * 3600 });
            await ctx.setSignedCookie(cookie.name, owner, ctx.context.secret, cookie.attributes);
          }
          return ctx.json({ data: { stage: nextStage, continueAt: "original_browser", ...(owner ? { flowId: flow.id, ...(flow.returnTo ? { returnTo: flow.returnTo } : {}) } : {}) } });
        },
      ),
    },
  };
}
