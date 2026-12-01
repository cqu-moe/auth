import type { E2EConfig } from 'e2e';
import { surfaceOf, web } from '@e2e-dev/web';
import { defineEngine } from 'e2e/engine';
import { firefox, webkit } from 'playwright-core';
import { base32 } from '@better-auth/utils/base32';
import { createOTP } from '@better-auth/utils/otp';
import { authSecuritySecrets } from './e2e/secret-holder';

async function deliveredOtp(email: string) {
  for (let attempt = 0; attempt < 50; attempt++) {
    const response = await fetch(`${process.env.AUTH_E2E_CONTROL}/mail?email=${encodeURIComponent(email)}`);
    const { otp } = await response.json();
    if (otp) return otp as string;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`Application verification email was not delivered to ${email}`);
}

const syntheticEmails = { profileNew: 'profile-new@example.test', passkeyNew: 'passkey-new@example.test', adminStrong: 'adminstrong@example.test' } as const;
const accountEmail = (name: string) => syntheticEmails[name as keyof typeof syntheticEmails] ?? `${name}@example.test`;
const otpFor = (name: string) => async () => await deliveredOtp(accountEmail(name));
const wrongOtpFor = (name: string) => async () => {
  const delivered = await deliveredOtp(accountEmail(name));
  return (delivered[0] === 'A' ? 'B' : 'A') + delivered.slice(1);
};

async function currentTotp(uri = authSecuritySecrets.mfaRawSecret) {
  if (!uri) throw new Error('TOTP enrollment response has not been captured');
  const encoded = new URL(uri).searchParams.get('secret');
  if (!encoded) throw new Error('Captured TOTP URI has no secret');
  return await createOTP(new TextDecoder().decode(base32.decode(encoded))).totp();
}

async function wrongCurrentTotp() {
  const delivered = await currentTotp();
  for (let digit = 1; digit <= 9; digit++) {
    const candidate = delivered.slice(0, -1) + digit;
    if (candidate !== delivered) return candidate;
  }
  throw new Error('Could not derive a distinct synthetic TOTP');
}

const browserName = process.env.AUTH_E2E_BROWSER || 'chromium';
if (!['chromium', 'firefox', 'webkit'].includes(browserName)) throw new Error('Unsupported AUTH_E2E_BROWSER');

const webHolder = globalThis as typeof globalThis & { authE2eWebEngine?: ReturnType<typeof web> };
if (browserName === 'webkit' && process.env.AUTH_OAUTH_PROXY && !webHolder.authE2eWebEngine) {
  const server = process.env.AUTH_OAUTH_PROXY;
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(server)) throw new Error('OAuth proxy must be a disposable loopback server');
  // shortcut: web 0.15 has no launch options; remove when it exposes proxy configuration.
  const launch = webkit.launch.bind(webkit);
  webkit.launch = (options = {}) => launch({ ...options, proxy: { server } });
}
if (browserName === 'firefox' && process.platform === 'linux' && !webHolder.authE2eWebEngine) {
  // Isolate local HTTP from Docker veth network-change notifications.
  // shortcut: web 0.15 has no launch options; remove when it exposes Firefox preferences.
  const launch = firefox.launch.bind(firefox);
  firefox.launch = (options = {}) => launch({ ...options,
    firefoxUserPrefs: { ...options.firefoxUserPrefs, 'network.notify.changed': false },
  });
}
export const authWebEngine = webHolder.authE2eWebEngine ??= web({
  browser: browserName as 'chromium' | 'firefox' | 'webkit',
  viewport: process.env.AUTH_E2E_MOBILE ? { width: 390, height: 844 } : { width: 1440, height: 900 },
});

const { capabilities: _capabilities, ...originalEngine } = authWebEngine;
let observedViewports = 0, wrongViewport = false;
const expectedViewport = process.env.AUTH_E2E_MOBILE ? { width: 390, height: 844 } : { width: 1440, height: 900 };
const engine = browserName === 'chromium' ? authWebEngine : defineEngine({
  ...originalEngine,
  async startAttempt(context) {
    observedViewports = 0; wrongViewport = false;
    await originalEngine.startAttempt?.(context);
    const surface = surfaceOf(authWebEngine)!;
    const actual = surface.context().browser()?.browserType().name();
    if (actual !== browserName) throw new Error(`Wrong actual browser: ${actual}`);
    context.environment({ engine: actual });
    surface.context().on('page', page => {
      const size = page.viewportSize();
      observedViewports++;
      wrongViewport ||= size?.width !== expectedViewport.width || size?.height !== expectedViewport.height;
      context.environment({ viewport: size ? `${size.width}x${size.height}` : 'missing' });
    });
  },
  async settleAttempt(context) {
    if (!observedViewports || wrongViewport) throw new Error('Actual browser viewport did not match the selected target');
    await originalEngine.settleAttempt?.(context);
  },
});

export default {
  tests: ['e2e/*.e2e.ts'], workers: 1, retries: 0,
  timeout: 90000, assertionTimeout: 10000,
  output: process.env.AUTH_E2E_OUTPUT || '.e2e',
  credentials: {
    ...Object.fromEntries(['manager', 'member', 'invitee', 'reviewer'].map(name => [name, { username: `${name}@example.test`, password: 'Synthetic-only-123!' }])),
    recovered: { username: 'member@example.test', password: async () => {
      if (!authSecuritySecrets.recoveryPassword) throw new Error('Recovery result not captured');
      return authSecuritySecrets.recoveryPassword;
    } },
    journey: { username: 'journey@example.test', password: 'Synthetic-only-123!' },
    profile: { username: 'profile@example.test', password: 'Synthetic-only-123!' },
    profileNew: { username: 'profile-new@example.test', password: 'Synthetic-only-123!' },
    reset: { username: 'reset@example.test', password: 'Synthetic-only-123!' },
    resetNew: { username: 'reset@example.test', password: 'Synthetic-reset-only-456!' },
    mfa: { username: 'mfa@example.test', password: 'Synthetic-only-123!' },
    passkey: { username: 'passkey@example.test', password: 'Synthetic-only-123!' },
    passkeyNew: { username: 'passkey-new@example.test', password: 'Synthetic-only-123!' },
    recent: { username: 'recent@example.test', password: 'Synthetic-only-123!' },
    adminStrong: { username: 'adminstrong@example.test', password: 'Synthetic-only-123!' },
    revoke: { username: 'revoke@example.test', password: 'Synthetic-only-123!' },
    revokeNew: { username: 'revoke@example.test', password: 'Synthetic-change-only-456!' },
    recovery: { username: 'recovery@example.test', password: 'Synthetic-only-123!' },
    activity: { username: 'activity@example.test', password: 'Synthetic-only-123!' },
    devices: { username: 'devices@example.test', password: 'Synthetic-only-123!' },
  },
  secrets: {
    otp: otpFor('journey'), wrongOtp: wrongOtpFor('journey'),
    profileOtp: otpFor('profile'), wrongProfileOtp: wrongOtpFor('profile'),
    profileNewOtp: otpFor('profileNew'), wrongProfileNewOtp: wrongOtpFor('profileNew'),
    resetOtp: otpFor('reset'), mfaOtp: otpFor('mfa'), passkeyOtp: otpFor('passkey'), recentOtp: otpFor('recent'), adminStrongOtp: otpFor('adminStrong'), revokeOtp: otpFor('revoke'),
    recoveryOtp: otpFor('recovery'), activityOtp: otpFor('activity'), devicesOtp: otpFor('devices'),
    ...Object.fromEntries(['manager', 'member', 'invitee', 'reviewer'].map(name => [`${name}Otp`, otpFor(name)])),
    adminTotp: async () => await currentTotp(authSecuritySecrets.adminRawSecret),
    managedInvitation: async () => {
      if (!authSecuritySecrets.managedInvitation) throw new Error('Managed invitation has not been created');
      return authSecuritySecrets.managedInvitation;
    },
    mfaTotp: () => currentTotp(), wrongMfaTotp: wrongCurrentTotp,
    mfaBackupCode: async () => {
      const code = authSecuritySecrets.mfaBackupCode;
      if (!code) throw new Error('Recovery codes have not been captured');
      return code;
    },
  },
  targets: [{ name: process.env.AUTH_E2E_MOBILE ? 'mobile' : 'desktop',
    engine,
    app: { url: process.env.AUTH_E2E_URL || 'http://127.0.0.1:18797' } }],
} satisfies E2EConfig;
