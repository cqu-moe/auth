import { waitForPasswordQuotaWindow } from '../src/test-utils/rate-limit-window';
import { selectEmail } from './auth-fixture';
import { test, beforeEach, afterEach } from '@e2e-dev/web';
import { expect, credentials, secrets } from 'e2e';
import { authWebEngine } from '../e2e.config';
import { verifiedAccount, signIn, sessionState, protectArtifacts, enrollTotp, unlockPersonalSudo, completeAuthenticationDialog, hideRevealedCodes } from './auth-fixture';
import { registerPasskey, securityOverview, virtualAuthenticator } from './recovery-fixture';
import { request, responseFor, saveCookies, surface } from './admin-fixture';
import { TURNSTILE_SCRIPT_URL, fulfillTurnstileFixture, turnstileHeaders } from './turnstile.mjs';
import { surfaceOf } from '@e2e-dev/web';
import { authSecuritySecrets } from './secret-holder';

let unexpected: string[];

beforeEach(async ({ browser }) => {
  unexpected = [];
  const allowed = new URL(process.env.AUTH_E2E_URL!).origin;
  await browser.route('**/*', async route => {
    const url = new URL(route.request.url);
    if (`${url.origin}${url.pathname}` === TURNSTILE_SCRIPT_URL) return await fulfillTurnstileFixture(route);
    if (url.origin !== allowed) {
      unexpected.push(url.origin);
      await route.abort();
    } else await route.continue();
  });
});

afterEach(async () => { expect(unexpected).toEqual([]); });

test('profile persists after reload and the email-change task is locked behind personal sudo', async ({ app, screen, browser }) => {
  const account = await verifiedAccount({ app, screen, browser }, 'profile');
  const fixture = { app, screen, browser };

  await app.open('/settings');
  await screen.getByRole('button', '修改昵称', { exact: true }).click();
  await screen.getByLabel('昵称').fill('资料保存后');
  await screen.getByRole('button', '保存', { exact: true }).click();
  await expect(screen.getByText('昵称已更新')).toBeVisible();
  await browser.reload();
  await expect(screen.getByText('资料保存后')).toBeVisible();

  // The legacy bookmark normalizes to the formal task, which the parent gate locks first.
  await app.open('/settings/email');
  await expect(browser).toHaveURL(/\/settings\/security\/email$/);
  await expect(screen.getByRole('button', '验证身份', { exact: true })).toBeVisible();
  const deniedOverview = await browser.evaluate(async () => {
    const response = await fetch('/api/v1/auth/security/overview', { cache: 'no-store' });
    return { status: response.status, code: (await response.json()).code ?? null };
  });
  expect(deniedOverview).toEqual({ status: 403, code: 'SUDO_REQUIRED' });
  expect((await request('/api/v1/auth/security/email-changes', 'POST', { newEmail: credentials.user('profileNew').username })).status).toBe(403);

  await screen.getByRole('button', '验证身份', { exact: true }).click();
  await completeAuthenticationDialog(fixture, account);
  await expect(screen.getByRole('heading', '登录邮箱', { exact: true })).toBeVisible();

  // The grant is a fixed fifteen-minute window on this session; a reload inside
  // it keeps the task unlocked.
  const grant = await request('/api/v1/auth/security/status?purpose=sudo');
  expect(grant.status).toBe(200);
  const remaining = Date.parse(grant.body.expiresAt) - Date.now();
  expect(remaining).toBeGreaterThan(0);
  expect(remaining).toBeLessThanOrEqual(15 * 60 * 1000);
  await browser.reload();
  await expect(browser).toHaveURL(/\/settings\/security\/email$/);
  await expect(screen.getByRole('heading', '登录邮箱', { exact: true })).toBeVisible();

  // Another browser that independently signs in as the same account holds a
  // session but no sudo for this account, so it cannot start or read the flow.
  const otherLogin = await fetch(`${process.env.AUTH_E2E_CONTROL}/real-session`, {
    method: 'POST', body: JSON.stringify({ email: account.username }),
  });
  expect(otherLogin.status).toBe(200);
  const { cookies: otherCookies } = await otherLogin.json() as { cookies: Array<{ name: string; value: string }> };
  await protectArtifacts(otherCookies.map(cookie => cookie.value));
  const stranger = await surfaceOf(authWebEngine)!.context().browser()!.newContext();
  try {
    await stranger.addCookies(otherCookies.map(cookie => ({ ...cookie, url: process.env.AUTH_E2E_URL })));
    const strangerSession = await stranger.request.get(new URL('/api/v1/auth/get-session', process.env.AUTH_E2E_URL!).href);
    expect((await strangerSession.json()).user.email).toBe(account.username);
    const strangerStart = await stranger.request.post(new URL('/api/v1/auth/security/email-changes', process.env.AUTH_E2E_URL!).href, {
      headers: { origin: process.env.AUTH_E2E_URL!, 'content-type': 'application/json' }, data: { newEmail: credentials.user('profileNew').username },
    });
    expect(strangerStart.status()).toBe(403);
    const strangerOverview = await stranger.request.get(new URL('/api/v1/auth/security/overview', process.env.AUTH_E2E_URL!).href);
    expect(strangerOverview.status()).toBe(403);
    const strangerRead = await stranger.request.get(new URL('/api/v1/auth/flows/00000000-0000-4000-8000-000000000000', process.env.AUTH_E2E_URL!).href);
    expect(strangerRead.status()).toBe(400);
  } finally {
    await stranger.close();
  }

  expect(await sessionState(browser)).toEqual({ status: 200, email: account.username });
});

test('password recovery binds to the opening browser, rejects invalid, expired and reused links, and revokes old sessions', async ({ app, screen, browser }) => {
  const surface = surfaceOf(authWebEngine)!;
  const context = surface.context();
  const other = await verifiedAccount({ app, screen, browser }, 'profile');
  await context.clearCookies();
  const account = await verifiedAccount({ app, screen, browser }, 'reset');
  const origin = new URL(process.env.AUTH_E2E_URL!).origin;
  const oldCookies = await context.cookies();
  const resetUrl = async (previous?: string, email = account.username) => {
    for (let attempt = 0; attempt < 50; attempt++) {
      const response = await fetch(`${process.env.AUTH_E2E_CONTROL}/mail?email=${encodeURIComponent(email)}`);
      const mail = await response.json() as { resetUrl?: string };
      if (mail.resetUrl && mail.resetUrl !== previous) return mail.resetUrl;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error('Application reset email was not delivered');
  };
  const requestReset = async () => {
    await app.open('/recover');
    await screen.getByLabel('邮箱').fill(account.username);
    await screen.getByRole('button', '发送找回邮件').click();
    await expect(screen.getByRole('heading', '邮件已发送', { exact: true })).toBeVisible();
    return await resetUrl();
  };
  const tokenFrom = (url: string) => /\/reset-password\/([^?]+)/.exec(new URL(url).pathname + new URL(url).search)?.[1];
  const newPassword = credentials.user('resetNew').password;

  await app.open('/recover?token=invalid.token.value');
  await expect(screen.getByRole('heading', '继续重置密码', { exact: true })).toBeVisible();
  // Merely opening the link shows no password form.
  await expect(browser.locator('#password')).toHaveCount(0);
  await screen.getByRole('button', '继续', { exact: true }).click();
  await expect(screen.getByText('链接无效')).toBeVisible();
  await expect(browser.locator('#password')).toHaveCount(0);

  const expiredUrl = await requestReset();
  const expiredToken = tokenFrom(expiredUrl);
  if (!expiredToken) throw new Error('Captured reset link had no token');
  const expired = await fetch(`${process.env.AUTH_E2E_CONTROL}/expire`, {
    method: 'POST', body: JSON.stringify({ type: 'reset-token', token: expiredToken }),
  });
  expect(expired.status).toBe(204);
  await surface.page().goto(expiredUrl, { waitUntil: 'commit' });
  await expect(browser).toHaveURL(/error=INVALID_TOKEN/);
  await expect(screen.getByText('链接无效')).toBeVisible();

  // The second context requests the link. The first context opens the mail.
  const requester = await context.browser()!.newContext();
  let validUrl: string;
  let validToken: string;
  try {
    const requestPath = '/api/v1/auth/request-password-reset';
    const otherTab = await context.newPage();
    const otherMail = await requester.request.post(new URL(requestPath, origin).href, {
      headers: { origin, ...turnstileHeaders(requestPath, origin) }, data: { email: other.username },
    });
    expect(otherMail.status()).toBe(200);
    await otherTab.goto(await resetUrl(undefined, other.username));
    await otherTab.getByRole('button', {name:'继续', exact:true}).click();
    await otherTab.getByRole('heading', {name:'设置新密码'}).waitFor();
    const sent = await requester.request.post(new URL(requestPath, origin).href, {
      headers: { origin, ...turnstileHeaders(requestPath, origin) },
      data: { email: account.username, redirectTo: '/recover' },
    });
    expect(sent.status()).toBe(200);
    validUrl = await resetUrl(expiredUrl);
    validToken = tokenFrom(validUrl)!;
    if (!validToken) throw new Error('Captured reset link had no token');
    await surface.page().goto(validUrl, { waitUntil: 'commit' });
    await expect(screen.getByRole('heading', '继续重置密码')).toBeVisible();
    expect(!surface.page().url().includes(validToken)).toBe(true);
    await surface.page().getByRole('link', { name: '跳到主要内容' }).press('Enter');
    expect(await surface.page().locator('main').evaluate(main => main === document.activeElement)).toBe(true);
    await expect(browser.locator('#password')).toHaveCount(0);
    await screen.getByRole('button', '继续', { exact: true }).click();
    await expect(screen.getByRole('heading', '设置新密码')).toBeVisible();
    // The two forms share browser cookies. Refresh must restore the tab's own form reference.
    await otherTab.reload();
    await otherTab.locator('#password').fill('Synthetic-tab-candidate-125');
    await otherTab.locator('#confirmPassword').fill('Synthetic-tab-candidate-125');
    await otherTab.getByRole('button', {name:'重置密码', exact:true}).click();
    await otherTab.getByText('此表单的重置授权已变更，请重新打开对应邮件').waitFor();
    await otherTab.close();
    const strangerPage = await requester.newPage();
    await strangerPage.goto(new URL('/recover', origin).href);
    const refused = await strangerPage.evaluate(async token => {
      const response = await fetch('/api/v1/auth/reset-password', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token, newPassword: 'stranger-candidate-password-125' }),
      });
      return { status: response.status, body: await response.json() as { code?: string } };
    }, validToken);
    expect(refused).toMatchObject({ status: 401, body: { code: 'PASSWORD_RESET_OPEN_REQUIRED' } });
  } finally {
    await requester.close();
  }

  await browser.reload();
  await expect(screen.getByRole('heading', '设置新密码')).toBeVisible();
  await browser.locator('#password').fill(newPassword);
  await browser.locator('#confirmPassword').fill(newPassword);
  await screen.getByRole('button', '重置密码').click();
  await expect(browser).toHaveURL(/login/);
  await context.clearCookies();
  await context.addCookies(oldCookies);
  await app.open('/settings');
  await expect(browser).toHaveURL(/login/);
  expect(await sessionState(browser)).toEqual({ status: 200, email: null });

  await context.clearCookies();
  await app.open('/login');
  await selectEmail(screen, account.username);
  await browser.locator('#password').fill(account.password);
  await screen.getByRole('button', '登录', { exact: true }).click();
  await expect(browser.locator('#login-error')).toBeVisible();
  await browser.locator('#password').fill(newPassword);
  await expect(browser.locator('#login-error')).toHaveCount(0);
  await screen.getByRole('button', '登录', { exact: true }).click();
  await expect(browser).toHaveURL(/\/settings/);

  // The used link cannot be replayed even in the browser that opened it.
  await surface.page().goto(new URL(`/recover?token=${encodeURIComponent(validToken)}`, origin).href, { waitUntil: 'commit' });
  await screen.getByRole('button', '继续', { exact: true }).click();
  await expect(screen.getByText('链接无效')).toBeVisible();
  await expect(browser.locator('#password')).toHaveCount(0);
});

test('normal TOTP replacement keeps the current session and existing recovery codes', async (fixture) => {
  const account = await verifiedAccount(fixture, 'mfa');
  await enrollTotp(fixture, account, { rejectWrong: false });
  const before = await sessionState(fixture.browser);
  await enrollTotp(fixture, account, { firstFactor: false, replacing: true });
  expect(await sessionState(fixture.browser)).toEqual(before);
  await fixture.screen.getByRole('button', '退出登录', { exact: true }).click();
  await signIn(fixture, account);
  await fixture.browser.locator('#twoFactorCode').fill(secrets.get('mfaTotp'));
  await fixture.screen.getByRole('button', '完成验证').click();
  await expect(fixture.browser).toHaveURL(/\/settings/);
});

test('TOTP enrollment rejects a wrong code, then backup-code reuse is rejected at login', async ({ app, screen, browser }) => {
  const account = await verifiedAccount({ app, screen, browser }, 'mfa');
  await enrollTotp({ app, screen, browser }, account);

  await screen.getByRole('button', '退出登录', { exact: true }).click();
  await expect(browser).toHaveURL(/login/);
  await app.open('/');
  const entryDocument = await browser.evaluate(() => performance.timeOrigin);
  await screen.getByRole('link', '登录', { exact: true }).click();
  await selectEmail(screen, account.username);
  await browser.locator('#password').fill(account.password);
  await screen.getByRole('button', '登录', { exact: true }).click();
  await expect(screen.getByRole('heading', '二次验证', { exact: true })).toBeVisible();
  // A full document navigation here tears down the painted form and brand shell.
  expect(await browser.evaluate(() => performance.timeOrigin)).toBe(entryDocument);
  await app.open('/two-factor');
  await expect(screen.getByRole('heading', '二次验证', { exact: true })).toBeVisible();
  const page = surface().page();
  const otp = page.locator('#twoFactorCode');
  await otp.focus();
  await page.keyboard.insertText('012 345');
  expect(await otp.inputValue()).toBe('012345');
  await browser.locator('#twoFactorCode').fill(secrets.get('wrongMfaTotp'));
  await screen.getByRole('button', '完成验证').click();
  await expect(screen.getByText('验证码不正确')).toBeVisible();
  await browser.locator('#twoFactorCode').fill(secrets.get('mfaTotp'));
  await screen.getByRole('button', '完成验证').click();
  await expect(browser).toHaveURL(/\/settings/);

  await screen.getByRole('button', '退出登录', { exact: true }).click();
  await signIn({ app, screen, browser }, account);
  await expect(screen.getByRole('heading', '二次验证', { exact: true })).toBeVisible();
  await screen.getByRole('tab', '备用恢复码', { exact: true }).click();
  await browser.locator('#twoFactorCode').fill(secrets.get('mfaBackupCode'));
  await screen.getByRole('button', '完成验证').click();
  await expect(browser).toHaveURL(/\/settings/);
  await screen.getByRole('button', '退出登录', { exact: true }).click();
  await signIn({ app, screen, browser }, account);
  await screen.getByRole('tab', '备用恢复码', { exact: true }).click();
  await browser.locator('#twoFactorCode').fill(secrets.get('mfaBackupCode'));
  await screen.getByRole('button', '完成验证').click();
  await expect(screen.getByText('备用恢复码无效或已使用')).toBeVisible();
  await expect(screen.getByRole('heading', '二次验证', { exact: true })).toBeVisible();
  expect(await sessionState(browser)).toEqual({ status: 200, email: null });
});

test('virtual WebAuthn completes registration, login and step-up while cancellation creates no session', async ({ app, screen, browser }) => {
  const account = await verifiedAccount({ app, screen, browser }, 'passkey');
  const fixture = { app, screen, browser };
  const surface = surfaceOf(authWebEngine)!;
  const cdp = await surface.context().newCDPSession(surface.page());
  await cdp.send('WebAuthn.enable');
  const authenticatorOptions = {
    protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true,
    isUserVerified: true, automaticPresenceSimulation: true, defaultBackupEligibility: true, defaultBackupState: true,
  } as const;
  const active = await cdp.send('WebAuthn.addVirtualAuthenticator', { options: authenticatorOptions });
  const cdpProbe = await surface.page().evaluate(async () => {
    try {
      await navigator.credentials.create({
        publicKey: {
          challenge: crypto.getRandomValues(new Uint8Array(32)),
          rp: { id: location.hostname, name: 'CDP capability probe' },
          user: { id: crypto.getRandomValues(new Uint8Array(16)), name: 'probe@example.test', displayName: 'Probe' },
          pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
          authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
          timeout: 5000,
        },
      });
      return 'ok';
    } catch (error) {
      return `${(error as DOMException).name}: ${(error as DOMException).message}`;
    }
  });
  if (cdpProbe !== 'ok') throw new Error(`CDP WebAuthn capability probe failed: ${cdpProbe}`);
  await cdp.send('WebAuthn.clearCredentials', { authenticatorId: active.authenticatorId });

  await unlockPersonalSudo(fixture, account, '/settings/security/two-factor');
  await hideRevealedCodes();
  await screen.getByRole('button', '添加 Passkey', { exact: true }).click();
  const editor = screen.getByRole('dialog', '添加 Passkey', { exact: true });
  await editor.getByLabel('名称', { exact: true }).fill('E2E 虚拟密钥');
  const registrationResponsePromise = browser.waitForResponse(/\/api\/v1\/auth\/passkey\/verify-registration($|\?)/);
  await editor.getByRole('button', '添加并保存', { exact: true }).click();
  const registrationResponse = await registrationResponsePromise;
  expect(registrationResponse.status).toBe(200);
  const registration = await registrationResponse.json<{ backupCodes?: string[]; sessionRotated?: boolean }>();
  expect({ rotated: registration.sessionRotated, delivered: registration.backupCodes?.length }).toEqual({ rotated: true, delivered: 10 });
  authSecuritySecrets.mfaBackupCode = registration.backupCodes![0]!;
  await protectArtifacts(registration.backupCodes!);
  await expect(screen.getByRole('heading', '保存备用恢复码', { exact: true })).toBeVisible();
  await screen.getByText('我已保存这些恢复码，知道关闭此页面后将无法再次查看。').click();
  const deliveryDone = screen.getByRole('button', '完成设置', { exact: true });
  await expect(deliveryDone).toBeEnabled();
  await deliveryDone.click();
  await expect(screen.getByRole('heading', '保存备用恢复码', { exact: true })).toBeHidden();
  await expect(screen.getByRole('button', '验证身份', { exact: true })).toBeVisible();
  const stored = await cdp.send('WebAuthn.getCredentials', { authenticatorId: active.authenticatorId });
  expect(stored.credentials.length).toBe(1);

  await screen.getByRole('button', '退出登录', { exact: true }).click();
  await expect(browser).toHaveURL(/login/);
  await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId: active.authenticatorId });
  const pending = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { ...authenticatorOptions, transport: 'usb', automaticPresenceSimulation: false },
  });
  await cdp.send('WebAuthn.addCredential', {
    authenticatorId: pending.authenticatorId, credential: stored.credentials[0]!,
  });
  await screen.getByRole('button', '使用 Passkey 登录').click();
  // CDP has no explicit ceremony-cancel command, and removing a disconnected
  // authenticator leaves the pending request unresolved. A real navigation away
  // aborts the browser ceremony; the assertions below prove it created nothing.
  await app.open('/login');
  await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId: pending.authenticatorId });
  await expect(screen.getByRole('button', '使用 Passkey 登录')).toBeVisible();
  expect(await sessionState(browser)).toEqual({ status: 200, email: null });

  const usable = await cdp.send('WebAuthn.addVirtualAuthenticator', { options: authenticatorOptions });
  await cdp.send('WebAuthn.addCredential', {
    authenticatorId: usable.authenticatorId, credential: stored.credentials[0]!,
  });
  await screen.getByRole('button', '使用 Passkey 登录').click();
  await expect(browser).toHaveURL(/\/settings/);
  expect(await sessionState(browser)).toEqual({ status: 200, email: account.username });

  // A fresh Passkey session may open personal sudo with the same key.
  await app.open('/settings/security/two-factor');
  await expect(screen.getByRole('button', '验证身份', { exact: true })).toBeVisible();
  await screen.getByRole('button', '验证身份', { exact: true }).click();
  await expect(screen.getByRole('heading', '验证身份后继续', { exact: true })).toBeVisible();
  // The gate's password step is offered first; the owner may skip straight to the key.
  await expect(screen.getByLabel('当前密码')).toBeVisible();
  const stepUp = browser.waitForResponse(/\/api\/v1\/auth\/security\/passkey\/complete$/);
  await screen.getByRole('button', '使用 Passkey 验证').click();
  expect((await stepUp).status).toBe(200);
  await expect(screen.getByRole('heading', '设置二次验证', { exact: true })).toBeVisible();
  await expect(screen.getByRole('list', '已添加的 Passkey').getByText('E2E 虚拟密钥', { exact: true })).toBeVisible();
  const overview = await request('/api/v1/auth/security/overview');
  expect({ status: overview.status, passkeys: overview.body.data.passkeyCount, totp: overview.body.data.totpEnabled, remaining: overview.body.data.recoveryCodesRemaining })
    .toEqual({ status: 200, passkeys: 1, totp: false, remaining: 10 });

  // Keep the first key registered while a second physical authenticator is added.
  await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId: usable.authenticatorId });
  await cdp.send('WebAuthn.addVirtualAuthenticator', { options: authenticatorOptions });
  await registerPasskey(fixture, account, '备用钥匙');
  await screen.getByRole('button', '重命名 备用钥匙').click();
  const rename = screen.getByRole('dialog', '重命名 Passkey');
  await rename.getByLabel('名称').fill('旅行钥匙');
  await rename.getByRole('button', '保存名称').click();
  await expect(screen.getByRole('list', '已添加的 Passkey').getByText('旅行钥匙')).toBeVisible();
  const activity = await request('/api/v1/auth/security/events');
  expect(activity.body.data[0].type).toBe('passkey_changed');
  const removal = responseFor(/\/passkey\/delete-passkey$/, 'POST');
  await screen.getByRole('button', '删除 旅行钥匙').click();
  await screen.getByRole('dialog', '删除 Passkey').getByRole('button', '确认删除').click();
  expect((await removal).status).toBe(200);
  await expect(screen.getByRole('button', '验证身份', { exact: true })).toBeVisible();
});

test('personal sudo and administrator purpose cannot be restored by session renewal', async ({ app, screen, browser }) => {
  const account = await verifiedAccount({ app, screen, browser }, 'recent');
  const denied = await browser.evaluate(async () => {
    const response = await fetch('/api/v1/auth/passkey/generate-register-options');
    const body = await response.json();
    return { status: response.status, code: body?.code ?? null };
  });
  expect(denied).toEqual({ status: 403, code: 'SUDO_REQUIRED' });
  const lockedOverview = await request('/api/v1/auth/security/overview');
  expect({ status: lockedOverview.status, code: lockedOverview.body.code }).toEqual({ status: 403, code: 'SUDO_REQUIRED' });

  await enrollTotp({ app, screen, browser }, account);

  const expired = await fetch(`${process.env.AUTH_E2E_CONTROL}/expire`, {
    method: 'POST', body: JSON.stringify({ type: 'recent-auth', email: account.username, purpose: 'mfa' }),
  });
  expect(expired.status).toBe(204);
  const renewed = await browser.evaluate(async () => {
    const session = await fetch('/api/v1/auth/get-session');
    const body = await session.json();
    const status = await fetch('/api/v1/auth/security/status?purpose=sudo');
    const proof = await status.json();
    const sensitive = await fetch('/api/v1/auth/passkey/generate-register-options');
    const rejection = await sensitive.json();
    const overview = await fetch('/api/v1/auth/security/overview', { cache: 'no-store' });
    return { session: session.status, email: body?.user?.email ?? null, proof,
      rejection: { status: sensitive.status, code: rejection?.code ?? null }, overview: overview.status };
  });
  expect(renewed).toEqual({
    session: 200, email: account.username,
    // `strong` is recorded only by a completed second-factor *login*. This
    // session was opened with a password alone, so no admin proof exists yet.
    proof: { expiresAt: null, methods: ['password', 'totp'], strong: false, verified: false },
    rejection: { status: 403, code: 'SUDO_REQUIRED' }, overview: 403,
  });

  const promotion = await fetch(`${process.env.AUTH_E2E_CONTROL}/promote-admin`, {
    method: 'POST', body: JSON.stringify({ email: account.username }),
  });
  expect(promotion.status).toBe(204);
  const protectedOperation = () => browser.evaluate(async () => {
    const response = await fetch('/api/v1/auth/admin/reset-authentication', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userId: '00000000-0000-0000-0000-000000000000' }),
    });
    const body = await response.json();
    return { status: response.status, message: body?.message ?? null };
  });
  // The role was granted without a second-factor login, and the first factor
  // rotated the session. Administrative admission therefore stays closed even
  // though this is the same signed-in browser that just enrolled the factor.
  expect(await protectedOperation()).toEqual({ status: 403, message: '管理功能需要强认证' });
  await app.open('/admin');
  await expect(screen.getByRole('heading', '验证管理身份', { exact: true })).toBeVisible();
  await screen.getByRole('button', '验证并进入', { exact: true }).click();
  await screen.getByLabel('当前密码').fill(account.password);
  await screen.getByRole('button', '验证并继续', { exact: true }).click();
  await browser.locator('#recent-code').fill(secrets.get('mfaTotp'));
  await screen.getByRole('button', '验证并继续', { exact: true }).click();
  await expect(screen.getByRole('heading', '用户管理', { exact: true })).toBeVisible();
  expect(await protectedOperation()).toEqual({ status: 404, message: '用户不存在' });

  // Administrative admission is session-long; expiring it closes every admin
  // page again although the session itself is still renewed.
  const strongExpired = await fetch(`${process.env.AUTH_E2E_CONTROL}/expire`, {
    method: 'POST', body: JSON.stringify({ type: 'recent-auth', email: account.username, purpose: 'strong' }),
  });
  expect(strongExpired.status).toBe(204);
  const strongRenewed = await browser.evaluate(async () => {
    const session = await fetch('/api/v1/auth/get-session');
    const body = await session.json();
    const status = await fetch('/api/v1/auth/security/status?purpose=admin');
    const proof = await status.json();
    return { session: session.status, email: body?.user?.email ?? null, proof: { strong: proof.strong, verified: proof.verified } };
  });
  expect(strongRenewed).toEqual({ session: 200, email: account.username, proof: { strong: false, verified: true } });
  expect(await protectedOperation()).toEqual({ status: 403, message: '管理功能需要强认证' });
  await app.open('/admin');
  await expect(screen.getByRole('heading', '验证管理身份', { exact: true })).toBeVisible();
  await screen.getByRole('button', '验证并进入', { exact: true }).click();
  await screen.getByLabel('当前密码').fill(account.password);
  await screen.getByRole('button', '验证并继续', { exact: true }).click();
  await browser.locator('#recent-code').fill(secrets.get('mfaTotp'));
  await screen.getByRole('button', '验证并继续', { exact: true }).click();
  await expect(screen.getByRole('heading', '用户管理', { exact: true })).toBeVisible();

  const adminExpired = await fetch(`${process.env.AUTH_E2E_CONTROL}/expire`, {
    method: 'POST', body: JSON.stringify({ type: 'recent-auth', email: account.username, purpose: 'admin' }),
  });
  expect(adminExpired.status).toBe(204);
  const adminRenewed = await browser.evaluate(async () => {
    const session = await fetch('/api/v1/auth/get-session');
    const body = await session.json();
    const status = await fetch('/api/v1/auth/security/status?purpose=admin');
    const proof = await status.json();
    const sensitive = await fetch('/api/v1/auth/admin/reset-authentication', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userId: '00000000-0000-0000-0000-000000000000' }),
    });
    const rejection = await sensitive.json();
    return { session: session.status, email: body?.user?.email ?? null, proof, rejection: { status: sensitive.status, message: rejection?.message ?? null } };
  });
  expect(adminRenewed).toEqual({
    session: 200, email: account.username, proof: { expiresAt: null, methods: ['password', 'totp'], strong: true, verified: false },
    rejection: { status: 403, message: '请重新验证身份后继续' },
  });
});

test('password change and whole-device logout invalidate restored interactive cookies', async ({ app, screen, browser }) => {
  const account = await verifiedAccount({ app, screen, browser }, 'revoke');
  const context = surfaceOf(authWebEngine)!.context();
  const fixture = { app, screen, browser };
  const otherLogin = await fetch(`${process.env.AUTH_E2E_CONTROL}/real-session`, {
    method: 'POST', body: JSON.stringify({ email: account.username }),
  });
  expect(otherLogin.status).toBe(200);
  const { cookies } = await otherLogin.json() as { cookies: Array<{ name: string; value: string }> };
  const otherSession = cookies.map(cookie => ({ ...cookie, url: process.env.AUTH_E2E_URL }));
  expect(otherSession.length).toBeGreaterThan(0);

  await unlockPersonalSudo(fixture, account, '/settings/security/password');
  await expect(screen.getByRole('heading', '登录密码', { exact: true })).toBeVisible();
  await browser.locator('#new-password').fill(credentials.user('revokeNew').password);
  await browser.locator('#repeat-password').fill(credentials.user('revokeNew').password);
  const changed = responseFor(/\/api\/v1\/auth\/change-password$/, 'POST');
  await screen.getByRole('button', '修改密码', { exact: true }).click();
  expect((await changed).status).toBe(200);
  await expect(screen.getByRole('button', '验证身份', { exact: true })).toBeVisible();
  await context.clearCookies();
  await context.addCookies(otherSession);
  await app.open('/settings');
  await expect(browser).toHaveURL(/login/);
  expect(await sessionState(browser)).toEqual({ status: 200, email: null });

  await context.clearCookies();
  await signIn({ app, screen, browser }, credentials.user('revokeNew'));
  await expect(browser).toHaveURL(/\/settings/);
  const secondSession = await context.cookies();
  await unlockPersonalSudo(fixture, credentials.user('revokeNew'), '/settings/security/devices');
  await expect(screen.getByRole('heading', '登录设备', { exact: true })).toBeVisible();
  await expect(browser.locator('#login-devices li')).toHaveCount(2);
  await screen.getByRole('button', '退出全部设备（包括当前设备）').click();
  await screen.getByRole('dialog', '退出全部设备？', { exact: true }).getByRole('button', '确认退出').click();
  await expect(browser).toHaveURL(/login/);
  await context.clearCookies();
  await context.addCookies(secondSession);
  await app.open('/settings');
  await expect(browser).toHaveURL(/login/);
  expect(await sessionState(browser)).toEqual({ status: 200, email: null });
});

test('password login under a corpus outage still requires TOTP, then a confirmed breach opens email recovery', async ({ app, screen, browser }) => {
  const fixture = { app, screen, browser };
  const account = await verifiedAccount(fixture, 'mfa');
  await enrollTotp(fixture, account);
  const corpus = async (mode: string) => {
    const response = await fetch(`${process.env.AUTH_E2E_CONTROL}/password-corpus`, { method: 'POST', body: JSON.stringify({ mode }) });
    expect(response.status).toBe(204);
  };
  await screen.getByRole('button', '退出登录', { exact: true }).click();
  await signIn(fixture, account);
  await browser.locator('#twoFactorCode').fill(secrets.get('mfaTotp'));
  await screen.getByRole('button', '完成验证').click();
  await expect(browser).toHaveURL(/\/settings/);
  await screen.getByRole('button', '退出登录', { exact: true }).click();
  await corpus('offline');
  await signIn(fixture, account);
  await expect(screen.getByRole('heading', '二次验证', { exact: true })).toBeVisible();
  expect((await sessionState(browser)).email).toBeNull();
  await browser.locator('#twoFactorCode').fill(secrets.get('mfaTotp'));
  await screen.getByRole('button', '完成验证').click();
  await expect(browser).toHaveURL(/\/settings/);
  await screen.getByRole('button', '退出登录', { exact: true }).click();
  await corpus('exposed');
  await app.open('/login');
  await selectEmail(screen, account.username);
  await browser.locator('#password').fill(account.password);
  await screen.getByRole('button', '登录', { exact: true }).click();
  await expect(browser).toHaveURL(/\/recover/);
  await expect(screen.getByRole('heading', '邮件已发送', { exact: true })).toBeVisible();
  expect((await sessionState(browser)).email).toBeNull();
  await expect(screen.getByText('当前密码已出现在泄露库中，请通过邮件重置密码')).toBeVisible();
  const mail = await fetch(`${process.env.AUTH_E2E_CONTROL}/mail?` + new URLSearchParams({ email: account.username }));
  expect(Boolean((await mail.json() as { resetUrl: string | null }).resetUrl)).toBe(true);
});

test('a correct password submitted after the account quota shows a wait and keeps the other browser signed in', async ({ app, screen, browser }) => {
  const account = await verifiedAccount({ app, screen, browser }, 'reset');
  const current = surfaceOf(authWebEngine)!.context();
  const context = await current.browser()!.newContext({ storageState: await current.storageState() });
  await current.clearCookies();
  const origin = process.env.AUTH_E2E_URL!;
  try {
    const path = '/api/v1/auth/sign-in/email';
    await app.open('/login');
    await selectEmail(screen, account.username);
    await browser.locator('#password').fill(account.password);
    await waitForPasswordQuotaWindow();
    for (let i = 0; i < 5; i++) {
      const rejected = await context.request.post(new URL(path, origin).href, {
        headers: { origin, 'cf-connecting-ip': `192.0.2.${i + 30}`, ...turnstileHeaders(path, origin) },
        data: { email: account.username, password: 'synthetic-wrong-password' },
      });
      expect(rejected.status()).toBe(401);
    }
    const submission = responseFor(/\/api\/v1\/auth\/sign-in\/email$/, 'POST');
    await screen.getByRole('button', '登录', { exact: true }).click();
    expect((await submission).status).toBe(429);
    await expect(screen.getByText('密码提交次数过多，请在 60 秒后重试')).toBeVisible();
    expect((await sessionState(browser)).email).toBeNull();
    const previous = await context.request.get(new URL('/api/v1/auth/get-session', origin).href);
    expect((await previous.json()).user.email).toBe(account.username);
  } finally { await context.close(); }
});

test('recovery codes are delivered once, then only the remaining count is readable and regeneration retires the old group', async ({ app, screen, browser }) => {
  const fixture = { app, screen, browser };
  const account = await verifiedAccount(fixture, 'recovery');
  await enrollTotp(fixture, account);
  const firstGroup = authSecuritySecrets.mfaBackupCode!;
  // Raw codes never return from the server after the one-time delivery.
  const overview = await securityOverview(fixture, account);
  expect(overview.data).toMatchObject({ hasPassword: true, passkeyCount: 0, totpEnabled: true, recoveryCodesRemaining: 10 });
  expect(JSON.stringify(overview)).not.toContain(firstGroup);

  const securityNav = screen.getByRole('navigation', '账号安全', { exact: true });
  await expect(securityNav.getByRole('link')).toHaveCount(5);
  await securityNav.getByRole('link', '二次验证 已绑定身份验证器', { exact: true }).click();
  await hideRevealedCodes();
  await expect(screen.getByRole('heading', '恢复码', { exact: true })).toBeVisible();
  await expect(screen.getByText('剩余 10 枚恢复码', { exact: true })).toBeVisible();
  await expect(screen.getByText(/所有旧码立即失效/)).toBeVisible();
  await expect(screen.getByRole('button', '下载恢复码')).toHaveCount(0);

  const regenerated = responseFor(/\/api\/v1\/auth\/two-factor\/generate-backup-codes$/, 'POST');
  await screen.getByRole('button', '重新生成恢复码').click();
  const response = await regenerated;
  expect(response.status).toBe(200);
  const { backupCodes } = await response.json<{ backupCodes: string[] }>();
  expect(backupCodes).toHaveLength(10);
  expect(backupCodes).not.toContain(firstGroup);
  authSecuritySecrets.mfaBackupCode = backupCodes[0]!;
  await protectArtifacts(backupCodes);
  await expect(screen.getByRole('heading', '保存备用恢复码', { exact: true })).toBeVisible();
  const page = surface().page();
  // Validate the copied contents inside the page without touching the machine clipboard.
  await page.evaluate(() => {
    // Never let an incorrect export pass via the browser's legacy clipboard fallback.
    Object.defineProperty(document, 'execCommand', { configurable: true, value: () => false });
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async (value: string) => {
        const expected = Array.from(document.querySelectorAll('section code'), node => node.textContent).join('\n');
        if (value !== expected) throw new Error('Incomplete clipboard export');
      },
    } });
  });
  await screen.getByRole('button', '复制全部').click();
  await expect(screen.getByRole('button', '已复制')).toBeVisible();
  const downloaded = page.waitForEvent('download');
  await screen.getByRole('button', '下载恢复码').click();
  const file = await downloaded;
  try {
    expect(file.suggestedFilename()).toMatch(/^cqu-moe-recovery-codes-.*\.txt$/);
    const stream = await file.createReadStream();
    if (!stream) throw new Error('Recovery-code download was empty');
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    const lines = Buffer.concat(chunks).toString('utf8').split('\n');
    expect(backupCodes.every(code => lines.includes(code))).toBe(true);
  } finally {
    await file.delete();
  }
  await screen.getByText('我已保存这些恢复码，知道关闭此页面后将无法再次查看。').click();
  const regeneratedDone = screen.getByRole('button', '完成设置', { exact: true });
  await expect(regeneratedDone).toBeEnabled();
  await regeneratedDone.click();
  await expect(screen.getByRole('heading', '保存备用恢复码', { exact: true })).toBeHidden();
  await expect(screen.getByText('剩余 10 枚恢复码', { exact: true })).toBeVisible();
  await expect(screen.getByText(/所有旧码立即失效/)).toBeVisible();

  // The retired code is refused at login; the fresh one still completes the step.
  await screen.getByRole('button', '退出登录', { exact: true }).click();
  await expect(browser).toHaveURL(/login/);
  await signIn(fixture, account);
  await expect(screen.getByRole('heading', '二次验证', { exact: true })).toBeVisible();
  await screen.getByRole('tab', '备用恢复码', { exact: true }).click();
  authSecuritySecrets.mfaBackupCode = firstGroup;
  await browser.locator('#twoFactorCode').fill(secrets.get('mfaBackupCode'));
  await screen.getByRole('button', '完成验证').click();
  await expect(screen.getByText('备用恢复码无效或已使用')).toBeVisible();
  authSecuritySecrets.mfaBackupCode = backupCodes[0];
  expect((await sessionState(browser)).email).toBeNull();
  await browser.locator('#twoFactorCode').fill(secrets.get('mfaBackupCode'));
  await screen.getByRole('button', '完成验证').click();
  await expect(browser).toHaveURL(/\/settings\/security\/two-factor$/);
  // A recovery-code login grants sudo and lands on factor replacement; it also spends one code.
  const afterUse = await securityOverview(fixture, account);
  expect(afterUse.data?.recoveryCodesRemaining).toBe(9);
});

test('recent security activity lists the owner events in order and refuses the list without a session', async ({ app, screen, browser }) => {
  const fixture = { app, screen, browser };
  const account = await verifiedAccount(fixture, 'activity');
  await enrollTotp(fixture, account);
  await unlockPersonalSudo(fixture, account, '/settings/security/activity');
  await expect(screen.getByRole('heading', '最近安全记录', { exact: true })).toBeVisible();
  await expect(screen.getByText('启用了身份验证器', { exact: true })).toBeVisible();
  const events = await request('/api/v1/auth/security/events');
  expect(events.status).toBe(200);
  expect(events.body.data.length).toBeGreaterThanOrEqual(1);
  expect(events.body.data[0].label).toBe('启用了身份验证器');
  // Only a new-browser login records an IP; factor enrollment does not.
  const factorEvents = events.body.data.filter((event: { label: string }) => event.label === '启用了身份验证器');
  expect(factorEvents.every((event: { ip: string | null }) => event.ip === null)).toBe(true);
  const browserEvents = events.body.data.filter((event: { label: string }) => event.label === '从新浏览器登录');
  for (const event of browserEvents) expect(event.ip).toMatch(/^\d{1,3}(\.\d{1,3}){3}$/);
  const times = events.body.data.map((event: { occurredAt: string }) => Date.parse(event.occurredAt));
  expect([...times].sort((a, b) => b - a)).toEqual(times);
  expect(events.body.data.every((event: Record<string, unknown>) => !('password' in event) && !('token' in event))).toBe(true);

  // Without a session the list and its IPs are refused outright; the event
  // rows themselves never carry the password or any recovery code.
  const anonymous = await request('/api/v1/auth/security/events', 'GET', undefined, []);
  expect({ status: anonymous.status, code: anonymous.body?.code }).toEqual({ status: 401, code: 'UNAUTHORIZED' });
  expect(JSON.stringify(events.body)).not.toContain(authSecuritySecrets.mfaBackupCode ?? 'no-backup-code-captured');
});

test('a remotely revoked device loses its session while the current device stays signed in', async ({ app, screen, browser }) => {
  const fixture = { app, screen, browser };
  const account = await verifiedAccount(fixture, 'devices');
  const otherLogin = await fetch(`${process.env.AUTH_E2E_CONTROL}/real-session`, {
    method: 'POST', body: JSON.stringify({ email: account.username }),
  });
  expect(otherLogin.status).toBe(200);
  const { cookies: otherCookies } = await otherLogin.json() as { cookies: Array<{ name: string; value: string }> };
  await protectArtifacts(otherCookies.map(cookie => cookie.value));
  const other = await request('/api/v1/auth/get-session', 'GET', undefined, otherCookies);
  expect(other.body.user.id).toBeTruthy();
  await protectArtifacts([other.body.session.token]);

  await unlockPersonalSudo(fixture, account, '/settings/security/devices');
  await screen.getByRole('button', '刷新列表').click();
  await expect(screen.getByRole('button', '退出此设备')).toHaveCount(2);
  const listed = await request('/api/v1/auth/list-sessions');
  expect(listed.status).toBe(200);
  expect(listed.body).toHaveLength(2);
  expect(listed.body.every((device: object) => !('token' in device))).toBe(true);

  // The other browser's row is the one without the "current device" marker.
  const revoked = responseFor(/\/api\/v1\/auth\/revoke-session$/, 'POST');
  const otherRow = browser.locator('#login-devices li:not(:has-text("当前设备"))');
  await expect(otherRow).toHaveCount(1);
  await otherRow.getByRole('button', '退出此设备').click();
  await screen.getByRole('button', '确认退出').click();
  expect((await revoked).status).toBe(200);
  await expect(screen.getByRole('button', '退出此设备')).toHaveCount(1);
  expect((await request('/api/v1/auth/get-session')).body.user.email).toBe(account.username);
  expect(await request('/api/v1/auth/get-session', 'GET', undefined, otherCookies)).toMatchObject({ status: 200, body: null });
});
