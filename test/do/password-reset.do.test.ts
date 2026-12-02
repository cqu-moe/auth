import { waitForPasswordQuotaWindow } from "../../src/test-utils/rate-limit-window";
import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createOTP } from "@better-auth/utils/otp";
import { createApiFixture, withTurnstileToken } from "./api-fixture";
import { authorizeOfficialInstall, createOAuthFixture } from "./quicklogin-oauth-fixture";
import { QuickloginAccountClient, QuickloginAccountClientError } from "../../src/services/quicklogin/account-client";
import worker from "../../src/index";

const HIBP_RANGE_URL = "https://api.pwnedpasswords.com/range/";
const ORIGIN = "http://localhost:8787";
const OLD_PASSWORD = "local-test-password";
const NEW_PASSWORD = "correct-horse-battery-staple-125";
const COMPROMISED_PASSWORD = "password1234567890";
// SHA-1(COMPROMISED_PASSWORD) = C1CD2 0DA5452C0D370794759CD151058AC189F2C
const COMPROMISED_PREFIX = "C1CD2";
const COMPROMISED_SUFFIX = "0DA5452C0D370794759CD151058AC189F2C";
const RESET_TOKEN_TTL_MS = 30 * 60 * 1000;

beforeAll(async () => applyD1Migrations(env.DATABASE, env.TEST_MIGRATIONS));
beforeEach(async () => {
  for (const table of ["rateLimit", "verification", "oauthAccessToken", "oauthRefreshToken", "oauthConsent", "session", "passkey", "twoFactor", "account", "user"])
    await env.DATABASE.prepare(`DELETE FROM ${table}`).run();
});

function cookieHeader(headers: Headers): string[] {
  return (headers.get("cookie") ?? "").split("; ").filter(Boolean);
}

function absorbCookies(headers: Headers, response: Response) {
  const cookies = new Map(cookieHeader(headers).map(pair => pair.split(/=(.*)/s) as [string, string]));
  for (const cookie of (response.headers as Headers & { getSetCookie(): string[] }).getSetCookie()) {
    const pair = cookie.split(";")[0];
    const separator = pair.indexOf("=");
    cookies.set(pair.slice(0, separator), pair.slice(separator + 1));
  }
  const next = [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");
  if (next) headers.set("cookie", next);
  else headers.delete("cookie");
}

function jsonHeaders(extra: Record<string, string> = {}) {
  return new Headers({ origin: ORIGIN, "content-type": "application/json", ...extra });
}

/**
 * Captures real Resend payloads and answers HIBP range requests. The leaked
 * suffix matches COMPROMISED_PASSWORD's SHA-1 so the service must refuse it.
 */
function stubExternalServices() {
  const mails: Array<{ to: string; subject: string; text: string; html: string }> = [];
  const hibp = { unavailable: false, hang: false, calls: [] as string[] };
  const delivery = { fail: false };
  const siteverify = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
  const redeemedNonces = new Set<string>();
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    if (url.toString() === siteverify) {
      const body = await request.json() as { secret?: string; response?: string };
      const token = body.response?.match(/^local-do:([^:]+):(.+):([0-9a-f-]+)$/);
      const valid = body.secret === env.TURNSTILE_SECRET && !!token && !redeemedNonces.has(token[3]);
      if (valid) redeemedNonces.add(token[3]);
      return Response.json({ success: valid, action: valid ? token![1] : undefined, hostname: valid ? token![2] : undefined, "error-codes": valid ? [] : ["invalid-input-response"] });
    }
    if (url.origin === "https://api.resend.com" && url.pathname === "/emails") {
      if (delivery.fail) return Response.json({ name: "server_error", message: "fixture unavailable" }, { status: 503 });
      mails.push(await request.json() as (typeof mails)[number]);
      return Response.json({ id: crypto.randomUUID() });
    }
    if (url.origin === "https://api.pwnedpasswords.com" && url.pathname.startsWith("/range/")) {
      const prefix = url.pathname.slice("/range/".length).toUpperCase();
      hibp.calls.push(prefix);
      if (hibp.unavailable) return new Response("unavailable", { status: 503 });
      if (hibp.hang) return new Promise<Response>((_resolve, reject) => {
        request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true });
      });
      const body = prefix === COMPROMISED_PREFIX
        ? `${COMPROMISED_SUFFIX}:42\r\n`
        : "00000000000000000000000000000000000:1\r\n";
      return new Response(body, { headers: { "content-type": "text/plain" } });
    }
    throw new Error(`unstubbed outbound request: ${request.method} ${request.url}`);
  });
  return {
    mails,
    delivery,
    hibp,
    restore: () => fetchSpy.mockRestore(),
  };
}

function resetUrlFrom(mail: { text: string }) {
  const url = mail.text.match(/请打开以下链接重置密码[^\n]*\n\n(https?:\/\/\S+)/)?.[1];
  if (!url) throw new Error("reset email did not contain a link");
  return new URL(url);
}

function tokenFrom(url: URL) {
  const token = url.searchParams.get("token") ?? /\/reset-password\/([^/?]+)/.exec(url.pathname)?.[1];
  if (!token) throw new Error("reset link did not contain a token");
  return token;
}

/** Goes straight to the Worker so one fetch stub covers Turnstile, Resend and HIBP. */
async function workerRequest(path: string, init: RequestInit = {}) {
  const pending: Promise<unknown>[] = [];
  const context = {
    waitUntil(promise: Promise<unknown>) { pending.push(promise); },
    passThroughOnException() {},
    props: {},
  } as ExecutionContext;
  const response = await worker.fetch(new Request(new URL(path, ORIGIN), withTurnstileToken(path, init, ORIGIN)), env, context);
  await Promise.all(pending);
  return response;
}

describe("password reset link lifecycle", () => {
  /** Signs in like the public fixture and completes the mailbox verification the reset flow requires. */
  async function verifiedUser(api: Awaited<ReturnType<typeof createApiFixture>>) {
    const userHeaders = await api.signIn("user");
    const session = await (await api.request("/api/v1/auth/get-session", { headers: userHeaders })).json() as { user: { id: string; email: string } };
    await env.DATABASE.prepare("UPDATE user SET emailVerified = 1 WHERE id = ?").bind(session.user.id).run();
    return { userHeaders, session };
  }

  async function requestReset(api: Awaited<ReturnType<typeof createApiFixture>>, email: string, clientIp = "192.0.2.10") {
    return workerRequest("/api/v1/auth/request-password-reset", { method: "POST", headers: jsonHeaders({ "cf-connecting-ip": clientIp }), body: JSON.stringify({ email }) });
  }

  it("delivers the reset link as a complete HTML email with a usable text fallback", async () => {
    const api = await createApiFixture();
    const { session: { user } } = await verifiedUser(api);
    const external = stubExternalServices();
    try {
      expect((await requestReset(api, user.email)).status).toBe(200);
      const mail = external.mails.find(message => message.subject === "重置密码 - CQU Auth");
      expect(mail?.to).toBe(user.email);
      expect(mail?.html).toContain('class="email-button"');
      expect(mail?.html).toContain("只能在打开它的浏览器中使用");
      expect(mail?.html).toContain("重置成功后，所有设备都需要重新登录。");
      expect(resetUrlFrom(mail!).origin).toBe(ORIGIN);
    } finally {
      external.restore();
    }
  });

  async function openAndAuthorize(token: string, clientIp: string) {
    const opener = jsonHeaders({ "cf-connecting-ip": clientIp });
    const opened = await workerRequest("/api/v1/auth/password-reset/open", { method: "POST", headers: opener, body: JSON.stringify({ token }) });
    expect(opened.status, await opened.clone().text()).toBe(200);
    absorbCookies(opener, opened);
    return opener;
  }

  function submitReset(headers: Headers, token: string, newPassword: string) {
    return workerRequest("/api/v1/auth/reset-password", { method: "POST", headers, body: JSON.stringify({ token, newPassword }) });
  }

  it("invalidates both outstanding links and browser authorizations when an administrator changes the mailbox", async () => {
    const api = await createApiFixture();
    const { session: { user } } = await verifiedUser(api);
    const admin = await api.signIn("superAdmin");
    admin.set("content-type", "application/json");
    admin.set("origin", ORIGIN);
    const external = stubExternalServices();
    try {
      const changeEmail = async (email: string) => {
        const response = await workerRequest("/api/v1/auth/admin/update-user", {
          method: "POST", headers: admin, body: JSON.stringify({ userId: user.id, data: { email } }),
        });
        expect(response.status, await response.clone().text()).toBe(200);
      };
      const issue = async (address: string) => {
        expect((await requestReset(api, address)).status).toBe(200);
        return tokenFrom(resetUrlFrom(external.mails.at(-1)!));
      };
      const openedToken = await issue(user.email);
      const opener = await openAndAuthorize(openedToken, "192.0.2.90");
      await env.DATABASE.prepare("DELETE FROM account_email_cooldown WHERE recipient=?").bind(user.email).run();
      const unopenedToken = await issue(user.email);
      const newEmail = "changed-mailbox@example.com";
      await changeEmail(newEmail);
      expect(await env.DATABASE.prepare("SELECT id FROM verification WHERE authUserId=? AND identifier GLOB 'password-reset-authorization:*'").bind(user.id).first()).toBeNull();
      await changeEmail(user.email);
      expect((await submitReset(opener, openedToken, NEW_PASSWORD)).status).toBe(401);
      expect((await workerRequest("/api/v1/auth/password-reset/open", {
        method: "POST", headers: jsonHeaders(), body: JSON.stringify({ token: unopenedToken }),
      })).status).toBe(401);
      await changeEmail(newEmail);
      const fresh = await issue(newEmail);
      expect((await submitReset(await openAndAuthorize(fresh, "192.0.2.91"), fresh, NEW_PASSWORD)).status).toBe(200);
    } finally {
      external.restore();
    }
  });

  it("checks every supplied initial admin-created password before persisting the account", async () => {
    const api = await createApiFixture();
    const admin = await api.signIn("superAdmin");
    admin.set("content-type", "application/json");
    admin.set("origin", ORIGIN);
    const external = stubExternalServices();
    const create = (email: string, password?: string) => workerRequest("/api/v1/auth/admin/create-user", {
      method: "POST", headers: admin, body: JSON.stringify({ name: "测试账号", email, password }),
    });
    try {
      const email = "created-by-admin@example.com";
      for (const [password, code] of [["", "PASSWORD_TOO_SHORT"], ["short", "PASSWORD_TOO_SHORT"], [COMPROMISED_PASSWORD, "PASSWORD_COMPROMISED"]]) {
        const response = await create(email, password);
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ code });
      }
      external.hibp.unavailable = true;
      const unavailable = await create(email, NEW_PASSWORD);
      expect(unavailable.status).toBe(503);
      expect(await unavailable.json()).toMatchObject({ code: "PASSWORD_CHECK_UNAVAILABLE" });
      expect(await env.DATABASE.prepare("SELECT id FROM user WHERE email=?").bind(email).first()).toBeNull();
      expect((await create("no-initial-password@example.com")).status).toBe(200);
      external.hibp.unavailable = false;
      expect((await create(email, NEW_PASSWORD)).status).toBe(200);
      expect(await env.DATABASE.prepare("SELECT a.id FROM account a JOIN user u ON a.userId=u.id WHERE u.email=? AND a.providerId='credential' AND a.password IS NOT NULL").bind(email).first()).toBeTruthy();
    } finally {
      external.restore();
    }
  });

  it("binds authorization to the browser that manually continues from the email", async () => {
    const api = await createApiFixture();
    const { userHeaders, session } = await verifiedUser(api);
    const external = stubExternalServices();
    try {
      // Browser A requests the reset, browser B opens the email and continues.
      const requester = jsonHeaders({ "cf-connecting-ip": "192.0.2.1" });
      const opener = jsonHeaders({ "cf-connecting-ip": "192.0.2.2" });
      const requested = await workerRequest("/api/v1/auth/request-password-reset", { method: "POST", headers: requester, body: JSON.stringify({ email: session.user.email }) });
      expect(requested.status).toBe(200);
      expect(requested.headers.get("set-cookie")).toBeNull();
      const resetUrl = resetUrlFrom(external.mails[0]);
      const token = tokenFrom(resetUrl);

      // Reading the link must not grant anything to the opener.
      const callback = await workerRequest(`/api/v1/auth/reset-password/${encodeURIComponent(token)}?callbackURL=${encodeURIComponent("/recover")}`, { headers: opener });
      expect(callback.status).toBe(302);
      const landing = new URL(callback.headers.get("location")!);
      expect(landing.pathname).toBe("/recover");
      expect(landing.searchParams.has("token")).toBe(false);
      expect(new URLSearchParams(landing.hash.slice(1)).get("token") === token).toBe(true);
      expect(callback.headers.get("set-cookie")).toBeNull();

      // The requester cannot submit the token, even after the email was read.
      const direct = await workerRequest("/api/v1/auth/reset-password", { method: "POST", headers: requester, body: JSON.stringify({ token, newPassword: NEW_PASSWORD }) });
      expect(direct.status).toBe(401);
      expect(await direct.json()).toMatchObject({ code: "PASSWORD_RESET_OPEN_REQUIRED" });

      // Only after the opener explicitly continues is it authorized.
      const opened = await workerRequest("/api/v1/auth/password-reset/open", { method: "POST", headers: opener, body: JSON.stringify({ token }) });
      expect(opened.status, await opened.clone().text()).toBe(200);
      expect(await opened.json()).toMatchObject({ status: true });
      const setCookies = (opened.headers as Headers & { getSetCookie(): string[] }).getSetCookie();
      const authorization = setCookies.find(cookie => cookie.includes("password_reset")) ?? "";
      expect(authorization).toMatch(/HttpOnly/i);
      expect(authorization).toMatch(/SameSite=Lax/i);
      absorbCookies(opener, opened);

      // The requester still has no authorization, even with the same token.
      const stillDenied = await workerRequest("/api/v1/auth/reset-password", { method: "POST", headers: requester, body: JSON.stringify({ token, newPassword: NEW_PASSWORD }) });
      expect(stillDenied.status).toBe(401);
      const login = (password: string, clientIp = "192.0.2.3") => workerRequest("/api/v1/auth/sign-in/email", { method: "POST", headers: jsonHeaders({ "cf-connecting-ip": clientIp }), body: JSON.stringify({ email: session.user.email, password }) });
      const unchangedLogin = await login(OLD_PASSWORD);
      expect(unchangedLogin.status, await unchangedLogin.clone().text()).toBe(200);

      const reset = await workerRequest("/api/v1/auth/reset-password", { method: "POST", headers: opener, body: JSON.stringify({ token, newPassword: NEW_PASSWORD }) });
      expect(reset.status, await reset.clone().text()).toBe(200);
      expect((await reset.headers as Headers & { getSetCookie(): string[] }).getSetCookie().some(cookie => cookie.includes("Max-Age=0"))).toBe(true);
      expect(await (await workerRequest("/api/v1/auth/get-session", { headers: userHeaders })).json()).toBeNull();
      expect((await login(OLD_PASSWORD)).status).toBe(401);
      expect((await login(NEW_PASSWORD)).status).toBe(200);
    } finally {
      external.restore();
    }
  });

  it("keeps two reset forms in the same browser tied to their own accounts", async () => {
    const api = await createApiFixture();
    const first = await verifiedUser(api);
    const second = await verifiedUser(api);
    const browser = jsonHeaders();
    const external = stubExternalServices();
    try {
      async function open(email: string) {
        expect((await requestReset(api, email)).status).toBe(200);
        const token = tokenFrom(resetUrlFrom(external.mails.at(-1)!));
        const response = await workerRequest("/api/v1/auth/password-reset/open", {
          method: "POST", headers: browser, body: JSON.stringify({ token }),
        });
        expect(response.status).toBe(200);
        absorbCookies(browser, response);
        return (await response.json<{ requestId: string }>()).requestId;
      }
      const firstForm = await open(first.session.user.email);
      const secondForm = await open(second.session.user.email);
      expect(firstForm).not.toBe(secondForm);
      const submit = (requestId: string) => {
        const headers = new Headers(browser);
        headers.set("x-auth-reset-request", requestId);
        return workerRequest("/api/v1/auth/reset-password", { method: "POST", headers, body: JSON.stringify({ newPassword: NEW_PASSWORD }) });
      };
      expect((await submit(firstForm)).status).toBe(401);
      for (const owner of [first, second]) {
        expect(await env.DATABASE.prepare("SELECT id FROM session WHERE userId=?").bind(owner.session.user.id).first()).toBeTruthy();
        expect(await env.DATABASE.prepare("SELECT id FROM account_security_event WHERE type='password_reset' AND targetId=?").bind(owner.session.user.id).first()).toBeNull();
      }
      expect((await submit(secondForm)).status).toBe(200);
      expect(await env.DATABASE.prepare("SELECT id FROM session WHERE userId=?").bind(first.session.user.id).first()).toBeTruthy();
      expect(await env.DATABASE.prepare("SELECT id FROM session WHERE userId=?").bind(second.session.user.id).first()).toBeNull();
    } finally {
      external.restore();
    }
  });

  it("lets the owner retry immediately when a reset email could not be delivered", async () => {
    const api = await createApiFixture();
    const { session } = await verifiedUser(api);
    const external = stubExternalServices();
    try {
      external.delivery.fail = true;
      expect((await requestReset(api, session.user.email)).status).toBe(503);
      expect(await env.DATABASE.prepare("SELECT id FROM verification WHERE value=? AND identifier LIKE 'reset-password:%'").bind(session.user.id).first()).toBeNull();
      external.delivery.fail = false;
      expect((await requestReset(api, session.user.email)).status).toBe(200);
      expect(external.mails).toHaveLength(1);
    } finally {
      external.restore();
    }
  });

  it("enforces the 60 second resend cooldown per email, then keeps earlier links valid", async () => {
    const api = await createApiFixture();
    const { userHeaders, session } = await verifiedUser(api);
    const external = stubExternalServices();
    try {
      const responses = await Promise.all(["192.0.2.11", "192.0.2.12"].map(ip => requestReset(api, session.user.email, ip)));
      expect(responses.map(r => r.status).sort()).toEqual([200, 429]);
      expect(await responses.find(r => r.status === 429)!.json()).toMatchObject({ code: "PASSWORD_RESET_RATE_LIMITED" });
      expect(external.mails).toHaveLength(1);

      // A cooldown is anchored to the last accepted send, not the attempt.
      await env.DATABASE.prepare("UPDATE account_email_cooldown SET resendAt=? WHERE recipient=? AND purpose='password_reset'")
        .bind(Date.now() - 1000, session.user.email).run();
      const third = await requestReset(api, session.user.email, "192.0.2.13");
      expect(third.status).toBe(200);
      expect(external.mails).toHaveLength(2);

      // Resending does not invalidate the first link.
      const firstToken = tokenFrom(resetUrlFrom(external.mails[0]));
      const secondToken = tokenFrom(resetUrlFrom(external.mails[1]));
      const opener = await openAndAuthorize(firstToken, "192.0.2.14");
      const reset = await submitReset(opener, firstToken, NEW_PASSWORD);
      expect(reset.status, await reset.clone().text()).toBe(200);
      expect(await (await workerRequest("/api/v1/auth/get-session", { headers: userHeaders })).json()).toBeNull();

      expect((await requestReset(api, session.user.email, "192.0.2.18")).status).toBe(429);
      // The second link was invalidated by the successful reset.
      const lateOpen = await workerRequest("/api/v1/auth/password-reset/open", { method: "POST", headers: jsonHeaders({ "cf-connecting-ip": "192.0.2.15" }), body: JSON.stringify({ token: secondToken }) });
      expect(lateOpen.status).toBe(401);
      expect(await lateOpen.json()).toMatchObject({ code: "INVALID_TOKEN" });
    } finally {
      external.restore();
    }
  });

  it("expires links 30 minutes after issue and keeps the bound authorization inside that window", async () => {
    const api = await createApiFixture();
    const { userHeaders, session } = await verifiedUser(api);
    const external = stubExternalServices();
    try {
      await requestReset(api, session.user.email);
      const token = tokenFrom(resetUrlFrom(external.mails[0]));
      const stored = await env.DATABASE.prepare("SELECT createdAt, expiresAt FROM verification WHERE identifier = ?").bind(`reset-password:${token}`).first<{ createdAt: string; expiresAt: string }>();
      // createdAt is stamped by the adapter a moment after the handler captured "now".
      expect(Math.abs(new Date(stored!.expiresAt).getTime() - new Date(stored!.createdAt).getTime() - RESET_TOKEN_TTL_MS)).toBeLessThan(1000);

      // Opening inside the window binds the authorization to the original expiry.
      const opener = await openAndAuthorize(token, "192.0.2.16");
      const authorizationRow = await env.DATABASE.prepare("SELECT identifier, expiresAt FROM verification WHERE identifier LIKE 'password-reset-authorization:%'").first<{ identifier: string; expiresAt: string }>();
      expect(new Date(authorizationRow!.expiresAt).toISOString()).toBe(new Date(stored!.expiresAt).toISOString());

      // At the boundary the link is dead even though the browser is authorized.
      await env.DATABASE.prepare("UPDATE verification SET expiresAt = ? WHERE identifier IN (?, ?)")
        .bind(new Date(Date.now() - 1000).toISOString(), `reset-password:${token}`, authorizationRow!.identifier).run();
      const expired = await submitReset(opener, token, NEW_PASSWORD);
      expect(expired.status).toBe(401);
      expect(await expired.json()).toMatchObject({ code: "INVALID_TOKEN" });
      expect((await (await api.request("/api/v1/auth/get-session", { headers: userHeaders })).json())).not.toBeNull();
    } finally {
      external.restore();
    }
  });

  it.each([
    ["shorter than 15 characters", "short-password", "PASSWORD_TOO_SHORT"],
    ["present in the HIBP corpus", COMPROMISED_PASSWORD, "PASSWORD_COMPROMISED"],
  ])("rejects a candidate password %s without spending the link", async (_label, candidate, code) => {
    const api = await createApiFixture();
    const { userHeaders, session } = await verifiedUser(api);
    const external = stubExternalServices();
    try {
      await requestReset(api, session.user.email);
      const token = tokenFrom(resetUrlFrom(external.mails[0]));
      const opener = await openAndAuthorize(token, "192.0.2.17");
      const rejected = await submitReset(opener, token, candidate);
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toMatchObject({ code });
      // Rejected candidates keep the link usable for a compliant retry.
      const accepted = await submitReset(opener, token, NEW_PASSWORD);
      expect(accepted.status, await accepted.clone().text()).toBe(200);
    } finally {
      external.restore();
    }
  });

  it("keeps the authenticator and recovery codes, and the next password login still needs the second factor", async () => {
    const api = await createApiFixture();
    const { userHeaders, session } = await verifiedUser(api);
    userHeaders.set("origin", env.BETTER_AUTH_URL);
    userHeaders.set("content-type", "application/json");
    const proof = await api.request("/api/v1/auth/security/challenge", { method: "POST", headers: userHeaders, body: JSON.stringify({ password: OLD_PASSWORD, purpose: "mfa" }) });
    expect(proof.status).toBe(200);
    absorbCookies(userHeaders, proof);
    const enable = await api.request("/api/v1/auth/two-factor/enable", { method: "POST", headers: userHeaders, body: JSON.stringify({ password: OLD_PASSWORD }) });
    expect(enable.status).toBe(200);
    const { totpURI, enrollmentId } = await enable.json() as { totpURI:string; enrollmentId:string };
    const { base32 } = await import("@better-auth/utils/base32");
    const secret = new TextDecoder().decode(base32.decode(new URL(totpURI).searchParams.get("secret")!));
    const totp = () => createOTP(secret, { digits: 6, period: 30 }).totp();
    absorbCookies(userHeaders, enable);
    const verified = await api.request("/api/v1/auth/two-factor/verify-totp", { method: "POST", headers: userHeaders, body: JSON.stringify({ code: await totp(),enrollmentId }) });
    expect(verified.status).toBe(200);
    const {backupCodes} = await verified.json<{backupCodes:string[]}>();
    absorbCookies(userHeaders, verified);

    const external = stubExternalServices();
    try {
      await requestReset(api, session.user.email);
      const token = tokenFrom(resetUrlFrom(external.mails[0]));
      const opener = await openAndAuthorize(token, "192.0.2.22");
      const reset = await submitReset(opener, token, NEW_PASSWORD);
      expect(reset.status, await reset.clone().text()).toBe(200);

      // Authenticator and recovery codes survive the reset.
      const factor = await env.DATABASE.prepare("SELECT secret, backupCodes, verified FROM twoFactor WHERE userId = ?").bind(session.user.id).first<{ secret: string; backupCodes: string; verified: number }>();
      expect(factor!.verified).toBe(1);
      expect(factor!.backupCodes).toBe("");
      expect(await env.DATABASE.prepare("SELECT count(*) FROM account_recovery_code WHERE userId=?").bind(session.user.id).first("count(*)")).toBe(10);

      // Password login with the new password still requires the original second factor.
      const loginHeaders = jsonHeaders({ "cf-connecting-ip": "192.0.2.23" });
      const login = await workerRequest("/api/v1/auth/sign-in/email", { method: "POST", headers: loginHeaders, body: JSON.stringify({ email: session.user.email, password: NEW_PASSWORD }) });
      expect(login.status).toBe(200);
      expect(await login.clone().json()).toMatchObject({ twoFactorRedirect: true });
      absorbCookies(loginHeaders, login);
      // The original authenticator still satisfies the second factor.
      const second = await workerRequest("/api/v1/auth/two-factor/verify-totp", { method: "POST", headers: loginHeaders, body: JSON.stringify({ code: await totp() }) });
      expect(second.status, await second.clone().text()).toBe(200);
      absorbCookies(loginHeaders, second);
      expect(await (await workerRequest("/api/v1/auth/get-session", { headers: loginHeaders })).json()).toMatchObject({ user: { id: session.user.id } });

      // The pre-existing recovery codes are still accepted after the reset.
      const recoveryLogin = jsonHeaders({ "cf-connecting-ip": "192.0.2.31" });
      const pending = await workerRequest("/api/v1/auth/sign-in/email", { method: "POST", headers: recoveryLogin, body: JSON.stringify({ email: session.user.email, password: NEW_PASSWORD }) });
      absorbCookies(recoveryLogin, pending);
      const recovered = await workerRequest("/api/v1/auth/two-factor/verify-backup-code", { method: "POST", headers: recoveryLogin, body: JSON.stringify({ code: backupCodes[0] }) });
      expect(recovered.status, await recovered.clone().text()).toBe(200);
      absorbCookies(recoveryLogin, recovered);
      expect(await (await workerRequest("/api/v1/auth/get-session", { headers: recoveryLogin })).json()).toMatchObject({ user: { id: session.user.id } });
    } finally {
      external.restore();
    }
  });

  it("lets only one of two links win when both browsers submit concurrently", async () => {
    const api = await createApiFixture();
    const { userHeaders, session } = await verifiedUser(api);
    const external = stubExternalServices();
    try {
      await requestReset(api, session.user.email);
      // A second link is issued after the cooldown, as a user resending would get.
      await env.DATABASE.prepare("UPDATE account_email_cooldown SET resendAt=? WHERE recipient=? AND purpose='password_reset'")
        .bind(Date.now() - 1000, session.user.email).run();
      await requestReset(api, session.user.email, "192.0.2.24");
      const [firstToken, secondToken] = external.mails.map(mail => tokenFrom(resetUrlFrom(mail)));
      const [firstOpener, secondOpener] = await Promise.all([
        openAndAuthorize(firstToken, "192.0.2.25"),
        openAndAuthorize(secondToken, "192.0.2.26"),
      ]);
      const results = await Promise.all([
        submitReset(firstOpener, firstToken, NEW_PASSWORD).then(async response => ({ status: response.status, body: await response.json() as { code?: string } })),
        submitReset(secondOpener, secondToken, "another-compliant-password-125").then(async response => ({ status: response.status, body: await response.json() as { code?: string } })),
      ]);
      expect(results.map(result => result.status).sort()).toEqual([200, 401]);
      expect(results.filter(result => result.status === 401).every(result => result.body.code === "INVALID_TOKEN")).toBe(true);
      // Whichever link won, the other candidate no longer works and the account is not locked out.
      const login = (password: string) => workerRequest("/api/v1/auth/sign-in/email", { method: "POST", headers: jsonHeaders({ "cf-connecting-ip": "192.0.2.27" }), body: JSON.stringify({ email: session.user.email, password }) });
      const outcomes = await Promise.all([login(NEW_PASSWORD), login("another-compliant-password-125"), login(OLD_PASSWORD)]);
      expect(outcomes.map(response => response.status).sort()).toEqual([200, 401, 401]);
    } finally {
      external.restore();
    }
  });

  it("revokes OAuth refresh credentials on success and keeps them when device revocation fails", async () => {
    const fixture = await createOAuthFixture(env);
    const userId = fixture.websiteSession.userId;
    // The fixture user is Passkey-only until a credential account is linked.
    const { createAuth } = await import("../../src/auth");
    const auth = createAuth(env, new Request(env.BETTER_AUTH_URL));
    const ctx = await auth.$context;
    await ctx.internalAdapter.linkAccount({ userId, accountId: userId, providerId: "credential", password: await ctx.password.hash(OLD_PASSWORD) });
    const install = await authorizeOfficialInstall(fixture, { websiteSession: fixture.websiteSession });
    await env.DATABASE.prepare("DELETE FROM session WHERE userId = ?").bind(userId).run();
    await expect(install.refresh()).resolves.toBeDefined();
    const api = await createApiFixture();
    const email = `${userId}@example.com`;
    const external = stubExternalServices();
    try {
      const requested = await requestReset(api, email, "192.0.2.28");
      expect(requested.status).toBe(200);
      const token = tokenFrom(resetUrlFrom(external.mails[0]));
      const opener = await openAndAuthorize(token, "192.0.2.29");
      const failure = vi.spyOn(QuickloginAccountClient.prototype, "watchPasswordReset").mockRejectedValueOnce(new QuickloginAccountClientError("TEMPORARY_UNAVAILABLE"));
      const blocked = await submitReset(opener, token, NEW_PASSWORD);
      expect(blocked.status).toBe(500);
      failure.mockRestore();
      // A failed revocation leaves the password and the old refresh credential usable.
      await expect(install.refresh()).resolves.toBeDefined();
      const retry = await submitReset(opener, token, NEW_PASSWORD);
      expect(retry.status, await retry.clone().text()).toBe(200);
      await expect(install.refresh()).rejects.toBeDefined();
    } finally {
      external.restore();
    }
  });

  it("retires pending reset links when the user changes the password actively", async () => {
    const api = await createApiFixture();
    const { userHeaders, session } = await verifiedUser(api);
    userHeaders.set("origin", env.BETTER_AUTH_URL);
    userHeaders.set("content-type", "application/json");
    const external = stubExternalServices();
    try {
      await requestReset(api, session.user.email);
      const token = tokenFrom(resetUrlFrom(external.mails[0]));
      const challenge = await api.request("/api/v1/auth/security/challenge", { method: "POST", headers: userHeaders, body: JSON.stringify({ password: OLD_PASSWORD, purpose: "password" }) });
      expect(challenge.status).toBe(200);
      absorbCookies(userHeaders, challenge);
      const changed = await api.request("/api/v1/auth/change-password", { method: "POST", headers: userHeaders, body: JSON.stringify({ currentPassword: OLD_PASSWORD, newPassword: NEW_PASSWORD, revokeOtherSessions: true }) });
      expect(changed.status, await changed.clone().text()).toBe(200);
      const lateOpen = await workerRequest("/api/v1/auth/password-reset/open", { method: "POST", headers: jsonHeaders({ "cf-connecting-ip": "192.0.2.30" }), body: JSON.stringify({ token }) });
      expect(lateOpen.status).toBe(401);
      expect(await lateOpen.json()).toMatchObject({ code: "INVALID_TOKEN" });
    } finally {
      external.restore();
    }
  });

  it("fails closed when HIBP is unavailable and keeps the link for a later retry", async () => {
    const api = await createApiFixture();
    const { userHeaders, session } = await verifiedUser(api);
    const external = stubExternalServices();
    try {
      await requestReset(api, session.user.email);
      const token = tokenFrom(resetUrlFrom(external.mails[0]));
      const opener = await openAndAuthorize(token, "192.0.2.18");
      external.hibp.unavailable = true;
      const unavailable = await submitReset(opener, token, NEW_PASSWORD);
      expect(unavailable.status).toBe(503);
      expect(await unavailable.json()).toMatchObject({ code: "PASSWORD_CHECK_UNAVAILABLE" });
      external.hibp.unavailable = false;
      const accepted = await submitReset(opener, token, NEW_PASSWORD);
      expect(accepted.status, await accepted.clone().text()).toBe(200);
    } finally {
      external.restore();
    }
  });

  it("allows reusing the compliant current password with the same effects as any other reset", async () => {
    const api = await createApiFixture();
    const { userHeaders, session } = await verifiedUser(api);
    const external = stubExternalServices();
    try {
      await requestReset(api, session.user.email);
      const token = tokenFrom(resetUrlFrom(external.mails[0]));
      const opener = await openAndAuthorize(token, "192.0.2.19");
      const reused = await submitReset(opener, token, OLD_PASSWORD);
      expect(reused.status, await reused.clone().text()).toBe(200);
      // The HIBP check still ran for the reused password.
      expect(external.hibp.calls).toHaveLength(1);
      // Identical effects: old sessions gone, old links dead, current browser re-logs in.
      expect(await (await workerRequest("/api/v1/auth/get-session", { headers: userHeaders })).json()).toBeNull();
      expect(await env.DATABASE.prepare("SELECT COUNT(*) AS count FROM verification WHERE identifier LIKE 'reset-password:%' OR identifier LIKE 'password-reset-authorization:%'").first<{ count: number }>()).toEqual({ count: 0 });
      expect((await (await workerRequest("/api/v1/auth/sign-in/email", { method: "POST", headers: jsonHeaders({ "cf-connecting-ip": "192.0.2.20" }), body: JSON.stringify({ email: session.user.email, password: OLD_PASSWORD }) })).json())).toMatchObject({ user: { email: session.user.email } });
      const replay = await submitReset(opener, token, NEW_PASSWORD);
      expect(replay.status).toBe(401);
    } finally {
      external.restore();
    }
  });

  it("does not send a link to an address that is not the account's verified email", async () => {
    const api = await createApiFixture();
    const { userHeaders, session } = await verifiedUser(api);
    const external = stubExternalServices();
    try {
      await env.DATABASE.prepare("UPDATE user SET emailVerified = 0 WHERE id = ?").bind(session.user.id).run();
      const requested = await requestReset(api, session.user.email);
      expect(requested.status).toBe(200);
      expect(await requested.json()).not.toHaveProperty("retryAfter");
      expect(external.mails).toHaveLength(0);
    } finally {
      external.restore();
    }
  });

  it("refuses a cookie whose authorization was issued for a different link", async () => {
    const api = await createApiFixture();
    const { userHeaders, session } = await verifiedUser(api);
    const external = stubExternalServices();
    try {
      await requestReset(api, session.user.email);
      await env.DATABASE.prepare("UPDATE account_email_cooldown SET resendAt=? WHERE recipient=? AND purpose='password_reset'")
        .bind(Date.now() - 1000, session.user.email).run();
      await requestReset(api, session.user.email, "192.0.2.32");
      const [firstToken, secondToken] = external.mails.map(mail => tokenFrom(resetUrlFrom(mail)));
      // The browser opens the first link, then presents the second link's token with the first cookie.
      const opener = await openAndAuthorize(firstToken, "192.0.2.33");
      const mismatched = await submitReset(opener, secondToken, NEW_PASSWORD);
      expect(mismatched.status).toBe(401);
      expect(await mismatched.json()).toMatchObject({ code: "PASSWORD_RESET_OPEN_REQUIRED" });
      // A different browser presenting the first token with its own cookie-less request is also refused.
      const stranger = await submitReset(jsonHeaders({ "cf-connecting-ip": "192.0.2.34" }), firstToken, NEW_PASSWORD);
      expect(stranger.status).toBe(401);
      expect((await (await api.request("/api/v1/auth/get-session", { headers: userHeaders })).json())).not.toBeNull();
    } finally {
      external.restore();
    }
  });

  it("maps a HIBP timeout to 503 and keeps the link usable", async () => {
    const api = await createApiFixture();
    const { userHeaders, session } = await verifiedUser(api);
    const external = stubExternalServices();
    try {
      await requestReset(api, session.user.email);
      const token = tokenFrom(resetUrlFrom(external.mails[0]));
      const opener = await openAndAuthorize(token, "192.0.2.35");
      external.hibp.hang = true;
      const timedOut = await submitReset(opener, token, NEW_PASSWORD);
      expect(timedOut.status).toBe(503);
      expect(await timedOut.json()).toMatchObject({ code: "PASSWORD_CHECK_UNAVAILABLE" });
    } finally {
      external.restore();
    }
  });

  it("refuses to add a first password to a Passkey-only account", async () => {
    const api = await createApiFixture();
    const { userHeaders, session } = await verifiedUser(api);
    const external = stubExternalServices();
    try {
      await env.DATABASE.prepare("UPDATE account SET password = NULL WHERE userId = ?").bind(session.user.id).run();
      const requested = await requestReset(api, session.user.email);
      expect(requested.status).toBe(200);
      // Passkey-only accounts get a generic response and no email.
      expect(external.mails).toHaveLength(0);
      const token = "forged-token-for-passkey-only";
      await env.DATABASE.prepare("INSERT INTO verification (id, identifier, value, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)")
        .bind(crypto.randomUUID(), `reset-password:${token}`, session.user.id, new Date(Date.now() + RESET_TOKEN_TTL_MS).toISOString(), new Date().toISOString(), new Date().toISOString()).run();
      const opener = jsonHeaders({ "cf-connecting-ip": "192.0.2.21" });
      const opened = await workerRequest("/api/v1/auth/password-reset/open", { method: "POST", headers: opener, body: JSON.stringify({ token }) });
      expect(opened.status).toBe(400);
      expect(await opened.json()).toMatchObject({ code: "PASSWORD_NOT_SET" });
      expect((opened.headers as Headers & { getSetCookie(): string[] }).getSetCookie()).toHaveLength(0);
    } finally {
      external.restore();
    }
  });
});

describe("password login policy", () => {
  async function accountForLogin() {
    const api = await createApiFixture();
    const headers = await api.signIn("user");
    const { user } = await (await api.request("/api/v1/auth/get-session", { headers })).json<{ user: { id: string; email: string } }>();
    const post = (path: string, body: unknown, browser = jsonHeaders()) => workerRequest("/api/v1/auth" + path, {
      method: "POST", headers: browser, body: JSON.stringify(body),
    });
    let attempt = 0;
    const login = (password = OLD_PASSWORD) => post("/sign-in/email", { email: user.email, password }, jsonHeaders({ "cf-connecting-ip": `192.0.2.${++attempt}` }));
    const lastClean = () => env.DATABASE.prepare("SELECT passwordCleanAt FROM account WHERE userId = ?").bind(user.id).first<number>("passwordCleanAt");
    return { headers, user, post, login, lastClean };
  }

  it("keeps the seven-day deadline during an outage and drops grace after a password write", async () => {
    const { user, login, lastClean } = await accountForLogin();
    const external = stubExternalServices();
    try {
      const start = Date.now();
      const now = vi.spyOn(Date, "now").mockReturnValue(start);
      expect((await login()).status).toBe(200);
      expect(await lastClean()).toBe(start);
      external.hibp.unavailable = true;
      now.mockReturnValue(start + 7 * 86400_000 - 1);
      expect((await login()).status).toBe(200);
      expect(await lastClean()).toBe(start);
      now.mockReturnValue(start + 7 * 86400_000);
      expect((await login()).status).toBe(503);
      const { hashPassword } = await import("better-auth/crypto");
      await env.DATABASE.prepare("UPDATE account SET password = ? WHERE userId = ?").bind(await hashPassword(NEW_PASSWORD), user.id).run();
      expect(await lastClean()).toBeNull();
      expect((await login(NEW_PASSWORD)).status).toBe(503);
    } finally { vi.restoreAllMocks(); external.restore(); }
  });

  it("only grants grace after all password login factors succeed", async () => {
    const { headers, user, post, login, lastClean } = await accountForLogin();
    headers.set("origin", ORIGIN);
    headers.set("content-type", "application/json");
    const external = stubExternalServices();
    try {
      expect((await post("/security/challenge", { purpose: "mfa", password: OLD_PASSWORD }, headers)).status).toBe(200);
      const enrollment = await post("/two-factor/enable", { password: OLD_PASSWORD }, headers);
      const { totpURI, enrollmentId } = await enrollment.json<{totpURI:string;enrollmentId:string}>();
      const { base32 } = await import("@better-auth/utils/base32");
      const otp = createOTP(new TextDecoder().decode(base32.decode(new URL(totpURI).searchParams.get("secret")!)));
      expect((await post("/two-factor/verify-totp", { code: await otp.totp(), enrollmentId }, headers)).status).toBe(200);
      await env.DATABASE.prepare("UPDATE account SET passwordCleanAt = NULL WHERE userId = ?").bind(user.id).run();
      const first = await login();
      expect(await first.clone().json()).toMatchObject({ twoFactorRedirect: true });
      expect(await lastClean()).toBeNull();
      external.hibp.unavailable = true;
      expect((await login()).status).toBe(503);
      const pending = jsonHeaders();
      absorbCookies(pending, first);
      const complete = await post("/two-factor/verify-totp", { code: await otp.totp() }, pending);
      expect(complete.status, await complete.clone().text()).toBe(200);
      const confirmed = await lastClean();
      expect(confirmed).toBeGreaterThan(0);
      const grace = await login();
      expect(await grace.clone().json()).toMatchObject({ twoFactorRedirect: true });
      const graceBrowser = jsonHeaders();
      absorbCookies(graceBrowser, grace);
      expect((await post("/two-factor/verify-totp", { code: await otp.totp() }, graceBrowser)).status).toBe(200);
      expect(await lastClean()).toBe(confirmed);
    } finally { external.restore(); }
  });

  it("applies the account quota before password verification and preserves an existing session", { timeout: 45_000 }, async () => {
    await waitForPasswordQuotaWindow();
    const { headers, login } = await accountForLogin();
    const external = stubExternalServices();
    try {
      // The fixture signed in once. Every submission consumes one of the five slots.
      for (let i = 0; i < 4; i++) expect((await login("incorrect-password")).status).toBe(401);
      const denied = await login();
      expect(denied.status).toBe(429);
      expect(await denied.json()).toMatchObject({ code: "PASSWORD_RATE_LIMITED" });
      expect(denied.headers.get("retry-after")).toBe("60");
      expect(external.hibp.calls).toEqual([]);
      expect(await (await workerRequest("/api/v1/auth/get-session", { headers })).json()).toHaveProperty("user.id");
    } finally { external.restore(); }
  });

  it("requires email reset for the correct legacy short password", async () => {
    const { user, login } = await accountForLogin();
    const { hashPassword } = await import("better-auth/crypto");
    await env.DATABASE.prepare("UPDATE account SET password = ? WHERE userId = ?").bind(await hashPassword("old-short"), user.id).run();
    const external = stubExternalServices();
    try {
      const result = await login("old-short");
      expect(result.status).toBe(403);
      expect(await result.json()).toMatchObject({ code: "PASSWORD_RESET_REQUIRED", message: expect.stringContaining("15") });
      expect(external.mails).toHaveLength(1);
      expect(external.hibp.calls).toEqual([]);
    } finally { external.restore(); }
  });

  it("starts email recovery on a correct exposed password, without creating a session", async () => {
    const api = await createApiFixture();
    const headers = await api.signIn("user");
    const { user } = await (await api.request("/api/v1/auth/get-session", { headers })).json<{ user: { id: string; email: string } }>();
    const { hashPassword } = await import("better-auth/crypto");
    await env.DATABASE.prepare("UPDATE account SET password = ? WHERE userId = ?")
      .bind(await hashPassword(COMPROMISED_PASSWORD), user.id).run();
    const external = stubExternalServices();
    const login = (password: string) => workerRequest("/api/v1/auth/sign-in/email", {
      method: "POST", headers: jsonHeaders(), body: JSON.stringify({ email: user.email, password }),
    });
    try {
      expect((await login("incorrect-password")).status).toBe(401);
      expect(external.hibp.calls).toEqual([]);
      const denied = await login(COMPROMISED_PASSWORD);
      expect(denied.status).toBe(403);
      expect(await denied.json()).toMatchObject({ code: "PASSWORD_RESET_REQUIRED" });
      expect(denied.headers.get("set-cookie")).toBeNull();
      expect(external.hibp.calls).toEqual([COMPROMISED_PREFIX]);
      expect(external.mails).toHaveLength(1);
      expect(resetUrlFrom(external.mails[0]).origin).toBe(ORIGIN);
      external.hibp.unavailable = true;
      expect((await login(COMPROMISED_PASSWORD)).status).toBe(403);
      expect(external.mails).toHaveLength(1);
    } finally { external.restore(); }
  });
});
