import { expect, it, vi } from "vitest";
import { createApiFixture } from "./api-fixture";

it("requires recent authentication before binding a Passkey and requests verified-user registration", async () => {
  const api = await createApiFixture();
  const headers = await api.signIn("user");
  headers.set("origin", "http://localhost:8787");
  headers.set("content-type", "application/json");
  const options = () => api.request("/api/v1/auth/passkey/generate-register-options", { headers });
  expect((await options()).status).toBe(403);
  expect((await api.request("/api/v1/auth/security/challenge", { method: "POST", headers, body: JSON.stringify({ password: "local-test-password", purpose: "sudo" }) })).status).toBe(200);
  const response = await options();
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ rp: { id: "localhost" }, authenticatorSelection: { userVerification: "required" } });
});

it("registers multiple keys, requires UV for login, and reauthenticates the same session for a purpose", async () => {
  const { authenticator } = await import("./passkey-authenticator");
  const { api, headers, get, post } = await passkeyFixture("admin", true);
  const initialSession = await (await get("/get-session")).json<{ session: { id: string } }>();
  // A configured TOTP means the password challenge needs the second factor.
  const { challenge: sudoChallenge } = await (await post("/security/challenge", { password: "local-test-password", purpose: "sudo" })).json<{ challenge: string }>();
  const { createOTP } = await import("@better-auth/utils/otp"); const { symmetricDecrypt } = await import("better-auth/crypto"); const { env } = await import("cloudflare:test");
  const secret = await symmetricDecrypt({ key: env.BETTER_AUTH_SECRET, data: (await env.DATABASE.prepare("SELECT secret FROM twoFactor WHERE userId = (SELECT userId FROM session WHERE id = ?)").bind(initialSession.session.id).first<{ secret: string }>())!.secret });
  expect((await post("/security/complete", { challenge: sudoChallenge, method: "totp", code: await createOTP(secret).totp() })).status).toBe(200);
  const first = await authenticator(); const second = await authenticator();
  for (const device of [first, second]) {
    const options = await (await get("/passkey/generate-register-options")).json<{ challenge: string }>();
    const bound = await post("/passkey/verify-registration", { response: await device.register(options.challenge), name: "测试密钥" });
    expect(bound.status, await bound.clone().text()).toBe(200);
    // Backup keys keep the current session and its sudo window.
    expect(await bound.json()).not.toMatchObject({ sessionRotated: true });
  }
  expect((await (await get("/get-session")).json<{ session: { id: string } }>()).session.id).toBe(initialSession.session.id);
  expect(await (await get("/security/status?purpose=sudo")).json()).toMatchObject({ verified: true });
  const listed = await (await get("/passkey/list-user-passkeys")).json<Array<{ allowedActions: string[]; deleteDisabledReason: string | null }>>();
  expect(listed).toHaveLength(2);
  expect(listed.every(key => key.allowedActions.includes("delete") && key.deleteDisabledReason === null)).toBe(true);
  expect(await (await get("/security/overview")).json()).toMatchObject({ data: { disabledReasons: { delete_password: "管理账号须保留密码" } } });
  await post("/sign-out", {});
  const unverified = await (await get("/passkey/generate-authenticate-options")).json<{ challenge: string }>();
  expect((await post("/passkey/verify-authentication", { response: await first.authenticate(unverified.challenge, { uv: false }) })).ok).toBe(false);
  const login = await (await get("/passkey/generate-authenticate-options")).json<{ challenge: string }>();
  expect((await post("/passkey/verify-authentication", { response: await first.authenticate(login.challenge) })).status).toBe(200);
  expect((await api.request("/api/v1/admin/users", { headers })).status).toBe(200);
  const before = await (await get("/get-session")).json<{ session: { id: string } }>();
  const challenge = await (await post("/security/passkey/options", { purpose: "email" })).json<{ challengeId: string; options: { challenge: string } }>();
  expect(challenge.options).toBeDefined();
  const completeBody = { challengeId: challenge.challengeId, response: await second.authenticate(challenge.options.challenge) };
  expect((await post("/security/passkey/complete", completeBody)).status).toBe(200);
  expect((await post("/security/passkey/complete", completeBody)).ok).toBe(false);
  expect(await (await get("/security/status?purpose=email")).json()).toMatchObject({ verified: true, strong: true });
  // Personal purposes share one sudo window, so the Passkey proof covers password too.
  expect(await (await get("/security/status?purpose=password")).json()).toMatchObject({ verified: true });
  expect((await (await get("/get-session")).json<{ session: { id: string } }>()).session.id).toBe(before.session.id);
  // Key management now requires sudo, which the Passkey step-up above supplies.
  const keys = await (await get("/passkey/list-user-passkeys")).json<Array<{ id: string }>>();
  expect((await post("/passkey/update-passkey", { id: keys[0].id, name: "我的电脑" })).status).toBe(200);
  // Renaming a key leaves the session and its sudo window alone.
  expect((await (await get("/get-session")).json<{ session: { id: string } }>()).session.id).toBe(before.session.id);
  expect(await (await get("/security/status?purpose=sudo")).json()).toMatchObject({ verified: true });
  const removed = await post("/passkey/delete-passkey", { id: keys[0].id });
  expect(removed.status).toBe(200);
  // Removing an authenticator replaces the session with an ordinary one and ends sudo.
  expect(await removed.json()).toMatchObject({ sessionRotated: true });
  expect((await (await get("/get-session")).json<{ session: { id: string } }>()).session.id).not.toBe(before.session.id);
  expect(await (await get("/security/status?purpose=sudo")).json()).toMatchObject({ verified: false });
  const locked = await get("/passkey/list-user-passkeys");
  expect(locked.status).toBe(403);
  expect(await locked.json()).toMatchObject({ code: "SUDO_REQUIRED" });
  const relock = await (await post("/security/passkey/options", { purpose: "sudo" })).json<{ challengeId: string; options: { challenge: string } }>();
  expect((await post("/security/passkey/complete", { challengeId: relock.challengeId, response: await second.authenticate(relock.options.challenge) })).status).toBe(200);
  expect(await (await get("/passkey/list-user-passkeys")).json()).toHaveLength(1);
});

let passkeyFixtureNumber = 0;
async function passkeyFixture(role: "admin" | "user" = "user", strong = false) {
  const api = await createApiFixture();
  const headers = await api.signIn(role, strong);
  headers.set("cf-connecting-ip", `192.0.2.${++passkeyFixtureNumber}`);
  headers.set("origin", "http://localhost:8787"); headers.set("content-type", "application/json");
  const absorb = (response: Response) => {
    const cookies = new Map((headers.get("cookie") ?? "").split("; ").map(c => c.split(/=(.*)/s).slice(0, 2) as [string, string]));
    for (const c of (response.headers as Headers & { getSetCookie(): string[] }).getSetCookie()) { const [name, value] = c.split(";")[0].split(/=(.*)/s); cookies.set(name, value); }
    headers.set("cookie", [...cookies].map(([name, value]) => `${name}=${value}`).join("; "));
    return response;
  };
  const get = async (path: string) => absorb(await api.request(`/api/v1/auth${path}`, { headers }));
  const post = async (path: string, body: unknown) => absorb(await api.request(`/api/v1/auth${path}`, { method: "POST", headers, body: JSON.stringify(body) }));
  return { api, headers, get, post };
}

it.each([
  ["UV", { uv: false }], ["origin", { origin: "https://attacker.invalid" }], ["RP", { rpID: "attacker.invalid" }],
] as const)("rejects registration and login with invalid %s", async (_label, invalid) => {
  const { authenticator } = await import("./passkey-authenticator");
  const { get, post } = await passkeyFixture();
  const device = await authenticator();
  await post("/security/challenge", { password: "local-test-password", purpose: "sudo" });
  const rejectedOptions = await (await get("/passkey/generate-register-options")).json<{ challenge: string }>();
  expect((await post("/passkey/verify-registration", { response: await device.register(rejectedOptions.challenge, invalid) })).ok).toBe(false);
  expect(await (await get("/passkey/list-user-passkeys")).json()).toEqual([]);
  const options = await (await get("/passkey/generate-register-options")).json<{ challenge: string }>();
  expect((await post("/passkey/verify-registration", { response: await device.register(options.challenge) })).status).toBe(200);
  const stepUp = await (await post("/security/passkey/options", { purpose: "email" })).json<{ challengeId: string; options: { challenge: string } }>();
  expect((await post("/security/passkey/complete", { challengeId: stepUp.challengeId, response: await device.authenticate(stepUp.options.challenge, invalid) })).status).toBe(401);
  expect(await (await get("/security/status?purpose=email")).json()).toMatchObject({ verified: false });
  await post("/sign-out", {});
  const login = await (await get("/passkey/generate-authenticate-options")).json<{ challenge: string; userVerification: string }>();
  expect(login.userVerification).toBe("required");
  expect((await post("/passkey/verify-authentication", { response: await device.authenticate(login.challenge, invalid) })).ok).toBe(false);
  expect(await (await get("/get-session")).json()).toBeNull();
});

it("rejects expired, replayed and cross-session registration, login and step-up challenges", async () => {
  const { authenticator } = await import("./passkey-authenticator");
  const { createAuth } = await import("../../src/auth"); const { env } = await import("cloudflare:test");
  const { api, headers, get, post } = await passkeyFixture();
  let auth = createAuth(env, new Request(env.BETTER_AUTH_URL));
  const current = await auth.api.getSession({ headers });
  const device = await authenticator();
  await post("/security/challenge", { password: "local-test-password", purpose: "sudo" });
  const options = await (await get("/passkey/generate-register-options")).json<{ challenge: string }>();
  const registration = { response: await device.register(options.challenge) };
  const firstKey = await post("/passkey/verify-registration", registration);
  expect(firstKey.status, await firstKey.clone().text()).toBe(200);
  // The first strong factor replaces the session with an ordinary one and ends sudo.
  expect(await firstKey.json()).toMatchObject({ sessionRotated: true });
  expect((await (await get("/get-session")).json<{ session: { id: string } }>()).session.id).not.toBe(current!.session.id);
  expect(await (await get("/security/status?purpose=sudo")).json()).toMatchObject({ verified: false });
  expect((await post("/passkey/verify-registration", registration)).ok).toBe(false);
  // Per-request revision caches are invalidated by the rotation; read a fresh context.
  auth = createAuth(env, new Request(env.BETTER_AUTH_URL));
  // Binding the first key revoked every earlier session, so the other live
  // session must be opened after the rotation to stay a valid cross-session probe.
  const secondLogin = await auth.api.signInEmail({ body: { email: current!.user.email, password: "local-test-password" }, returnHeaders: true });
  const secondCookie = (secondLogin.headers as Headers & { getSetCookie(): string[] }).getSetCookie().map(c => c.split(";")[0]).filter(c => !c.endsWith("=")).join("; ");
  const secondSession = await auth.api.getSession({ headers: new Headers({ cookie: secondCookie }) });
  expect(secondSession?.session.id).not.toBe(current!.session.id);
  const next = await (await post("/security/passkey/options", { purpose: "sudo" })).json<{ challengeId: string; options: { challenge: string } }>();
  const crossed = await api.request("/api/v1/auth/security/passkey/complete", { method: "POST", headers: { cookie: secondCookie, origin: env.BETTER_AUTH_URL, "content-type": "application/json" }, body: JSON.stringify({ challengeId: next.challengeId, response: await device.authenticate(next.options.challenge) }) });
  expect(crossed.status).toBe(401);
  expect(await crossed.json()).toMatchObject({ code: "UNAUTHORIZED" });
  const expired = await (await post("/security/passkey/options", { purpose: "sudo" })).json<{ challengeId: string; options: { challenge: string } }>();
  const expireContext = await createAuth(env, new Request(env.BETTER_AUTH_URL)).$context;
  await expireContext.adapter.update({ model: "verification", where: [{ field: "identifier", value: `security-passkey:${expired.challengeId}` }], update: { expiresAt: new Date(Date.now() - 1) } });
  expect((await post("/security/passkey/complete", { challengeId: expired.challengeId, response: await device.authenticate(expired.options.challenge) })).status).toBe(401);
  // A second account's registered key cannot approve this user's operation.
  const other = await passkeyFixture(); const otherKey = await authenticator();
  await other.post("/security/challenge", { password: "local-test-password", purpose: "sudo" });
  const otherOptions = await (await other.get("/passkey/generate-register-options")).json<{ challenge: string }>();
  expect((await other.post("/passkey/verify-registration", { response: await otherKey.register(otherOptions.challenge) })).status).toBe(200);
  const own = await (await post("/security/passkey/options", { purpose: "sudo" })).json<{ challengeId: string; options: { challenge: string } }>();
  expect((await post("/security/passkey/complete", { challengeId: own.challengeId, response: await otherKey.authenticate(own.options.challenge) })).status).toBe(401);

  // The signed registration challenge must not transfer between live sessions.
  const pending = await (await get("/passkey/generate-register-options")).json<{ challenge: string }>();
  const sourceCookie = headers.get("cookie")!;
  const challengeCookie = sourceCookie.split("; ").filter(c => c.includes("passkey")).join("; ");
  headers.set("cookie", `${secondCookie}; ${challengeCookie}`);
  await post("/security/challenge", { password: "local-test-password", purpose: "sudo" });
  const crossedRegistration = await post("/passkey/verify-registration", { response: await (await authenticator()).register(pending.challenge) });
  expect(crossedRegistration.status).toBe(401);
  expect(await crossedRegistration.json()).toMatchObject({ code: "SESSION_REQUIRED" });
  // Listing keys needs the original session's sudo, which the crossed cookies lack.
  expect((await get("/passkey/list-user-passkeys")).ok).toBe(false);
  headers.set("cookie", sourceCookie);
  // The first key ended sudo on this session; list only after a fresh Passkey proof.
  expect((await get("/passkey/list-user-passkeys")).status).toBe(403);
  const relist = await (await post("/security/passkey/options", { purpose: "sudo" })).json<{ challengeId: string; options: { challenge: string } }>();
  expect((await post("/security/passkey/complete", { challengeId: relist.challengeId, response: await device.authenticate(relist.options.challenge) })).status).toBe(200);
  expect(await (await get("/passkey/list-user-passkeys")).json()).toHaveLength(1);
  // Concurrent delivery of the same native login assertion has one winner.
  await post("/sign-out", {});

  const stale = await (await get("/passkey/generate-authenticate-options")).json<{ challenge: string }>();
  // Another account's first-key rotation advanced the revision; use a fresh context.
  auth = createAuth(env, new Request(env.BETTER_AUTH_URL));
  const staleContext = await auth.$context;
  const rows = await staleContext.adapter.findMany<{ id: string; value: string }>({ model: "verification" });
  const staleRow = rows.find(row => { try { return JSON.parse(row.value).expectedChallenge === stale.challenge; } catch { return false; } });
  expect(staleRow).toBeDefined();
  await staleContext.adapter.update({ model: "verification", where: [{ field: "id", value: staleRow!.id }], update: { expiresAt: new Date(Date.now() - 1) } });
  expect((await post("/passkey/verify-authentication", { response: await device.authenticate(stale.challenge) })).ok).toBe(false);
  const login = await (await get("/passkey/generate-authenticate-options")).json<{ challenge: string }>();
  const assertion = await device.authenticate(login.challenge);
  const authenticate = () => auth.handler(new Request(`${env.BETTER_AUTH_URL}/api/v1/auth/passkey/verify-authentication`, { method: "POST", headers, body: JSON.stringify({ response: assertion }) }));
  const results = await Promise.all([authenticate(), authenticate()]);
  expect(results.filter(result => result.ok)).toHaveLength(1);
  expect((await authenticate()).ok).toBe(false);

});

it("uses UV Passkey alone for password and factor mutations without weakening the password path", async () => {
  const { authenticator } = await import("./passkey-authenticator");
  const { api, headers, get, post } = await passkeyFixture("admin", true);
  const { env } = await import("cloudflare:test");
  const { QuickloginAccountClient } = await import("../../src/services/quicklogin/account-client");
  const owner = await (await get("/get-session")).json<{ user: { id: string } }>();
  const accounts = new QuickloginAccountClient(env);
  const grant = await accounts.createPendingGrant(owner.user.id, env.QUICKLOGIN_CLIENT_ID, Date.now());
  await accounts.activateGrant(owner.user.id, grant.grantId, Date.now());
  const device = await authenticator();
  // The administrator already holds TOTP, so sudo needs the password and the code.
  const { challenge } = await (await post("/security/challenge", { password: "local-test-password", purpose: "sudo" })).json<{ challenge: string }>();
  const { createOTP } = await import("@better-auth/utils/otp"); const { symmetricDecrypt } = await import("better-auth/crypto");
  const factor = await env.DATABASE.prepare("SELECT secret FROM twoFactor WHERE userId = ?").bind(owner.user.id).first<{ secret: string }>();
  const code = await createOTP(await symmetricDecrypt({ key: env.BETTER_AUTH_SECRET, data: factor!.secret })).totp();
  expect((await post("/security/complete", { challenge, method: "totp", code })).status).toBe(200);
  const options = await (await get("/passkey/generate-register-options")).json<{ challenge: string }>();
  expect((await post("/passkey/verify-registration", { response: await device.register(options.challenge) })).status).toBe(200);
  const change = () => post("/security/passkey/change-password", { newPassword: "next-test-password" });
  expect((await change()).status).toBe(403);
  const prove = async (purpose: "password" | "mfa" | "email") => {
    const challenge = await (await post("/security/passkey/options", { purpose })).json<{ challengeId: string; options: { challenge: string } }>();
    expect((await post("/security/passkey/complete", { challengeId: challenge.challengeId, response: await device.authenticate(challenge.options.challenge) })).status).toBe(200);
  };
  // Any personal-sudo purpose admits the password-free change, which still
  // requires the proof to come from a UV Passkey rather than the TOTP sudo above.
  await prove("email");
  const failure = vi.spyOn(QuickloginAccountClient.prototype, "revokeAllGrants").mockRejectedValueOnce(new Error("Synthetic DO outage"));
  try { expect((await change()).status).toBe(500); } finally { failure.mockRestore(); }
  const unchanged = await (await import("../../src/auth")).createAuth(env, new Request(env.BETTER_AUTH_URL)).$context;
  const account = await unchanged.internalAdapter.findCredentialAccount(owner.user.id);
  expect(await unchanged.password.verify({ hash: account!.password!, password: "local-test-password" })).toBe(true);
  await expect(accounts.assertGrant(owner.user.id, grant.grantId, env.QUICKLOGIN_CLIENT_ID)).resolves.toBeDefined();
  expect((await change()).status).toBe(200);
  await expect(accounts.assertGrant(owner.user.id, grant.grantId, env.QUICKLOGIN_CLIENT_ID)).rejects.toMatchObject({ code: "DEVICE_REVOKED" });
  const { createAuth } = await import("../../src/auth");
  const auth = createAuth(env, new Request(env.BETTER_AUTH_URL)); const context = await auth.$context;
  const current = await auth.api.getSession({ headers });
  expect(current).not.toBeNull();
  const loginWithPassword = (password: string) => api.request("/api/v1/auth/sign-in/email", { method: "POST", headers: { origin: env.BETTER_AUTH_URL, "content-type": "application/json", "cf-connecting-ip": "192.0.2.144" }, body: JSON.stringify({ email: current!.user.email, password }) });
  expect((await loginWithPassword("local-test-password")).status).toBe(401);
  const newPasswordLogin = await loginWithPassword("next-test-password");
  expect(newPasswordLogin.status).toBe(200);
  expect(await newPasswordLogin.json()).toMatchObject({ twoFactorRedirect: true });
  // Expired proof cannot authorize another password change.
  await context.adapter.update({ model: "verification", where: [{ field: "identifier", value: `security-proof:${current!.session.id}:sudo` }], update: { expiresAt: new Date(Date.now() - 1) } });
  expect((await change()).status).toBe(403);

  expect((await post("/security/passkey/two-factor/disable", {})).status).toBe(403);
  // Password plus the configured second factor still gates the native path.
  expect((await post("/two-factor/disable", { password: "wrong-password" })).ok).toBe(false);
  await prove("mfa");
  const regenerated = await post("/security/passkey/two-factor/generate-backup-codes", {});
  expect(regenerated.status).toBe(200);
  const codes = await regenerated.json<{ backupCodes: string[] }>();
  const beforeCodeUse = await (await get("/get-session")).json<{ session: { id: string } }>();
  expect((await post("/two-factor/verify-backup-code", { code: codes.backupCodes[0], disableSession: true })).status).toBe(200);
  // Spending a code from a signed-in session re-verifies the owner without replacing the session.
  expect((await (await get("/get-session")).json<{ session: { id: string } }>()).session.id).toBe(beforeCodeUse.session.id);
  expect((await post("/security/passkey/two-factor/disable", {})).status).toBe(200);
  expect(await (await get("/get-session")).json()).toMatchObject({ user: { twoFactorEnabled: false } });
  // Removing an authenticator also rotates the session and ends sudo.
  await prove("mfa");
  const enrollment = await post("/security/passkey/two-factor/enable", {});
  expect(enrollment.status).toBe(200);
  const enrolled = await enrollment.json<{ totpURI: string; enrollmentId: string; backupCodes: string[] }>();
  const { base32 } = await import("@better-auth/utils/base32");
  const reenrolledCode = await createOTP(new TextDecoder().decode(base32.decode(new URL(enrolled.totpURI).searchParams.get("secret")!))).totp();
  expect((await post("/two-factor/verify-totp", { code: reenrolledCode, enrollmentId: enrolled.enrollmentId })).status).toBe(200);
  expect(await (await get("/get-session")).json()).toMatchObject({ user: { twoFactorEnabled: true } });
  const other = await api.signIn("user"); other.set("origin", env.BETTER_AUTH_URL); other.set("content-type", "application/json");
  expect((await api.request("/api/v1/auth/security/passkey/change-password", { method: "POST", headers: other, body: JSON.stringify({ newPassword: "attacker-password" }) })).status).toBe(403);
});
