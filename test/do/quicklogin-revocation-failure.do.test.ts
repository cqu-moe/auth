import { applyD1Migrations, env, runInDurableObject, runDurableObjectAlarm } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { makeSignature } from "better-auth/crypto";
import { createAuth } from "../../src/auth";
import { QuickloginAccountClient, QuickloginAccountClientError } from "../../src/services/quicklogin/account-client";
import type { AccountState } from "../../src/services/quicklogin/contracts";
import { verifyQuickloginBearer } from "../../src/middleware/quicklogin-device-auth";
import { authorizeOfficialInstall, createOAuthFixture, accessTokenPayload } from "./quicklogin-oauth-fixture";
import { createApiFixture, withFakeResend } from "./api-fixture";

beforeAll(async () => applyD1Migrations(env.DATABASE, env.TEST_MIGRATIONS));
beforeEach(async () => {
  for (const table of ["oauthAccessToken", "oauthRefreshToken", "oauthConsent", "oauthClient", "session", "account", "user", "jwks", "rateLimit"])
    await env.DATABASE.prepare(`DELETE FROM ${table}`).run();
});
afterEach(() => vi.restoreAllMocks());

async function securityFixture(path: string) {
  const api = await createApiFixture();
  const fixture = await createOAuthFixture(env);
  const userId = fixture.websiteSession.userId;
  const install = await authorizeOfficialInstall(fixture, { websiteSession: fixture.websiteSession });
  await env.DATABASE.prepare("DELETE FROM session WHERE userId = ?").bind(userId).run();
  const offline = await install.refresh();
  expect(accessTokenPayload(offline)).not.toHaveProperty("sid");
  const auth = createAuth(env, new Request(env.BETTER_AUTH_URL));
  const ctx = await auth.$context;
  await ctx.internalAdapter.linkAccount({ userId, accountId: userId, providerId: "credential", password: await ctx.password.hash("old-test-password") });
  const session = (await ctx.internalAdapter.createSession(userId))!;
  await ctx.internalAdapter.createSession(userId);
  let headers = new Headers({ origin: env.BETTER_AUTH_URL, "content-type": "application/json",
    cookie: `${ctx.authCookies.sessionToken.name}=${session.token}.${await makeSignature(session.token, env.BETTER_AUTH_SECRET)}` });
  const post = (endpoint: string, body: unknown) => fixture.authHandler(new Request(`${env.BETTER_AUTH_URL}/api/v1/auth/${endpoint}`, { method: "POST", headers, body: JSON.stringify(body) }));
  let body: Record<string, unknown> = {};
  let resetIdentifier: string | undefined;
  if (path.startsWith("revoke-")) {
    expect((await withFakeResend(() => post("security/challenge", { password: "old-test-password", purpose: "sudo" }))).status).toBe(200);
  } else if (path === "change-password") {
    expect((await post("security/challenge", { password: "old-test-password", purpose: "password" })).status).toBe(200);
    body = { currentPassword: "old-test-password", newPassword: "new-test-password", revokeOtherSessions: true };
  } else if (path.startsWith("admin/")) {
    headers = await api.signIn("superAdmin");
    headers.set("origin", env.BETTER_AUTH_URL); headers.set("content-type", "application/json");
    body = { userId, newPassword: "new-test-password" };
  } else if (path === "reset-password") {
    await withFakeResend(() => auth.api.requestPasswordReset({ body: { email: `${userId}@example.com` } }));
    const reset = await env.DATABASE.prepare("SELECT identifier FROM verification WHERE value = ? AND identifier LIKE 'reset-password:%'").bind(userId).first<{ identifier: string }>();
    resetIdentifier = reset!.identifier;
    const token = resetIdentifier.slice("reset-password:".length);
    // The reset write is only authorized for the browser that opened the email.
    const opened = await post("password-reset/open", { token });
    expect(opened.status).toBe(200);
    const cookie = (opened.headers as Headers & { getSetCookie(): string[] }).getSetCookie().map(value => value.split(";")[0]).join("; ");
    headers.set("cookie", `${headers.get("cookie")}; ${cookie}`);
    body = { token, newPassword: "new-test-password" };
  }
  const unchanged = async () => {
    const account = await ctx.internalAdapter.findCredentialAccount(userId);
    expect(await ctx.password.verify({ hash: account!.password!, password: "old-test-password" })).toBe(true);
    expect((await env.DATABASE.prepare("SELECT id FROM session WHERE userId = ?").bind(userId).all()).results).toHaveLength(2);
    expect((await env.DATABASE.prepare("SELECT banned FROM user WHERE id = ?").bind(userId).first<{ banned: number }>())!.banned).toBeFalsy();
    if (resetIdentifier) expect(await ctx.internalAdapter.findVerificationValue(resetIdentifier)).not.toBeNull();
  };
  // The reset write checks HIBP; the shared stub answers with a corpus that matches nothing.
  return { auth, ctx, userId, headers, offline, run: () => withFakeResend(() => post(path, body)), unchanged };
}

it.each(["change-password", "revoke-sessions", "revoke-other-sessions", "admin/set-user-password", "admin/revoke-user-sessions", "admin/ban-user"])(
  "%s does not commit when device revocation fails; a fresh retry succeeds", async path => {
    const fixture = await securityFixture(path);
    const failure = vi.spyOn(QuickloginAccountClient.prototype, "revokeAllGrants").mockRejectedValueOnce(new QuickloginAccountClientError("TEMPORARY_UNAVAILABLE"));
    expect((await fixture.run()).status).toBe(500);
    expect(failure).toHaveBeenCalledOnce();
    failure.mockRestore();
    await fixture.unchanged();
    await expect(verifyQuickloginBearer(fixture.offline.request(), env)).resolves.toBeDefined();
    await expect(fixture.offline.refresh()).resolves.toBeDefined();
    const revoke = vi.spyOn(QuickloginAccountClient.prototype, "revokeAllGrants");
    expect((await fixture.run()).status).toBe(200);
    expect(revoke).toHaveBeenCalledOnce();
    await expect(verifyQuickloginBearer(fixture.offline.request(), env)).rejects.toBeDefined();
    await expect(fixture.offline.refresh()).rejects.toBeDefined();
  }
);

it("a reset rejected by the final D1 guard preserves offline device grants and the old password", async () => {
  const fixture = await securityFixture("reset-password");
  const watch = QuickloginAccountClient.prototype.watchPasswordReset;
  vi.spyOn(QuickloginAccountClient.prototype, "watchPasswordReset").mockImplementationOnce(async function (this: QuickloginAccountClient, userId, expiresAt) {
    await watch.call(this, userId, expiresAt);
    await env.DATABASE.prepare("UPDATE verification SET expiresAt=? WHERE identifier LIKE 'password-reset-authorization:%'")
      .bind(new Date(Date.now() - 1000).toISOString()).run();
  });
  expect((await fixture.run()).status).toBe(401);
  await fixture.unchanged();
  await expect(verifyQuickloginBearer(fixture.offline.request(), env)).resolves.toBeDefined();
  await expect(fixture.offline.refresh()).resolves.toBeDefined();
});

it.each(["request", "alarm"])("a committed reset revokes old grants via %s if the immediate notification is lost", async trigger => {
  const fixture = await securityFixture("reset-password");
  vi.spyOn(QuickloginAccountClient.prototype, "syncPasswordReset").mockRejectedValueOnce(new Error("Synthetic lost notification"));
  expect((await fixture.run()).status).toBe(200);
  if (trigger === "alarm") {
    const stub = env.CQU_QUICKLOGIN_ACCOUNT.get(env.CQU_QUICKLOGIN_ACCOUNT.idFromName(fixture.userId));
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const state = await runInDurableObject(stub, (_instance, object) => object.storage.get<AccountState>("account"));
    expect(state?.grants[String(accessTokenPayload(fixture.offline).ql_grant)]?.state).toBe("revoked");
  }
  await expect(verifyQuickloginBearer(fixture.offline.request(), env)).rejects.toBeDefined();
  await expect(fixture.offline.refresh()).rejects.toBeDefined();
  const accounts = new QuickloginAccountClient(env);
  const fresh = await accounts.createPendingGrant(fixture.userId, env.QUICKLOGIN_CLIENT_ID, Date.now());
  await accounts.activateGrant(fixture.userId, fresh.grantId, Date.now());
  await accounts.syncPasswordReset(fixture.userId);
  await expect(accounts.assertGrant(fixture.userId, fresh.grantId, env.QUICKLOGIN_CLIENT_ID)).resolves.toMatchObject({ state: "active" });
});

it("a lost revocation response leaves the password unchanged and old devices revoked", async () => {
  const fixture = await securityFixture("change-password");
  const revoke = QuickloginAccountClient.prototype.revokeAllGrants;
  const failure = vi.spyOn(QuickloginAccountClient.prototype, "revokeAllGrants").mockImplementationOnce(async function (this: QuickloginAccountClient, ...args) {
    await revoke.apply(this, args);
    throw new Error("Synthetic response timeout after DO commit");
  });
  expect((await fixture.run()).status).toBe(500);
  failure.mockRestore();
  await fixture.unchanged();
  await expect(verifyQuickloginBearer(fixture.offline.request(), env)).rejects.toBeDefined();
  await expect(fixture.offline.refresh()).rejects.toBeDefined();
  expect((await fixture.run()).status).toBe(200);
});

it("reusing an Auth instance does not reuse a previous request's revocation result", async () => {
  const fixture = await securityFixture("revoke-other-sessions");
  const accounts = new QuickloginAccountClient(env);
  for (let attempt = 0; attempt < 2; attempt++) {
    const grant = await accounts.createPendingGrant(fixture.userId, env.QUICKLOGIN_CLIENT_ID, Date.now());
    await accounts.activateGrant(fixture.userId, grant.grantId, Date.now());
    await fixture.auth.api.revokeOtherSessions({ headers: fixture.headers });
    await expect(accounts.assertGrant(fixture.userId, grant.grantId, env.QUICKLOGIN_CLIENT_ID)).rejects.toMatchObject({ code: "DEVICE_REVOKED" });
  }
});
