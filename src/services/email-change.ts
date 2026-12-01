import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint, sessionMiddleware } from "better-auth/api";
import { z } from "zod";
import type { Env } from "../types";
import { createAccountFlow, ownedFlow } from "./account-flows";
import { commitCredentialChange, type RevokeGrants } from "./credential-change";

export function emailChange(env: Env, request: Request, revoke: RevokeGrants): BetterAuthPlugin {
  const db = env.DATABASE;
  return {
    id: "account-email-change",
    endpoints: {
      startEmailChange: createAuthEndpoint(
        "/security/email-changes",
        { method: "POST", use: [sessionMiddleware], body: z.object({ newEmail: z.email() }) },
        async (ctx) => {
          const { user, session } = ctx.context.session;
          const targetEmail = ctx.body.newEmail.trim().toLowerCase();
          if (
            !user.emailVerified ||
            user.email === targetEmail ||
            (await ctx.context.internalAdapter.findUserByEmail(targetEmail))
          )
            throw new APIError("CONFLICT", { code: "EMAIL_UNAVAILABLE", message: "无法换绑到该邮箱" });
          const data = await createAccountFlow(env, ctx, {
            purpose: "change_email",
            email: user.email,
            targetEmail,
            userId: user.id,
            sessionId: session.id,
          });
          return ctx.json({ data });
        },
      ),
      commitEmailChange: createAuthEndpoint(
        "/security/email-changes/:flowId/commit",
        { method: "POST", use: [sessionMiddleware] },
        async (ctx) => {
          const flow = await ownedFlow(env, ctx, ctx.params.flowId, "change_email");
          const { user, session } = ctx.context.session;
          if (flow.stage !== "ready_to_commit" || !flow.targetEmail || flow.email !== user.email)
            throw new APIError("CONFLICT", { code: "EMAIL_PROOF_REQUIRED", message: "请先完成新旧邮箱确认" });
          const writes = [
            db
              .prepare(
                `UPDATE auth_model_revision SET revision=CASE WHEN EXISTS (SELECT 1 FROM account_flow f JOIN user u ON u.id=f.userId
          WHERE f.id=? AND f.sessionId=? AND f.email=u.email AND f.stage='ready_to_commit' AND f.expiresAt>unixepoch('subsec')*1000 AND f.targetEmail=?)
          AND NOT EXISTS (SELECT 1 FROM user WHERE email=?) THEN revision ELSE NULL END WHERE id=1`,
              )
              .bind(flow.id, session.id, flow.targetEmail, flow.targetEmail),
            db
              .prepare("UPDATE user SET email=?,emailVerified=1,updatedAt=? WHERE id=?")
              .bind(flow.targetEmail, new Date().toISOString(), user.id),
            db
              .prepare("DELETE FROM verification WHERE value=? AND identifier LIKE 'reset-password:%'")
              .bind(user.id),
            db
              .prepare("DELETE FROM account_flow WHERE userId=? OR (purpose='registration' AND email=?)")
              .bind(user.id, flow.targetEmail),
          ];
          const [local, domain] = flow.targetEmail.split("@");
          await commitCredentialChange(
            env,
            request,
            ctx,
            revoke,
            writes,
            {
              userId: user.id,
              email: user.email,
              type: "email_changed",
              detail: "新邮箱为 " + local.slice(0, 1) + "***@" + domain + "。",
            },
            true,
          );
          return ctx.json({ data: { status: true } });
        },
      ),
    },
  };
}
