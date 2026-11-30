import { beforeEach, test } from '@e2e-dev/web';
import { expect, credentials, secrets } from 'e2e';
import type { BrowserContext, Page } from 'playwright-core';
import { createVerifiedAccount, hideRevealedCodes, protectArtifacts, unlockPersonalSudo, selectEmail, enrollTotp, signIn } from './auth-fixture';
import { surface, responseFor } from './admin-fixture';
import { registerPasskey, virtualAuthenticator } from './recovery-fixture';
import { authSecuritySecrets } from './secret-holder';
import { fulfillTurnstileFixture, TURNSTILE_SCRIPT_URL } from './turnstile.mjs';

const origin = () => process.env.AUTH_E2E_URL!;

async function isolate(context: BrowserContext) {
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin + url.pathname === TURNSTILE_SCRIPT_URL) return fulfillTurnstileFixture(route);
    return url.origin === new URL(origin()).origin ? route.continue() : route.abort();
  });
}

beforeEach(async ({ browser }) => {
  await browser.route('**/*', route => {
    const url = new URL(route.request.url);
    if (url.origin + url.pathname === TURNSTILE_SCRIPT_URL) return fulfillTurnstileFixture(route);
    return url.origin === new URL(origin()).origin ? route.continue() : route.abort();
  });
});

async function confirmMail(phone: Page, email: string, heading: string) {
  const inbox = new URL('/mail', process.env.AUTH_E2E_CONTROL);
  inbox.searchParams.set('email', email);
  const { proofUrl } = await (await fetch(inbox)).json() as { proofUrl?: string };
  if (!proofUrl || new URL(proofUrl).origin !== origin()) throw new Error('Missing local confirmation email');
  await protectArtifacts([proofUrl, new URLSearchParams(new URL(proofUrl).hash.slice(1)).get('token')!]);
  await phone.goto(proofUrl);
  await phone.getByRole('heading', { name: heading, exact: true }).waitFor();
  await phone.getByRole('button', { name: '确认', exact: true }).click();
  await phone.getByText('邮箱已确认，请回到发起申请的页面继续。').waitFor();
  expect(await (await phone.request.get(origin() + '/api/v1/auth/get-session')).json()).toBeNull();
}

test('two verified registration requests for one mailbox leave only the winning browser signed in', { timeout: 155000 }, async () => {
  const email = 'racing-registration@example.test';
  const first = surface().page();
  const other = await first.context().browser()!.newContext();
  async function start(page: Page) {
    await page.goto(origin() + '/login');
    await page.getByLabel('邮箱', { exact: true }).fill(email);
    await page.getByRole('button', { name: '继续', exact: true }).click();
    await page.getByLabel('邀请码').fill('ABCDEFGH');
    await page.getByRole('button', { name: '发送验证邮件', exact: true }).click();
    await page.getByRole('heading', { name: '验证注册邮箱' }).waitFor();
  }
  async function verify(page: Page) {
    const mail = await page.context().newPage();
    try { await confirmMail(mail, email, '确认注册邮箱'); }
    finally { await mail.close(); }
    await page.getByRole('heading', { name: '设置登录方式' }).waitFor();
  }
  try {
    await isolate(other);
    const second = await other.newPage();
    await start(first);
    await verify(first);
    await start(second);
    // The second request's own mail is subject to the shared 60-second cooldown.
    await second.getByText(/本次申请还未发信/).waitFor();
    const resent = second.waitForResponse(r => r.url().endsWith('/resend'));
    await second.getByRole('button', { name: '重新发送邮件', exact: true }).click({timeout:75000});
    expect((await resent).status()).toBe(200);
    await verify(second);
    const password = crypto.randomUUID();
    await protectArtifacts([password]);
    await first.getByLabel('昵称').fill('Concurrent registration');
    await first.locator('#password').fill(password);
    await first.locator('#confirmPassword').fill(password);
    await first.getByRole('button', { name:'设置密码并注册' }).click();
    await first.waitForURL('**/settings');
    await second.getByRole('heading', { name:'注册或登录' }).waitFor({timeout:20000});
    expect(await second.locator('#password').count()).toBe(0);
    expect(await second.getByRole('button', {name:'创建 Passkey'}).count()).toBe(0);
    const session = (page: Page) => page.request.get(origin() + '/api/v1/auth/get-session').then(r => r.json());
    expect((await session(first)).user.email).toBe(email);
    expect(await session(second)).toBeNull();
  } finally { await other.close(); }
});

test('email changes confirm both mailboxes on a phone and finish in the requesting sudo session', async (fixture) => {
  const account = await createVerifiedAccount(fixture, 'profile', 'profileOtp');
  const path = '/settings/security/email';
  await unlockPersonalSudo(fixture, account, path);
  const page = surface().page();
  const phoneContext = await surface().context().browser()!.newContext({ viewport: { width: 390, height: 844 } });
  try {
    await isolate(phoneContext);
    const phone = await phoneContext.newPage();
    await page.getByLabel('新邮箱').fill('replacement@example.test');
    const started = responseFor(/\/security\/email-changes$/, 'POST');
    await page.getByRole('button', { name: '发起换绑', exact: true }).click();
    expect((await started).status).toBe(200);
    await confirmMail(phone, account.username, '确认更换登录邮箱');
    await confirmMail(phone, 'replacement@example.test', '确认更换登录邮箱');
    await page.reload();
    const commit = page.getByRole('button', { name: '提交换绑', exact: true });
    await commit.waitFor();
    const finished = responseFor(/\/email-changes\/[^/]+\/commit$/, 'POST');
    await commit.click();
    expect((await finished).status).toBe(200);
    await page.getByRole('button', { name: '验证身份', exact: true }).waitFor();
    const session = await (await page.request.get(origin() + '/api/v1/auth/get-session')).json();
    expect(session.user.email).toBe('replacement@example.test');
  } finally { await phoneContext.close(); }
});

test('virtual WebAuthn replaces lost passkeys after a separate browser confirms the mailbox', async fixture => {
  const account = await createVerifiedAccount(fixture, 'passkey', 'passkeyOtp');
  const original = await virtualAuthenticator();
  await registerPasskey(fixture, account, '原钥匙');
  const recoveryCode = authSecuritySecrets.mfaBackupCode;
  if (!recoveryCode) throw new Error('Missing one-time code delivery');
  const page = surface().page();
  await fixture.app.open('/settings/security/password');
  await page.getByRole('button', { name: '验证身份', exact: true }).click();
  await page.getByRole('button', { name: '使用 Passkey 验证', exact: true }).click();
  await page.getByRole('button', { name: '删除密码', exact: true }).click();
  await page.getByRole('button', { name: '确认删除密码', exact: true }).click();
  await page.getByRole('button', { name: '验证身份', exact: true }).waitFor();
  await original.cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId: original.authenticatorId });
  await surface().context().clearCookies();
  await page.goto(origin() + '/recover');
  await page.getByLabel('邮箱', {exact:true}).fill(account.username);
  const sent = responseFor(/\/passkey-recovery\/requests$/, 'POST');
  await page.getByRole('button', { name:'发送找回邮件' }).click();
  expect((await sent).status).toBe(200);
  const phoneContext = await surface().context().browser()!.newContext({viewport:{width:390,height:844}});
  try {
    await isolate(phoneContext);
    await confirmMail(await phoneContext.newPage(), account.username, '确认找回 Passkey');
    await page.getByLabel('恢复码', {exact:true}).fill(recoveryCode);
    await page.getByRole('button', {name:'使用恢复码'}).click();
    await page.getByRole('button', {name:'绑定新 Passkey'}).waitFor();
    expect(await (await page.request.get(origin() + '/api/v1/auth/get-session')).json()).toBeNull();
    await virtualAuthenticator();
    await page.getByRole('button', {name:'绑定新 Passkey'}).click();
    await page.waitForURL('**/login');
    await hideRevealedCodes();
    expect(await (await page.request.get(origin() + '/api/v1/auth/get-session')).json()).toBeNull();
    const login = responseFor(/\/passkey\/verify-authentication$/, 'POST');
    await page.getByRole('button', {name:'使用 Passkey 登录'}).click();
    const {backupCodes} = await (await login).json<{backupCodes:string[]}>();
    expect(backupCodes.length).toBe(10);
    await protectArtifacts(backupCodes);
    await page.getByText('我已保存这些恢复码，知道关闭此页面后将无法再次查看。').click();
    await page.getByRole('button', {name:'完成设置'}).click();
    await page.waitForURL('**/settings');
    expect((await (await page.request.get(origin() + '/api/v1/auth/get-session')).json()).user.email).toBe(account.username);
  } finally { await phoneContext.close(); }
});

test('virtual WebAuthn creates a first passkey after confirming the registration link in the same browser', async fixture => {
  const account = credentials.user('passkey');
  const { app, screen } = fixture;
  await app.open('/login');
  await virtualAuthenticator();
  await selectEmail(screen, account.username);
  await hideRevealedCodes();
  await screen.getByLabel('邀请码').fill('ABCDEFGH');
  const sent = responseFor(/\/registration\/requests$/, 'POST');
  await screen.getByRole('button', '发送验证邮件', {exact:true}).click();
  expect((await sent).status).toBe(200);
  const page = surface().page();
  const confirmation = await surface().context().newPage();
  try { await confirmMail(confirmation, account.username, '确认注册邮箱'); }
  finally { await confirmation.close(); }
  const registered = responseFor(/\/passkey\/verify-registration$/, 'POST');
  await page.getByRole('button', {name:'创建 Passkey', exact:true}).click();
  const result = await registered;
  expect(result.status).toBe(200);
  const {backupCodes} = await result.json<{backupCodes:string[]}>();
  expect(backupCodes.length).toBe(10);
  await protectArtifacts(backupCodes);
  await page.getByText('我已保存这些恢复码，知道关闭此页面后将无法再次查看。').click();
  await page.getByRole('button', {name:'完成设置'}).click();
  await page.waitForURL('**/settings');
  await page.getByRole('button', {name:'退出登录'}).click();
  await selectEmail(screen, account.username);
  await expect(screen.getByText('无法使用 Passkey？')).toBeVisible();
  expect(await page.locator('#password').count()).toBe(0);
  await page.getByRole('button', {name:'使用 Passkey 登录'}).click();
  await page.waitForURL('**/settings');
});

test('a migrated account receives its new recovery codes only on the first completed login', async fixture => {
  const account = await createVerifiedAccount(fixture, 'mfa', 'mfaOtp');
  await enrollTotp(fixture, account, {rejectWrong:false});
  const replaced = await fetch(process.env.AUTH_E2E_CONTROL + '/legacy-recovery-group', {method:'POST'});
  expect(replaced.status).toBe(200);
  const {unused} = await replaced.json() as {unused:string[]};
  authSecuritySecrets.mfaBackupCode = unused[0];
  const page = surface().page();
  await page.getByRole('button', {name:'退出登录'}).click();
  await signIn(fixture, account);
  await hideRevealedCodes();
  expect(await page.getByRole('heading',{name:'保存备用恢复码'}).count()).toBe(0);
  await page.getByRole('tab',{name:'备用恢复码'}).click();
  await fixture.browser.locator('#twoFactorCode').fill(secrets.get('mfaBackupCode'));
  const issued = responseFor(/\/two-factor\/verify-backup-code$/, 'POST');
  await page.locator('form#two-factor-challenge button[type="submit"]').click();
  const {backupCodes} = await (await issued).json<{backupCodes:string[]}>();
  expect(backupCodes.length).toBe(10);
  await protectArtifacts(backupCodes);
  await page.getByText('我已保存这些恢复码，知道关闭此页面后将无法再次查看。').click();
  await page.getByRole('button',{name:'完成设置'}).click();
  await page.waitForURL('**/settings/security/two-factor');
  await page.getByRole('button',{name:'退出登录'}).click();
  await signIn(fixture, account);
  await page.getByRole('tab',{name:'备用恢复码'}).click();
  authSecuritySecrets.mfaBackupCode = unused[1];
  await fixture.browser.locator('#twoFactorCode').fill(secrets.get('mfaBackupCode'));
  const refused = responseFor(/\/two-factor\/verify-backup-code$/, 'POST');
  await page.locator('form#two-factor-challenge button[type="submit"]').click();
  expect((await refused).status).toBe(401);
  authSecuritySecrets.mfaBackupCode = backupCodes[0];
  await fixture.browser.locator('#twoFactorCode').fill(secrets.get('mfaBackupCode'));
  const second = responseFor(/\/two-factor\/verify-backup-code$/, 'POST');
  await page.locator('form#two-factor-challenge button[type="submit"]').click();
  expect('backupCodes' in await (await second).json<Record<string, unknown>>()).toBe(false);
  await page.waitForURL('**/settings/security/two-factor');
  await page.goto(origin() + '/settings/security/recovery-codes');
  await page.getByText(/剩余 9 枚恢复码/).waitFor();
});

for (const exposed of [false, true]) {
  test(`legacy mailbox confirmation ${exposed ? 'starts a forced reset without a session' : 'signs in the originating browser'}`, async fixture => {
    const account = await createVerifiedAccount(fixture, 'profile', 'profileOtp');
    const page = surface().page();
    const session = async () => (await page.request.get(origin() + '/api/v1/auth/get-session')).json();
    const original = (await session()).user.id;
    await page.getByRole('button', { name: '退出登录' }).click();
    const control = process.env.AUTH_E2E_CONTROL;
    expect((await fetch(control + '/legacy-mailbox', { method: 'POST' })).status).toBe(204);
    if (exposed) expect((await fetch(control + '/password-corpus', { method: 'POST', body: JSON.stringify({ mode: 'exposed' }) })).status).toBe(204);
    await selectEmail(fixture.screen, account.username);
    await fixture.browser.locator('#password').fill(account.password);
    await fixture.screen.getByRole('button', '登录', { exact: true }).click();
    await page.getByRole('heading', { name: '验证登录邮箱', exact: true }).waitFor();
    expect(await session()).toBeNull();
    const phone = await surface().context().browser()!.newContext();
    try {
      await isolate(phone);
      await confirmMail(await phone.newPage(), account.username, '验证登录邮箱');
      if (exposed) {
        await page.getByRole('heading', { name: '邮件已发送' }).waitFor();
        expect(await session()).toBeNull();
      } else {
        await page.waitForURL('**/settings');
        expect((await session()).user.id).toBe(original);
      }
    } finally { await phone.close(); }
  });
}
