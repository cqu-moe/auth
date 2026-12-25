import { surfaceOf } from '@e2e-dev/web';
import { credentials, expect, secrets } from 'e2e';
import { authWebEngine } from '../e2e.config';
import { verifiedAccount, enrollTotp, protectArtifacts, signIn, type Fixture } from './auth-fixture';
import { authSecuritySecrets } from './secret-holder';
import { turnstileHeaders } from './turnstile.mjs';

export const surface = () => surfaceOf(authWebEngine)!;

// e2e 0.21 waitForResponse matches URLs only. A background GET on the same
// resource raced the invitation POST; retain the engine and narrow this capture.
export async function responseFor(path: RegExp, method: string) {
  const response = await surface().page().waitForResponse(response => path.test(response.url()) && response.request().method() === method);
  return { status: response.status(), headers: response.headers(), json: <T>() => response.json() as Promise<T> };
}

export async function saveCookies() {
  const cookies = await surface().context().cookies();
  await protectArtifacts(cookies.map(cookie => cookie.value).filter(Boolean));
  return cookies;
}

export async function restore(fixture: Fixture, cookies: Awaited<ReturnType<typeof saveCookies>>, path = '/admin/users') {
  await surface().context().clearCookies();
  await surface().context().addCookies(cookies);
  await fixture.app.open(path);
}

/** Real public HTTP only; cookie/credential-bearing arguments and responses stay out of step reports. */
export async function request(path: string, method = 'GET', body?: unknown, cookies?: ReadonlyArray<{ name: string; value: string }>) {
  if (!path.startsWith('/api/v1/')) throw new Error('Expected a canonical local API path');
  const current = cookies ?? await surface().context().cookies();
  const response = await fetch(new URL(path, process.env.AUTH_E2E_URL), {
    method, redirect: 'manual', signal: AbortSignal.timeout(15000),
    headers: {
      origin: process.env.AUTH_E2E_URL!, 'content-type': 'application/json',
      ...turnstileHeaders(path),
      cookie: current.map(cookie => `${cookie.name}=${cookie.value}`).join('; '),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }).catch(cause => { throw new Error(`Public API transport failed: ${method} ${new URL(path, process.env.AUTH_E2E_URL).pathname}`, { cause }); });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
}

export async function identity() {
  const result = await sessionAfterRateLimit();
  if (result.status !== 200 || !result.body?.user) throw new Error(`Expected authenticated identity, received ${result.status} (user present: ${!!result.body?.user})`);
  await protectArtifacts([result.body.session.token]);
  return result.body as { user: { id: string; email: string; name: string; role: string; twoFactorEnabled: boolean }; session: { id: string; token: string } };
}

// A complete admin journey can consume the unchanged 30/60s session-read bucket.
// Only this safe GET may wait, and only on the provider's explicit bounded 429.
export async function readAfterRateLimit(path: string, cookies?: Parameters<typeof request>[3]) {
  const deadline = Date.now() + 70000;
  for (;;) {
    const result = await request(path, 'GET', undefined, cookies);
    if (result.status !== 429) return result;
    const seconds = Number(result.headers.get('retry-after') ?? result.headers.get('x-retry-after'));
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > 60
      || Date.now() + seconds * 1000 > deadline) {
      throw new Error('Session-read 429 has no usable Retry-After within the 70-second budget');
    }
    await new Promise(resolve => setTimeout(resolve, seconds * 1000));
  }
}

export function sessionAfterRateLimit(cookies?: Parameters<typeof request>[3]) {
  return readAfterRateLimit('/api/v1/auth/get-session', cookies);
}

export async function administrator(fixture: Fixture, checkWeak = false) {
  const account = await verifiedAccount(fixture, 'manager');
  const promoted = await fetch(`${process.env.AUTH_E2E_CONTROL}/promote-admin`, {
    method: 'POST', body: JSON.stringify({ email: account.username }),
  });
  expect(promoted.status).toBe(204);
  if (checkWeak) {
    await fixture.app.open('/admin/users');
    await expect(fixture.screen.getByRole('heading', '验证管理身份')).toBeVisible();
    const denied = await request('/api/v1/admin/users');
    expect({ status: denied.status, code: denied.body.code }).toEqual({ status: 403, code: 'STRONG_AUTH_REQUIRED' });
  }
  // The administrator journey proves sudo and admin admission itself right
  // after signing in again, so the enrollment's own relock read is not needed.
  await enrollTotp(fixture, account, { rejectWrong: false, verifyRelock: false });
  authSecuritySecrets.adminRawSecret = authSecuritySecrets.mfaRawSecret;
  await fixture.screen.getByRole('button', '退出登录', { exact: true }).click();
  await signIn(fixture, account);
  await expect(fixture.screen.getByRole('heading', '二次验证', { exact: true })).toBeVisible();
  await fixture.browser.locator('#twoFactorCode').fill(secrets.get('adminTotp'));
  await fixture.screen.getByRole('button', '完成验证').click();
  await expect(fixture.browser).toHaveURL(/\/settings$/);
  await adminProof(fixture, account);
  return { account, cookies: await saveCookies(), ...(await identity()) };
}

export async function newMember(fixture: Fixture, name = 'member') {
  await surface().context().clearCookies();
  const account = await verifiedAccount(fixture, name);
  return { account, cookies: await saveCookies(), ...(await identity()) };
}

export function userRow(fixture: Fixture, email: string) {
  return process.env.AUTH_E2E_MOBILE
    ? fixture.browser.locator('[data-admin-user]').filter({ hasText: email })
    : fixture.screen.getByRole('row').filter({ hasText: email });
}

export async function userAction(fixture: Fixture, email: string, action: '封禁' | '解封' | '重置认证') {
  const row = userRow(fixture, email);
  if (process.env.AUTH_E2E_MOBILE) {
    const more = row.getByRole('button', '更多');
    if (await more.getAttribute('aria-expanded') !== 'true') await more.click();
  }
  await row.getByRole('button', action).click();
}

export async function setRole(fixture: Fixture, name: string, label: string, verify: 'passkey' | 'password' = 'password') {
  await fixture.screen.getByRole('combobox', `Synthetic ${name} 的角色`, { visible: true }).click();
  await fixture.screen.getByRole('option', new RegExp(`^${label}`)).click();
  // Selecting a role opens a warning that every device is signed out; nothing
  // is sent until the operator confirms.
  const dialog = fixture.screen.getByRole('dialog');
  await expect(dialog).toContainText('所有设备都会退出登录');
  const applied = responseFor(/\/api\/v1\/admin\/users\/[^/?]+$/, 'PATCH').then(async first => {
    if (first.status !== 403) return first;
    // adminFetch raised its in-page verification and replays the write once.
    const replayed = responseFor(/\/api\/v1\/admin\/users\/[^/?]+$/, 'PATCH');
    await expect(fixture.screen.getByRole('dialog')).toBeVisible();
    if (verify === 'passkey') {
      await fixture.screen.getByRole('button', { name: '使用 Passkey 验证' }).click();
    } else {
      await fixture.screen.getByLabel('当前密码').fill(credentials.user('manager').password);
      await fixture.screen.getByRole('button', '验证并继续').click();
      await fixture.browser.locator('#recent-code').fill(secrets.get('adminTotp'));
      await fixture.screen.getByRole('button', '验证并继续').click();
    }
    return replayed;
  });
  await fixture.screen.getByRole('button', '确认变更').click();
  const result = await applied;
  if (result.status !== 200) {
    const body = await result.json<{ code?: string }>().catch(() => null);
    throw new Error(`Role change failed: ${result.status} ${body?.code ?? ''}`);
  }
  await expect(fixture.screen.getByRole('combobox', `Synthetic ${name} 的角色`, { visible: true })).toContainText(label);
  await expect(fixture.screen.getByRole('heading', '用户管理', { exact: true })).toBeVisible();
}

export async function login(fixture: Fixture, name = 'member') {
  await surface().context().clearCookies();
  await signIn(fixture, credentials.user(name));
}

export async function adminProof(fixture: Fixture, account: ReturnType<typeof credentials.user>, totp = 'adminTotp') {
  const expired = await fetch(`${process.env.AUTH_E2E_CONTROL}/expire`, {
    method: 'POST', body: JSON.stringify({ type: 'recent-auth', email: account.username, purpose: 'strong' }),
  });
  expect(expired.status).toBe(204);
  await fixture.app.open('/admin/users');
  await fixture.screen.getByRole('button', '验证并进入').click();
  await fixture.screen.getByLabel('当前密码').fill(account.password);
  await fixture.screen.getByRole('button', '验证并继续').click();
  await fixture.browser.locator('#recent-code').fill(secrets.get(totp));
  await fixture.screen.getByRole('button', '验证并继续').click();
  await expect(fixture.screen.getByRole('heading', '用户管理', { exact: true })).toBeVisible();
}
