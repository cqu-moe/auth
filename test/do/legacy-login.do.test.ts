import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createOTP } from "@better-auth/utils/otp";
import { base32 } from "@better-auth/utils/base32";
import { authenticator } from "./passkey-authenticator";
import { createApiFixture, withTurnstileToken } from "./api-fixture";
import { createAuth } from "../../src/auth";
import worker from "../../src/index";

const ORIGIN = env.BETTER_AUTH_URL;
const PASSWORD = "local-test-password";
// SHA-1(COMPROMISED_PASSWORD) = C1CD2 0DA5452C0D370794759CD151058AC189F2C
const COMPROMISED_PASSWORD = "password1234567890";
const COMPROMISED_PREFIX = "C1CD2";
const COMPROMISED_SUFFIX = "0DA5452C0D370794759CD151058AC189F2C";
const SESSION_COOKIE = "auth-v2.session_token=";

type Mail = { to: string[] | string; subject: string; text: string };
type LegacyUser = { id: string; email: string; totp?: () => Promise<string>; backupCodes: string[]; key?: Awaited<ReturnType<typeof authenticator>> };

beforeAll(async () => applyD1Migrations(env.DATABASE, env.TEST_MIGRATIONS));
beforeEach(async () => {
  for (const table of ["rateLimit", "verification", "account_flow", "account_email_proof", "account_recovery_code", "recovery_code_delivery", "account_security_event", "session", "passkey", "twoFactor", "account", "user"])
    await env.DATABASE.prepare(`DELETE FROM ${table}`).run();
});

/** One fetch stub covers Turnstile, Resend and HIBP so the real Worker path is exercised. */
function externalServices(options: { hibpDown?: boolean } = {}) {
  const mails: Mail[] = [];
  const redeemed = new Set<string>();
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    if (url.toString() === "https://challenges.cloudflare.com/turnstile/v0/siteverify") {
      const body = await request.json() as { secret?: string; response?: string };
      const token = body.response?.match(/^local-do:([^:]+):(.+):([0-9a-f-]+)$/);
      const valid = body.secret === env.TURNSTILE_SECRET && !!token && !redeemed.has(token[3]);
      if (valid && token) redeemed.add(token[3]);
      return Response.json({ success: valid, action: valid ? token![1] : undefined, hostname: valid ? token![2] : undefined, "error-codes": valid ? [] : ["invalid-input-response"] });
    }
    if (url.origin === "https://api.resend.com" && url.pathname === "/emails") {
      mails.push(await request.json() as Mail);
      return Response.json({ id: crypto.randomUUID() });
    }
    if (url.origin === "https://api.pwnedpasswords.com" && url.pathname.startsWith("/range/")) {
      if (options.hibpDown) return new Response("unavailable", { status: 503 });
      const prefix = url.pathname.slice("/range/".length).toUpperCase();
      return new Response(prefix === COMPROMISED_PREFIX ? `${COMPROMISED_SUFFIX}:42\r\n` : "00000000000000000000000000000000000:1\r\n", { headers: { "content-type": "text/plain" } });
    }
    throw new Error(`unstubbed outbound request: ${request.method} ${request.url}`);
  });
  return { mails, restore: () => fetchSpy.mockRestore() };
}

function absorb(headers: Headers, response: Response) {
  const cookies = new Map((headers.get("cookie") ?? "").split("; ").filter(Boolean).map(pair => pair.split(/=(.*)/s) as [string, string]));
  for (const cookie of (response.headers as Headers & { getSetCookie(): string[] }).getSetCookie()) {
    const pair = cookie.split(";")[0]!;
    const separator = pair.indexOf("=");
    if (!pair.slice(separator + 1)) cookies.delete(pair.slice(0, separator));
    else cookies.set(pair.slice(0, separator), pair.slice(separator + 1));
  }
  const next = [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");
  if (next) headers.set("cookie", next); else headers.delete("cookie");
}

function browser(ip = "192.0.2.140") {
  return new Headers({ origin: ORIGIN, "content-type": "application/json", "cf-connecting-ip": ip });
}

async function request(path: string, headers: Headers, body?: unknown) {
  const pending: Promise<unknown>[] = [];
  const context = { waitUntil(promise: Promise<unknown>) { pending.push(promise); }, passThroughOnException() {}, props: {} } as ExecutionContext;
  const url = new URL(`/api/v1/auth/${path.replace(/^\//, "")}`, ORIGIN);
  const init = withTurnstileToken(url.pathname + url.search, { method: body === undefined ? "GET" : "POST", headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, ORIGIN);
  const response = await worker.fetch(new Request(url, init), env, context);
  await Promise.all(pending);
  return response;
}

function sessionTokenIssued(response: Response) {
  return (response.headers as Headers & { getSetCookie(): string[] }).getSetCookie()
    .some(cookie => cookie.startsWith(SESSION_COOKIE) && !cookie.includes("Max-Age=0"));
}

async function sessionCount(userId: string) {
  return env.DATABASE.prepare("SELECT count(*) AS n FROM session WHERE userId=?").bind(userId).first<number>("n");
}

function proofToken(mail: Mail) {
  return new URLSearchParams(new URL(mail.text.match(/https?:\/\/\S+/)![0]!).hash.slice(1)).get("token")!;
}

/** The newest mailbox proof mail, ignoring security notices other steps send. */
function verificationMail(external: { mails: Mail[] }) {
  return external.mails.filter(mail => mail.subject === "验证登录邮箱").at(-1)!;
}

/** The mailbox holder confirms the mail from another browser; it gains nothing else. */
async function confirmFromMailbox(external: { mails: Mail[] }, user: LegacyUser) {
  const other = browser("192.0.2.141");
  const flowId = await env.DATABASE.prepare("SELECT id FROM account_flow WHERE userId=?").bind(user.id).first<string>("id");
  const token = proofToken(verificationMail(external));
  expect(await (await request("email-proofs/preview", other, { token })).json()).toMatchObject({ data: { purpose: "legacy_login", stage: "awaiting_email", canConfirm: true } });
  expect((await request(`flows/${flowId}`, other)).status).toBe(400);
  expect((await request("email-proofs/confirm", other, { token })).status).toBe(200);
  expect(await (await request("get-session", other)).json()).toBeNull();
  return other;
}

/**
 * A pre-cutover account: real credentials and factors, never verified mailbox,
 * no session. Built through the real HTTP surface, then the mailbox flag is
 * reset to what a pre-migration row looks like.
 */
async function legacyAccount(options: { totp?: boolean; passkey?: boolean } = {}) {
  const api = await createApiFixture();
  const setup = await api.signIn("user");
  setup.set("origin", ORIGIN); setup.set("content-type", "application/json");
  const account = await request("get-session", setup).then(r => r.json() as Promise<{ user: { id: string; email: string } }>)
  ;
  const post = async (path: string, body: unknown) => { const r = await request(path, setup, body); absorb(setup, r); return r; };
  const get = async (path: string) => { const r = await request(path, setup); absorb(setup, r); return r; };
  const user: LegacyUser = { ...account.user, backupCodes: [] };
  if (options.totp) {
    expect((await post("security/challenge", { password: PASSWORD, purpose: "mfa" })).status).toBe(200);
    const enabled = await post("two-factor/enable", {});
    expect(enabled.status, await enabled.clone().text()).toBe(200);
    const { totpURI, enrollmentId } = await enabled.json<{ totpURI: string; enrollmentId: string }>();
    const secret = new TextDecoder().decode(base32.decode(new URL(totpURI).searchParams.get("secret")!));
    user.totp = async () => createOTP(secret).totp();
    const completed = await post("two-factor/verify-totp", { enrollmentId, code: await user.totp() });
    expect(completed.status, await completed.clone().text()).toBe(200);
    user.backupCodes = (await completed.json<{ backupCodes?: string[] }>()).backupCodes ?? [];
  }
  if (options.passkey) {
    expect((await post("security/challenge", { password: PASSWORD, purpose: "mfa" })).status).toBe(200);
    const { challenge } = await (await get("passkey/generate-register-options")).json<{ challenge: string }>();
    user.key = await authenticator();
    expect((await post("passkey/verify-registration", { response: await user.key.register(challenge), name: "旧账号钥匙" })).status).toBe(200);
  }
  await env.DATABASE.prepare("UPDATE user SET emailVerified=0 WHERE id=?").bind(user.id).run();
  await env.DATABASE.prepare("DELETE FROM session WHERE userId=?").bind(user.id).run();
  await env.DATABASE.prepare("DELETE FROM verification WHERE authUserId=?").bind(user.id).run();
  return user;
}

async function hashPassword(password: string) {
  const context = await (await createAuth(env, new Request(ORIGIN))).$context;
  return context.password.hash(password);
}

it("tracks whether a restarted legacy login actually sent mail for this application", async () => {
  const user = await legacyAccount();
  const external = externalServices();
  const tab = browser();
  try {
    const signIn = async () => {
      const response = await request("sign-in/email", tab, { email: user.email, password: PASSWORD });
      expect(response.status).toBe(200);
      absorb(tab, response);
      return response.json<{ flowId: string; emailSent: boolean }>();
    };
    expect((await signIn()).emailSent).toBe(true);
    const second = await signIn();
    expect(second.emailSent).toBe(false);
    expect(external.mails).toHaveLength(1);
    expect(await (await request("flows/" + second.flowId, tab)).json()).toMatchObject({ data: { emailSent: false } });
  } finally { external.restore(); }
});

it("keeps the mailbox proof after the password and issues a session only to the originating browser", async () => {
  const user = await legacyAccount();
  const external = externalServices();
  try {
    // The entry point still offers the original credential for a legacy mailbox.
    const entry = await request("entry", browser(), { email: user.email });
    expect(await entry.json()).toEqual({ data: { next: "login", methods: ["password"] } });
    const origin = browser();
    const login = await request("sign-in/email", origin, { email: user.email, password: PASSWORD });
    expect(login.status, await login.clone().text()).toBe(200);
    const data = await login.json<{ emailVerificationRequired: boolean; flowId: string; stage: string; expiresAt: string; resendAt?: string }>();
    expect(data).toMatchObject({ emailVerificationRequired: true, stage: "awaiting_email" });
    expect(Date.parse(data.expiresAt)).toBeGreaterThan(Date.now());
    expect(external.mails).toHaveLength(1);
    expect([external.mails[0]!.to].flat()).toEqual([user.email]);
    expect(external.mails[0]!.subject).toBe("验证登录邮箱");
    expect(sessionTokenIssued(login)).toBe(false);
    absorb(origin, login);
    expect(await (await request("get-session", origin)).json()).toBeNull();
    expect((await request("security/status?purpose=mfa", origin)).status).toBe(401);
    expect(await sessionCount(user.id)).toBe(0);

    // Too early: the mailbox has not been proven yet.
    expect((await request(`flows/${data.flowId}/complete-login`, origin, {})).status).toBe(403);
    const other = await confirmFromMailbox(external, user);
    expect((await request(`flows/${data.flowId}/complete-login`, other, {})).status).toBe(400);
    expect(await (await request("get-session", other)).json()).toBeNull();

    const done = await request(`flows/${data.flowId}/complete-login`, origin, {});
    expect(done.status, await done.clone().text()).toBe(200);
    expect(sessionTokenIssued(done)).toBe(true);
    expect(done.headers.get("cache-control")).toBe("no-store");
    expect(await done.clone().json()).toEqual({ data: { next: "session", status: true } });
    absorb(origin, done);
    expect(await (await request("get-session", origin)).json()).toMatchObject({ user: { id: user.id, emailVerified: true } });
    expect(await sessionCount(user.id)).toBe(1);
    expect(await env.DATABASE.prepare("SELECT count(*) AS n FROM account_flow WHERE id=?").bind(data.flowId).first<number>("n")).toBe(0);
    const replay = await request(`flows/${data.flowId}/complete-login`, origin, {});
    expect(replay.status).toBe(400);
    expect(await sessionCount(user.id)).toBe(1);
    expect(external.mails.filter(mail => mail.subject === "验证登录邮箱")).toHaveLength(1);
  } finally { external.restore(); }
});

it("holds the session back through TOTP and never sends a token before the mailbox", async () => {
  const user = await legacyAccount({ totp: true });
  const external = externalServices();
  try {
    const origin = browser();
    const first = await request("sign-in/email", origin, { email: user.email, password: PASSWORD });
    expect(first.status, await first.clone().text()).toBe(200);
    expect(await first.json()).toMatchObject({ twoFactorRedirect: true, twoFactorMethods: ["totp"] });
    expect(sessionTokenIssued(first)).toBe(false);
    absorb(origin, first);
    expect(external.mails).toHaveLength(0);
    expect((await request("two-factor/verify-totp", origin, { code: "000000" })).status).toBe(401);
    const second = await request("two-factor/verify-totp", origin, { code: await user.totp!() });
    expect(second.status, await second.clone().text()).toBe(200);
    const data = await second.json<{ emailVerificationRequired: boolean; flowId: string }>();
    expect(data.emailVerificationRequired).toBe(true);
    // The pre-mail response carries the flow cookie only. No session token was
    // ever queued, so there is nothing for a later cookie to override.
    expect(sessionTokenIssued(second)).toBe(false);
    expect(sessionTokenIssued(second)).toBe(false);
    expect(JSON.stringify(data)).not.toMatch(/session_token|"token"/);
    expect(external.mails).toHaveLength(1);
    absorb(origin, second);
    expect(await (await request("get-session", origin)).json()).toBeNull();
    expect(await sessionCount(user.id)).toBe(0);
    const other = await confirmFromMailbox(external, user);
    const done = await request(`flows/${data.flowId}/complete-login`, origin, {});
    expect(done.status, await done.clone().text()).toBe(200);
    absorb(origin, done);
    expect(await (await request("get-session", origin)).json()).toMatchObject({ user: { id: user.id } });
    expect(await (await request("get-session", other)).json()).toBeNull();
  } finally { external.restore(); }
});

it("holds the session back through a recovery code and opens the mailbox afterwards", async () => {
  const user = await legacyAccount({ totp: true });
  expect(user.backupCodes).toHaveLength(10);
  const external = externalServices();
  try {
    const origin = browser();
    const first = await request("sign-in/email", origin, { email: user.email, password: PASSWORD });
    absorb(origin, first);
    expect(external.mails).toHaveLength(0);
    const second = await request("two-factor/verify-backup-code", origin, { code: user.backupCodes[0]! });
    expect(second.status, await second.clone().text()).toBe(200);
    const data = await second.json<{ emailVerificationRequired: boolean; flowId: string }>();
    expect(data.emailVerificationRequired).toBe(true);
    expect(sessionTokenIssued(second)).toBe(false);
    expect(external.mails.filter(mail => mail.subject === "验证登录邮箱")).toHaveLength(1);
    absorb(origin, second);
    expect(await sessionCount(user.id)).toBe(0);
    const other = await confirmFromMailbox(external, user);
    const done = await request(`flows/${data.flowId}/complete-login`, origin, {});
    expect(done.status, await done.clone().text()).toBe(200);
    absorb(origin, done);
    expect(await (await request("get-session", origin)).json()).toMatchObject({ user: { id: user.id } });
    expect(await (await request("get-session", other)).json()).toBeNull();
    expect(await env.DATABASE.prepare("SELECT count(*) AS n FROM account_recovery_code WHERE userId=?").bind(user.id).first<number>("n")).toBe(9);
  } finally { external.restore(); }
});

it("lets a standalone Passkey with no legacy cookie open the mailbox flow", async () => {
  const user = await legacyAccount({ passkey: true });
  const external = externalServices();
  try {
    const entry = await request("entry", browser(), { email: user.email });
    expect(await entry.json()).toEqual({ data: { next: "login", methods: ["password", "passkey"] } });
    const origin = browser();
    const options = await request(`passkey/generate-authenticate-options?${new URLSearchParams({ email: user.email })}`, origin);
    const { challenge } = await options.json<{ challenge: string }>();
    absorb(origin, options);
    const signed = await request("passkey/verify-authentication", origin, { response: await user.key!.authenticate(challenge) });
    expect(signed.status, await signed.clone().text()).toBe(200);
    const data = await signed.json<{ emailVerificationRequired: boolean; flowId: string }>();
    expect(data.emailVerificationRequired).toBe(true);
    expect(sessionTokenIssued(signed)).toBe(false);
    expect(external.mails).toHaveLength(1);
    absorb(origin, signed);
    expect(await (await request("get-session", origin)).json()).toBeNull();
    expect(await sessionCount(user.id)).toBe(0);
    const other = await confirmFromMailbox(external, user);
    const done = await request(`flows/${data.flowId}/complete-login`, origin, {});
    expect(done.status, await done.clone().text()).toBe(200);
    absorb(origin, done);
    expect(await (await request("get-session", origin)).json()).toMatchObject({ user: { id: user.id, emailVerified: true } });
    expect(await (await request("get-session", other)).json()).toBeNull();
  } finally { external.restore(); }
});

it("refuses a completion after a password change, a ban, a wrong purpose, and an expired flow", async () => {
  // Every fixture is built before the single fetch stub is installed: the
  // shared sign-in helper installs and restores its own stub.
  const [user, purposeUser, lateUser] = await Promise.all([legacyAccount(), legacyAccount(), legacyAccount()]);
  const external = externalServices();
  try {
    const origin = browser();
    const login = await request("sign-in/email", origin, { email: user.email, password: PASSWORD });
    const { flowId } = await login.json<{ flowId: string }>();
    absorb(origin, login);
    expect((await request("email-proofs/confirm", origin, { token: proofToken(verificationMail(external)) })).status).toBe(200);
    await env.DATABASE.prepare("UPDATE account SET password=?,passwordVersion=passwordVersion+1 WHERE userId=? AND providerId='credential'")
      .bind("$2a$10$invalidatedlegacyhashinvalidatedlegacy", user.id).run();
    const stale = await request(`flows/${flowId}/complete-login`, origin, {});
    expect(stale.status).toBe(409);
    expect(await sessionCount(user.id)).toBe(0);
    expect(await env.DATABASE.prepare("SELECT emailVerified FROM user WHERE id=?").bind(user.id).first<number>("emailVerified")).toBe(0);
    // A stored hash that no longer verifies is an ordinary wrong password.
    const corrupt = await request("sign-in/email", origin, { email: user.email, password: PASSWORD });
    expect(corrupt.status).toBe(401);
    expect(await corrupt.json()).toMatchObject({ code: "INVALID_EMAIL_OR_PASSWORD" });
    await env.DATABASE.prepare("UPDATE account SET password=?,passwordVersion=passwordVersion WHERE userId=? AND providerId='credential'")
      .bind(await hashPassword(PASSWORD), user.id).run();

    // Banned at completion time: refused, and the mailbox stays unverified.
    await env.DATABASE.prepare("UPDATE account_email_cooldown SET resendAt=0 WHERE recipient=?").bind(user.email).run();
    const banned = browser("192.0.2.142");
    const again = await request("sign-in/email", banned, { email: user.email, password: PASSWORD });
    expect(again.status, await again.clone().text()).toBe(200);
    const bannedFlow = await again.json<{ flowId: string }>();
    absorb(banned, again);
    await env.DATABASE.prepare("UPDATE user SET banned=1 WHERE id=?").bind(user.id).run();
    expect((await request("email-proofs/confirm", banned, { token: proofToken(verificationMail(external)) })).status).toBe(200);
    const refused = await request(`flows/${bannedFlow.flowId}/complete-login`, banned, {});
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: "BANNED" });
    expect(await sessionCount(user.id)).toBe(0);
    // An expired ban no longer blocks the already-proven flow.
    await env.DATABASE.prepare("UPDATE user SET banned=1,banExpires=? WHERE id=?").bind(new Date(Date.now() - 1000).toISOString(), user.id).run();
    const expiredBan = await request(`flows/${bannedFlow.flowId}/complete-login`, banned, {});
    expect(expiredBan.status, await expiredBan.clone().text()).toBe(200);
    expect(sessionTokenIssued(expiredBan)).toBe(true);
    expect(await sessionCount(user.id)).toBe(1);

    // Another purpose is refused even with the right browser.
    const other = browser("192.0.2.143");
    const otherLogin = await request("sign-in/email", other, { email: purposeUser.email, password: PASSWORD });
    expect(otherLogin.status, await otherLogin.clone().text()).toBe(200);
    const otherFlow = await otherLogin.json<{ flowId: string }>();
    absorb(other, otherLogin);
    await env.DATABASE.prepare("UPDATE account_flow SET purpose='registration' WHERE id=?").bind(otherFlow.flowId).run();
    expect((await request(`flows/${otherFlow.flowId}/complete-login`, other, {})).status).toBe(400);

    // An expired flow is refused even though every other condition holds.
    const late = browser("192.0.2.144");
    const lateLogin = await request("sign-in/email", late, { email: lateUser.email, password: PASSWORD });
    const lateFlow = await lateLogin.json<{ flowId: string }>();
    absorb(late, lateLogin);
    expect((await request("email-proofs/confirm", late, { token: proofToken(verificationMail(external)) })).status).toBe(200);
    await env.DATABASE.prepare("UPDATE account_flow SET expiresAt=? WHERE id=?").bind(Date.now() - 1, lateFlow.flowId).run();
    expect((await request(`flows/${lateFlow.flowId}/complete-login`, late, {})).status).toBe(400);
    expect(await sessionCount(lateUser.id)).toBe(0);
  } finally { external.restore(); }
});

it("mails the password reset only after the mailbox is proven and never issues a session", async () => {
  for (const [password, reason] of [[COMPROMISED_PASSWORD, "exposed"], ["short", "short"]] as const) {
    const user = await legacyAccount();
    await env.DATABASE.prepare("UPDATE account SET password=? WHERE userId=? AND providerId='credential'")
      .bind(await hashPassword(password), user.id).run();
    const external = externalServices();
    try {
      const origin = browser();
      const login = await request("sign-in/email", origin, { email: user.email, password });
      expect(login.status, await login.clone().text()).toBe(200);
      const data = await login.json<{ emailVerificationRequired: boolean; flowId: string }>();
      expect(data.emailVerificationRequired).toBe(true);
      // Only the verification mail so far. No reset mail, no session.
      expect(external.mails.map(mail => mail.subject)).toEqual(["验证登录邮箱"]);
      expect(sessionTokenIssued(login)).toBe(false);
      absorb(origin, login);
      expect(await sessionCount(user.id)).toBe(0);
      expect((await request("email-proofs/confirm", origin, { token: proofToken(verificationMail(external)) })).status).toBe(200);
      const done = await request(`flows/${data.flowId}/complete-login`, origin, {});
      expect(done.status, await done.clone().text()).toBe(200);
      expect(await done.json()).toMatchObject({ data: { next: "password_reset_required", reason } });
      expect(sessionTokenIssued(done)).toBe(false);
      expect(await sessionCount(user.id)).toBe(0);
      expect(external.mails.map(mail => mail.subject)).toEqual(["验证登录邮箱", expect.stringContaining("重置")]);
      expect(await env.DATABASE.prepare("SELECT emailVerified FROM user WHERE id=?").bind(user.id).first<number>("emailVerified")).toBe(1);
      expect(await env.DATABASE.prepare("SELECT count(*) AS n FROM account_flow WHERE id=?").bind(data.flowId).first<number>("n")).toBe(0);
      // The ordinary link-based reset still has to be finished in the browser
      // that opens it, and the user signs in again afterwards.
      expect(external.mails[1]!.text).toMatch(/reset-password\//);
      expect((await request(`flows/${data.flowId}/complete-login`, origin, {})).status).toBe(400);
    } finally { external.restore(); }
  }
});

it("keeps school binding and entitlements on the original account id", async () => {
  const user = await legacyAccount();
  await env.DATABASE.prepare("INSERT INTO cqu_bind_addresses(token,user_id,sender_whitelist,status) VALUES (?,?,'[]','active')")
    .bind(`legacy-${user.id}`, user.id).run();
  const external = externalServices();
  try {
    const origin = browser();
    const login = await request("sign-in/email", origin, { email: user.email, password: PASSWORD });
    const { flowId } = await login.json<{ flowId: string }>();
    absorb(origin, login);
    expect((await request("email-proofs/confirm", origin, { token: proofToken(verificationMail(external)) })).status).toBe(200);
    const done = await request(`flows/${flowId}/complete-login`, origin, {});
    expect(done.status, await done.clone().text()).toBe(200);
    absorb(origin, done);
    expect(await (await request("get-session", origin)).json()).toMatchObject({ user: { id: user.id } });
    expect(await env.DATABASE.prepare("SELECT user_id FROM cqu_bind_addresses WHERE token=?").bind(`legacy-${user.id}`).first<string>("user_id")).toBe(user.id);
    expect(await env.DATABASE.prepare("SELECT count(*) AS n FROM user").first<number>("n")).toBe(1);
  } finally { external.restore(); }
});
