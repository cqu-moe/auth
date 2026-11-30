import { expect, credentials, secrets } from 'e2e';
import type { App, Screen, Secret } from 'e2e';
import type { Browser } from '@e2e-dev/web';
import { surfaceOf } from '@e2e-dev/web';
import { authWebEngine } from '../e2e.config';
import { authSecuritySecrets } from './secret-holder';

export type Fixture = { app: App; screen: Screen; browser: Browser };

export async function selectEmail(screen: Screen, email: string) {
  await screen.getByLabel('邮箱', { exact: true }).fill(email);
  await screen.getByRole('button', '继续', { exact: true }).click();
}

export async function createVerifiedAccount({ app, screen, browser }: Fixture, name: string, otpSecret: string, managedInvitation?: Secret | false) {
  const account = credentials.user(name);
  let code: string | Secret | undefined;
  if (managedInvitation === false) code = undefined;
  else if (managedInvitation) code = managedInvitation;
  else {
    const invitation = await fetch(`${process.env.AUTH_E2E_CONTROL}/invitation`, { method: 'POST' });
    if (!invitation.ok) throw new Error('Synthetic invitation prerequisite failed');
    code = (await invitation.json() as { code: string }).code;
  }

  await app.open('/register?redirect=%2Fsettings%2Fsecurity');
  await selectEmail(screen, account.username);
  await screen.getByLabel('昵称').fill(`Synthetic ${name}`);
  await browser.locator('#password').fill(account.password);
  await browser.locator('#confirmPassword').fill(account.password);
  if (code) await screen.getByLabel('邀请码').fill(code);
  await screen.getByRole('button', '注册', { exact: true }).click();
  await expect(browser).toHaveURL(/verify-email/);
  await browser.locator('#email-verification-otp').fill(secrets.get(otpSecret));
  // Firefox may resolve the native fill before React renders the controlled code.
  await expect(browser.locator('.verification-code-display')).toHaveText(/^\d(?:\s+\d){5}$/);
  await screen.getByRole('button', '验证并继续').click();
  await expect(browser).toHaveURL(/login/);
  await selectEmail(screen, account.username);
  await browser.locator('#password').fill(account.password);
  await screen.getByRole('button', '登录', { exact: true }).click();
  await expect(browser).toHaveURL(/\/settings\/security$/);
  return account;
}

export async function signIn({ app, screen, browser }: Fixture, account: ReturnType<typeof credentials.user>) {
  await app.open('/login');
  await selectEmail(screen, account.username);
  await browser.locator('#password').fill(account.password);
  const submit = async (label: string) => {
    const completion = browser.waitForResponse(/\/api\/v1\/auth\/sign-in\/email$/);
    await screen.getByRole('button', label, { exact: true }).click();
    return completion;
  };
  let result = await submit('登录');
  if (result.status === 429) {
    const delay = Number(result.headers['retry-after'] ?? result.headers['x-retry-after']);
    expect(delay).toBeGreaterThan(0);
    expect(delay).toBeLessThanOrEqual(60);
    await new Promise(resolve => setTimeout(resolve, delay * 1000));
    result = await submit('重试登录');
  }
  expect(result.status).toBe(200);
  if ((await result.json<{ twoFactorRedirect?: boolean }>()).twoFactorRedirect) {
    await expect(screen.getByRole('heading', '二次验证', { exact: true })).toBeVisible();
  } else {
    await expect(browser).toHaveURL(/\/settings/);
  }
}

export async function sessionState(browser: Browser) {
  return await browser.evaluate(async () => {
    const response = await fetch('/api/v1/auth/get-session');
    const body = await response.json();
    return { status: response.status, email: body?.user?.email ?? null };
  });
}

export async function protectArtifacts(values: string[]) {
  const response = await fetch(`${process.env.AUTH_E2E_CONTROL}/artifact-secret`, {
    method: 'POST', body: JSON.stringify({ values }),
  });
  if (!response.ok) throw new Error('Artifact secret registration failed');
}

export async function hideRevealedCodes() {
  await surfaceOf(authWebEngine)!.page().addStyleTag({
    content: '.content-panel code, .content-panel div.grid code { visibility: hidden !important; font-size: 0 !important; }',
  });
}

export async function enrollTotp({ app, screen, browser }: Fixture, account: ReturnType<typeof credentials.user>, { rejectWrong = true } = {}) {
  await app.open('/settings/two-factor');
  await hideRevealedCodes();
  const responsePromise = browser.waitForResponse(/\/api\/v1\/auth\/two-factor\/enable($|\?)/);
  await screen.getByLabel('当前密码').fill(account.password);
  await screen.getByRole('button', '继续', { exact: true }).click();
  const enabledResponse = await responsePromise;
  expect(enabledResponse.status).toBe(200);
  const enrollment = await enabledResponse.json<{ totpURI: string; backupCodes: string[] }>();
  authSecuritySecrets.mfaRawSecret = enrollment.totpURI;
  authSecuritySecrets.mfaBackupCode = enrollment.backupCodes[0]!;
  await protectArtifacts([enrollment.totpURI, ...enrollment.backupCodes]);
  await expect(screen.getByRole('heading', '扫描二维码', { exact: true })).toBeVisible();
  if (rejectWrong) {
    await browser.locator('#two-factor-totp').fill(secrets.get('wrongMfaTotp'));
    await screen.getByRole('button', '验证并继续').click();
    await expect(screen.getByText('验证码不正确')).toBeVisible();
  }
  await browser.locator('#two-factor-totp').fill(secrets.get('mfaTotp'));
  // A successful engine fill is not proof that the controlled input retained it.
  // Record lengths only: an incomplete OTP must never appear in assertion output.
  const inputState = await browser.evaluate(() => {
    const input = document.querySelector<HTMLInputElement>('#two-factor-totp');
    return {
      inputLength: input?.value.length ?? -1,
      displayedLength: input?.parentElement?.querySelector('.verification-code-display')?.textContent?.length ?? -1,
    };
  });
  expect(inputState).toEqual({ inputLength: 6, displayedLength: 6 });
  await screen.getByRole('button', '验证并继续').click();
  await expect(screen.getByRole('heading', '保存备用恢复码', { exact: true })).toBeVisible();
  await screen.getByText('我已保存这些恢复码，知道关闭此页面后将无法再次查看。').click();
  await screen.getByRole('button', '完成设置').click();
  await expect(screen.getByText('二次验证已启用。')).toBeVisible();
}
