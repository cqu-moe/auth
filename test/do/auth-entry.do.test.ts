import { env } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import { createOTP } from "@better-auth/utils/otp";
import { base32 } from "@better-auth/utils/base32";
import { resolveAuthEntry } from "../../src/services/auth-entry";
import { createApiFixture } from "./api-fixture";

it("routes an email to login without sending mail or creating a session", async () => {
  const api = await createApiFixture();
  const headers = await api.signIn("user");
  const session = await api.request("/api/v1/auth/get-session", { headers }).then(r => r.json() as Promise<{ user: { email: string } }>);
  const send = vi.spyOn(globalThis, "fetch");

  const response = await api.request("/api/v1/auth/entry", {
    method: "POST",
    headers: { "content-type": "application/json", origin: env.BETTER_AUTH_URL, "cf-connecting-ip": "192.0.2.10" },
    body: JSON.stringify({ email: session.user.email }),
  });

  expect(response.status).toBe(200);
  const body = await response.json() as { data: { next: string; methods?: string[] } };
  expect(body.data).toEqual({ next: "login", methods: ["password"] });
  expect(response.headers.get("set-cookie")).toBeNull();
  expect(send.mock.calls.map(call => String(call[0]))).not.toContain("https://api.resend.com/emails");
});

it("reads all login methods in one query and checks invitation policy only for a missing account", async () => {
  const api = await createApiFixture();
  const headers = await api.signIn("user");
  const current = await api.request("/api/v1/auth/get-session", { headers }).then(r => r.json() as Promise<{ user: { email: string } }>);
  const prepare = vi.spyOn(env.DATABASE, "prepare");
  try {
    expect(await resolveAuthEntry(env.DATABASE, { email: current.user.email }))
      .toEqual({ next: "login", methods: ["password"] });
    expect(prepare).toHaveBeenCalledOnce();
    const query = prepare.mock.calls[0]![0];
    expect(query).not.toContain(current.user.email);
    // The read itself must only return availability flags, even before API serialization.
    expect(await env.DATABASE.prepare(query).bind(current.user.email).first())
      .toEqual({ hasPassword: 1, hasPasskey: 0, hasTotp: 0 });

    prepare.mockClear();
    expect(await resolveAuthEntry(env.DATABASE, { email: "missing-entry@example.com" }))
      .toEqual({ next: "register", invitationRequired: true });
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(prepare.mock.calls[1]![0]).toContain("entitlement_config");
  } finally {
    prepare.mockRestore();
  }
});

it("routes a new email to registration and reports the invitation policy", async () => {
  const api = await createApiFixture();
  await env.DATABASE.prepare("INSERT OR IGNORE INTO entitlement_config (key, value) VALUES ('invitation_required', '1')").run();
  const entry = (email: string) => api.request("/api/v1/auth/entry", {
    method: "POST",
    headers: { "content-type": "application/json", origin: env.BETTER_AUTH_URL, "cf-connecting-ip": "192.0.2.11" },
    body: JSON.stringify({ email }),
  });

  expect(await (await entry("New@Example.test ")).json()).toEqual({
    data: { next: "register", invitationRequired: true },
  });
  await env.DATABASE.prepare("UPDATE entitlement_config SET value = '0' WHERE key = 'invitation_required'").run();
  expect(await (await entry("new@example.test")).json()).toEqual({
    data: { next: "register", invitationRequired: false },
  });
});

it("reports strong methods for passkey and TOTP accounts without changing the password rule", async () => {
  const { authenticator } = await import("./passkey-authenticator");
  const api = await createApiFixture();
  const headers = await api.signIn("user");
  headers.set("origin", env.BETTER_AUTH_URL);
  headers.set("content-type", "application/json");
  const current = await api.request("/api/v1/auth/get-session", { headers }).then(r => r.json() as Promise<{ user: { email: string } }>);
  const absorb = (response: Response) => {
    const cookies = new Map((headers.get("cookie") ?? "").split("; ").filter(Boolean).map(cookie => cookie.split(/=(.*)/s) as [string, string]));
    for (const cookie of (response.headers as Headers & { getSetCookie(): string[] }).getSetCookie()) {
      const [name, value] = cookie.split(";")[0]!.split(/=(.*)/s) as [string, string];
      cookies.set(name, value);
    }
    headers.set("cookie", [...cookies].map(([name, value]) => `${name}=${value}`).join("; "));
    return response;
  };
  const entry = () => api.request("/api/v1/auth/entry", {
    method: "POST",
    headers: { "content-type": "application/json", origin: env.BETTER_AUTH_URL, "cf-connecting-ip": "192.0.2.12" },
    body: JSON.stringify({ email: current.user.email }),
  });
  const post = async (path: string, body: unknown) => absorb(await api.request(`/api/v1/auth${path}`, { method: "POST", headers, body: JSON.stringify(body) }));
  const get = async (path: string) => absorb(await api.request(`/api/v1/auth${path}`, { headers }));
  await post("/security/challenge", { password: "local-test-password", purpose: "sudo" });
  const enrollment = await post("/two-factor/enable", { password: "local-test-password" });
  const { totpURI, enrollmentId } = await enrollment.json() as { totpURI: string; enrollmentId: string };
  const code = await createOTP(new TextDecoder().decode(base32.decode(new URL(totpURI).searchParams.get("secret")!))).totp();
  expect((await post("/two-factor/verify-totp", { code, enrollmentId })).status).toBe(200);
  expect(await (await entry()).json()).toEqual({ data: { next: "login", methods: ["password", "totp"] } });

  // The first strong factor replaced the session and ended sudo; prove again with TOTP.
  expect(await (await get("/security/status?purpose=sudo")).json()).toMatchObject({ verified: false });
  const challenged = await post("/security/challenge", { password: "local-test-password", purpose: "sudo" });
  const { challenge } = await challenged.json<{ challenge: string }>();
  expect((await post("/security/complete", { challenge, method: "totp", code })).status).toBe(200);
  const options = await (await get("/passkey/generate-register-options")).json<{ challenge: string }>();
  const device = await authenticator();
  expect((await post("/passkey/verify-registration", { response: await device.register(options.challenge) })).status).toBe(200);
  expect(await (await entry()).json()).toEqual({ data: { next: "login", methods: ["password", "passkey", "totp"] } });
});

it("keeps a passkey-only account out of the password step and admits a UV key without a password", async () => {
  const { authenticator } = await import("./passkey-authenticator");
  const api = await createApiFixture();
  const headers = await api.signIn("user");
  headers.set("origin", env.BETTER_AUTH_URL);
  headers.set("content-type", "application/json");
  const absorb = (response: Response) => {
    const cookies = new Map((headers.get("cookie") ?? "").split("; ").filter(Boolean).map(cookie => cookie.split(/=(.*)/s) as [string, string]));
    for (const cookie of (response.headers as Headers & { getSetCookie(): string[] }).getSetCookie()) {
      const [name, value] = cookie.split(";")[0]!.split(/=(.*)/s) as [string, string];
      if (!value) cookies.delete(name);
      else cookies.set(name, value);
    }
    headers.set("cookie", [...cookies].map(([name, value]) => `${name}=${value}`).join("; "));
    return response;
  };
  const post = async (path: string, body: unknown) => absorb(await api.request(`/api/v1/auth${path}`, { method: "POST", headers, body: JSON.stringify(body) }));
  const get = async (path: string) => absorb(await api.request(`/api/v1/auth${path}`, { headers }));
  const current = await api.request("/api/v1/auth/get-session", { headers }).then(r => r.json() as Promise<{ user: { email: string; id: string } }>);
  const login = () => api.request("/api/v1/auth/sign-in/email", {
    method: "POST",
    headers: { origin: env.BETTER_AUTH_URL, "content-type": "application/json", "cf-connecting-ip": "192.0.2.13" },
    body: JSON.stringify({ email: current.user.email, password: "local-test-password" }),
  });
  const protectedRead = (cookie: string) => api.request("/api/v1/auth/get-session", { headers: { cookie } });

  await post("/security/challenge", { password: "local-test-password", purpose: "sudo" });
  const options = await (await get("/passkey/generate-register-options")).json<{ challenge: string }>();
  const device = await authenticator();
  expect((await post("/passkey/verify-registration", { response: await device.register(options.challenge) })).status).toBe(200);
  await env.DATABASE.prepare("UPDATE account SET password = NULL WHERE userId = ? AND providerId = 'credential'").bind(current.user.id).run();
  expect(await (await api.request("/api/v1/auth/entry", {
    method: "POST", headers: { "content-type": "application/json", origin: env.BETTER_AUTH_URL, "cf-connecting-ip": "192.0.2.14" },
    body: JSON.stringify({ email: current.user.email }),
  })).json()).toEqual({ data: { next: "login", methods: ["passkey"] } });
  const rejected = await login();
  expect(rejected.status).toBe(401);
  expect(await protectedRead(cookieFrom(rejected)).then(r => r.json())).toBeNull();
  expect((await api.request("/api/v1/auth/security/status?purpose=mfa", { headers: { cookie: cookieFrom(rejected) } })).status).toBe(401);

  const loginOptions = await get("/passkey/generate-authenticate-options");
  const { challenge } = await loginOptions.json() as { challenge: string };
  const signedIn = await post("/passkey/verify-authentication", { response: await device.authenticate(challenge) });
  expect(signedIn.status).toBe(200);
  expect(await (await get("/get-session")).json()).toMatchObject({ user: { email: current.user.email } });
  expect((await get("/security/status?purpose=mfa")).status).toBe(200);
});

function cookieFrom(response: Response): string {
  return (response.headers as Headers & { getSetCookie(): string[] }).getSetCookie()
    .map(cookie => cookie.split(";")[0]!).filter(cookie => !cookie.endsWith("=")).join("; ");
}

it("requires a passkey second step after a correct password and issues the session only at the login browser", async () => {
  const { authenticator } = await import("./passkey-authenticator");
  const api = await createApiFixture();
  const setup = await api.signIn("user");
  setup.set("origin", env.BETTER_AUTH_URL);
  setup.set("content-type", "application/json");
  const absorb = (response: Response) => {
    const cookies = new Map((setup.get("cookie") ?? "").split("; ").filter(Boolean).map(cookie => cookie.split(/=(.*)/s) as [string, string]));
    for (const cookie of (response.headers as Headers & { getSetCookie(): string[] }).getSetCookie()) {
      const [name, value] = cookie.split(";")[0]!.split(/=(.*)/s) as [string, string];
      if (!value) cookies.delete(name);
      else cookies.set(name, value);
    }
    setup.set("cookie", [...cookies].map(([name, value]) => `${name}=${value}`).join("; "));
    return response;
  };
  const setupPost = async (path: string, body: unknown) => absorb(await api.request(`/api/v1/auth${path}`, { method: "POST", headers: setup, body: JSON.stringify(body) }));
  const setupGet = async (path: string) => absorb(await api.request(`/api/v1/auth${path}`, { headers: setup }));
  const account = await api.request("/api/v1/auth/get-session", { headers: setup }).then(r => r.json() as Promise<{ user: { email: string } }>);
  await setupPost("/security/challenge", { password: "local-test-password", purpose: "sudo" });
  const registration = await (await setupGet("/passkey/generate-register-options")).json<{ challenge: string }>();
  const device = await authenticator();
  expect((await setupPost("/passkey/verify-registration", { response: await device.register(registration.challenge) })).status).toBe(200);

  const anonymous = () => new Headers({ origin: env.BETTER_AUTH_URL, "content-type": "application/json", "cf-connecting-ip": "192.0.2.15" });
  const first = await api.request("/api/v1/auth/sign-in/email", {
    method: "POST", headers: anonymous(),
    body: JSON.stringify({ email: account.user.email, password: "local-test-password" }),
  });
  expect(first.status).toBe(200);
  expect(await first.json()).toMatchObject({ twoFactorRedirect: true, twoFactorMethods: ["passkey"] });
  const pending = new Headers(anonymous());
  pending.set("cookie", cookieFrom(first));
  expect(await api.request("/api/v1/auth/get-session", { headers: pending }).then(r => r.json())).toBeNull();
  expect((await api.request("/api/v1/auth/security/status?purpose=mfa", { headers: pending })).status).toBe(401);
  expect((await api.request("/api/v1/cqu/binding", { headers: pending })).status).toBe(401);

  const secondOptions = await api.request("/api/v1/auth/passkey/generate-authenticate-options", { headers: pending });
  expect(secondOptions.status).toBe(200);
  const { challenge } = await secondOptions.json() as { challenge: string };
  const pendingBrowser = new Headers(pending);
  absorbInto(pendingBrowser, secondOptions);
  const second = await api.request("/api/v1/auth/passkey/verify-authentication", {
    method: "POST", headers: pendingBrowser,
    body: JSON.stringify({ response: await device.authenticate(challenge) }),
  });
  expect(second.status, await second.clone().text()).toBe(200);
  const loggedIn = new Headers(anonymous());
  absorbInto(loggedIn, second);
  expect(await api.request("/api/v1/auth/get-session", { headers: loggedIn }).then(r => r.json())).toMatchObject({ user: { email: account.user.email } });
});

function absorbInto(headers: Headers, response: Response) {
  const cookies = new Map((headers.get("cookie") ?? "").split("; ").filter(Boolean).map(cookie => cookie.split(/=(.*)/s) as [string, string]));
  for (const cookie of (response.headers as Headers & { getSetCookie(): string[] }).getSetCookie()) {
    const [name, value] = cookie.split(";")[0]!.split(/=(.*)/s) as [string, string];
    if (!value) cookies.delete(name);
    else cookies.set(name, value);
  }
  headers.set("cookie", [...cookies].map(([name, value]) => `${name}=${value}`).join("; "));
}

it("binds email-constrained passkey challenges to the browser that requested them", async () => {
  const { authenticator } = await import("./passkey-authenticator");
  const api = await createApiFixture();
  const owner = await api.signIn("user");
  owner.set("origin", env.BETTER_AUTH_URL);
  owner.set("content-type", "application/json");
  const account = await api.request("/api/v1/auth/get-session", { headers: owner }).then(r => r.json() as Promise<{ user: { email: string } }>);
  const ownerPost = async (path: string, body: unknown) => {
    const response = await api.request(`/api/v1/auth${path}`, { method: "POST", headers: owner, body: JSON.stringify(body) });
    absorbInto(owner, response);
    return response;
  };
  await ownerPost("/security/challenge", { password: "local-test-password", purpose: "sudo" });
  const registrationResponse = await api.request("/api/v1/auth/passkey/generate-register-options", { headers: owner });
  absorbInto(owner, registrationResponse);
  const registration = await registrationResponse.json<{ challenge: string }>();
  const key = await authenticator();
  expect((await ownerPost("/passkey/verify-registration", { response: await key.register(registration.challenge) })).status).toBe(200);

  const anonymous = () => new Headers({ origin: env.BETTER_AUTH_URL, "content-type": "application/json" });
  const emailOptions = new URLSearchParams({ email: account.user.email });
  const optionsResponse = await api.request(`/api/v1/auth/passkey/generate-authenticate-options?${emailOptions}`, { headers: anonymous() });
  const { challenge } = await optionsResponse.json() as { challenge: string };
  const replayAssertion = await key.authenticate(challenge);
  const replay = await api.request("/api/v1/auth/passkey/verify-authentication", {
    method: "POST", headers: anonymous(),
    body: JSON.stringify({ response: replayAssertion }),
  });
  expect([400, 401]).toContain(replay.status);
  const browser = anonymous();
  absorbInto(browser, optionsResponse);
  const accepted = await api.request("/api/v1/auth/passkey/verify-authentication", {
    method: "POST", headers: browser,
    body: JSON.stringify({ response: await key.authenticate(challenge) }),
  });
  expect(accepted.status, await accepted.clone().text()).toBe(200);
  const loggedIn = anonymous();
  absorbInto(loggedIn, accepted);
  expect(await api.request("/api/v1/auth/get-session", { headers: loggedIn }).then(r => r.json())).toMatchObject({ user: { email: account.user.email } });
});

it("requires a new login once the pending second step expires", async () => {
  const { authenticator } = await import("./passkey-authenticator");
  const { createAuth } = await import("../../src/auth");
  const { env: testEnv } = await import("cloudflare:test");
  const api = await createApiFixture();
  const setup = await api.signIn("user");
  setup.set("origin", env.BETTER_AUTH_URL);
  setup.set("content-type", "application/json");
  const account = await api.request("/api/v1/auth/get-session", { headers: setup }).then(r => r.json() as Promise<{ user: { email: string; id: string } }>);
  const setupPost = async (path: string, body: unknown) => {
    const response = await api.request(`/api/v1/auth${path}`, { method: "POST", headers: setup, body: JSON.stringify(body) });
    absorbInto(setup, response);
    return response;
  };
  const setupGet = async (path: string) => {
    const response = await api.request(`/api/v1/auth${path}`, { headers: setup });
    absorbInto(setup, response);
    return response;
  };
  await setupPost("/security/challenge", { password: "local-test-password", purpose: "sudo" });
  const registration = await (await setupGet("/passkey/generate-register-options")).json<{ challenge: string }>();
  const key = await authenticator();
  expect((await setupPost("/passkey/verify-registration", { response: await key.register(registration.challenge) })).status).toBe(200);
  const anonymous = () => new Headers({ origin: env.BETTER_AUTH_URL, "content-type": "application/json" });
  const first = await api.request("/api/v1/auth/sign-in/email", {
    method: "POST", headers: anonymous(), body: JSON.stringify({ email: account.user.email, password: "local-test-password" }),
  });
  const pending = anonymous();
  absorbInto(pending, first);
  const context = await createAuth(testEnv, new Request(testEnv.BETTER_AUTH_URL)).$context;
  const factor = (await context.adapter.findMany<{ identifier: string }>({
    model: "verification",
    where: [{ field: "identifier", operator: "starts_with", value: "2fa-" }],
  })).find(row => !row.identifier.startsWith("2fa-attempts-"))!;
  await context.adapter.update({
    model: "verification", where: [{ field: "identifier", value: factor.identifier }], update: { expiresAt: new Date(Date.now() - 1) },
  });
  const expiredOptions = await api.request("/api/v1/auth/passkey/generate-authenticate-options", { headers: pending });
  expect(expiredOptions.status).toBe(401);


});

it("keeps the original login methods for an unverified legacy account and starts the mailbox proof", async () => {
  const api = await createApiFixture();
  const headers = await api.signIn("user");
  const account = await api.request("/api/v1/auth/get-session", { headers }).then(r => r.json() as Promise<{ user: { email: string; id: string } }>);
  await env.DATABASE.prepare("UPDATE user SET emailVerified = 0 WHERE id = ?").bind(account.user.id).run();
  await env.DATABASE.prepare("DELETE FROM session WHERE userId = ?").bind(account.user.id).run();
  const response = await api.request("/api/v1/auth/entry", {
    method: "POST", headers: { "content-type": "application/json", origin: env.BETTER_AUTH_URL },
    body: JSON.stringify({ email: account.user.email }),
  });
  expect(await response.json()).toEqual({ data: { next: "login", methods: ["password"] } });
  const password = await api.request("/api/v1/auth/sign-in/email", {
    method: "POST", headers: { "content-type": "application/json", origin: env.BETTER_AUTH_URL },
    body: JSON.stringify({ email: account.user.email, password: "local-test-password" }),
  });
  expect(password.status).toBe(200);
  expect(await password.json()).toMatchObject({ emailVerificationRequired: true, stage: "awaiting_email" });
  // Clearing a previous session is fine; issuing a new token is not.
  const sessionCookies = (password.headers as Headers & { getSetCookie(): string[] }).getSetCookie()
    .filter(cookie => cookie.startsWith("auth-v2.session_token=") && cookie.split(";")[0]!.includes("=") && !cookie.split(";")[0]!.endsWith("=") && !cookie.includes("Max-Age=0"));
  expect(sessionCookies).toHaveLength(0);
  await env.DATABASE.prepare("DELETE FROM session WHERE userId = ?").bind(account.user.id).run();
});

it("rejects a passkey that belongs to a different account than the submitted email", async () => {
  const { authenticator } = await import("./passkey-authenticator");
  const api = await createApiFixture();
  const owner = await api.signIn("user");
  owner.set("origin", env.BETTER_AUTH_URL);
  owner.set("content-type", "application/json");
  const absorb = (response: Response) => {
    absorbInto(owner, response);
    return response;
  };
  const post = async (path: string, body: unknown) => absorb(await api.request(`/api/v1/auth${path}`, { method: "POST", headers: owner, body: JSON.stringify(body) }));
  const get = async (path: string) => absorb(await api.request(`/api/v1/auth${path}`, { headers: owner }));
  const ownerAccount = await api.request("/api/v1/auth/get-session", { headers: owner }).then(r => r.json() as Promise<{ user: { email: string } }>);
  await post("/security/challenge", { password: "local-test-password", purpose: "sudo" });
  const registration = await (await get("/passkey/generate-register-options")).json<{ challenge: string }>();
  const ownerKey = await authenticator();
  expect((await post("/passkey/verify-registration", { response: await ownerKey.register(registration.challenge) })).status).toBe(200);
  const other = await api.signIn("user");
  other.set("origin", env.BETTER_AUTH_URL);
  other.set("content-type", "application/json");
  const otherPost = async (path: string, body: unknown) => {
    const response = await api.request(`/api/v1/auth${path}`, { method: "POST", headers: other, body: JSON.stringify(body) });
    absorbInto(other, response);
    return response;
  };
  const otherGet = async (path: string) => {
    const response = await api.request(`/api/v1/auth${path}`, { headers: other });
    absorbInto(other, response);
    return response;
  };
  await otherPost("/security/challenge", { password: "local-test-password", purpose: "sudo" });
  const otherRegistration = await (await otherGet("/passkey/generate-register-options")).json<{ challenge: string }>();
  const otherKey = await authenticator();
  expect((await otherPost("/passkey/verify-registration", { response: await otherKey.register(otherRegistration.challenge) })).status).toBe(200);
  const anonymous = { origin: env.BETTER_AUTH_URL, "content-type": "application/json", "cf-connecting-ip": "192.0.2.16" };
  const options = await api.request(`/api/v1/auth/passkey/generate-authenticate-options?${new URLSearchParams({ email: ownerAccount.user.email })}`, { headers: anonymous });
  expect(options.status).toBe(200);
  const firstAttempt = await options.json() as { challenge: string };
  const challenged = new Headers(anonymous);
  absorbInto(challenged, options);
  const wrong = await api.request("/api/v1/auth/passkey/verify-authentication", {
    method: "POST", headers: challenged,
    body: JSON.stringify({ response: await otherKey.authenticate(firstAttempt.challenge) }),
  });
  expect(wrong.status).toBe(401);
  const retry = await api.request(`/api/v1/auth/passkey/generate-authenticate-options?${new URLSearchParams({ email: ownerAccount.user.email })}`, { headers: anonymous });
  expect(retry.status).toBe(200);
  const { challenge: assertion } = await retry.json() as { challenge: string };
  const browser = new Headers(anonymous);
  absorbInto(browser, retry);
  const right = await api.request("/api/v1/auth/passkey/verify-authentication", {
    method: "POST", headers: browser,
    body: JSON.stringify({ response: await ownerKey.authenticate(assertion) }),
  });
  expect(right.status, await right.clone().text()).toBe(200);
  const signedIn = new Headers(anonymous);
  absorbInto(signedIn, right);
  expect(await api.request("/api/v1/auth/get-session", { headers: signedIn }).then(r => r.json())).toMatchObject({ user: { email: ownerAccount.user.email } });
});

it("completes passwordless login without an email and rejects an unverified assertion", async () => {
  const { authenticator } = await import("./passkey-authenticator");
  const api = await createApiFixture();
  const owner = await api.signIn("user");
  owner.set("origin", env.BETTER_AUTH_URL);
  owner.set("content-type", "application/json");
  const absorb = (response: Response) => { absorbInto(owner, response); return response; };
  const post = async (path: string, body: unknown) => absorb(await api.request(`/api/v1/auth${path}`, { method: "POST", headers: owner, body: JSON.stringify(body) }));
  const get = async (path: string) => absorb(await api.request(`/api/v1/auth${path}`, { headers: owner }));
  await post("/security/challenge", { password: "local-test-password", purpose: "sudo" });
  const account = await api.request("/api/v1/auth/get-session", { headers: owner }).then(r => r.json() as Promise<{ user: { email: string } }>);
  const registration = await (await get("/passkey/generate-register-options")).json<{ challenge: string }>();
  const key = await authenticator();
  expect((await post("/passkey/verify-registration", { response: await key.register(registration.challenge) })).status).toBe(200);
  const anonymous = { origin: env.BETTER_AUTH_URL, "content-type": "application/json", "cf-connecting-ip": "192.0.2.17" };
  const options = await api.request(`/api/v1/auth/passkey/generate-authenticate-options?email=missing%40example.test`, { headers: anonymous });
  expect(options.status).toBe(401);
  const discoverable = await api.request("/api/v1/auth/passkey/generate-authenticate-options", { headers: anonymous });
  const discoverableChallenge = (await discoverable.json() as { challenge: string }).challenge;
  const rejectedBrowser = new Headers(anonymous);
  absorbInto(rejectedBrowser, discoverable);
  const rejected = await api.request("/api/v1/auth/passkey/verify-authentication", {
    method: "POST", headers: rejectedBrowser,
    body: JSON.stringify({ response: await key.authenticate(discoverableChallenge, { uv: false }) }),
  });
  expect(rejected.status).toBe(400);
  expect(await api.request("/api/v1/auth/get-session", { headers: anonymous }).then(r => r.json())).toBeNull();
  const fresh = await api.request("/api/v1/auth/passkey/generate-authenticate-options", { headers: anonymous });
  const browser = new Headers(anonymous);
  absorbInto(browser, fresh);
  const { challenge } = await fresh.json() as { challenge: string };
  const verified = await api.request("/api/v1/auth/passkey/verify-authentication", {
    method: "POST", headers: browser,
    body: JSON.stringify({ response: await key.authenticate(challenge) }),
  });
  expect(verified.status).toBe(200);
  const loggedIn = new Headers(anonymous);
  absorbInto(loggedIn, verified);
  expect(await api.request("/api/v1/auth/get-session", { headers: loggedIn }).then(r => r.json())).toMatchObject({ user: { email: account.user.email } });
});
