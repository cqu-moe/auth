import { applyD1Migrations, env } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { deriveDpopAth } from "better-auth/oauth2";
import { QuickloginAccountClient } from "../../src/services/quicklogin/account-client";
import { verifyAuthAccessTokenRequest } from "../../src/services/auth-access-token";
import { verifyQuickloginBearer } from "../../src/middleware/quicklogin-device-auth";
import {
  accessTokenPayload,
  authorizeOfficialInstall,
  authorizeWithOverrides,
  createOAuthFixture,
  OFFICIAL_CLIENT_ID,
  OTHER_CLIENT_ID,
  OTHER_REDIRECT_URI,
} from "./quicklogin-oauth-fixture";

beforeAll(async () => applyD1Migrations(env.DATABASE, env.TEST_MIGRATIONS));
let dpopKey: CryptoKeyPair;
let dpopJwk: Awaited<ReturnType<typeof exportJWK>>;
beforeAll(async () => {
  dpopKey = await generateKeyPair("ES256", { extractable: true });
  dpopJwk = await exportJWK(dpopKey.publicKey);
});
beforeEach(async () => {
  for (const table of [
    "oauthAccessToken", "oauthRefreshToken", "oauthConsent", "oauthClient",
    "session", "account", "user", "jwks", "rateLimit", "verification",
  ]) await env.DATABASE.prepare(`DELETE FROM ${table}`).run();
});
afterEach(() => vi.restoreAllMocks());

function observeGrantAssertions() {
  return vi.spyOn(QuickloginAccountClient.prototype, "assertGrant");
}

async function dpopProof(request: Request, token?: string) {
  return new SignJWT({
    htm: request.method,
    htu: request.url.split("?")[0],
    ...(token ? { ath: await deriveDpopAth(token) } : {}),
  })
    .setProtectedHeader({ typ: "dpop+jwt", alg: "ES256", jwk: dpopJwk })
    .setIssuedAt(Math.floor(Date.now() / 1000))
    .setJti(crypto.randomUUID())
    .sign(dpopKey.privateKey);
}

describe("QuickLogin bearer authority result", () => {
  it("authorizes a session-bound device bearer with exactly one grant assertion", async () => {
    const fixture = await createOAuthFixture(env);
    const install = await authorizeOfficialInstall(fixture, { websiteSession: fixture.websiteSession });
    expect(accessTokenPayload(install)).toHaveProperty("sid");
    const assertGrant = observeGrantAssertions();

    const principal = await verifyQuickloginBearer(install.request(), env);

    expect(assertGrant).toHaveBeenCalledTimes(1);
    expect(principal).toEqual({
      userId: fixture.websiteSession.userId,
      clientId: OFFICIAL_CLIENT_ID,
      grantId: expect.any(String),
      deviceId: null,
    });
  });

  it("authorizes a sessionless device bearer with exactly one grant assertion", async () => {
    const fixture = await createOAuthFixture(env);
    const install = await authorizeOfficialInstall(fixture, { websiteSession: fixture.websiteSession });
    await env.DATABASE.prepare("DELETE FROM session WHERE userId = ?")
      .bind(fixture.websiteSession.userId).run();
    const offline = await install.refresh();
    expect(accessTokenPayload(offline)).not.toHaveProperty("sid");
    const assertGrant = observeGrantAssertions();

    const principal = await verifyQuickloginBearer(offline.request(), env);

    expect(assertGrant).toHaveBeenCalledTimes(1);
    expect(principal).toMatchObject({
      userId: fixture.websiteSession.userId,
      clientId: OFFICIAL_CLIENT_ID,
      deviceId: null,
    });
  });

  it("reads the registered deviceId from the same authority result", async () => {
    const fixture = await createOAuthFixture(env);
    const userId = fixture.websiteSession.userId;
    const install = await authorizeOfficialInstall(fixture, { websiteSession: fixture.websiteSession });
    const grantId = accessTokenPayload(install).ql_grant as string;
    const device = await new QuickloginAccountClient(env).registerDevice(userId, grantId, {
      deviceName: "Authority Result Chrome", browserFamily: "chrome", browserVersion: "140",
    });
    const assertGrant = observeGrantAssertions();

    const principal = await verifyQuickloginBearer(install.request(), env);

    expect(assertGrant).toHaveBeenCalledTimes(1);
    expect(principal).toEqual({
      userId, clientId: OFFICIAL_CLIENT_ID, grantId, deviceId: device.deviceId,
    });
  });

  it("rejects an ordinary client bearer as FORBIDDEN without any grant assertion", async () => {
    const fixture = await createOAuthFixture(env);
    const ordinary = await authorizeWithOverrides(fixture, {
      websiteSession: fixture.websiteSession,
      clientId: OTHER_CLIENT_ID,
      redirectUri: OTHER_REDIRECT_URI,
      scopes: ["openid", "offline_access"],
    });
    const assertGrant = observeGrantAssertions();

    await expect(verifyQuickloginBearer(ordinary.request(), env))
      .rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(assertGrant).not.toHaveBeenCalled();
  });

  it("keeps DEVICE_REVOKED after device revocation with exactly one grant assertion", async () => {
    const fixture = await createOAuthFixture(env);
    const userId = fixture.websiteSession.userId;
    const install = await authorizeOfficialInstall(fixture, { websiteSession: fixture.websiteSession });
    const grantId = accessTokenPayload(install).ql_grant as string;
    const accounts = new QuickloginAccountClient(env);
    const device = await accounts.registerDevice(userId, grantId, {
      deviceName: "Revoked Authority Chrome", browserFamily: "chrome", browserVersion: "140",
    });
    await accounts.revokeDevice(userId, device.deviceId, Date.now());
    const assertGrant = observeGrantAssertions();

    await expect(verifyQuickloginBearer(install.request(), env))
      .rejects.toMatchObject({ code: "DEVICE_REVOKED" });
    expect(assertGrant).toHaveBeenCalledTimes(1);
  });

  it("keeps DPoP binding and replay protection on the single-assertion path", async () => {
    const fixture = await createOAuthFixture(env);
    const handler = fixture.authHandler;
    fixture.authHandler = async request => {
      if (request.url.endsWith("/token")) request.headers.set("DPoP", await dpopProof(request));
      return handler(request);
    };
    const install = await authorizeOfficialInstall(fixture, { websiteSession: fixture.websiteSession });
    const base = install.request();
    const token = base.headers.get("authorization")!.slice("Bearer ".length);
    base.headers.set("authorization", `DPoP ${token}`);
    base.headers.set("dpop", await dpopProof(base, token));
    const assertGrant = observeGrantAssertions();

    await expect(verifyQuickloginBearer(base.clone(), env)).resolves
      .toMatchObject({ userId: fixture.websiteSession.userId });
    expect(assertGrant).toHaveBeenCalledTimes(1);

    await expect(verifyQuickloginBearer(base.clone(), env))
      .rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(assertGrant).toHaveBeenCalledTimes(2);
  });

  it("still returns the raw payload for ordinary request verification callers", async () => {
    const fixture = await createOAuthFixture(env);
    const install = await authorizeOfficialInstall(fixture, { websiteSession: fixture.websiteSession });
    const assertGrant = observeGrantAssertions();

    const { payload, authority } = await verifyAuthAccessTokenRequest(install.request(), env);
    expect(payload).toMatchObject({ sub: fixture.websiteSession.userId, ql_grant: expect.any(String) });
    expect(authority).toMatchObject({
      kind: "quicklogin",
      user: { id: fixture.websiteSession.userId },
      client: { clientId: OFFICIAL_CLIENT_ID },
      grant: { grantId: payload.ql_grant, deviceId: null },
    });
    expect(assertGrant).toHaveBeenCalledTimes(1);
  });
});
