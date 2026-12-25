import { selectEmail } from './auth-fixture';
import { test, beforeEach, afterEach, surfaceOf } from '@e2e-dev/web';
import { authWebEngine } from '../e2e.config';
import { expect, credentials, secrets } from 'e2e';
import { TURNSTILE_SCRIPT_URL, fulfillTurnstileFixture } from './turnstile.mjs';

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

test('register, verify, persist, sign out and sign in with slow Turnstile completion', async ({ app, screen, browser }) => {
  const account = credentials.user('journey');
  await app.open('/');
  await expect(screen.getByRole('heading', '校园很大， 一个账号就够。')).toBeVisible();
  await browser.evaluate(() => (localStorage.setItem('__E2E_TURNSTILE_DELAY__', '4000'), null));
  await screen.getByRole('link', '创建账号', { exact: true }).click();
  await expect(browser).toHaveURL(/\/login(?:\?|$)/);
  await app.open('/two-factor');
  await expect(screen.getByRole('heading', '注册或登录', { exact: true })).toBeVisible();
  await app.open('/register?redirect=%2Fsettings%2Fsecurity');
  if (process.env.AUTH_E2E_BREAK_ASSERTION === '1') {
    await expect(screen.getByRole('heading', '注册或登录', { exact: true })).toHaveText('故意错误的注册成功页面');
  }
  await selectEmail(screen, account.username);
  const page = surfaceOf(authWebEngine)!.page();
  await screen.getByLabel('邀请码').fill('ABCDEFGH');
  const requested = browser.waitForResponse(/\/api\/v1\/auth\/registration\/requests$/);
  await page.locator('form button[type="submit"]').click();
  await expect(screen.getByRole('button', '正在完成安全验证…', { exact: true })).toBeVisible();
  expect((await requested).status).toBe(200);
  await app.open('/register?redirect=%2Fsettings%2Fsecurity');
  await expect(screen.getByRole('heading', '验证注册邮箱', { exact: true })).toBeVisible();
  expect(await browser.evaluate(async () => (await fetch('/api/v1/cqu/binding')).status)).toBe(401);
  const mailUrl = new URL('/mail', process.env.AUTH_E2E_CONTROL);
  mailUrl.searchParams.set('email', account.username);
  const { proofUrl } = await (await fetch(mailUrl)).json() as { proofUrl: string };
  if (new URL(proofUrl).origin !== process.env.AUTH_E2E_URL) throw new Error('Expected local verification email');
  const phoneContext = await page.context().browser()!.newContext({viewport: {width:390, height:844}});
  try {
    await phoneContext.route('**/*', route => new URL(route.request().url()).origin === new URL(proofUrl).origin ? route.continue() : route.abort());
    const phone = await phoneContext.newPage();
    await phone.goto(proofUrl);
    await phone.getByText('请将邮件里的 8 位验证码填回发起注册的页面。').waitFor();
    expect(await phone.getByRole('button', {name: '确认', exact:true}).count()).toBe(0);
    expect(await (await phone.request.get(process.env.AUTH_E2E_URL + '/api/v1/auth/get-session')).json()).toBeNull();
  } finally { await phoneContext.close(); }
  const input = screen.getByLabel('验证码', { exact: true });
  await input.fill(secrets.get('wrongOtp'));
  const rejected = browser.waitForResponse(/\/email-proofs\/confirm$/);
  await page.locator('form button[type="submit"]').click();
  expect((await rejected).status).toBe(400);
  await input.fill(secrets.get('otp'));
  const confirmed = browser.waitForResponse(/\/email-proofs\/confirm$/);
  await page.locator('form button[type="submit"]').click();
  expect((await confirmed).status).toBe(200);
  expect(await browser.evaluate(async () => (await fetch('/api/v1/auth/get-session')).json())).toBeNull();
  // Overlapping session reads must lead to one navigation after the credential is committed.
  const destinations: string[] = [];
  const recordNavigation = (frame: ReturnType<typeof page.mainFrame>) => {
    if (frame === page.mainFrame()) destinations.push(new URL(frame.url()).pathname);
  };
  const slowSession = '**/api/v1/auth/get-session*';
  await page.route(slowSession, async route => {
    await new Promise(resolve => setTimeout(resolve, 300));
    await route.continue();
  });
  page.on('framenavigated', recordNavigation);
  try {
    await screen.getByLabel('昵称').fill('Synthetic User');
    await browser.locator('#password').fill(account.password);
    await browser.locator('#confirmPassword').fill(account.password);
    const signup = browser.waitForResponse(/\/sign-up\/email$/);
    await page.locator('form button[type="submit"]').click();
    expect((await signup).status).toBe(200);
    await expect(browser).toHaveURL(/\/settings\/security$/);
    await expect(screen.getByRole('button', '验证身份', { exact:true })).toBeVisible();
    expect(destinations.filter(path => path === '/settings/security')).toHaveLength(1);
  } finally {
    page.off('framenavigated', recordNavigation);
    await page.unroute(slowSession);
  }
  await browser.evaluate(() => {
    localStorage.setItem('__E2E_TURNSTILE_DELAY__', '0');
    localStorage.setItem('__E2E_TURNSTILE_FAILURES__', '1');
    return null;
  });
  await browser.reload();
  await expect(screen.getByRole('button', '退出登录', { exact: true })).toBeVisible();
  const verified = await browser.evaluate(async () => {
    const session = await (await fetch('/api/v1/auth/get-session')).json();
    return { email: session?.user?.email, verified: session?.user?.emailVerified };
  });
  expect(verified).toEqual({ email: account.username, verified: true });
  await app.open('/');
  await expect(screen.getByRole('heading', '校园很大， 一个账号就够。')).toBeVisible();
  await expect(screen.getByRole('link', '管理学校账号', { exact: true })).toBeVisible();
  await expect(screen.getByRole('link', '创建账号', { exact: true })).toHaveCount(0);
  await screen.getByRole('link', '账号设置', { exact: true }).click();
  await expect(browser).toHaveURL(/\/settings$/);
  await screen.getByRole('button', '退出登录', { exact: true }).click();
  await expect(browser).toHaveURL(/login/);
  await selectEmail(screen, account.username);
  await expect(screen.getByText('安全验证加载失败，请重试后再次提交')).toBeVisible();
  await browser.locator('#password').fill('deliberately-wrong-password');
  await screen.getByRole('button', '重试登录', { exact: true }).click();
  await expect(browser.locator('#login-error')).toBeVisible();
  expect(await browser.evaluate(async () => (await fetch('/api/v1/cqu/binding')).status)).toBe(401);
  await app.open('/settings');
  await expect(browser).toHaveURL(/login/);
  await selectEmail(screen, account.username);
  await browser.locator('#password').fill(account.password);
  await screen.getByRole('button', '登录', { exact: true }).click();
  await expect(browser).toHaveURL(/\/settings/);
  await browser.reload();
  await expect(screen.getByRole('button', '退出登录', { exact: true })).toBeVisible();
  await screen.getByRole('button', '退出登录', { exact: true }).click();
  await app.open('/login?redirect=https%3A%2F%2Fevil.example%2Fcallback');
  await selectEmail(screen, account.username);
  await browser.locator('#password').fill(account.password);
  // Count session reads only after the password was accepted. A second read
  // used to cancel the first and could exhaust the server's rate limit.
  let accepted = false;
  let sessionReads = 0;
  const onResponse = (response: import('playwright-core').Response) => {
    if (response.url().endsWith('/auth/sign-in/email') && response.status() === 200) accepted = true;
  };
  page.on('response', onResponse);
  await page.route(slowSession, async route => {
    if (accepted) {
      sessionReads++;
      await new Promise(resolve => setTimeout(resolve, 300));
    }
    await route.continue();
  });
  try {
    const response = page.waitForResponse(r => r.url().endsWith('/auth/sign-in/email'));
    await screen.getByRole('button', '登录', { exact: true }).click();
    const login = await response;
    if (login.status() === 429) {
      const delay = Number(login.headers()['retry-after'] ?? login.headers()['x-retry-after']);
      expect(delay).toBeGreaterThan(0);
      expect(delay).toBeLessThanOrEqual(60);
      await new Promise(resolve => setTimeout(resolve, delay * 1000));
      await screen.getByRole('button', '重试登录', { exact: true }).click();
    }
    await expect(browser).toHaveURL(`${process.env.AUTH_E2E_URL}/settings`);
    expect(sessionReads).toBe(1);
  } finally {
    page.off('response', onResponse);
    await page.unroute(slowSession);
  }
});
test('registration policy checks invitations before email and leaves incomplete registrations unclaimed', async ({ app, screen, browser }) => {
  await app.open('/register');
  const page = surfaceOf(authWebEngine)!.page();
  await selectEmail(screen, 'policy@example.test');
  const submit = page.locator('form button[type="submit"]');
  await submit.click();
  await expect(screen.getByLabel('邀请码')).toBeVisible();
  for (const code of ['ZZZZZZZZ', 'JKLMNPQR', 'STUVWXYZ']) {
    await screen.getByLabel('邀请码').fill(code);
    const rejected = browser.waitForResponse(/\/registration\/requests$/);
    await submit.click();
    expect((await rejected).status).toBe(409);
    expect(await browser.evaluate(async () => (await fetch('/api/v1/cqu/binding')).status)).toBe(401);
  }
  const policy = (required: boolean) => fetch(process.env.AUTH_E2E_CONTROL + '/registration', {
    method: 'POST', body: JSON.stringify({ required }),
  });
  expect((await policy(false)).status).toBe(204);
  try {
    await app.open('/register');
    await selectEmail(screen, 'optional@example.test');
    const requested = browser.waitForResponse(/\/registration\/requests$/);
    await submit.click();
    expect((await requested).status).toBe(200);
    expect(await browser.evaluate(async () => (await fetch('/api/v1/auth/get-session')).json())).toBeNull();
    const entry = await page.request.post(process.env.AUTH_E2E_URL + '/api/v1/auth/entry', {
      data: {email: 'optional@example.test'},
    });
    expect((await entry.json()).data.next).toBe('register');
  } finally { expect((await policy(true)).status).toBe(204); }
});
