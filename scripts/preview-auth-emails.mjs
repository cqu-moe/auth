// Run with pnpm exec tsx scripts/preview-auth-emails.mjs. No messages are sent.
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { renderAccountProofEmail, renderEmailChangeEmail, renderPasswordResetEmail, renderSecurityNoticeEmail, renderVerificationEmail } from "../src/services/auth-emails.ts";
import { eventKinds } from "../src/services/security-events.ts";

const out = resolve(process.argv[2] ?? "artifacts/email");
const origin = "https://auth.example.test";
const proof = (purpose, fields) => renderAccountProofEmail({ purpose, url: origin + "/verify-email#token=sample", ...fields });
const samples = [
  ["otp-verification", "验证邮箱", renderVerificationEmail("482913")],
  ["otp-email-change", "验证新邮箱", renderEmailChangeEmail("907346")],
  ["proof-registration", "注册确认", proof("registration", { code: "ABCDEFGH" })],
  ["proof-legacy-login", "旧账号补验", proof("legacy_login")],
  ["proof-passkey-recovery", "找回 Passkey", proof("passkey_recovery")],
  ["proof-change-email-old", "换绑 · 当前邮箱", proof("change_email", { targetEmail: "new@example.test" })],
  ["proof-change-email-new", "换绑 · 新邮箱", proof("change_email")],
  ["password-reset", "重置密码", renderPasswordResetEmail(origin + "/api/v1/auth/reset-password/sample")],
  ...Object.entries(eventKinds).map(([type, [label, page]]) => [
    "notice-" + type, label, renderSecurityNoticeEmail({
      type, label, page, origin, createdAt: "2026-12-02T00:30:00Z",
      browserName: type === "new_browser" ? "Chrome · macOS" : undefined,
      detail: type === "email_changed" ? "新邮箱为 n***@example.test。" : undefined,
    }),
  ]),
];
await mkdir(out, { recursive: true });
const rows = [];
for (const [id, label, mail] of samples) {
  await writeFile(join(out, id + ".html"), mail.html);
  await writeFile(join(out, id + ".txt"), mail.text);
  rows.push(`<li><a href="${id}.html">${label}</a><a href="${id}.txt" aria-label="${label}纯文本">纯文本</a></li>`);
}
await writeFile(join(out, "index.html"), `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>CQU Auth 邮件预览</title>
<style>:root{color-scheme:light dark}body{max-width:40rem;margin:3rem auto;padding:0 1.25rem;font:1rem/1.6 system-ui,sans-serif}
h1{font-size:1.6rem}ul{padding:0;list-style:none}li{display:flex;justify-content:space-between;gap:1rem;padding:.6rem 0;border-bottom:1px solid #8886}
a{color:LinkText}li a+ a{font-size:.85rem}</style><main><h1>CQU Auth 邮件预览</h1><p>使用示例地址与验证码。</p>
<ul>${rows.join("\n")}</ul></main></html>`);
console.log(`Generated ${samples.length} email examples in ${out}`);
