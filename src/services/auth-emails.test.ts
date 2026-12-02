import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import {
  renderAccountProofEmail,
  renderEmailChangeEmail,
  renderPasswordResetEmail,
  renderSecurityNoticeEmail,
  renderVerificationEmail,
} from "./auth-emails";
import { extractEmailSecrets } from "../../e2e/runtime.mjs";

const ORIGIN = "https://auth.cqu.moe";
const PROOF_URL = `${ORIGIN}/verify-email#token=proof-token_123`;
const RESET_URL = `${ORIGIN}/api/v1/auth/reset-password/reset-token-123?callbackURL=%2Frecover`;
const HOSTILE_EMAIL = `attacker"<script>alert("x")</script>@example.test`;

/** Mirrors the production subject mapping so both templates stay aligned. */
const PROOF_SUBJECTS = {
  registration: "确认注册邮箱",
  change_email: "确认更换登录邮箱",
  legacy_login: "验证登录邮箱",
  passkey_recovery: "确认找回 Passkey",
} as const;

/** JSDOM parses real HTML so entity and attribute escaping are checked as browsers see it. */
function documentFor(html: string) {
  const { document } = new JSDOM(html).window;
  return document;
}

describe("auth email rendering", () => {
  it.each([
    ["verification", renderVerificationEmail("123456"), "验证你的邮箱", "123456"],
    ["email change", renderEmailChangeEmail("654321"), "验证新登录邮箱", "654321"],
  ])("renders the %s email in HTML and text", (_name, email, title, otp) => {
    expect(email.subject).toBe(`${title} - CQU Auth`);
    expect(email.html).toContain('src="https://auth.cqu.moe/brand/icon-192.png" width="32" height="32" alt="CQU Auth"');
    expect(email.html).toContain("验证码 5 分钟内有效");
    expect(email.text).toContain(`${title}\n\n`);
    expect(email.text).toContain(`\n\n${otp}\n\n`);
  });

  it("renders the password reset email with the browser-bound 30 minute window", () => {
    const email = renderPasswordResetEmail(RESET_URL);

    expect(email.subject).toBe("重置密码 - CQU Auth");
    const document = documentFor(email.html);
    const links = [...document.querySelectorAll(".email-button, .email-button-link")];
    expect(links.map(link => link.getAttribute("href"))).toEqual([RESET_URL, RESET_URL]);
    expect(document.querySelector(".email-button")?.textContent).toBe("重置密码");
    expect(document.body.textContent).toContain("30 分钟内有效");
    expect(document.body.textContent).toContain("只能在打开它的浏览器中使用");
    expect(document.body.textContent).toContain("所有设备都需要重新登录");
    expect(email.text).toContain(`请打开以下链接重置密码。\n\n${RESET_URL}`);
    expect(email.text).toContain("30 分钟内有效");
    expect(email.text).toContain("所有设备都需要重新登录");
    expect(email.text).not.toContain("如果链接无法点击，请将它复制到浏览器");
  });

  it.each(Object.entries(PROOF_SUBJECTS))("renders the %s proof email", (purpose, subject) => {
    const email = renderAccountProofEmail({ purpose: purpose as keyof typeof PROOF_SUBJECTS, url: PROOF_URL });

    expect(email.subject).toBe(subject);
    const document = documentFor(email.html);
    expect(document.querySelector("h1")?.textContent).toBe(subject);
    expect(document.querySelector(".email-button")?.getAttribute("href")).toBe(PROOF_URL);
    expect(document.body.textContent).toContain("按钮无法使用时，复制下方链接到浏览器打开：");
    expect(document.body.textContent).toContain("如非本人操作，可忽略这封邮件");
    expect(email.html).not.toContain("发起操作的浏览器");
    expect(email.text).toContain(`CQU Auth\n\n${subject}\n\n`);
    expect(email.text).toContain(`\n${PROOF_URL}\n`);
  });

  it.each([
    ["registration", "在发起注册的浏览器打开链接"],
    ["change_email", "请回到发起换绑的浏览器提交。"],
    ["legacy_login", "回到发起登录的页面继续。"],
    ["passkey_recovery", "回到发起找回的浏览器"],
  ] as const)("tells the %s recipient which browser must finish the flow", (purpose, expected) => {
    const email = renderAccountProofEmail({ purpose, url: PROOF_URL });
    expect(documentFor(email.html).body.textContent).toContain(expected);
    expect(email.text).toContain(expected);
  });

  it("extracts email secrets from plain-text payloads", () => {
    const resetUrl = "https://auth.cqu.moe/reset-password/token?callbackURL=%2Fsettings";
    expect(extractEmailSecrets({ text: renderVerificationEmail("123456").text })).toEqual({
      otp: "123456",
      resetUrl: undefined,
    });
    expect(extractEmailSecrets({ text: renderPasswordResetEmail(resetUrl).text })).toEqual({
      otp: undefined,
      resetUrl,
    });
  });

  it("keeps every synthetic mail recognizable to the E2E capture rules", () => {
    // e2e/runtime.mjs rejects any payload that yields no secret, so each proof must match.
    const proofs = (Object.keys(PROOF_SUBJECTS) as Array<keyof typeof PROOF_SUBJECTS>).map(purpose =>
      renderAccountProofEmail({ purpose, url: PROOF_URL }));
    for (const proof of proofs) {
      expect(extractEmailSecrets({ subject: proof.subject, text: proof.text })).toEqual({
        otp: undefined,
        proofUrl: PROOF_URL,
        resetUrl: undefined,
      });
    }
    const reset = renderPasswordResetEmail(RESET_URL);
    expect(extractEmailSecrets({ subject: reset.subject, text: reset.text })).toEqual({
      otp: undefined,
      proofUrl: undefined,
      resetUrl: RESET_URL,
    });
    // Security notices bypass secret extraction and are recognized by their subject prefix.
    const notice = renderSecurityNoticeEmail({
      type: "new_browser", label: "从新浏览器登录", page: "devices", origin: ORIGIN, createdAt: "2026-12-02T04:05:00.000Z",
    });
    expect(notice.subject.startsWith("账号安全提醒 · ")).toBe(true);
    expect(notice.subject.endsWith("从新浏览器登录")).toBe(true);
    expect(extractEmailSecrets({ text: notice.text })).toEqual({ otp: undefined, proofUrl: undefined, resetUrl: undefined });
  });

  it("shows the target mailbox and registration code where the flow needs them", () => {
    const registration = renderAccountProofEmail({ purpose: "registration", url: PROOF_URL, code: "ABCDEFGH" });
    expect(documentFor(registration.html).body.textContent?.match(/ABCDEFGH/g)).toHaveLength(1);
    expect(registration.text).toContain("请在原注册页面输入验证码 ABCDEFGH。");
    expect(extractEmailSecrets({ text: registration.text })).toEqual({ otp: "ABCDEFGH", proofUrl: PROOF_URL, resetUrl: undefined });

    const change = renderAccountProofEmail({ purpose: "change_email", url: PROOF_URL, targetEmail: HOSTILE_EMAIL });
    const document = documentFor(change.html);
    expect(document.querySelector(".email-detail-value")?.textContent).toBe(HOSTILE_EMAIL);
    expect(document.querySelector("script")).toBeNull();
    expect(change.text).toContain(`拟换入的新邮箱 ${HOSTILE_EMAIL}`);
    expect(change.html).toContain("新邮箱还会收到一封确认邮件");
    expect(change.text).toContain("最长 1 小时内有效");

    const newMailbox = renderAccountProofEmail({ purpose: "change_email", url: PROOF_URL });
    expect(newMailbox.html).toContain("这是新邮箱的确认步骤");
    expect(newMailbox.html).not.toContain("拟换入的新邮箱");
    expect(newMailbox.text).not.toContain("拟换入的新邮箱");

    const recovery = renderAccountProofEmail({ purpose: "passkey_recovery", url: PROOF_URL });
    expect(recovery.html).toContain("旧 Passkey 和整组旧恢复码会作废");
  });

  it("escapes every dynamic value in HTML and refuses non-http link targets", () => {
    const hostile = renderPasswordResetEmail(`${ORIGIN}/reset-password/<script>alert("x")</script>`);
    const document = documentFor(hostile.html);
    expect(document.querySelector("script")).toBeNull();
    expect(document.querySelector(".email-button-link")?.textContent).toContain("<script>");
    expect(hostile.text).toContain("<script>");

    const otp = renderVerificationEmail(`1"<img src=x onerror=alert(1)>`);
    expect(documentFor(otp.html).querySelector("img[src=x]")).toBeNull();

    const notice = renderSecurityNoticeEmail({
      type: "new_browser",
      label: `从新浏览器登录"><img src=x onerror=alert(1)>`,
      page: "devices",
      origin: ORIGIN,
      createdAt: "2026-12-02T04:05:00.000Z",
      browserName: `Chrome"><img src=x onerror=alert(1)>`,
      detail: `IP <b>203.0.113.9</b>`,
    });
    const noticeDocument = documentFor(notice.html);
    expect(noticeDocument.querySelector("img[src=x]")).toBeNull();
    expect(noticeDocument.querySelector("b")).toBeNull();
    expect(noticeDocument.body.textContent).toContain("2026-12-02 12:05（北京时间）");
    expect(notice.text).toContain("发生时间 2026-12-02 12:05（北京时间）");
    expect(notice.text).toContain(`${ORIGIN}/settings/security/devices`);
    expect(notice.subject).toBe("账号安全提醒 · 从新浏览器登录\"><img src=x onerror=alert(1)>");

    expect(() => renderPasswordResetEmail("javascript:alert(1)")).toThrow("http(s) URL");
    expect(() => renderAccountProofEmail({ purpose: "registration", url: "data:text/html,evil" })).toThrow("http(s) URL");
  });

  it("omits the settings link only when the login email itself changed", () => {
    const base = {
      label: "更换了登录邮箱",
      page: "email",
      origin: ORIGIN,
      createdAt: "2026-12-02T04:05:00.000Z",
      detail: "新邮箱为 n***@example.test。",
    } as const;
    const changed = renderSecurityNoticeEmail({ ...base, type: "email_changed" });
    expect(changed.html).not.toContain(`${ORIGIN}/settings/security/email`);
    expect(changed.text).not.toContain("/settings/security/");
    expect(changed.html).toContain("联系 support@cqu.moe 申诉");

    const device = renderSecurityNoticeEmail({ ...base, type: "new_browser", page: "devices" });
    expect(device.html).toContain(`${ORIGIN}/settings/security/devices`);
  });

  it("keeps security notice links on the deployment origin that issued them", () => {
    const staging = "https://auth.staging.example.test";
    const email = renderSecurityNoticeEmail({
      type: "password_reset",
      label: "通过邮件重置了密码",
      page: "password",
      origin: staging,
      createdAt: "2026-12-02T04:05:00.000Z",
    });
    expect(email.html).toContain(`href="${staging}/settings/security/password"`);
    expect(email.html).not.toContain("https://auth.cqu.moe/settings");
    expect(email.text).toContain(`${staging}/settings/security/password`);
    expect(email.text).not.toContain("auth.cqu.moe/settings");
  });
});
