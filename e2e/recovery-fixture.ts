import { expect } from 'e2e';
import { verifiedAccount, hideRevealedCodes, protectArtifacts, unlockPersonalSudo, type Fixture } from './auth-fixture';
import { identity, responseFor, saveCookies, surface } from './admin-fixture';
import { authSecuritySecrets } from './secret-holder';

export async function virtualAuthenticator() {
  const cdp = await surface().context().newCDPSession(surface().page());
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true,
      isUserVerified: true, automaticPresenceSimulation: true,
    },
  });
  return { cdp, authenticatorId };
}

export async function registerPasskey(fixture: Fixture, account: Awaited<ReturnType<typeof verifiedAccount>>, name: string) {
  const { screen } = fixture;
  await unlockPersonalSudo(fixture, account, '/settings/security/two-factor');
  await screen.getByRole('button', '添加 Passkey', { exact: true }).click();
  await hideRevealedCodes();
  const editor = screen.getByRole('dialog', '添加 Passkey', { exact: true });
  await editor.getByLabel('名称', { exact: true }).fill(name);
  const registration = responseFor(/\/api\/v1\/auth\/passkey\/verify-registration$/, 'POST');
  await editor.getByRole('button', '添加并保存', { exact: true }).click();
  const registered = await registration;
  expect(registered.status).toBe(200);
  const { backupCodes, sessionRotated } = await registered.json<{ backupCodes?: string[]; sessionRotated?: boolean }>();
  expect(Boolean(backupCodes?.length)).toBe(Boolean(sessionRotated));
  if (!backupCodes?.length) {
    // A backup key keeps the session, sudo and every unused recovery code.
    await expect(screen.getByRole('list', '已添加的 Passkey').getByText(name, { exact: true })).toBeVisible();
    return;
  }
  // First strong factor: one-time delivery, then the rotated session leaves sudo.
  authSecuritySecrets.mfaBackupCode = backupCodes[0]!;
  await protectArtifacts(backupCodes);
  await expect(screen.getByRole('heading', '保存备用恢复码', { exact: true })).toBeVisible();
  await screen.getByText('我已保存这些恢复码，知道关闭此页面后将无法再次查看。').click();
  await screen.getByRole('button', '完成设置').click();
  await expect(screen.getByRole('button', '验证身份', { exact: true })).toBeVisible();
}

/** Read the protected overview after an in-place sudo, returning only non-secret fields. */
export async function securityOverview(fixture: Fixture, account: Awaited<ReturnType<typeof verifiedAccount>>) {
  await unlockPersonalSudo(fixture, account);
  return await fixture.browser.evaluate(async () => {
    const response = await fetch('/api/v1/auth/security/overview', { cache: 'no-store' });
    const body = await response.json();
    return { status: response.status, data: body.data ?? null, code: body.code ?? null };
  });
}

/** Real UV Passkey admission avoids spending the target's native TOTP rate window on fixture setup. */
export async function passkeyAdministrator(fixture: Fixture) {
  const account = await verifiedAccount(fixture, 'manager');
  const authenticator = await virtualAuthenticator();
  await registerPasskey(fixture, account, '管理员恢复密钥');
  const promoted = await fetch(`${process.env.AUTH_E2E_CONTROL}/promote-admin`, {
    method: 'POST', body: JSON.stringify({ email: account.username }),
  });
  expect(promoted.status).toBe(204);
  const keys = await authenticator.cdp.send('WebAuthn.getCredentials', { authenticatorId: authenticator.authenticatorId });
  const credential = keys.credentials[0]!;
  await protectArtifacts([credential.privateKey]);
  await fixture.screen.getByRole('button', '退出登录', { exact: true }).click();
  await expect(fixture.browser).toHaveURL(/login/);
  await fixture.screen.getByRole('button', '使用 Passkey 登录').click();
  await expect(fixture.browser).toHaveURL(/\/settings$/);
  await fixture.app.open('/admin/users');
  await expect(fixture.screen.getByRole('heading', '用户管理', { exact: true })).toBeVisible();
  return { account, authenticator, credential, cookies: await saveCookies(), ...(await identity()) };
}
