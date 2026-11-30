import * as passwordReset from "./services/password-reset";
import { createHistoricalAccount, createTestAuth } from "./test-utils/auth";
import { provePassword } from "./test-utils/auth-strength";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getMigrations } from "better-auth/db/migration";
import { base32 } from "@better-auth/utils/base32";
import { createAuth } from "./auth";

const sendEmail = vi.hoisted(() =>
  vi.fn(async () => ({ data: { id: "mail-1" }, error: null }))
);

vi.mock("resend", () => ({
  Resend: class {
    emails = { send: sendEmail };
  },
}));

function authForTest() {
  vi.spyOn(passwordReset, "passwordIsCompromised").mockResolvedValue(false);
  return createTestAuth();
}

function cookieFromHeaders(headers: Headers): string {
  const setCookies = headers.getSetCookie?.() ??
    (headers.get("set-cookie")?.split(/,(?=[^;]+?=)/) ?? []);
  const cookies = new Map<string, string>();
  for (const setCookie of setCookies) {
    const [nameValue] = setCookie.split(";", 1);
    const [name, value] = nameValue.split("=", 2);
    cookies.set(name, `${name}=${value}`);
  }
  return [...cookies.values()]
    .filter((cookie) => !cookie.endsWith("="))
    .join("; ");
}

async function signUp(auth: ReturnType<typeof createAuth>, unverified = false) {
  const account = await createHistoricalAccount(auth, {
    email: "user@example.com", password: "local-test-password", name: "Test User", emailVerified: !unverified,
  });
  if (unverified) return new Headers();
  return account.headers;
}

async function post(
  auth: ReturnType<typeof createAuth>,
  path: string,
  headers: Headers,
  body: Record<string, unknown>,
  clientIp?: string
) {
  return auth.handler(
    new Request(`http://localhost:8787/api/v1/auth${path}`, {
      method: "POST",
      headers: new Headers({
        cookie: headers.get("cookie") ?? "",
        "content-type": "application/json",
        origin: "http://localhost:8787",
        ...(clientIp ? { "cf-connecting-ip": clientIp } : {}),
      }),
      body: JSON.stringify(body),
    })
  );
}

describe("native two-factor authentication", () => {
  afterEach(() => {
    sendEmail.mockClear();
    vi.useRealTimers();
  });

  it("keeps native TOTP and routes backup codes through the hashed recovery-code plugin", async () => {
    const { auth, database } = authForTest();
    const plugins = auth.options.plugins ?? [];
    const pluginIds = plugins.map((plugin) => plugin.id);
    const emailOtp = plugins.find((plugin) => plugin.id === "email-otp") as any;
    const twoFactor = plugins.find((plugin) => plugin.id === "two-factor") as any;

    expect(pluginIds).toContain("two-factor");
    expect(pluginIds).toContain("email-otp");
    expect(auth.options.user?.changeEmail).toBeUndefined();
    expect(auth.options.disabledPaths).toEqual([
      "/two-factor/send-otp",
      "/two-factor/verify-otp",
      "/token",
      "/sign-in/email-otp",
      "/email-otp/request-password-reset",
      "/forget-password/email-otp",
      "/email-otp/reset-password",
      "/verify-email",
    ]);
    expect(plugins.at(-1)?.id).toBe("custom-session");
    expect(emailOtp.options).toMatchObject({
      otpLength: 6,
      expiresIn: 300,
      allowedAttempts: 3,
      storeOTP: "hashed",
      resendStrategy: "rotate",
      disableSignUp: true,
      overrideDefaultEmailVerification: true,
      changeEmail: { enabled: true, verifyCurrentEmail: true },
    });
    expect(twoFactor.options).toMatchObject({
      issuer: "auth.cqu.moe",
      twoFactorCookieMaxAge: 600,
      trustDeviceMaxAge: 2_592_000,
      totpOptions: { digits: 6, period: 30 },
    });
    expect(auth.options.rateLimit).toMatchObject({
      enabled: true,
      window: 60,
      max: 30,
      storage: "database",
      customRules: {
        "/two-factor/send-otp": { window: 60, max: 3 },
        "/two-factor/verify-totp": { window: 60, max: 5 },
        "/two-factor/verify-otp": { window: 60, max: 5 },
        "/two-factor/verify-backup-code": { window: 60, max: 5 },
        "/email-otp/send-verification-otp": { window: 60, max: 3 },
        "/email-otp/check-verification-otp": { window: 60, max: 5 },
        "/email-otp/verify-email": { window: 60, max: 5 },
        "/email-otp/request-email-change": { window: 60, max: 5 },
        "/email-otp/change-email": { window: 60, max: 5 },
      },
    });
    await auth.$context;
    database.close();
  });

  it("keeps unused public email-OTP authentication routes unavailable", async () => {
    const { auth, database } = authForTest();
    const blockedRequests = [
      ["/sign-in/email-otp", { email: "user@example.com", otp: "000000" }],
      ["/email-otp/request-password-reset", { email: "user@example.com" }],
      ["/forget-password/email-otp", { email: "user@example.com" }],
      ["/email-otp/reset-password", { email: "user@example.com", otp: "000000", password: "new-password123" }],
    ] as const;

    for (const [path, body] of blockedRequests) {
      const response = await post(auth, path, new Headers(), body);
      expect(response.status, path).toBe(404);
    }

    expect(sendEmail).not.toHaveBeenCalled();
    await auth.$context;
    database.close();
  });

  it("requires a verified registration application before credentials can be created", async () => {
    const { auth, database } = authForTest();
    const response = await post(auth, "/sign-up/email", new Headers(), {
      email: "user@example.com", password: "local-test-password", name: "User",
    });
    expect(response.status).toBe(400);
    expect(sendEmail).not.toHaveBeenCalled();
    expect(database.prepare("SELECT count(*) AS n FROM user").get()).toEqual({ n: 0 });
    database.close();
  });

  it("retires native double-OTP email changes in favor of the sudo-bound flow", async () => {
    const { auth, database } = authForTest();
    const { runMigrations } = await getMigrations(auth.options);
    await runMigrations();
    const headers = await signUp(auth);
    sendEmail.mockClear();

    const sentCurrent = await post(auth, "/email-otp/send-verification-otp", headers, {
      email: "user@example.com",
      type: "email-verification",
    });
    expect(sentCurrent.status).toBe(400);
    expect(await sentCurrent.json()).toMatchObject({ code: "EMAIL_PROOF_FLOW_REQUIRED" });
    await provePassword(auth, headers, "local-test-password", "email");
    for (const path of ["/email-otp/request-email-change", "/email-otp/change-email"]) {
      const response = await post(auth, path, headers, { newEmail: "new@example.com", otp: "000000" });
      expect(response.status, path).toBe(400);
      expect(await response.json(), path).toMatchObject({ code: "EMAIL_CHANGE_FLOW_REQUIRED" });
    }
    expect(sendEmail.mock.calls.filter(call => (call[0] as { to: string }).to === "new@example.com")).toHaveLength(0);
    expect(database.prepare('SELECT email FROM "user"').get()).toMatchObject({ email: "user@example.com" });
    await auth.$context;
    database.close();
  });

  it("rejects generic current-email OTP requests for another mailbox", async () => {
    const { auth, database } = authForTest();
    const { runMigrations } = await getMigrations(auth.options);
    await runMigrations();
    const headers = await signUp(auth);
    sendEmail.mockClear();

    const response = await post(auth, "/email-otp/send-verification-otp", headers, {
      email: "other@example.com",
      type: "email-verification",
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "EMAIL_PROOF_FLOW_REQUIRED" });
    expect(sendEmail).not.toHaveBeenCalled();
    await auth.$context;
    database.close();
  });

  it("enrolls a user, completes TOTP login, and consumes a backup code", async () => {
    const { auth, database } = authForTest();
    const { runMigrations } = await getMigrations(auth.options);
    await runMigrations();
    const headers = await signUp(auth);

    await provePassword(auth, headers, "local-test-password", "mfa");
    const enabled = await post(auth, "/two-factor/enable", headers, {});
    expect(enabled.status).toBe(200);
    const enrollment = await enabled.json() as { totpURI: string; enrollmentId: string };
    expect(enrollment).not.toHaveProperty("backupCodes");
    const secret = new URL(enrollment.totpURI).searchParams.get("secret");
    expect(secret).toBeTruthy();
    const rawSecret = new TextDecoder().decode(base32.decode(secret!));

    const { code } = await auth.api.generateTOTP({ body: { secret: rawSecret } });
    const completed = await post(auth, "/two-factor/verify-totp", headers, { code, enrollmentId: enrollment.enrollmentId });
    expect(completed.status).toBe(200);
    const enrolled = await completed.json() as { backupCodes: string[] };
    expect(enrolled.backupCodes).toHaveLength(10);
    const enrolledHeaders = new Headers({ cookie: cookieFromHeaders(completed.headers) });
    expect(
      database.prepare('SELECT twoFactorEnabled FROM "user"').get()
    ).toMatchObject({ twoFactorEnabled: 1 });
    expect(await auth.api.getSession({ headers })).toBeNull();

    await auth.api.signOut({ headers: enrolledHeaders });
    const signIn = await auth.api.signInEmail({
      body: { email: "user@example.com", password: "local-test-password" },
      returnHeaders: true,
    });
    expect(signIn.response.twoFactorRedirect).toBe(true);
    const twoFactorHeaders = new Headers({ cookie: cookieFromHeaders(signIn.headers) });

    const totp = await auth.api.generateTOTP({ body: { secret: rawSecret } });
    const verified = await (auth.api.verifyTOTP as any)({
      headers: twoFactorHeaders,
      body: { code: totp.code },
      returnHeaders: true,
    });
    const sessionHeaders = new Headers({ cookie: cookieFromHeaders(verified.headers) });
    expect(database.prepare('SELECT id FROM "session"').get()).toMatchObject({});

    await auth.api.signOut({ headers: sessionHeaders });
    const backupSignIn = await auth.api.signInEmail({
      body: { email: "user@example.com", password: "local-test-password" },
      returnHeaders: true,
    });
    const backupHeaders = new Headers({ cookie: cookieFromHeaders(backupSignIn.headers) });
    const firstUse = await post(auth, "/two-factor/verify-backup-code", backupHeaders, {
      code: enrolled.backupCodes[0],
    });
    expect(firstUse.status).toBe(200);
    expect(await firstUse.json()).toMatchObject({ next: "replace_factor" });
    const retrySignIn = await auth.api.signInEmail({
      body: { email: "user@example.com", password: "local-test-password" },
      returnHeaders: true,
    });
    expect(retrySignIn.response.twoFactorRedirect).toBe(true);
    const retryHeaders = new Headers({ cookie: cookieFromHeaders(retrySignIn.headers) });
    const secondUse = await post(auth, "/two-factor/verify-backup-code", retryHeaders, {
      code: enrolled.backupCodes[0],
    });
    expect(secondUse.status).toBe(401);
    await auth.$context;
    database.close();
  });

  it("replaces a lost authenticator after a recovery-code login and revokes every earlier session", async () => {
    const { auth, database } = authForTest();
    const { runMigrations } = await getMigrations(auth.options);
    await runMigrations();
    const owner = await signUp(auth);
    await provePassword(auth, owner, "local-test-password", "mfa");
    const enabled = await post(auth, "/two-factor/enable", owner, {});
    expect(enabled.status).toBe(200);
    const lostEnrollment = await enabled.json() as { totpURI: string; enrollmentId: string };
    const lostSecret = new TextDecoder().decode(
      base32.decode(new URL(lostEnrollment.totpURI).searchParams.get("secret")!)
    );
    const enrolled = await post(auth, "/two-factor/verify-totp", owner, {
      code: (await auth.api.generateTOTP({ body: { secret: lostSecret } })).code,
      enrollmentId: lostEnrollment.enrollmentId,
    });
    expect(enrolled.status).toBe(200);
    const firstGroup = (await enrolled.json() as { backupCodes: string[] }).backupCodes;
    expect(firstGroup).toHaveLength(10);

    // A second device signs in with the authenticator and stays signed in
    // until the replacement actually succeeds.
    const otherLogin = await auth.api.signInEmail({
      body: { email: "user@example.com", password: "local-test-password" },
      returnHeaders: true,
    });
    const otherPending = new Headers({ cookie: cookieFromHeaders(otherLogin.headers) });
    const otherVerified = await auth.api.verifyTOTP({
      headers: otherPending,
      body: { code: (await auth.api.generateTOTP({ body: { secret: lostSecret } })).code },
      returnHeaders: true,
    });
    const otherDevice = new Headers({ cookie: cookieFromHeaders(otherVerified.headers) });
    const otherSession = (await auth.api.getSession({ headers: otherDevice }))?.session.id;
    expect(otherSession).toBeTruthy();

    // The owner lost the authenticator and signs in with a recovery code.
    const recoveryLogin = await auth.api.signInEmail({
      body: { email: "user@example.com", password: "local-test-password" },
      returnHeaders: true,
    });
    expect(recoveryLogin.response.twoFactorRedirect).toBe(true);
    const recoveryHeaders = new Headers({ cookie: cookieFromHeaders(recoveryLogin.headers) });
    const recovered = await post(auth, "/two-factor/verify-backup-code", recoveryHeaders, { code: firstGroup[0] });
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toMatchObject({ next: "replace_factor" });
    const replacing = new Headers({ cookie: cookieFromHeaders(recovered.headers) });
    const recoverySessionId = (await auth.api.getSession({ headers: replacing }))?.session.id;
    expect(recoverySessionId).toBeTruthy();
    // Spending the code only admits the replacement; it revokes nothing yet.
    expect((await auth.api.getSession({ headers: otherDevice }))?.session.id).toBe(otherSession);
    // Recovery admission is a personal sudo proof, never a management one.
    const adminStatus = await auth.handler(new Request("http://localhost:8787/api/v1/auth/security/status?purpose=admin", { headers: replacing }));
    expect(await adminStatus.json()).toMatchObject({ verified: false });

    // Replace the lost authenticator with a fresh secret on the recovery session.
    const replacement = await post(auth, "/two-factor/enable", replacing, {});
    expect(replacement.status).toBe(200);
    const pending = await replacement.json() as { enrollmentId: string; totpURI: string };
    expect(pending).not.toHaveProperty("backupCodes");
    const newSecret = new TextDecoder().decode(base32.decode(new URL(pending.totpURI).searchParams.get("secret")!));
    expect(newSecret).not.toBe(lostSecret);
    const replaced = await post(auth, "/two-factor/verify-totp", replacing, {
      code: (await auth.api.generateTOTP({ body: { secret: newSecret } })).code,
      enrollmentId: pending.enrollmentId,
    });
    expect(replaced.status).toBe(200);
    const replacedBody = await replaced.json() as { backupCodes: string[]; sessionRotated: boolean };
    expect(replacedBody.sessionRotated).toBe(true);
    expect(replacedBody.backupCodes).toHaveLength(10);
    expect(replacedBody.backupCodes).not.toContain(firstGroup[0]);

    // The replacement revokes every earlier session, including the recovery
    // session that performed it; only this browser gets an ordinary session.
    expect(await auth.api.getSession({ headers: otherDevice })).toBeNull();
    expect(await auth.api.getSession({ headers: replacing })).toBeNull();
    const current = new Headers({ cookie: cookieFromHeaders(replaced.headers) });
    const currentSession = await auth.api.getSession({ headers: current });
    expect(currentSession?.user.email).toBe("user@example.com");
    expect(currentSession?.session.id).not.toBe(recoverySessionId);
    const sudo = await auth.handler(new Request("http://localhost:8787/api/v1/auth/security/status?purpose=sudo", { headers: current }));
    expect(await sudo.json()).toMatchObject({ verified: false });

    // The retired code and the lost secret no longer sign in.
    const attempt = async (path: "/two-factor/verify-backup-code" | "/two-factor/verify-totp", body: Record<string, unknown>) => {
      const login = await auth.api.signInEmail({
        body: { email: "user@example.com", password: "local-test-password" },
        returnHeaders: true,
      });
      const pendingHeaders = new Headers({ cookie: cookieFromHeaders(login.headers) });
      return post(auth, path, pendingHeaders, body);
    };
    expect((await attempt("/two-factor/verify-backup-code", { code: firstGroup[0] })).status).toBe(401);
    expect((await attempt("/two-factor/verify-totp", { code: (await auth.api.generateTOTP({ body: { secret: lostSecret } })).code })).status).toBe(401);

    // The new secret signs in, and a fresh group of ten codes replaced the old one.
    const freshLogin = await auth.api.signInEmail({
      body: { email: "user@example.com", password: "local-test-password" },
      returnHeaders: true,
    });
    const freshVerified = await auth.api.verifyTOTP({
      headers: new Headers({ cookie: cookieFromHeaders(freshLogin.headers) }),
      body: { code: (await auth.api.generateTOTP({ body: { secret: newSecret } })).code },
      returnHeaders: true,
    });
    const fresh = new Headers({ cookie: cookieFromHeaders(freshVerified.headers) });
    const freshSession = await auth.api.getSession({ headers: fresh });
    expect(freshSession?.user.email).toBe("user@example.com");
    expect(database.prepare("SELECT count(*) AS count FROM account_recovery_code WHERE userId = ?").get(freshSession!.user.id)).toMatchObject({ count: 10 });
    // A code from the fresh group is the remaining way in without the device.
    expect((await attempt("/two-factor/verify-backup-code", { code: replacedBody.backupCodes[0] })).status).toBe(200);
    await auth.$context;
    database.close();
  });

  it("rate limits every sensitive native two-factor and email-OTP path", async () => {
    const rules = [
      ["/two-factor/verify-totp", 5],
      ["/two-factor/verify-backup-code", 5],
      ["/email-otp/send-verification-otp", 3],
      ["/email-otp/check-verification-otp", 5],
      ["/email-otp/verify-email", 5],
      ["/email-otp/request-email-change", 5],
      ["/email-otp/change-email", 5],
    ] as const;

    for (const [path, max] of rules) {
      const { auth, database } = authForTest();
      const { runMigrations } = await getMigrations(auth.options);
      await runMigrations();
      const headers = new Headers();
      const clientIp = "198.51.100.42";

      for (let request = 0; request <= max; request += 1) {
        const response = await post(auth, path, headers, {}, clientIp);
        if (request < max) expect(response.status).not.toBe(429);
        else expect(response.status).toBe(429);
      }

      await auth.$context;
    database.close();
    }
  });

  it.each(["check-verification-otp", "verify-email"])("retires the old email proof endpoint %s", async path => {
    const { auth, database } = authForTest();
    const response = await post(auth, "/email-otp/" + path, new Headers(), {
      email: "user@example.com", type: "email-verification", otp: "000000",
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "EMAIL_PROOF_FLOW_REQUIRED" });
    expect(sendEmail).not.toHaveBeenCalled();
    database.close();
  });
});
