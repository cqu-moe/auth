import { betterAuth } from "better-auth";
import { jwt } from "better-auth/plugins/jwt";
import { oauthProvider } from "@better-auth/oauth-provider";
import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, expect, it } from "vitest";
import { createAuth } from "../../src/auth";
import {
  accessTokenPayload, authorizeWithOverrides, createOAuthFixture,
  OTHER_CLIENT_ID, OTHER_REDIRECT_URI,
} from "./quicklogin-oauth-fixture";

beforeAll(async () => applyD1Migrations(env.DATABASE, env.TEST_MIGRATIONS));
beforeEach(async () => {
  for (const table of ["oauthAccessToken", "oauthRefreshToken", "oauthConsent", "oauthClient", "session", "account", "user", "jwks"])
    await env.DATABASE.prepare(`DELETE FROM ${table}`).run();
});

it.each(["expired", "signed-out"])("native offline refresh survives a %s session without a stale sid", async change => {
  const fixture = await createOAuthFixture(env);
  const issuer = `${env.BETTER_AUTH_URL}/api/auth`;
  // Isolate the upstream contract; device-lifecycle separately tests Auth's stricter policy.
  fixture.authHandler = request => betterAuth({
    ...createAuth(env, request).options,
    hooks: undefined,
    databaseHooks: undefined,
    plugins: [
      jwt({ jwt: { issuer, audience: issuer } }),
      oauthProvider({ loginPage: "/login", consentPage: "/oauth/authorize", resources: [issuer], enforcePerClientResources: false }),
    ],
  }).handler(request);
  const install = await authorizeWithOverrides(fixture, {
    websiteSession: fixture.websiteSession, clientId: OTHER_CLIENT_ID,
    redirectUri: OTHER_REDIRECT_URI, scopes: ["openid", "offline_access"],
  });
  expect(accessTokenPayload(install).sid).toEqual(expect.any(String));
  if (change === "expired") {
    await env.DATABASE.prepare("UPDATE session SET expiresAt = ? WHERE userId = ?")
      .bind(Date.now() - 1_000, fixture.websiteSession.userId).run();
  } else {
    const headers = new Headers(fixture.websiteSession.headers);
    headers.set("origin", env.BETTER_AUTH_URL);
    expect((await fixture.authHandler(new Request(`${env.BETTER_AUTH_URL}/api/v1/auth/sign-out`, {
      method: "POST", headers,
    }))).status).toBe(200);
  }
  const refreshed = await install.refresh();
  expect(accessTokenPayload(refreshed)).not.toHaveProperty("sid");
  const userinfo = await fixture.authHandler(new Request(`${env.BETTER_AUTH_URL}/api/v1/auth/oauth2/userinfo`, {
    headers: refreshed.request().headers,
  }));
  expect(userinfo.status).toBe(200);
  expect(await userinfo.json()).toMatchObject({ sub: fixture.websiteSession.userId });
  await expect(refreshed.refresh()).resolves.toBeDefined();
});
