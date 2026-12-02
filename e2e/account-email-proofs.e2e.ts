import { beforeEach, test } from "@e2e-dev/web";
import { expect, credentials, secrets } from "e2e";
import type { BrowserContext, Page } from "playwright-core";
import {
  createVerifiedAccount,
  hideRevealedCodes,
  protectArtifacts,
  unlockPersonalSudo,
  selectEmail,
  enrollTotp,
  signIn,
} from "./auth-fixture";
import { surface, responseFor, saveCookies, request } from "./admin-fixture";
import { registerPasskey, virtualAuthenticator } from "./recovery-fixture";
import { authSecuritySecrets } from "./secret-holder";
import { fulfillTurnstileFixture, TURNSTILE_SCRIPT_URL } from "./turnstile.mjs";

const origin = () => process.env.AUTH_E2E_URL!;

async function isolate(context: BrowserContext) {
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin + url.pathname === TURNSTILE_SCRIPT_URL) return fulfillTurnstileFixture(route);
    return url.origin === new URL(origin()).origin ? route.continue() : route.abort();
  });
}

beforeEach(async ({ browser }) => {
  await browser.route("**/*", (route) => {
    const url = new URL(route.request.url);
    if (url.origin + url.pathname === TURNSTILE_SCRIPT_URL) return fulfillTurnstileFixture(route);
    return url.origin === new URL(origin()).origin ? route.continue() : route.abort();
  });
});

async function confirmMail(phone: Page, email: string, heading: string) {
  const inbox = new URL("/mail", process.env.AUTH_E2E_CONTROL);
  inbox.searchParams.set("email", email);
  const { proofUrl } = (await (await fetch(inbox)).json()) as { proofUrl?: string };
  if (!proofUrl || new URL(proofUrl).origin !== origin()) throw new Error("Missing local confirmation email");
  await protectArtifacts([proofUrl, new URLSearchParams(new URL(proofUrl).hash.slice(1)).get("token")!]);
  await phone.goto(proofUrl);
  await phone.getByRole("heading", { name: heading, exact: true }).waitFor();
  await phone.getByRole("link", { name: "跳到主要内容" }).press("Enter");
  expect(await phone.locator("main").evaluate(main => main === document.activeElement)).toBe(true);
  await phone.getByRole("button", { name: "确认", exact: true }).click();
  await phone.getByText("邮箱已确认。请回到发起申请的页面继续", { exact: false }).waitFor();
  expect(await (await phone.request.get(origin() + "/api/v1/auth/get-session")).json()).toBeNull();
}

test(
  "two verified registration requests for one mailbox leave only the winning browser signed in",
  { timeout: 155000 },
  async ({ app }) => {
    await app.open("/login");
    const email = "racing-registration@example.test";
    const first = surface().page();
    const other = await first.context().browser()!.newContext();
    async function start(page: Page) {
      await page.goto(origin() + "/login");
      await page.getByLabel("邮箱", { exact: true }).fill(email);
      await page.getByRole("button", { name: "继续", exact: true }).click();
      await page.getByLabel("邀请码").fill("ABCDEFGH");
      await page.getByRole("button", { name: "发送验证邮件", exact: true }).click();
      await page.getByRole("heading", { name: "验证注册邮箱" }).waitFor();
    }
    async function verify(page: Page) {
      const mail = await page.context().newPage();
      try {
        await confirmMail(mail, email, "确认注册邮箱");
      } finally {
        await mail.close();
      }
      await page.getByRole("heading", { name: "设置登录方式" }).waitFor();
      const username = page.locator('form:has(input[autocomplete="new-password"]) input[autocomplete="username"][readonly]');
      expect(await username.inputValue()).toBe(email);
    }
    try {
      await isolate(other);
      const second = await other.newPage();
      await start(first);
      await verify(first);
      await start(second);
      // The second request's own mail is subject to the shared 60-second cooldown.
      const mailStatus = second.getByRole("status");
      await mailStatus.filter({ hasText: "尚未发送" }).waitFor();
      const countdown = second.getByRole("button", { name: /^[1-9]\d* 秒后/ });
      expect(await countdown.isDisabled()).toBe(true);
      const resentButton = second.getByRole("button", { name: "重新发送邮件", exact: true });
      await resentButton.waitFor({ timeout: 75000 });
      const resent = second.waitForResponse((r) => r.url().endsWith("/resend"));
      await resentButton.click();
      expect((await resent).status()).toBe(200);
      await mailStatus.filter({ hasText: email }).waitFor();
      await verify(second);
      const password = crypto.randomUUID();
      await protectArtifacts([password]);
      await first.getByLabel("昵称").fill("Concurrent registration");
      await first.locator("#password").fill(password);
      await first.locator("#confirmPassword").fill(password);
      await first.getByRole("button", { name: "设置密码并注册" }).click();
      await first.waitForURL("**/settings");
      await second.getByRole("heading", { name: "注册或登录" }).waitFor({ timeout: 20000 });
      expect(await second.locator("#password").count()).toBe(0);
      expect(await second.getByRole("button", { name: "创建 Passkey" }).count()).toBe(0);
      const session = (page: Page) =>
        page.request.get(origin() + "/api/v1/auth/get-session").then((r) => r.json());
      expect((await session(first)).user.email).toBe(email);
      expect(await session(second)).toBeNull();
    } finally {
      await other.close();
    }
  },
);

test("email changes confirm both mailboxes on a phone and finish in the requesting sudo session", async (fixture) => {
  const account = await createVerifiedAccount(fixture, "profile", "profileOtp");
  const path = "/settings/security/email";
  await unlockPersonalSudo(fixture, account, path);
  const page = surface().page();
  const phoneContext = await surface()
    .context()
    .browser()!
    .newContext({ viewport: { width: 390, height: 844 } });
  try {
    await isolate(phoneContext);
    const phone = await phoneContext.newPage();
    await page.getByLabel("新邮箱").fill("replacement@example.test");
    const started = responseFor(/\/security\/email-changes$/, "POST");
    await page.getByRole("button", { name: "发起换绑", exact: true }).click();
    expect((await started).status).toBe(200);
    await confirmMail(phone, account.username, "确认更换登录邮箱");
    await confirmMail(phone, "replacement@example.test", "确认更换登录邮箱");
    await page.getByRole("status").filter({ hasText: "新旧邮箱都已确认，可以提交换绑。" }).waitFor();
    const commit = page.getByRole("button", { name: "提交换绑", exact: true });
    await commit.waitFor();
    const finished = responseFor(/\/email-changes\/[^/]+\/commit$/, "POST");
    await commit.click();
    expect((await finished).status).toBe(200);
    await page.getByRole("button", { name: "验证身份", exact: true }).waitFor();
    const session = await (await page.request.get(origin() + "/api/v1/auth/get-session")).json();
    expect(session.user.email).toBe("replacement@example.test");
    await unlockPersonalSudo(fixture, account, path);
    await page.getByText("当前邮箱 · replacement@example.test", { exact: true }).waitFor();
  } finally {
    await phoneContext.close();
  }
});

test("virtual WebAuthn replaces lost passkeys after a separate browser confirms the mailbox", async (fixture) => {
  const account = await createVerifiedAccount(fixture, "passkey", "passkeyOtp");
  const original = await virtualAuthenticator();
  await registerPasskey(fixture, account, "原钥匙");
  const recoveryCode = authSecuritySecrets.mfaBackupCode;
  if (!recoveryCode) throw new Error("Missing one-time code delivery");
  const page = surface().page();
  await fixture.app.open("/settings/security/password");
  await page.getByRole("button", { name: "验证身份", exact: true }).click();
  await page.getByRole("button", { name: "使用 Passkey 验证", exact: true }).click();
  await page.getByRole("button", { name: "删除密码", exact: true }).click();
  await page.getByRole("button", { name: "确认删除密码", exact: true }).click();
  await page.getByRole("button", { name: "验证身份", exact: true }).waitFor();
  await original.cdp.send("WebAuthn.removeVirtualAuthenticator", {
    authenticatorId: original.authenticatorId,
  });
  await surface().context().clearCookies();
  await page.goto(origin() + "/recover");
  await page.getByLabel("邮箱", { exact: true }).fill(account.username);
  const sent = responseFor(/\/passkey-recovery\/requests$/, "POST");
  await page.getByRole("button", { name: "发送找回邮件" }).click();
  expect((await sent).status).toBe(200);
  const phoneContext = await surface()
    .context()
    .browser()!
    .newContext({ viewport: { width: 390, height: 844 } });
  try {
    await isolate(phoneContext);
    await confirmMail(await phoneContext.newPage(), account.username, "确认找回 Passkey");
    await page.getByLabel("恢复码", { exact: true }).fill(recoveryCode);
    await page.getByRole("button", { name: "验证恢复码" }).click();
    await page.getByRole("button", { name: "创建新 Passkey" }).waitFor();
    expect(await (await page.request.get(origin() + "/api/v1/auth/get-session")).json()).toBeNull();
    await virtualAuthenticator();
    await page.getByRole("button", { name: "创建新 Passkey" }).click();
    await page.waitForURL("**/login");
    await hideRevealedCodes();
    expect(await (await page.request.get(origin() + "/api/v1/auth/get-session")).json()).toBeNull();
    const login = responseFor(/\/passkey\/verify-authentication$/, "POST");
    await page.getByRole("button", { name: "使用 Passkey 登录" }).click();
    const { backupCodes } = await (await login).json<{ backupCodes: string[] }>();
    expect(backupCodes.length).toBe(10);
    await protectArtifacts(backupCodes);
    await page.getByText("我已保存这些恢复码，知道关闭此页面后将无法再次查看。").click();
    await page.getByRole("button", { name: "完成设置" }).click();
    await page.waitForURL("**/settings");
    expect((await (await page.request.get(origin() + "/api/v1/auth/get-session")).json()).user.email).toBe(
      account.username,
    );
  } finally {
    await phoneContext.close();
  }
});

test("virtual WebAuthn creates a first passkey after confirming the registration link in the same browser", async (fixture) => {
  const account = credentials.user("passkey");
  const { app, screen } = fixture;
  await app.open("/login?redirect=%2Fsettings%3Ffrom%3Dregistration");
  await virtualAuthenticator();
  await selectEmail(screen, account.username);
  await hideRevealedCodes();
  await screen.getByLabel("邀请码").fill("ABCDEFGH");
  const sent = responseFor(/\/registration\/requests$/, "POST");
  await screen.getByRole("button", "发送验证邮件", { exact: true }).click();
  expect((await sent).status).toBe(200);
  const page = surface().page();
  const confirmation = await surface().context().newPage();
  try {
    await confirmMail(confirmation, account.username, "确认注册邮箱");
    const back = confirmation.getByRole("link", { name: "返回注册页面" });
    const original = new URL((await back.getAttribute("href"))!, origin());
    expect(original.searchParams.get("redirect")).toBe("/settings?from=registration");
    await back.click();
    await confirmation.getByRole("button", { name: "创建 Passkey" }).waitFor();
  } finally {
    await confirmation.close();
  }
  const registered = responseFor(/\/passkey\/verify-registration$/, "POST");
  await page.route("**/api/v1/auth/get-session*", route => route.fulfill({
    status: 503, contentType: "application/json", body: JSON.stringify({ message: "Temporary session read failure" }),
  }), { times: 1 });
  await page.getByRole("button", { name: "创建 Passkey", exact: true }).click();
  const result = await registered;
  expect(result.status).toBe(200);
  const { backupCodes } = await result.json<{ backupCodes: string[] }>();
  expect(backupCodes.length).toBe(10);
  await protectArtifacts(backupCodes);
  await page.getByRole("button", { name: "重新检查登录状态" }).waitFor();
  expect(await page.getByRole("heading", { name: "保存备用恢复码" }).count()).toBe(0);
  await page.getByRole("button", { name: "重新检查登录状态" }).click();
  await page.getByRole("heading", { name: "保存备用恢复码" }).waitFor();
  const displayed = await page.getByRole("dialog").locator("code").allTextContents();
  expect(displayed.length === backupCodes.length && displayed.every((code, i) => code === backupCodes[i])).toBe(true);
  await page.getByText("我已保存这些恢复码，知道关闭此页面后将无法再次查看。").click();
  await page.getByRole("button", { name: "完成设置" }).click();
  await page.waitForURL("**/settings?from=registration");
  await page.getByRole("button", { name: "退出登录" }).click();
  await selectEmail(screen, account.username);
  await expect(screen.getByText("无法使用 Passkey？")).toBeVisible();
  expect(await page.locator("#password").count()).toBe(0);
  await page.getByRole("button", { name: "使用 Passkey 登录" }).click();
  await page.waitForURL("**/settings");
  await unlockPersonalSudo(fixture, account, "/settings/security/password");
  await fixture.browser.locator("#new-password").fill(account.password);
  await fixture.browser.locator("#repeat-password").fill(account.password);
  const added = responseFor(/\/security\/passkey\/change-password$/, "POST");
  await page.getByRole("button", { name: "设置首个密码" }).click();
  expect((await added).status).toBe(200);
  await page.getByRole("button", { name: "验证身份", exact: true }).waitFor();
  await page.getByRole("button", { name: "退出登录" }).click();
  await signIn(fixture, account);
  expect(await (await page.request.get(origin() + "/api/v1/auth/get-session")).json()).toBeNull();
  await page.getByRole("button", { name: "使用 Passkey 验证" }).click();
  await page.waitForURL("**/settings");
});

test("a migrated account receives its new recovery codes only on the first completed login", async (fixture) => {
  const account = await createVerifiedAccount(fixture, "mfa", "mfaOtp");
  await enrollTotp(fixture, account, { rejectWrong: false });
  const replaced = await fetch(process.env.AUTH_E2E_CONTROL + "/legacy-recovery-group", { method: "POST" });
  expect(replaced.status).toBe(200);
  const { unused } = (await replaced.json()) as { unused: string[] };
  authSecuritySecrets.mfaBackupCode = unused[0];
  const page = surface().page();
  await page.getByRole("button", { name: "退出登录" }).click();
  await signIn(fixture, account);
  await hideRevealedCodes();
  expect(await page.getByRole("heading", { name: "保存备用恢复码" }).count()).toBe(0);
  await page.getByRole("tab", { name: "备用恢复码" }).click();
  await fixture.browser.locator("#twoFactorCode").fill(secrets.get("mfaBackupCode"));
  const issued = responseFor(/\/two-factor\/verify-backup-code$/, "POST");
  await page.locator('form#two-factor-challenge button[type="submit"]').click();
  const { backupCodes } = await (await issued).json<{ backupCodes: string[] }>();
  expect(backupCodes.length).toBe(10);
  await protectArtifacts(backupCodes);
  await page.getByText("我已保存这些恢复码，知道关闭此页面后将无法再次查看。").click();
  await page.getByRole("button", { name: "完成设置" }).click();
  await page.waitForURL("**/settings/security/two-factor");
  await page.getByRole("button", { name: "退出登录" }).click();
  await signIn(fixture, account);
  await page.getByRole("tab", { name: "备用恢复码" }).click();
  authSecuritySecrets.mfaBackupCode = unused[1];
  await fixture.browser.locator("#twoFactorCode").fill(secrets.get("mfaBackupCode"));
  const refused = responseFor(/\/two-factor\/verify-backup-code$/, "POST");
  await page.locator('form#two-factor-challenge button[type="submit"]').click();
  expect((await refused).status).toBe(401);
  authSecuritySecrets.mfaBackupCode = backupCodes[0];
  await fixture.browser.locator("#twoFactorCode").fill(secrets.get("mfaBackupCode"));
  const second = responseFor(/\/two-factor\/verify-backup-code$/, "POST");
  await page.locator('form#two-factor-challenge button[type="submit"]').click();
  expect("backupCodes" in (await (await second).json<Record<string, unknown>>())).toBe(false);
  await page.waitForURL("**/settings/security/two-factor");
  await page.goto(origin() + "/settings/security/recovery-codes");
  await page.waitForURL("**/settings/security/two-factor#recovery-codes");
  await page.getByText(/剩余 9 枚恢复码/).waitFor();
});

test("browser notices recognize a returning device and alert again after remote logout", async (fixture) => {
  const account = await createVerifiedAccount(fixture, "devices", "devicesOtp");
  const page = surface().page();
  const context = page.context();
  const signOut = async () => {
    await fixture.screen.getByRole("button", "退出登录", { exact: true }).click();
    await expect(fixture.browser).toHaveURL(/login/);
  };
  async function notices() {
    const inbox = new URL("/mail", process.env.AUTH_E2E_CONTROL);
    inbox.searchParams.set("email", account.username);
    const { notices = [] } = (await (await fetch(inbox)).json()) as {
      notices?: { subject: string; text: string }[];
    };
    return notices.filter((mail) => mail.subject.endsWith("从新浏览器登录"));
  }
  await signOut();
  await context.clearCookies();
  const before = (await notices()).length;
  await signIn(fixture, account);
  expect((await notices()).length).toBe(before + 1);
  await signOut();
  await signIn(fixture, account);
  expect((await notices()).length).toBe(before + 1);
  const previous = await saveCookies();
  const other = await context.browser()!.newContext();
  try {
    await other.addCookies(previous);
    await context.clearCookies();
    await signIn(fixture, account);
    const inbox = await notices();
    expect(inbox.length).toBe(before + 2);
    const link = origin() + "/settings/security/devices";
    expect(inbox.at(-1)?.text.includes(link)).toBe(true);
    expect(inbox.at(-1)?.text).not.toMatch(/\b(?:\d{1,3}\.){3}\d{1,3}\b/);
    await unlockPersonalSudo(fixture, account, "/settings/security/devices");
    const remote = page.locator("#login-devices li").filter({ hasNotText: "当前设备" });
    await remote.getByRole("button", { name: "退出此设备" }).click();
    const revoked = responseFor(/revoke-session$/, "POST");
    await page.getByRole("button", { name: "确认退出" }).click();
    expect((await revoked).status).toBe(200);
    expect(await (await other.request.get(origin() + "/api/v1/auth/get-session")).json()).toBeNull();
    // Restore the remote browser's original marker and exercise the real sign-in UI with it.
    await context.clearCookies();
    await context.addCookies(await other.cookies());
    await signIn(fixture, account);
    expect((await notices()).length).toBe(before + 3);
  } finally {
    await other.close();
  }
});

for (const kind of ["TOTP", "Passkey"] as const) {
  const title = kind === "Passkey" ? "virtual WebAuthn replaces a lost key" : "a lost TOTP is replaced";
  test(
    title + " after password and recovery code, then the owner removes the last strong factor",
    async (fixture) => {
      const { app, screen, browser } = fixture;
      const account = await createVerifiedAccount(fixture, "recovery", "recoveryOtp");
      if (kind === "Passkey") {
        const old = await virtualAuthenticator();
        await registerPasskey(fixture, account, "旧钥匙");
        await old.cdp.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId: old.authenticatorId });
      } else {
        await enrollTotp(fixture, account, { rejectWrong: false });
      }
      const original = await saveCookies();
      const oldCode = authSecuritySecrets.mfaBackupCode;
      await surface().context().clearCookies();
      await signIn(fixture, account);
      await screen.getByRole("tab", "备用恢复码", { exact: true }).click();
      await browser.locator("#twoFactorCode").fill(secrets.get("mfaBackupCode"));
      await screen.getByRole("button", "完成验证").click();
      await expect(browser).toHaveURL(/\/settings\/security\/two-factor$/);
      expect((await request("/api/v1/auth/get-session", "GET", undefined, original)).body?.user?.email).toBe(
        account.username,
      );
      expect((await request("/api/v1/auth/security/overview")).body.data.recoveryCodesRemaining).toBe(9);
      if (kind === "Passkey") {
        await virtualAuthenticator();
        await registerPasskey(fixture, account, "新钥匙");
      } else {
        await enrollTotp(fixture, account, { firstFactor: false, replacing: true, recovering: true, rejectWrong: false });
      }
      expect(
        Boolean(authSecuritySecrets.mfaBackupCode && oldCode !== authSecuritySecrets.mfaBackupCode),
      ).toBe(true);
      expect((await request("/api/v1/auth/get-session", "GET", undefined, original)).body).toBeNull();
      await unlockPersonalSudo(fixture, account, "/settings/security/two-factor");
      expect((await request("/api/v1/auth/security/overview")).body.data.recoveryCodesRemaining).toBe(10);
      if (kind === "Passkey") {
        await expect(screen.getByRole("list", "已添加的 Passkey").getByText("旧钥匙")).toHaveCount(0);
        await screen.getByRole("button", "删除 新钥匙").click();
      } else {
        await screen.getByRole("button", "移除身份验证器").click();
      }
      await expect(screen.getByText(/仅凭密码即可登录/)).toBeVisible();
      await screen.getByRole("button", kind === "Passkey" ? "确认删除" : "确认移除", { exact: true }).click();
      await expect(screen.getByRole("button", "验证身份", { exact: true })).toBeVisible();
      await screen.getByRole("button", "退出登录", { exact: true }).click();
      await signIn(fixture, account);
      await expect(browser).toHaveURL(/\/settings$/);
      await unlockPersonalSudo(fixture, account, "/settings/security/two-factor");
      await expect(screen.getByText("绑定 Passkey 或身份验证器后，即可领取恢复码。")).toBeVisible();
      await expect(screen.getByRole("button", "重新生成恢复码")).toHaveCount(0);
    },
  );
}

for (const exposed of [false, true]) {
  test(`legacy mailbox confirmation ${exposed ? "starts a forced reset without a session" : "signs in the originating browser"}`, async (fixture) => {
    const account = await createVerifiedAccount(fixture, "profile", "profileOtp");
    const page = surface().page();
    const session = async () => (await page.request.get(origin() + "/api/v1/auth/get-session")).json();
    const original = (await session()).user.id;
    await page.getByRole("button", { name: "退出登录" }).click();
    const control = process.env.AUTH_E2E_CONTROL;
    expect((await fetch(control + "/legacy-mailbox", { method: "POST" })).status).toBe(204);
    if (exposed)
      expect(
        (
          await fetch(control + "/password-corpus", {
            method: "POST",
            body: JSON.stringify({ mode: "exposed" }),
          })
        ).status,
      ).toBe(204);
    await selectEmail(fixture.screen, account.username);
    await fixture.browser.locator("#password").fill(account.password);
    await fixture.screen.getByRole("button", "登录", { exact: true }).click();
    await page.getByRole("heading", { name: "验证登录邮箱", exact: true }).waitFor();
    expect(await session()).toBeNull();
    const phone = await surface().context().browser()!.newContext();
    try {
      await isolate(phone);
      await confirmMail(await phone.newPage(), account.username, "验证登录邮箱");
      if (exposed) {
        await page.getByRole("heading", { name: "邮件已发送" }).waitFor();
        expect(await session()).toBeNull();
      } else {
        await page.waitForURL("**/settings");
        expect((await session()).user.id).toBe(original);
      }
    } finally {
      await phone.close();
    }
  });
}
