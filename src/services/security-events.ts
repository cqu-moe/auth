import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint, sessionMiddleware } from "better-auth/api";
import { Resend } from "resend";
import { z } from "zod";
import type { Env } from "../types";

export const eventKinds = {
  admin_recovery: ["管理员重置了账号验证方式", "two-factor"],
  password_reset: ["通过邮件重置了密码", "password"],
  password_added: ["添加了登录密码", "password"],
  password_changed: ["修改了登录密码", "password"],
  password_removed: ["移除了登录密码", "password"],
  passkey_added: ["绑定了 Passkey", "two-factor"],
  passkey_changed: ["修改了 Passkey 名称", "two-factor"],
  passkey_removed: ["移除了 Passkey", "two-factor"],
  totp_added: ["启用了身份验证器", "two-factor"],
  totp_changed: ["更换了身份验证器", "two-factor"],
  totp_removed: ["移除了身份验证器", "two-factor"],
  recovery_codes_generated: ["重新生成了恢复码", "recovery-codes"],
  recovery_code_used: ["使用了一枚恢复码", "recovery-codes"],
  passkey_recovered: ["通过找回流程替换了 Passkey", "two-factor"],
  email_changed: ["更换了登录邮箱", "email"],
  new_browser: ["从新浏览器登录", "devices"],
} as const;

type EventKind = keyof typeof eventKinds;
export type SecurityEventInput = {
  userId: string;
  actorId?: string;
  email: string;
  type: EventKind;
  detail?: string;
  browserName?: string;
  ip?: string;
};
type StoredEvent = {
  id: string;
  type: EventKind;
  createdAt: string;
  recipient: string;
  detail: string | null;
  browserName: string | null;
};
const cutoff = (now: number) => new Date(now - 90 * 86400_000).toISOString();

export function securityEvent(env: Env, input: SecurityEventInput) {
  const id = crypto.randomUUID();
  const statement = env.DATABASE.prepare(
    `INSERT INTO account_security_event
    (id, targetId, actorId, type, outcome, createdAt, recipient, detail, browserName, ip)
    VALUES (?, ?, ?, ?, 'success', ?, ?, ?, ?, ?)`,
  ).bind(
    id,
    input.userId,
    input.actorId ?? input.userId,
    input.type,
    new Date(Date.now()).toISOString(),
    input.email,
    input.detail ?? null,
    input.browserName ?? null,
    input.ip ?? null,
  );
  return { id, statement, notify: () => deliverEvent(env, id) };
}

async function deliverEvent(env: Env, id: string, now = Date.now()) {
  try {
    const event = await env.DATABASE.prepare(
      `UPDATE account_security_event SET nextAttemptAt=?
       WHERE id=? AND recipient IS NOT NULL AND nextAttemptAt<=?
       RETURNING id,type,createdAt,recipient,detail,browserName`,
    )
      .bind(now + 3_600_000, id, now)
      .first<StoredEvent>();
    if (!event?.recipient) return;
    const [label, page] = eventKinds[event.type];
    const address = new URL("/settings/security/" + page, env.BETTER_AUTH_URL).href;
    const text = [
      label,
      "时间 " + event.createdAt,
      event.browserName && "浏览器 " + event.browserName,
      event.detail,
      event.type !== "email_changed" && "查看账号安全设置 " + address,
      "如需申诉，请联系 support@cqu.moe。",
    ]
      .filter(Boolean)
      .join("\n\n");
    const { error } = await new Resend(env.AUTH_RESEND_API_KEY).emails.send(
      {
        from: env.AUTH_EMAIL_FROM?.trim() || "CQU Auth <noreply@auth.cqu.moe>",
        to: event.recipient,
        subject: "账号安全提醒 · " + label,
        text,
      },
      { idempotencyKey: "account-security/" + id },
    );
    if (!error)
      await env.DATABASE.prepare("UPDATE account_security_event SET recipient=NULL WHERE id=?")
        .bind(id)
        .run();
  } catch {
    // The event and the pending recipient stay in D1 until delivery succeeds.
  }
}

export async function maintainSecurityEvents(env: Env, now = Date.now()) {
  await env.DATABASE.prepare("DELETE FROM account_security_event WHERE createdAt <= ?")
    .bind(cutoff(now))
    .run();
  const pending = await env.DATABASE.prepare(
    "SELECT id FROM account_security_event WHERE recipient IS NOT NULL AND nextAttemptAt<=? ORDER BY nextAttemptAt,createdAt,id LIMIT 40",
  ).bind(now).all<{ id: string }>();
  for (const row of pending.results) await deliverEvent(env, row.id, now);
}

export function securityActivity(env: Env): BetterAuthPlugin {
  return {
    id: "account-security-activity",
    endpoints: {
      securityEvents: createAuthEndpoint(
        "/security/events",
        {
          method: "GET",
          use: [sessionMiddleware],
          query: z.object({
            cursor: z.string().max(128).optional(),
            limit: z.coerce.number().int().min(1).max(100).default(30),
          }),
        },
        async (ctx) => {
          ctx.setHeader("Cache-Control", "no-store");
          const owner = ctx.context.session.user.id;
          const cursor = ctx.query?.cursor;
          const limit = ctx.query?.limit ?? 30;
          const after =
            cursor &&
            (await env.DATABASE.prepare(
              "SELECT createdAt,id FROM account_security_event WHERE id=? AND targetId=?",
            )
              .bind(cursor, owner)
              .first<{ createdAt: string; id: string }>());
          if (cursor && !after)
            throw new APIError("BAD_REQUEST", { code: "INVALID_CURSOR", message: "分页位置已失效，请刷新" });
          const rows = await env.DATABASE.prepare(
            `SELECT id,type,createdAt AS occurredAt,actorId,targetId,detail,browserName,ip
        FROM account_security_event WHERE targetId=? AND createdAt>? AND (createdAt,id)<(?,?) ORDER BY createdAt DESC,id DESC LIMIT ?`,
          )
            .bind(
              owner,
              cutoff(Date.now()),
              after ? after.createdAt : "9999",
              after ? after.id : "",
              limit + 1,
            )
            .all<{ id: string; type: EventKind }>();
          const data = rows.results
            .slice(0, limit)
            .map((row) => ({ ...row, label: eventKinds[row.type][0] }));
          return ctx.json({
            data,
            nextCursor: rows.results.length > limit ? data[data.length - 1].id : null,
          });
        },
      ),
    },
  };
}
