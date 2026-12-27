import { createHMAC } from "@better-auth/utils/hmac";
import { AuthService } from "../../src/rpc";
import { makeSignature, symmetricEncrypt } from "better-auth/crypto";
import { applyD1Migrations, createExecutionContext, env, SELF } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { hashOAuthClientSecret } from "../../src/utils/oauth-secret";
import { createApp } from "../../src/app";
import { createAuth } from "../../src/auth";
import { cookieHeader, withFakeResend } from "./api-fixture";
import { pauseBatch } from "./pause-batch";
import { accessTokenPayload, unlockDeviceSettings, authorizeOfficialInstall, authorizeWithOverrides, createOAuthFixture, openPasswordReset, OTHER_CLIENT_ID, OTHER_REDIRECT_URI } from "./quicklogin-oauth-fixture";

// Count calls on the HTTP request only. A batch is one trip, independent of
// statement count. Never record bound values or credentials.
function measuredDatabase(source: D1Database) {
  let calls = 0;
  let afterUserRead: (() => Promise<void>) | undefined;
  const originals = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
  function wrap(stmt: D1PreparedStatement, userRead: boolean): D1PreparedStatement {
    const proxy = new Proxy(stmt, { get(target, key) {
      if (key === "bind") return (...values: unknown[]) => wrap(target.bind(...values), userRead);
      const method = Reflect.get(target, key);
      if (typeof method !== "function") return method;
      return (...args: unknown[]) => {
        calls++;
        if (userRead && key === "all" && afterUserRead) {
          const hook = afterUserRead;
          afterUserRead = undefined;
          return target.all().then(async result => { await hook(); return result; });
        }
        return method.apply(target, args);
      };
    } });
    originals.set(proxy, stmt);
    return proxy;
  }
  const database = new Proxy(source, { get(target, key) {
    if (key === "prepare") return (sql: string) => wrap(target.prepare(sql), /from "user"\s/i.test(sql));
    if (key === "batch") return (statements: D1PreparedStatement[]) => {
      calls++;
      return target.batch(statements.map(s => originals.get(s) ?? s));
    };
    return Reflect.get(target, key);
  } });
  return { database, count: () => calls, afterNextUserRead(hook: () => Promise<void>) { afterUserRead = hook; } };
}

const tokenFormats = ["opaque", "JWT"] as const;

async function calendarIntrospection(kind: typeof tokenFormats[number], binding = env.DATABASE) {
  const fixture = await createOAuthFixture(env);
  const { userId } = fixture.websiteSession;
  await env.DATABASE.prepare(`INSERT INTO user_entitlement (user_id, subsystem, capability, value)
    VALUES (?, 'calendar', 'sync', '1'), (?, 'feed', 'admin', '1')`).bind(userId, userId).run();
  const install = await authorizeWithOverrides(fixture, {
    websiteSession: fixture.websiteSession, clientId: OTHER_CLIENT_ID, redirectUri: OTHER_REDIRECT_URI,
    scopes: ["openid", "profile", "email", "offline_access"], omitResource: kind === "opaque",
  });
  const token = install.request().headers.get("authorization")!.slice(7);
  expect(token.split(".").length).toBe(kind === "opaque" ? 1 : 3);
  if (kind === "JWT") expect(accessTokenPayload(install)).toMatchObject({ caps: { calendar: { sync: true } } });

  const auth = createAuth(env, new Request(env.BETTER_AUTH_URL));
  const { adapter } = await auth.$context;
  const updateClient = (update: Record<string, unknown>) => adapter.update({
    model: "oauthClient", where: [{ field: "clientId", value: OTHER_CLIENT_ID }], update,
  });
  await updateClient({
    clientSecret: await hashOAuthClientSecret("local-client-secret"), tokenEndpointAuthMethod: "client_secret_basic", public: false,
  });
  const app = createApp();
  const basic = `Basic ${btoa(`${OTHER_CLIENT_ID}:local-client-secret`)}`;
  // Keep the binding identity stable across requests, just like a warm isolate.
  const measured = measuredDatabase(binding);
  const request = async ({ value = token, authorization = basic, source = measured.database } = {}) => {
    const { count, database } = source === measured.database ? measured : measuredDatabase(source);
    const start = count();
    const response = await app.fetch(new Request(`${env.BETTER_AUTH_URL}/api/v1/auth/oauth2/introspect`, {
      method: "POST", headers: { authorization, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: value, token_type_hint: "access_token" }),
    }), { ...env, DATABASE: database });
    return { status: response.status, calls: count() - start, headers: response.headers, body: await response.json<Record<string, unknown>>() };
  };
  const introspect = async (value = token) => {
    const response = await request({ value });
    expect(response.status).toBe(200);
    return response.body;
  };
  return { auth, userId, updateClient, request, introspect, afterNextUserRead: measured.afterNextUserRead };
}

beforeAll(async () => applyD1Migrations(env.DATABASE, env.TEST_MIGRATIONS));
beforeEach(async () => {
  for (const table of ["oauthAccessToken", "oauthRefreshToken", "oauthConsent", "oauthClient", "session", "account", "user", "jwks"])
    await env.DATABASE.prepare(`DELETE FROM ${table}`).run();
});

describe("interactive device lifetime", () => {
  it("all-device logout ends offline access renewal", async () => {
    const fixture = await createOAuthFixture(env);
    const install = await authorizeWithOverrides(fixture, { websiteSession: fixture.websiteSession, clientId: OTHER_CLIENT_ID,
      redirectUri: OTHER_REDIRECT_URI, scopes: ["openid", "offline_access"] });
    const live = await install.refresh();
    const userinfo = () => fixture.authHandler(new Request(`${env.BETTER_AUTH_URL}/api/v1/auth/oauth2/userinfo`, { headers: live.request().headers }));
    expect((await userinfo()).status).toBe(200);
    await unlockDeviceSettings(fixture);
    const headers = new Headers(fixture.websiteSession.headers);
    headers.set("origin", env.BETTER_AUTH_URL);
    const response = await fixture.authHandler(new Request(`${env.BETTER_AUTH_URL}/api/v1/auth/revoke-sessions`, { method: "POST", headers }));
    expect(response.status).toBe(200);
    expect((await userinfo()).status).toBe(401);
    await expect(live.refresh()).rejects.toMatchObject({ stage: "refresh", status: 400 });
  });
  it("logout invalidates existing QuickLogin device access without revoking another user", async () => {
    const fixture = await createOAuthFixture(env);
    const install = await authorizeOfficialInstall(fixture, { websiteSession: fixture.websiteSession });
    env.QUICKLOGIN_DEVICE_MODE = "on";
    const headers = new Headers(install.request().headers);
    headers.set("origin", env.QUICKLOGIN_EXTENSION_ORIGIN);
    headers.set("content-type", "application/json");
    const register = () => SELF.fetch(`${env.BETTER_AUTH_URL}/api/v1/cqu/quicklogin/devices`, {
      method: "POST", headers, body: JSON.stringify({ deviceName: "Logout test", browserFamily: "chrome", browserVersion: "140" }),
    });
    expect((await register()).status).toBe(200);
    const ctx = await createAuth(env, new Request(env.BETTER_AUTH_URL)).$context;
    const otherUser = await ctx.adapter.create<{ id: string }>({ model: "user", data: { name: "Other", email: `${crypto.randomUUID()}@example.com`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() } });
    const otherSession = await ctx.internalAdapter.createSession(otherUser.id);
    const otherHeaders = new Headers({ cookie: `${ctx.authCookies.sessionToken.name}=${otherSession!.token}.${await makeSignature(otherSession!.token, env.BETTER_AUTH_SECRET)}` });
    await unlockDeviceSettings(fixture);
    const logoutHeaders = new Headers(fixture.websiteSession.headers);
    logoutHeaders.set("origin", env.BETTER_AUTH_URL);
    expect((await fixture.authHandler(new Request(`${env.BETTER_AUTH_URL}/api/v1/auth/revoke-sessions`, { method: "POST", headers: logoutHeaders }))).status).toBe(200);
    expect((await register()).status).toBe(401);
    const live = await fixture.authHandler(new Request(`${env.BETTER_AUTH_URL}/api/v1/auth/get-session`, { headers: otherHeaders }));
    expect(await live.json()).toMatchObject({ user: { id: otherUser.id } });
  });
  it.each(tokenFormats)("%s introspection returns only approved, live Calendar claims", async (kind) => {
    const { request, introspect, updateClient, userId } = await calendarIntrospection(kind);
    expect(await request({ authorization: "" })).toMatchObject({ status: 401, calls: 6 });

    const { body: ordinary, calls, status } = await request();
    expect(status).toBe(200);
    expect(calls).toBe(8);
    expect(ordinary).toMatchObject({ active: true, sub: userId, client_id: OTHER_CLIENT_ID });
    expect(ordinary).not.toHaveProperty("user");
    expect(ordinary).not.toHaveProperty("caps");
    expect(ordinary).not.toHaveProperty("cquBindStatus");

    await updateClient({ skipConsent: true });
    for (let i = 0; i < 3; i++) {
      // Revision + schema snapshot, two rate-limit calls, four provider
      // reads and one final user/claims batch.
      const result = await request();
      expect(result).toMatchObject({ status: 200, calls: 8, body: {
        active: true, caps: { calendar: { sync: true } }, cquBindStatus: "unbound",
      } });
      expect(result.body).not.toHaveProperty("caps.feed");
      expect(result.body).not.toHaveProperty("user");
    }
    await env.DATABASE.prepare("DELETE FROM user_entitlement WHERE user_id = ? AND subsystem = 'calendar'").bind(userId).run();
    expect(await request()).toMatchObject({ status: 200, calls: 8, body: {
      active: true, caps: { calendar: { sync: false } },
    } });

    await env.DATABASE.prepare(`INSERT INTO cqu_bind_addresses (token, user_id, sender_whitelist, status)
      VALUES (?, ?, '[]', 'pending')`).bind(crypto.randomUUID(), userId).run();
    expect(await introspect()).toHaveProperty("cquBindStatus", "pending");
    await env.DATABASE.prepare(`INSERT INTO cqu_credentials (id, user_id, student_id, encrypted_password, iv, status)
      VALUES (?, ?, 'student', 'unused', 'unused', 'active')`).bind(crypto.randomUUID(), userId).run();
    expect(await introspect()).toHaveProperty("cquBindStatus", "active");
    await env.DATABASE.prepare("DELETE FROM cqu_bind_addresses WHERE user_id = ?").bind(userId).run();
    expect(await introspect()).toHaveProperty("cquBindStatus", "active");
    await env.DATABASE.prepare("DELETE FROM cqu_credentials WHERE user_id = ?").bind(userId).run();
    expect(await introspect()).toHaveProperty("cquBindStatus", "unbound");

    await updateClient({ metadata: {} });
    const unmapped = await introspect();
    expect(unmapped.active).toBe(true);
    expect(unmapped).not.toHaveProperty("caps");
    expect(unmapped).not.toHaveProperty("cquBindStatus");
  });

  it.each(tokenFormats)("%s introspection checks current user and mandatory device authority", async (kind) => {
    const { request, introspect, updateClient, userId, auth } = await calendarIntrospection(kind);
    const { adapter } = await auth.$context;
    await updateClient({ skipConsent: true });
    expect(await introspect()).toMatchObject({ active: true });
    const invalid = await request({ value: "invalid-access-token" });
    expect(invalid).toMatchObject({ status: 200, calls: 5 });
    expect(invalid.body).toEqual({ active: false });
    await updateClient({ disabled: true });
    expect(await request()).toMatchObject({ status: 401, calls: 4 });
    await updateClient({ disabled: false });
    expect(await introspect()).toMatchObject({ active: true });

    const user = [{ field: "id", value: userId }];
    const owned = [{ field: "userId", value: userId }];
    const session = await adapter.findOne<{ id: string; expiresAt: Date }>({ model: "session", where: owned });
    const where = [{ field: "id", value: session!.id }];
    await adapter.update({ model: "session", where, update: { expiresAt: new Date(Date.now() - 60000) } });
    const expired = await request();
    expect(expired).toMatchObject({ status: 200, calls: kind === "opaque" ? 6 : 7 });
    expect(expired.body).toEqual({ active: false });
    await adapter.update({ model: "session", where, update: { expiresAt: session!.expiresAt } });
    expect(await introspect()).toMatchObject({ active: true });
    await adapter.update({ model: "user", where: user, update: { banned: true } });
    expect(await introspect()).toEqual({ active: false });
    await adapter.update({ model: "user", where: user, update: { banned: false } });
    expect(await introspect()).toMatchObject({ active: true });

    if (kind === "JWT") {
      // A signed JWT needs no access row, but a missing or foreign sid must fail.
      await adapter.deleteMany({ model: "oauthAccessToken", where: owned });
      expect(await introspect()).toMatchObject({ active: true });
      const other = await adapter.create<{ id: string }>({ model: "user", data: {
        name: "Other", email: `${crypto.randomUUID()}@example.com`, emailVerified: true, createdAt: new Date(), updatedAt: new Date(),
      } });
      for (const subject of [{ sub: userId }, { sub: other.id, sid: session!.id }]) {
        const signed = await auth.api.signJWT({ body: {
          payload: { ...subject, azp: OTHER_CLIENT_ID, scope: "openid" },
          overrideOptions: { jwt: { issuer: `${env.BETTER_AUTH_URL}/api/auth`, audience: `${env.BETTER_AUTH_URL}/api/auth`, expirationTime: "15m" } },
        } });
        expect(await introspect(signed.token)).toEqual({ active: false });
      }
    }
    await adapter.deleteMany({ model: "session", where: owned });
    expect(await introspect()).toEqual({ active: false });
  });

  it("JWT introspection distinguishes the calling client from the issuing client", async () => {
    const { auth, request, updateClient } = await calendarIntrospection("JWT");
    const { adapter } = await auth.$context;
    const clientId = "resource-server";
    await adapter.create({ model: "oauthClient", data: {
      clientId, clientSecret: await hashOAuthClientSecret("resource-secret"), tokenEndpointAuthMethod: "client_secret_basic",
      redirectUris: [], disabled: false, skipConsent: true, metadata: { subsystem: "feed" },
    } });
    const asResource = () => request({ authorization: `Basic ${btoa(`${clientId}:resource-secret`)}` });
    expect((await asResource()).body).toEqual({ active: false });
    await adapter.create({ model: "oauthClientResource", data: { clientId, resourceId: `${env.BETTER_AUTH_URL}/api/auth` } });
    const ordinary = await asResource();
    expect(ordinary.body).toMatchObject({ active: true, client_id: OTHER_CLIENT_ID });
    expect(ordinary.body).not.toHaveProperty("caps");
    await updateClient({ skipConsent: true });
    const approved = await asResource();
    expect(approved.body).toMatchObject({ active: true, caps: { calendar: { sync: true } } });
    expect(approved.body).not.toHaveProperty("caps.feed");
    await updateClient({ disabled: true });
    expect((await asResource()).body).toEqual({ active: false });
  });

  it("opaque introspection rejects a ban committed after the provider read the user", async () => {
    const { request, updateClient, userId, auth, afterNextUserRead } = await calendarIntrospection("opaque");
    await updateClient({ skipConsent: true });
    const { adapter } = await auth.$context;
    expect((await request()).body.active).toBe(true);
    afterNextUserRead(async () => {
      await adapter.update({ model: "user", where: [{ field: "id", value: userId }], update: { banned: true } });
    });
    expect((await request()).body).toEqual({ active: false });
    expect((await request()).body).toEqual({ active: false });
  });

  it.each(tokenFormats)("%s introspection checks each binding and detects schema drift without a revision bump", async kind => {
    const { request, updateClient } = await calendarIntrospection(kind);
    await updateClient({ skipConsent: true });
    expect(await request()).toMatchObject({ status: 200, calls: 11, body: { active: true } });
    expect(await request()).toMatchObject({ status: 200, calls: 8 });
    expect(await request({ source: env.DATABASE })).toMatchObject({ status: 200, calls: 11 });
    // A table the endpoint itself never uses must still be checked by Better Auth.
    await env.DATABASE.prepare("ALTER TABLE passkey RENAME COLUMN publicKey TO missingKey").run();
    try {
      expect((await request()).status).toBe(500);
      expect((await request()).status).toBe(500);
    } finally {
      await env.DATABASE.prepare("ALTER TABLE passkey RENAME COLUMN missingKey TO publicKey").run();
    }
    expect(await request()).toMatchObject({ status: 200, body: { active: true } });
    expect(await request()).toMatchObject({ status: 200, calls: 8 });
  });

  it("never certifies the wrong schema when a migration overlaps the native check", async () => {
    const barrier = pauseBatch(/pragma_table_info/i);
    const { request, updateClient } = await calendarIntrospection("opaque", barrier.database);
    await updateClient({ skipConsent: true });
    await env.DATABASE.prepare("ALTER TABLE passkey RENAME COLUMN publicKey TO missingKey").run();
    const pending = request();
    try {
      await Promise.race([barrier.arrived, pending.then(() => {
        throw new Error("Expected the native column check");
      })]);
    } finally {
      await env.DATABASE.prepare("ALTER TABLE passkey RENAME COLUMN missingKey TO publicKey").run();
      barrier.resume();
    }
    // The column check can now see a good schema. It must never mark the
    // incomplete definition observed at request start as good.
    await pending;
    await env.DATABASE.prepare("ALTER TABLE passkey RENAME COLUMN publicKey TO missingKey").run();
    try {
      expect((await request()).status).toBe(500);
    } finally {
      await env.DATABASE.prepare("ALTER TABLE passkey RENAME COLUMN missingKey TO publicKey").run();
    }
    expect(await request()).toMatchObject({ status: 200, body: { active: true } });
  });

  it("introspection rejects a stale revision at the rate-limit write", async () => {
    const { request, introspect } = await calendarIntrospection("opaque");
    await env.DATABASE.prepare("DELETE FROM rateLimit").run();
    expect(await introspect()).toMatchObject({ active: true });
    const barrier = pauseBatch(/update "rateLimit" set/i);
    const pending = request({ source: barrier.database });
    try {
      await Promise.race([barrier.arrived, pending.then(({ status }) => {
        throw new Error(`Introspection completed before the rate-limit write: ${status}`);
      })]);
      await env.DATABASE.prepare("UPDATE auth_model_revision SET revision = revision + 1 WHERE id = 1").run();
    } finally {
      barrier.resume();
    }
    // Rate limiting runs in onRequest, before Better Auth's endpoint error
    // handler. The existing Hono fallback handles a rejected write.
    const rejected = await pending;
    expect(rejected.status).toBe(500);
    expect(rejected.body).not.toHaveProperty("active");
    expect(await env.DATABASE.prepare("SELECT count FROM rateLimit").first("count")).toBe(1);
    expect(await introspect()).toMatchObject({ active: true });
  });

  it.each(tokenFormats)("%s introspection keeps the shared database rate limit", async (kind) => {
    const { request, introspect, updateClient } = await calendarIntrospection(kind);
    await updateClient({ skipConsent: true });
    // Service Binding requests may lack a client IP. Use the real bucket,
    // advancing it to its boundary without making 6000 requests.
    await env.DATABASE.prepare("DELETE FROM rateLimit").run();
    expect(await introspect()).toMatchObject({ active: true });
    await env.DATABASE.prepare("UPDATE rateLimit SET count = 5999").run();
    expect(await introspect()).toMatchObject({ active: true });
    expect(await env.DATABASE.prepare("SELECT count FROM rateLimit").first("count")).toBe(6000);
    const limited = await request();
    expect(limited).toMatchObject({ status: 429, calls: 4 });
    expect(Number(limited.headers.get("x-retry-after"))).toBeGreaterThan(0);
    expect(limited.body).not.toHaveProperty("active");
  });

  it.each([false, true])("changing a password issues a fresh session and revokes every previous session (revokeOtherSessions=%s)", async (revokeOtherSessions) => {
    const fixture = await createOAuthFixture(env);
    const currentClient = await authorizeWithOverrides(fixture, { websiteSession: fixture.websiteSession,
      clientId: OTHER_CLIENT_ID, redirectUri: OTHER_REDIRECT_URI, scopes: ["openid", "offline_access"] });
    const auth = createAuth(env, new Request(env.BETTER_AUTH_URL));
    const ctx = await auth.$context;
    const userId = fixture.websiteSession.userId;
    await ctx.internalAdapter.createAccount({ userId, accountId: userId, providerId: "credential", password: await ctx.password.hash("old-test-password") });
    const other = await ctx.internalAdapter.createSession(userId);
    const otherHeaders = new Headers({ cookie: `${ctx.authCookies.sessionToken.name}=${other!.token}.${await makeSignature(other!.token, env.BETTER_AUTH_SECRET)}` });
    const headers = new Headers(fixture.websiteSession.headers);
    headers.set("origin", env.BETTER_AUTH_URL); headers.set("content-type", "application/json");
    const proof = await fixture.authHandler(new Request(`${env.BETTER_AUTH_URL}/api/v1/auth/security/challenge`, {
      method: "POST", headers, body: JSON.stringify({ password: "old-test-password", purpose: "password" }),
    }));
    expect(proof.status).toBe(200);
    const response = await fixture.authHandler(new Request(`${env.BETTER_AUTH_URL}/api/v1/auth/change-password`, {
      method: "POST", headers, body: JSON.stringify({ currentPassword: "old-test-password", newPassword: "new-test-password", revokeOtherSessions }),
    }));
    expect(response.status, await response.clone().text()).toBe(200);
    const read = (headers: Headers) => fixture.authHandler(new Request(`${env.BETTER_AUTH_URL}/api/v1/auth/get-session`, { headers })).then(r => r.json());
    expect(await read(fixture.websiteSession.headers)).toBeNull();
    expect(await read(new Headers({ cookie: cookieHeader(response.headers) }))).toMatchObject({ user: { id: userId } });
    expect(await read(otherHeaders)).toBeNull();
    await expect(currentClient.refresh()).rejects.toMatchObject({ stage: "refresh" });
  });

  it("password recovery ends device credentials and trust, preserves MFA and private background RPC", async () => {
    const fixture = await createOAuthFixture(env);
    const auth = createAuth(env, new Request(env.BETTER_AUTH_URL));
    const ctx = await auth.$context;
    const userId = fixture.websiteSession.userId;
    await ctx.internalAdapter.createAccount({ userId, accountId: userId, providerId: "credential", password: await ctx.password.hash("old-test-password") });
    await ctx.adapter.update({ model: "user", where: [{ field: "id", value: userId }], update: { twoFactorEnabled: true } });
    await ctx.adapter.create({ model: "twoFactor", data: { userId, verified: true,
      secret: await symmetricEncrypt({ key: env.BETTER_AUTH_SECRET, data: "JBSWY3DPEHPK3PXP" }),
      backupCodes: await symmetricEncrypt({ key: env.BETTER_AUTH_SECRET, data: JSON.stringify(["test-recovery-code"]) }),
    } });
    const trustId = "trust-device-test";
    await ctx.internalAdapter.createVerificationValue({ identifier: trustId, value: userId, expiresAt: new Date(Date.now() + 600000) });
    const trustToken = await createHMAC("SHA-256", "base64urlnopad").sign(env.BETTER_AUTH_SECRET, `${userId}!${trustId}`);
    const trustValue = `${trustToken}!${trustId}`;
    const cookieName = ctx.createAuthCookie("trust_device").name;
    const json = (path: string, body: unknown, cookie = "") => fixture.authHandler(new Request(`${env.BETTER_AUTH_URL}/api/v1/auth${path}`, {
      method: "POST", headers: { origin: env.BETTER_AUTH_URL, "content-type": "application/json", cookie }, body: JSON.stringify(body),
    }));
    const user = await ctx.internalAdapter.findUserById(userId);
    const rememberedCookie = `${cookieName}=${trustValue}.${await makeSignature(trustValue, env.BETTER_AUTH_SECRET)}`;
    const trusted = await json("/sign-in/email", { email: user!.email, password: "old-test-password" }, rememberedCookie);
    expect(await trusted.clone().json()).toMatchObject({ twoFactorRedirect: true });
    const install = await authorizeWithOverrides(fixture, { websiteSession: fixture.websiteSession, clientId: OTHER_CLIENT_ID, redirectUri: OTHER_REDIRECT_URI, scopes: ["openid", "offline_access"] });
    await ctx.adapter.create({ model: "oauthClient", data: { clientId: "background-test", clientSecret: await hashOAuthClientSecret("background-secret"), disabled: false, redirectUris: [], metadata: { subsystem: "calendar", rpcMethods: ["getCaps"] } } });
    await env.DATABASE.prepare("INSERT INTO user_entitlement (user_id,subsystem,capability,value) VALUES (?, 'calendar','sync','1')").bind(userId).run();
    const rpc = new AuthService(createExecutionContext(), env);
    const args = { userId, clientId: "background-test", clientSecret: "background-secret" };
    expect(await rpc.getCaps(args)).toMatchObject({ calendar: { sync: true } });
    await ctx.internalAdapter.createVerificationValue({ identifier: "reset-password:recover-test", value: userId, expiresAt: new Date(Date.now() + 600000) });
    const opener = await openPasswordReset(fixture.authHandler, "recover-test");
    const reset = await withFakeResend(() => fixture.authHandler(new Request(`${env.BETTER_AUTH_URL}/api/v1/auth/reset-password`, {
      method: "POST", headers: opener, body: JSON.stringify({ token: "recover-test", newPassword: "new-test-password" }),
    })));
    expect(reset.status, await reset.clone().text()).toBe(200);
    await expect(install.refresh()).rejects.toMatchObject({ status: 400 });
    expect(await rpc.getCaps(args)).toMatchObject({ calendar: { sync: true } });
    const login = await json("/sign-in/email", { email: user!.email, password: "new-test-password" }, rememberedCookie);
    expect(await login.json()).toMatchObject({ twoFactorRedirect: true, twoFactorMethods: expect.arrayContaining(["totp"]) });
  });

});
