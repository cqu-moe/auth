import { createResendClient } from "../lib/resend";
import type { Env } from "../types";

export interface AuthEmailRender {
  subject: string;
  html: string;
  text: string;
}

/** Construct the client only when sending. The calling flow owns retry and rollback. */
export async function sendAuthEmail(
  env: Pick<Env, "AUTH_EMAIL_FROM" | "AUTH_RESEND_API_KEY">,
  message: { to: string; subject: string; text: string; html?: string },
  idempotencyKey?: string,
): Promise<void> {
  const from = env.AUTH_EMAIL_FROM?.trim() || "CQU Auth <noreply@auth.cqu.moe>";
  const { error } = await createResendClient(env.AUTH_RESEND_API_KEY).emails.send(
    { ...message, from },
    idempotencyKey ? { idempotencyKey } : undefined,
  );
  if (error) throw new Error(`Resend email delivery failed: ${error.message}`);
}

const ICON_URL = "https://auth.cqu.moe/brand/icon-192.png";
const AUTH_HOME = "https://auth.cqu.moe/";
const IGNORE_NOTICE = "如非本人操作，可忽略这封邮件。";
type ProofPurpose = "registration" | "change_email" | "legacy_login" | "passkey_recovery";

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, char => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[char]!);
}

const beijingTime = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
});

function renderEmail(email: {
  subject: string;
  title: string;
  intro: string;
  action?: { label: string; url: string };
  code?: { value: string; hint?: string };
  details?: [label: string, value: string][];
  notices: string[];
}): AuthEmailRender {
  const primary = email.action?.url;
  if (primary && !/^https?:$/.test(new URL(primary).protocol)) throw new Error("Auth email requires an http(s) URL");
  const text = [
    "CQU Auth", email.title, email.intro, primary,
    email.code && (email.code.hint ? email.code.hint + " " + email.code.value + "。" : email.code.value),
    ...(email.details ?? []).map(([label, value]) => label + " " + value),
    ...email.notices, "此邮件由 CQU Auth 系统发送，不接收回复。",
  ].filter(Boolean).join("\n\n");
  const button = email.action && primary
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:20px 0 8px;border-collapse:separate;"><tr><td style="text-align:left;">
      <a class="email-button" href="${escapeHtml(primary)}" style="display:inline-block;padding:12px 22px;background:#0850ab;border-radius:6px;color:#ffffff;font-size:16px;font-weight:600;line-height:1.3;text-decoration:none;">${escapeHtml(email.action.label)}</a>
    </td></tr></table>`
    : "";
  const code = email.code
    ? `<div class="email-otp email-border" style="margin:20px 0 8px;padding:16px 20px;background:#f5f7fa;border:1px solid rgba(0,0,0,.08);border-radius:8px;">
        <div class="email-muted" style="margin-bottom:6px;font-size:13px;line-height:1.4;color:#4b5563;">${escapeHtml(email.code.hint ?? "验证码")}</div>
        <div class="email-code" style="font-size:30px;font-weight:700;letter-spacing:4px;line-height:1.2;color:#111827;">${escapeHtml(email.code.value)}</div>
      </div>`
    : "";
  const details = email.details?.length
    ? `<table role="presentation" class="email-details" width="100%" cellpadding="0" cellspacing="0" style="margin:20px 0 8px;border-collapse:collapse;width:100%;">
        ${email.details.map(([label, value]) => `<tr>
          <td class="email-detail-label" style="padding:8px 0;border-top:1px solid rgba(0,0,0,.08);font-size:14px;line-height:1.5;color:#4b5563;vertical-align:top;width:88px;">${escapeHtml(label)}</td>
          <td class="email-detail-value" style="padding:8px 0 8px 8px;border-top:1px solid rgba(0,0,0,.08);font-size:14px;line-height:1.5;color:#111827;vertical-align:top;overflow-wrap:anywhere;">${escapeHtml(value)}</td>
        </tr>`).join("")}
      </table>`
    : "";
  const notices = email.notices.map(notice =>
    `<p class="email-muted" style="margin:16px 0 0;font-size:13px;line-height:1.6;color:#4b5563;">${escapeHtml(notice)}</p>`,
  ).join("\n");
  const fallback = primary
    ? `<p class="email-muted" style="margin:24px 0 0;font-size:13px;line-height:1.6;color:#4b5563;">按钮无法使用时，复制下方链接到浏览器打开：<br><a class="email-button-link" href="${escapeHtml(primary)}" style="color:#0850ab;overflow-wrap:anywhere;text-decoration:underline;">${escapeHtml(primary)}</a></p>`
    : "";
  return {
    subject: email.subject,
    html: `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${escapeHtml(email.subject)}</title>
<style>
  a { text-decoration: none; }
  @media (max-width: 600px) {
    .email-shell { padding: 16px 10px !important; }
    .email-padding { padding: 24px 18px !important; }
    .email-title { font-size: 22px !important; }
  }
  @media (prefers-color-scheme: dark) {
    .email-shell { background: #0b1220 !important; }
    .email-card, .email-otp { background: #1f2937 !important; }
    .email-card, .email-content, .email-title, .email-code, .email-detail-value { color: #f9fafb !important; }
    .email-muted, .email-footer, .email-detail-label { color: #c3cad4 !important; }
    .email-link, .email-button-link { color: #93c5fd !important; }
    .email-border, .email-detail-label, .email-detail-value { border-color: rgba(255, 255, 255, 0.14) !important; }
  }
</style>
</head>
<body class="email-shell" style="margin:0;padding:32px 16px;background:#f3f5f8;color:#111827;font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',sans-serif;">
  <table class="email-card email-border" role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;margin:0 auto;background:#ffffff;border-radius:10px;border:1px solid rgba(0,0,0,.08);border-collapse:separate;">
    <tr><td class="email-padding" style="padding:32px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
        <tr>
          <td class="email-border" style="padding-bottom:24px;border-bottom:1px solid rgba(0,0,0,.08);">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
              <tr>
                <td style="width:32px;padding-right:10px;vertical-align:middle;">
                  <img src="${ICON_URL}" width="32" height="32" alt="CQU Auth" style="display:block;border-radius:8px;">
                </td>
                <td class="email-content" style="vertical-align:middle;font-size:16px;color:#111827;"><strong>CQU Auth</strong></td>
              </tr>
            </table>
          </td>
        </tr>
        <tr><td class="email-content" style="padding:28px 0 32px;font-size:16px;line-height:1.6;color:#111827;">
          <h1 class="email-title" style="margin:0 0 16px;font-size:26px;line-height:1.25;font-weight:700;color:#111827;">${escapeHtml(email.title)}</h1>
          <p style="margin:0 0 12px;">${escapeHtml(email.intro)}</p>
          ${button}
          ${code}
          ${details}
          ${notices}
          ${fallback}
        </td></tr>
        <tr><td class="email-footer email-border" style="padding-top:24px;border-top:1px solid rgba(0,0,0,.08);font-size:13px;line-height:1.6;color:#4b5563;">
          此邮件由 CQU Auth 系统发送，不接收回复。<br>
          <a class="email-link" href="${AUTH_HOME}" style="color:#0850ab;font-weight:600;text-decoration:underline;">打开 CQU Auth</a>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`,
    text,
  };
}

function renderOtpEmail(title: string, intro: string, otp: string): AuthEmailRender {
  return renderEmail({
    subject: title + " - CQU Auth", title, intro, code: { value: otp },
    notices: ["验证码 5 分钟内有效，请勿转发给他人。", IGNORE_NOTICE],
  });
}

export function renderVerificationEmail(otp: string): AuthEmailRender {
  return renderOtpEmail("验证你的邮箱", "请输入以下验证码，完成邮箱验证。", otp);
}

export function renderEmailChangeEmail(otp: string): AuthEmailRender {
  return renderOtpEmail("验证新登录邮箱", "请输入以下验证码，完成登录邮箱更换。", otp);
}

export function renderAccountProofEmail(input: {
  purpose: ProofPurpose;
  url: string;
  targetEmail?: string | null;
  code?: string | null;
}): AuthEmailRender {
  const proofs = {
    registration: ["确认注册邮箱", "请在发起注册的浏览器打开链接，确认邮箱后设置登录方式。", "确认注册邮箱"],
    change_email: ["确认更换登录邮箱", input.targetEmail
      ? "请核对新地址。当前邮箱确认后，新邮箱还会收到一封确认邮件。"
      : "这是新邮箱的确认步骤。确认后，请回到发起换绑的浏览器提交。", "确认换绑"],
    legacy_login: ["验证登录邮箱", "请确认你可以使用这个邮箱，然后回到发起登录的页面继续。", "验证登录邮箱"],
    passkey_recovery: ["确认找回 Passkey", "确认邮箱后，请回到发起找回的浏览器，输入恢复码并绑定新的 Passkey。", "确认找回申请"],
  } as const;
  const [title, intro, label] = proofs[input.purpose];
  const notices = [input.purpose === "change_email"
    ? "链接随本次换绑申请失效，最长 1 小时内有效。"
    : "链接 30 分钟内有效。"];
  if (input.purpose === "passkey_recovery") notices.push("完成找回后，旧 Passkey 和整组旧恢复码会作废。");
  notices.push(IGNORE_NOTICE);
  return renderEmail({
    title, subject: title, intro, action: { label, url: input.url }, notices,
    code: input.code ? { value: input.code, hint: "如在其他设备上查看邮件，请在原注册页面输入验证码" } : undefined,
    details: input.targetEmail ? [["拟换入的新邮箱", input.targetEmail]] : undefined,
  });
}

export function renderPasswordResetEmail(url: string): AuthEmailRender {
  return renderEmail({
    subject: "重置密码 - CQU Auth",
    title: "重置密码",
    intro: "请打开以下链接重置密码。",
    action: { label: "重置密码", url },
    notices: [
      "链接 30 分钟内有效，只能在打开它的浏览器中使用。",
      "重置成功后，所有设备都需要重新登录。",
      IGNORE_NOTICE,
    ],
  });
}

export function renderSecurityNoticeEmail(input: {
  type: string;
  label: string;
  page: string;
  origin: string;
  createdAt: string;
  browserName?: string | null;
  detail?: string | null;
}): AuthEmailRender {
  const emailChanged = input.type === "email_changed";
  const details: [string, string][] = [["发生时间", beijingTime.format(new Date(input.createdAt)) + "（北京时间）"]];
  if (input.browserName) details.push(["浏览器", input.browserName]);
  if (input.detail) details.push(["说明", input.detail]);
  return renderEmail({
    subject: "账号安全提醒 · " + input.label,
    title: input.label,
    intro: emailChanged ? "你的 CQU Auth 登录邮箱已更换。这是发往原地址的通知。" : "以下是你的 CQU Auth 账号最近一次安全操作的记录。",
    details,
    action: emailChanged ? undefined : { label: "查看账号安全设置", url: new URL("/settings/security/" + input.page, input.origin).href },
    notices: [emailChanged
      ? "如果你没有申请换绑，请联系 support@cqu.moe 申诉。"
      : "如果这不是你的操作，请检查登录设备和验证方式。如需协助，请联系 support@cqu.moe。"],
  });
}
