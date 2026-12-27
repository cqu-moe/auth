import { applyD1Migrations, env } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { makeSignature } from "better-auth/crypto";
import { createAuth } from "../../src/auth";
import { verifyQuickloginBearer } from "../../src/middleware/quicklogin-device-auth";
import { QuickloginAccountClient } from "../../src/services/quicklogin/account-client";
import { unlockDeviceSettings, accessTokenPayload, authorizeOfficialInstall, authorizeWithOverrides, createOAuthFixture, openPasswordReset, type OAuthFixture } from "./quicklogin-oauth-fixture";
import { createApiFixture, withFakeResend } from "./api-fixture";
import { hashOAuthClientSecret } from "../../src/utils/oauth-secret";
import { verifyAuthAccessToken } from "../../src/services/auth-access-token";

beforeAll(async () => applyD1Migrations(env.DATABASE, env.TEST_MIGRATIONS));
beforeEach(async () => {
  for (const table of ["oauthAccessToken", "oauthRefreshToken", "oauthConsent", "oauthClient", "session", "account", "user", "jwks", "rateLimit"])
    await env.DATABASE.prepare(`DELETE FROM ${table}`).run();
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

async function freshHeaders(userId: string) {
  const ctx = await createAuth(env, new Request(env.BETTER_AUTH_URL)).$context;
  const session = (await ctx.internalAdapter.createSession(userId))!;
  return new Headers({ origin: env.BETTER_AUTH_URL, "content-type": "application/json",
    cookie: `${ctx.authCookies.sessionToken.name}=${session.token}.${await makeSignature(session.token, env.BETTER_AUTH_SECRET)}` });
}

it.each(["expired", "signed-out"])("QuickLogin renews after the website session is %s", async change => {
  const fixture = await createOAuthFixture(env);
  const install = await authorizeOfficialInstall(fixture, { websiteSession: fixture.websiteSession });
  const original = await verifyQuickloginBearer(install.request(), env);
  if (change === "expired") {
    await env.DATABASE.prepare("UPDATE session SET expiresAt = ? WHERE userId = ?").bind(Date.now() - 1_000, original.userId).run();
  } else {
    const headers = new Headers(fixture.websiteSession.headers); headers.set("origin", env.BETTER_AUTH_URL);
    expect((await fixture.authHandler(new Request(`${env.BETTER_AUTH_URL}/api/v1/auth/sign-out`, { method: "POST", headers }))).status).toBe(200);
  }
  await expect(verifyQuickloginBearer(install.request(), env)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  const refreshed = await install.refresh();
  expect(accessTokenPayload(refreshed)).not.toHaveProperty("sid");
  expect(await verifyQuickloginBearer(refreshed.request(), env)).toEqual(original);
  const info = await fixture.authHandler(new Request(`${env.BETTER_AUTH_URL}/api/v1/auth/oauth2/userinfo`, { headers: refreshed.request().headers }));
  expect(info.status).toBe(200);
  await expect(refreshed.refresh()).resolves.toBeDefined();
});

it("renews across multiple thirty-day windows but rejects an idle expired refresh token", async () => {
  const fixture = await createOAuthFixture(env);
  let install = await authorizeOfficialInstall(fixture, { websiteSession: fixture.websiteSession });
  const grant = accessTokenPayload(install).ql_grant;
  vi.useFakeTimers({ toFake: ["Date"] });
  for (let i = 0; i < 3; i++) {
    vi.setSystemTime(Date.now() + 29 * 86_400_000);
    install = await install.refresh();
    expect((await verifyQuickloginBearer(install.request(), env)).grantId).toBe(grant);
  }
  vi.setSystemTime(Date.now() + 31 * 86_400_000);
  await expect(install.refresh()).rejects.toMatchObject({ stage: "refresh", status: 400 });
});

it.each(["revoke-sessions", "revoke-other-sessions"])("%s revokes sessionless JWTs, refresh replay, and pending grants", async path => {
  const fixture = await createOAuthFixture(env);
  const install = await authorizeOfficialInstall(fixture, { websiteSession: fixture.websiteSession });
  const accounts = new QuickloginAccountClient(env);
  const pending = await accounts.createPendingGrant(fixture.websiteSession.userId, env.QUICKLOGIN_CLIENT_ID, Date.now());
  await env.DATABASE.prepare("DELETE FROM session WHERE userId = ?").bind(fixture.websiteSession.userId).run();
  const refreshed = await install.refresh();
  const headers = await freshHeaders(fixture.websiteSession.userId);
  await unlockDeviceSettings(fixture, headers);
  expect((await fixture.authHandler(new Request(`${env.BETTER_AUTH_URL}/api/v1/auth/${path}`, { method: "POST", headers, body: "{}" }))).status).toBe(200);
  await expect(verifyQuickloginBearer(refreshed.request(), env)).rejects.toBeDefined();
  await expect(install.refresh()).rejects.toMatchObject({ stage: "refresh" });
  await expect(refreshed.refresh()).rejects.toMatchObject({ stage: "refresh" });
  await expect(accounts.activateGrant(fixture.websiteSession.userId, pending.grantId, Date.now())).rejects.toMatchObject({ code: "DEVICE_REVOKED" });
});

it("single-device revocation immediately rejects offline JWTs and replay without waiting for token cleanup", async () => {
  const fixture = await createOAuthFixture(env);
  const first = await authorizeOfficialInstall(fixture, { websiteSession: fixture.websiteSession });
  const sibling = await authorizeOfficialInstall(fixture, { websiteSession: fixture.websiteSession });
  const userId = fixture.websiteSession.userId;
  await env.DATABASE.prepare("DELETE FROM session WHERE userId = ?").bind(userId).run();
  const offline = await first.refresh();
  const other = await sibling.refresh();
  const accounts = new QuickloginAccountClient(env);
  const device = await accounts.registerDevice(userId, (await verifyQuickloginBearer(offline.request(), env)).grantId, {
    deviceName: "Synthetic offline Chrome", browserFamily: "chrome", browserVersion: "140",
  });
  await accounts.revokeDevice(userId, device.deviceId, Date.now());
  await expect(verifyQuickloginBearer(offline.request(), env)).rejects.toMatchObject({ code: "DEVICE_REVOKED" });
  for (const token of [first, offline]) await expect(token.refresh()).rejects.toMatchObject({ stage: "refresh" });
  await expect(verifyQuickloginBearer(other.request(), env)).resolves.toBeDefined();
  await expect(other.refresh()).resolves.toBeDefined();
  const info = await fixture.authHandler(new Request(`${env.BETTER_AUTH_URL}/api/v1/auth/oauth2/userinfo`, { headers: offline.request().headers }));
  expect(info.status).toBe(401);
});

it.each(["change-password", "reset-password", "admin/set-user-password", "admin/revoke-user-sessions", "admin/ban-user"])(
  "%s revokes offline device authority permanently", async path => {
    const api = await createApiFixture();
    const fixture = await createOAuthFixture(env);
    const userId = fixture.websiteSession.userId;
    const install = await authorizeOfficialInstall(fixture, { websiteSession: fixture.websiteSession });
    await env.DATABASE.prepare("DELETE FROM session WHERE userId = ?").bind(userId).run();
    const offline = await install.refresh();
    const ctx = await createAuth(env, new Request(env.BETTER_AUTH_URL)).$context;
    await ctx.internalAdapter.linkAccount({ userId, accountId: userId, providerId: "credential", password: await ctx.password.hash("old-test-password") });
    const post = (endpoint: string, headers: Headers, body: unknown) => fixture.authHandler(new Request(`${env.BETTER_AUTH_URL}/api/v1/auth/${endpoint}`, { method: "POST", headers, body: JSON.stringify(body) }));
    let response: Response;
    if (path.startsWith("admin/")) {
      const headers = await api.signIn("superAdmin");
      headers.set("origin", env.BETTER_AUTH_URL); headers.set("content-type", "application/json");
      response = await post(path, headers, { userId, newPassword: "new-test-password" });
      if (path === "admin/ban-user") expect((await post("admin/unban-user", headers, { userId })).status).toBe(200);
    } else if (path === "reset-password") {
      await withFakeResend(() => createAuth(env, new Request(env.BETTER_AUTH_URL)).api.requestPasswordReset({ body: { email: `${userId}@example.com` } }));
      const reset = await env.DATABASE.prepare("SELECT identifier FROM verification WHERE value = ? AND identifier LIKE 'reset-password:%'").bind(userId).first<{ identifier: string }>();
      const token = reset!.identifier.slice("reset-password:".length);
      const opener = await openPasswordReset(fixture.authHandler, token);
      response = await withFakeResend(() => post(path, opener, { token, newPassword: "new-test-password" }));
    } else {
      const headers = await freshHeaders(userId);
      expect((await post("security/challenge", headers, { password: "old-test-password", purpose: "password" })).status).toBe(200);
      expect((await post(path, headers, { currentPassword: "wrong-password", newPassword: "new-test-password" })).ok).toBe(false);
      await expect(verifyQuickloginBearer(offline.request(), env)).resolves.toBeDefined();
      response = await post(path, headers, { currentPassword: "old-test-password", newPassword: "new-test-password" });
      expect(await (await fixture.authHandler(new Request(`${env.BETTER_AUTH_URL}/api/v1/auth/get-session`, { headers }))).json()).toBeNull();
    }
    expect(response.status, await response.clone().text()).toBe(200);
    await expect(verifyQuickloginBearer(offline.request(), env)).rejects.toBeDefined();
    for (const token of [install, offline]) await expect(token.refresh()).rejects.toMatchObject({ stage: "refresh" });
  }
);

it("cannot finish an in-flight refresh after the account grants are revoked", async () => {
  const fixture = await createOAuthFixture(env);
  const install = await authorizeOfficialInstall(fixture, { websiteSession: fixture.websiteSession });
  await env.DATABASE.prepare("DELETE FROM session WHERE userId = ?").bind(fixture.websiteSession.userId).run();
  let arrive!: () => void; let release!: () => void;
  const arrived = new Promise<void>(resolve => { arrive = resolve; });
  const released = new Promise<void>(resolve => { release = resolve; });
  const activate = QuickloginAccountClient.prototype.activateGrant;
  vi.spyOn(QuickloginAccountClient.prototype, "activateGrant").mockImplementation(async function (this: QuickloginAccountClient, ...args) {
    arrive(); await released; return activate.apply(this, args);
  });
  const outcome = install.refresh().then(() => "unexpected-success", error => error);
  await arrived;
  await new QuickloginAccountClient(env).revokeAllGrants(fixture.websiteSession.userId);
  release();
  expect(await outcome).toMatchObject({ stage: "refresh" });
});

async function quickloginIntrospection(fixture: OAuthFixture, token: string) {
  const auth = createAuth(env, new Request(env.BETTER_AUTH_URL));
  const { adapter } = await auth.$context;
  const clientId = env.QUICKLOGIN_CLIENT_ID;
  await adapter.update({ model: "oauthClient", where: [{ field: "clientId", value: clientId }], update: {
    clientSecret: await hashOAuthClientSecret("synthetic-introspection-secret"), tokenEndpointAuthMethod: "client_secret_basic", public: false,
  } });
  const introspect = async () => {
    const result = await fixture.authHandler(new Request(`${env.BETTER_AUTH_URL}/api/v1/auth/oauth2/introspect`, {
      method: "POST", headers: { authorization: `Basic ${btoa(`${clientId}:synthetic-introspection-secret`)}`, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token, token_type_hint: "access_token" }),
    }));
    expect(result.status).toBe(200); return result.json();
  };
  return { auth, adapter, clientId, introspect };
}

it("opaque introspection still resolves and checks the QuickLogin grant", async () => {
  const fixture = await createOAuthFixture(env);
  const { userId } = fixture.websiteSession;
  const install = await authorizeWithOverrides(fixture, { websiteSession: fixture.websiteSession, omitResource: true });
  const token = install.request().headers.get("authorization")!.slice(7);
  expect(token).not.toContain(".");
  const { introspect } = await quickloginIntrospection(fixture, token);
  expect(await introspect()).toMatchObject({ active: true, sub: userId, ql_grant: expect.any(String) });
  await new QuickloginAccountClient(env).revokeAllGrants(userId);
  expect(await introspect()).toEqual({ active: false });
});

it("introspection checks live offline grants and rejects incomplete or foreign authority", async () => {
  const fixture = await createOAuthFixture(env);
  const install = await authorizeOfficialInstall(fixture, { websiteSession: fixture.websiteSession });
  const userId = fixture.websiteSession.userId;
  await env.DATABASE.prepare("DELETE FROM session WHERE userId = ?").bind(userId).run();
  const offline = await install.refresh();
  const token = offline.request().headers.get("authorization")!.slice(7);
  const { auth, adapter, clientId, introspect } = await quickloginIntrospection(fixture, token);
  expect(await introspect()).toMatchObject({ active: true, sub: userId });
  const payload = accessTokenPayload(offline);
  for (const change of [{ scope: "openid offline_access" }, { scope: "openid cqu:quicklogin:device" },
    { ql_grant: "unknown-grant" }, { sub: "different-user" }, { azp: "ordinary-test-client" }]) {
    const signed = await auth.api.signJWT({ body: { payload: { ...payload, ...change } } });
    await expect(verifyAuthAccessToken(signed.token, env)).rejects.toBeDefined();
  }
  await adapter.update({ model: "oauthClient", where: [{ field: "clientId", value: clientId }], update: { disabled: true } });
  await expect(verifyAuthAccessToken(token, env)).rejects.toBeDefined();
  await adapter.update({ model: "oauthClient", where: [{ field: "clientId", value: clientId }], update: { disabled: false, metadata: {} } });
  await expect(verifyAuthAccessToken(token, env)).rejects.toBeDefined();
  await adapter.update({ model: "oauthClient", where: [{ field: "clientId", value: clientId }], update: { metadata: { quickloginOfficial: true } } });
  await new QuickloginAccountClient(env).revokeAllGrants(userId);
  expect(await introspect()).toEqual({ active: false });
});
