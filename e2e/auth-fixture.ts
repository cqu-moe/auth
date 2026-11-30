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

/** Creates a verified account through the same registration page used by visitors. */
export async function verifiedAccount(fixture: Fixture, name: string) {
  return await createVerifiedAccount(fixture, name, `${name}Otp`);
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
  if (code) await screen.getByLabel('邀请码').fill(code);
  await screen.getByRole('button', '发送验证邮件', { exact: true }).click();
  await screen.getByLabel('验证码', { exact: true }).fill(secrets.get(otpSecret));
  await screen.getByRole('button', '验证并继续', { exact: true }).click();
  await screen.getByLabel('昵称').fill(`Synthetic ${name}`);
  await browser.locator('#password').fill(account.password);
  await browser.locator('#confirmPassword').fill(account.password);
  await screen.getByRole('button', '设置密码并注册', { exact: true }).click();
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

/**
 * Keep every revealed secret out of the framework's screen snapshots. The
 * TOTP manual key and both recovery-code grids render as <code>; hiding the
 * element text itself keeps the real UI operable while the snapshot records
 * no characters. Injected before a task page opens so a later dialog inherits it.
 */
export async function hideRevealedCodes() {
  await surfaceOf(authWebEngine)!.page().addStyleTag({
    content: 'code { visibility: hidden !important; font-size: 0 !important; letter-spacing: 0 !important; }',
  });
}

/**
 * Complete the shared "验证身份后继续" dialog. The password step is always
 * offered; whether a second step follows is decided by the server from the
 * account's real factors, so the caller never has to declare it. A `verified`
 * answer finishes the dialog and a `challenge` asks for the account's TOTP.
 * Nothing here reads or logs the secret itself; the framework keeps it behind
 * `secrets.get`.
 */
export async function completeAuthenticationDialog(
  { screen, browser }: Fixture,
  account: ReturnType<typeof credentials.user>,
  { totp = 'mfaTotp' }: { totp?: string } = {},
) {
  await screen.getByLabel('当前密码').fill(account.password);
  const challenged = browser.waitForResponse(/\/api\/v1\/auth\/security\/challenge$/);
  await screen.getByRole('button', '验证并继续', { exact: true }).click();
  // Only the shape of the answer is inspected; it carries no credential.
  const answer = await (await challenged).json<{ verified?: boolean; challenge?: string }>();
  if (answer.verified) return;
  if (!answer.challenge) throw new Error('The verification dialog did not settle on a known step');
  await browser.locator('#recent-code').fill(secrets.get(totp));
  await screen.getByRole('button', '验证并继续', { exact: true }).click();
}

export async function openSecurityTask(fixture: Fixture, path = '/settings/security') {
  const current = new URL(surfaceOf(authWebEngine)!.page().url());
  if (current.pathname !== path) await fixture.app.open(path);
}

/** Open any security sub-route and pass the personal sudo gate in place. */
export async function unlockPersonalSudo(
  fixture: Fixture,
  account: ReturnType<typeof credentials.user>,
  path = '/settings/security',
  { totp = 'mfaTotp' }: { totp?: string } = {},
) {
  await openSecurityTask(fixture, path);
  // Both the lock and an already granted task render inside the same shell.
  // Wait until the gate's status check has settled on one of them.
  const unlock = fixture.screen.getByRole('button', '验证身份', { exact: true });
  const taskLink = path === '/settings/security'
    ? fixture.screen.getByRole('navigation', '账号安全', { exact: true })
    : fixture.screen.getByRole('link', '返回账号安全', { exact: true });
  // The gate first renders locked while its status request is in flight, so a
  // single early "visible" reading is not final. Record which state settled,
  // then act on it with an actionability-waiting click instead of re-probing.
  const gate: { state: 'locked' | 'task' } = { state: 'task' };
  await expect.poll(async () => {
    const [locked, shown] = await Promise.all([unlock.isVisible().catch(() => false), taskLink.isVisible().catch(() => false)]);
    gate.state = locked ? 'locked' : 'task';
    return locked || shown;
  }, { timeout: 10000 }).toBe(true);
  if (gate.state === 'locked') {
    await unlock.click();
    const dialog = fixture.screen.getByRole('dialog', '验证身份后继续');
    await expect.poll(async () => await dialog.isVisible() || await taskLink.isVisible()).toBe(true);
    if (await dialog.isVisible()) {
      const key = dialog.getByRole('button', '使用 Passkey 验证', { exact: true });
      if (await key.isVisible()) await key.click();
      else await completeAuthenticationDialog(fixture, account, { totp });
    }
  }
  // The gate keeps the requested task; its own heading proves the grant landed.
  await expect(fixture.browser).toHaveURL(new RegExp(`${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|\\?|#)`));
  if (path !== '/settings/security') await expect(fixture.screen.getByRole('link', '返回账号安全', { exact: true })).toBeVisible();
  else await expect(fixture.screen.getByRole('navigation', '账号安全', { exact: true })).toBeVisible();
}

/**
 * Bind TOTP through the real security page. Whether this is the account's
 * first strong factor decides the outcome, and the server states that in its
 * response so the caller only pins the branch it expects:
 *
 * - first factor: the session rotates, sudo ends, and one recovery-code group
 *   is delivered exactly once through the dialog;
 * - backup factor: the session, sudo and every unused recovery code survive.
 *
 * The raw codes never enter reports.
 *
 * `verifyRelock` additionally proves from the server that the rotated session
 * lost sudo. It costs one protected read, so journeys that only need an
 * enrolled account for their own setup may turn it off.
 */
export async function enrollTotp(
  fixture: Fixture,
  account: ReturnType<typeof credentials.user>,
  { rejectWrong = true, firstFactor = true, verifyRelock = true }:
    { rejectWrong?: boolean; firstFactor?: boolean; verifyRelock?: boolean } = {},
) {
  const { app, screen, browser } = fixture;
  await unlockPersonalSudo(fixture, account, '/settings/security/two-factor');
  await hideRevealedCodes();
  const responsePromise = browser.waitForResponse(/\/api\/v1\/auth\/two-factor\/enable($|\?)/);
  await screen.getByRole('button', '绑定身份验证器', { exact: true }).click();
  const enabledResponse = await responsePromise;
  expect(enabledResponse.status).toBe(200);
  const enrollment = await enabledResponse.json<{ totpURI: string; enrollmentId?: string }>();
  authSecuritySecrets.mfaRawSecret = enrollment.totpURI;
  await protectArtifacts([enrollment.totpURI]);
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
  const verifiedResponse = browser.waitForResponse(/\/api\/v1\/auth\/two-factor\/verify-totp$/);
  await screen.getByRole('button', '验证并继续').click();
  const verified = await verifiedResponse;
  expect(verified.status).toBe(200);
  const result = await verified.json<{ backupCodes?: string[]; sessionRotated?: boolean }>();
  // `firstFactor` only states the caller's setup. The server derives the real
  // branch from the account, so a mismatch fails here instead of downstream.
  expect({ rotated: result.sessionRotated ?? null, delivered: result.backupCodes?.length ?? 0 })
    .toEqual(firstFactor ? { rotated: true, delivered: 10 } : { rotated: null, delivered: 0 });
  if (!firstFactor) {
    // The scan closes, the page stays on its task and keeps the active sudo.
    await expect(screen.getByRole('heading', '扫描二维码', { exact: true })).toBeHidden();
    await expect(screen.getByRole('button', '更换身份验证器', { exact: true })).toBeVisible();
    await expect(screen.getByRole('button', '验证身份', { exact: true })).toHaveCount(0);
    return;
  }
  authSecuritySecrets.mfaBackupCode = result.backupCodes?.[0];
  if (!authSecuritySecrets.mfaBackupCode) throw new Error('First factor did not deliver a recovery-code group');
  await protectArtifacts(result.backupCodes!);
  await expect(screen.getByRole('heading', '保存备用恢复码', { exact: true })).toBeVisible();
  await screen.getByText('我已保存这些恢复码，知道关闭此页面后将无法再次查看。').click();
  await screen.getByRole('button', '完成设置').click();
  // The rotated session has no sudo: the page locks again and the server keeps
  // refusing the protected overview until the owner verifies once more.
  await expect(screen.getByRole('button', '验证身份', { exact: true })).toBeVisible();
  if (!verifyRelock) return;
  const denied = await browser.evaluate(async () => {
    const response = await fetch('/api/v1/auth/security/overview', { cache: 'no-store' });
    return { status: response.status, code: (await response.json()).code ?? null };
  });
  expect(denied).toEqual({ status: 403, code: 'SUDO_REQUIRED' });
}
