import { describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { createAuth } from "../../src/auth";

function mergeSetCookies(headers: Headers, response: Response) {
  const current = new Map((headers.get("cookie") ?? "").split("; ").filter(Boolean).map((cookie) => {
    const index = cookie.indexOf("=");
    return [cookie.slice(0, index), cookie] as const;
  }));
  const setCookies = (response.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie?.() ??
    (response.headers.get("set-cookie")?.split(/,(?=[^;]+?=)/) ?? []);
  for (const setCookie of setCookies) {
    const value = setCookie.split(";", 1)[0];
    current.set(value.slice(0, value.indexOf("=")), value);
  }
  headers.set("cookie", [...current.values()].join("; "));
}
import { createApiFixture } from "./api-fixture";

describe("Better Auth v1 migration", () => {
  it("validates client metadata enums and grant/response combinations on both create and edit", async () => {
    const fixture = await createApiFixture();
    try {
      const headers = await fixture.signIn("superAdmin");
      headers.set("content-type", "application/json");
      const collection = "/api/v1/admin/oauth-clients";
      const initial = {
        redirect_uris: ["https://client.example/callback"],
        grant_types: ["authorization_code"],
        response_types: ["code"],
      };
      const create = (fields: Record<string, unknown>) => fixture.request(collection, {
        method: "POST", headers, body: JSON.stringify({ ...initial, ...fields }),
      });
      const created = await create({});
      expect(created.status).toBe(201);
      const { data: { client_id } } = await created.json<{ data: { client_id: string } }>();
      const edit = (fields: Record<string, unknown>) => fixture.request(`${collection}/${client_id}`, {
        method: "PATCH", headers, body: JSON.stringify(fields),
      });
      const readClient = () => fixture.database.prepare("SELECT * FROM oauthClient WHERE clientId = ?")
        .bind(client_id).first();
      const before = await readClient();
      const countClients = () => fixture.database.prepare("SELECT count(*) FROM oauthClient").first<number>("count(*)");
      const countBefore = await countClients();

      // Each PATCH omits the other fields. On create those fields have the
      // same values as the stored client, so both paths validate the same pair.
      for (const [fields, patchCode] of [
        [{ token_endpoint_auth_method: "client_secret_typo" }, "INVALID_BODY"],
        [{ grant_types: ["authorization-code"] }, "INVALID_BODY"],
        [{ response_types: ["token"] }, "INVALID_BODY"],
        [{ type: "desktop" }, "INVALID_BODY"],
        [{ subject_type: "pairwize" }, "INVALID_BODY"],
        [{ grant_types: ["client_credentials"] }, "INVALID_CLIENT_METADATA"],
        [{ response_types: [] }, "INVALID_CLIENT_METADATA"],
        [{ grant_types: [] }, "INVALID_BODY"],
      ] as const) {
        expect((await create(fields)).status, JSON.stringify(fields)).toBe(400);
        const rejected = await edit(fields);
        expect(rejected.status, JSON.stringify(fields)).toBe(400);
        expect(await rejected.json()).toMatchObject({ code: patchCode });
      }
      expect(await countClients()).toBe(countBefore);
      expect(await readClient()).toEqual(before);

      const machine = { grant_types: ["client_credentials"], response_types: [] };
      expect((await create(machine)).status).toBe(201);
      expect((await edit(machine)).status).toBe(200);
      expect((await edit({ response_types: ["code"] })).status).toBe(400);
      expect((await edit({ client_name: "Machine client" })).status).toBe(200);
      expect(await readClient()).toMatchObject({
        name: "Machine client", grantTypes: '["client_credentials"]', responseTypes: "[]",
      });
    } finally {
      await fixture.close();
    }
  });

  it.each([
    { label: "null", grantTypes: null, responseTypes: null },
    { label: "empty-grants", grantTypes: "[]", responseTypes: null },
    { label: "formatted-json", grantTypes: '[ "authorization_code" ]', responseTypes: '[ "code" ]' },
  ])("renames a legacy client without rewriting its stored OAuth metadata ($label)", async ({ label, grantTypes, responseTypes }) => {
    const fixture = await createApiFixture();
    try {
      const headers = await fixture.signIn("superAdmin");
      headers.set("content-type", "application/json");
      const id = `legacy-metadata-${label}`;
      const redirectUris = '[ "https://legacy.example/callback" ]';
      await fixture.database.prepare(`INSERT INTO oauthClient
        (id, clientId, redirectUris, grantTypes, responseTypes, tokenEndpointAuthMethod, applicationType, requirePKCE)
        VALUES (?1, ?1, ?2, ?3, ?4, 'none', 'web', 1)`)
        .bind(id, redirectUris, grantTypes, responseTypes).run();
      const renamed = await fixture.request(`/api/v1/admin/oauth-clients/${id}`, {
        method: "PATCH", headers, body: JSON.stringify({ client_name: "Renamed legacy" }),
      });
      expect(renamed.status).toBe(200);
      expect(await fixture.database.prepare("SELECT name, grantTypes, responseTypes, redirectUris FROM oauthClient WHERE clientId = ?")
        .bind(id).first()).toEqual({ name: "Renamed legacy", grantTypes, responseTypes, redirectUris });
    } finally {
      await fixture.close();
    }
  });

  it("keeps the canonical session endpoint and retires legacy get-session", async () => {
    const fixture = await createApiFixture();
    try {
      const headers = await fixture.signIn("user");
      const canonical = await fixture.request("/api/v1/auth/get-session", { headers });
      const legacy = await fixture.request("/api/auth/get-session", { headers });
      expect(canonical.status).toBe(200);
      expect(legacy.status).toBe(404);
      const canonicalBody = await canonical.json() as { user: { id: string }; caps: unknown };
      expect(canonicalBody.user.id).toBeTruthy();
      expect(canonicalBody).toHaveProperty("caps");
      expect(canonicalBody).not.toHaveProperty("caps.cqu");
    } finally {
      await fixture.close();
    }
  });

  it("keeps stable issuer discovery while advertising canonical endpoints", async () => {
    const fixture = await createApiFixture();
    try {
      for (const path of [
        "/.well-known/oauth-authorization-server",
        "/api/auth/.well-known/openid-configuration",
        "/.well-known/oauth-authorization-server/api/auth",
      ]) {
        const response = await fixture.request(path);
        expect(response.status, path).toBe(200);
        expect(await response.json(), path).toMatchObject({
          issuer: "http://localhost:8787/api/auth",
          authorization_endpoint: "http://localhost:8787/api/v1/auth/oauth2/authorize",
          token_endpoint: "http://localhost:8787/api/v1/auth/oauth2/token",
          jwks_uri: "http://localhost:8787/api/v1/auth/jwks",
          scopes_supported: expect.arrayContaining(["cqu:ticket:friends"]),
        });
      }
    } finally {
      await fixture.close();
    }
  });

  it("signs and verifies local bearer tokens against the stable identity", async () => {
    const fixture = await createApiFixture();
    try {
      const headers = await fixture.issueToken({
        scopes: ["cqu:ticket:jwxt"],
        clientId: "migration-client",
        userId: "migration-user",
      });
      const token = headers.get("authorization")!.slice("Bearer ".length);
      const auth = createAuth(env, new Request("http://localhost:8787/api/v1/auth/jwks"));
      const verified = await auth.api.verifyJWT({
        body: { token, issuer: "http://localhost:8787/api/auth" },
      });
      expect(verified.payload).toMatchObject({
        sub: "migration-user",
        aud: "http://localhost:8787/api/auth",
        iss: "http://localhost:8787/api/auth",
        azp: "migration-client",
        scope: "cqu:ticket:jwxt",
      });
      const rejected = await auth.api.verifyJWT({
        body: { token, issuer: "https://wrong.example/api/auth" },
      });
      expect(rejected.payload).toBeNull();

      const jwks = await fixture.request("/api/v1/auth/jwks");
      expect(jwks.status).toBe(200);
      expect(await jwks.json()).toMatchObject({
        keys: [expect.objectContaining({ kid: expect.any(String), alg: "EdDSA" })],
      });
      expect((await fixture.request("/api/auth/jwks")).status).toBe(404);
    } finally {
      await fixture.close();
    }
  });

  it("rate-limits retired email OTP requests and rejects the legacy API prefix", async () => {
    const fixture = await createApiFixture();
    try {
      const headers = await fixture.signIn("user");
      const session = await fixture.request("/api/v1/auth/get-session", { headers })
        .then((response) => response.json() as Promise<{ user: { email: string } }>);
      headers.set("content-type", "application/json");
      headers.set("origin", "http://localhost:8787");
      headers.set("cf-connecting-ip", "198.51.100.10");
      const body = JSON.stringify({
        email: session.user.email,
        type: "email-verification",
      });
      const paths = [
        "/api/v1/auth/email-otp/send-verification-otp",
        "/api/v1/auth/email-otp/send-verification-otp",
        "/api/v1/auth/email-otp/send-verification-otp",
        "/api/v1/auth/email-otp/send-verification-otp",
      ];
      const statuses = [];
      for (const path of paths) {
        statuses.push((await fixture.request(path, { method: "POST", headers, body })).status);
      }
      expect(statuses).toEqual([400, 400, 400, 429]);
      expect((await fixture.request("/api/auth/email-otp/send-verification-otp", {
        method: "POST", headers, body,
      })).status).toBe(404);
    } finally {
      await fixture.close();
    }
  });

  it("keeps a public client usable when an edit would require a client secret", async () => {
    const fixture = await createApiFixture();
    try {
      const admin = await fixture.signIn("superAdmin");
      admin.set("content-type", "application/json");
      const created = await fixture.request("/api/v1/admin/oauth-clients", {
        method: "POST", headers: admin,
        body: JSON.stringify({
          client_name: "PKCE fixture",
          redirect_uris: ["https://client.example/callback"],
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          scope: "openid profile offline_access",
          type: "native",
          require_pkce: true,
        }),
      });
      expect(created.status).toBe(201);
      const clientId = (await created.json() as { data: { client_id: string } }).data.client_id;
      const clientPath = `/api/v1/admin/oauth-clients/${clientId}`;
      const edited = await fixture.request(clientPath, {
        method: "PATCH", headers: admin, body: JSON.stringify({ client_name: "Renamed PKCE fixture" }),
      });
      expect(edited.status).toBe(200);
      const reset = await fixture.request(clientPath, {
        method: "PATCH", headers: admin, body: JSON.stringify({ token_endpoint_auth_method: null }),
      });
      expect(reset.status).toBe(400);
      expect(await reset.json()).toMatchObject({ code: "INVALID_CLIENT_METADATA" });

      const session = await fixture.signIn("user");
      const verifier = "local-pkce-verifier-0123456789-ABCDEFGHIJKLMNOPQRSTUVWXYZ";
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
      const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
        .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      const query = new URLSearchParams({
        client_id: clientId,
        redirect_uri: "https://client.example/callback",
        response_type: "code",
        scope: "openid profile offline_access",
        state: "local-state",
        code_challenge: challenge,
        code_challenge_method: "S256",
      });
      const authorize = await fixture.request(`/api/v1/auth/oauth2/authorize?${query}`, { headers: session });
      expect(authorize.status).toBe(302);
      mergeSetCookies(session, authorize);
      const consentLocation = new URL(authorize.headers.get("location")!, "http://localhost:8787");
      expect(consentLocation.pathname).toBe("/oauth/authorize");

      session.set("content-type", "application/json");
      session.set("origin", "http://localhost:8787");
      const consent = await fixture.request("/api/v1/auth/oauth2/consent", {
        method: "POST", headers: session,
        body: JSON.stringify({
          accept: true,
          scope: "openid profile offline_access",
          oauth_query: consentLocation.search.slice(1),
        }),
      });
      expect(consent.status, await consent.clone().text()).toBe(200);
      const redirect = (await consent.json() as { redirect: boolean; url: string }).url;
      const code = new URL(redirect).searchParams.get("code");
      expect(code).toBeTruthy();

      const token = await fixture.request("/api/v1/auth/oauth2/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: clientId,
          redirect_uri: "https://client.example/callback",
          code: code!,
          code_verifier: verifier,
        }).toString(),
      });
      expect(token.status).toBe(200);
      const tokenBody = await token.json() as { access_token: string; refresh_token: string; token_type: string };
      expect(tokenBody).toMatchObject({
        access_token: expect.any(String),
        refresh_token: expect.any(String),
        token_type: "Bearer",
      });
      const refreshed = await fixture.request("/api/v1/auth/oauth2/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          client_id: clientId,
          refresh_token: tokenBody.refresh_token,
        }).toString(),
      });
      expect(refreshed.status).toBe(200);
      const rotated = await refreshed.json<{ access_token: string; refresh_token: string }>();
      expect(rotated).toMatchObject({ access_token: expect.any(String), refresh_token: expect.any(String) });

      const converted = await fixture.request(clientPath, {
        method: "PATCH", headers: admin, body: JSON.stringify({ type: "web", token_endpoint_auth_method: null }),
      });
      expect(converted.status).toBe(200);
      const { data } = await converted.json<{ data: { client_id: string; client_secret: string } }>();
      expect(data).toMatchObject({ client_id: clientId, client_secret: expect.any(String) });
      const retry = await fixture.request(clientPath, {
        method: "PATCH", headers: admin, body: JSON.stringify({ client_name: "Retried edit", token_endpoint_auth_method: null }),
      });
      expect(retry.status).toBe(200);
      expect(await retry.json()).toEqual({ data: { client_id: clientId } });
      const confidential = await fixture.request("/api/v1/auth/oauth2/token", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          authorization: `Basic ${btoa(`${clientId}:${data.client_secret}`)}`,
        },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: rotated.refresh_token }).toString(),
      });
      expect(confidential.status).toBe(200);
      expect(await confidential.json()).toMatchObject({ access_token: expect.any(String) });
    } finally {
      await fixture.close();
    }
  });

  it("retires the legacy reset callback and completes the canonical flow", async () => {
    const fixture = await createApiFixture();
    try {
      const headers = await fixture.signIn("user");
      const session = await fixture.request("/api/v1/auth/get-session", { headers })
        .then((response) => response.json() as Promise<{ user: { email: string } }>);
      const storedUser = await fixture.database.prepare(
        "SELECT id, email FROM user WHERE email = ?"
      ).bind(session.user.email).first<{ id: string; email: string }>();
      expect(storedUser?.email).toBe(session.user.email);
      // Reset links are only issued for a currently verified mailbox.
      await fixture.database.prepare("UPDATE user SET emailVerified = 1 WHERE id = ?").bind(storedUser!.id).run();
      const requestHeaders = new Headers({
        "content-type": "application/json",
        origin: "http://localhost:8787",
      });
      const resetToken = "canonical-reset-token-local-only";
      const auth = createAuth(env, new Request("http://localhost:8787/api/v1/auth/request-password-reset"));
      const context = await auth.$context;
      await context.internalAdapter.createVerificationValue({
        identifier: `reset-password:${resetToken}`,
        value: storedUser!.id,
        expiresAt: new Date(Date.now() + 60_000),
      });
      const legacyCallback = `/api/auth/reset-password/${encodeURIComponent(resetToken)}?callbackURL=${encodeURIComponent("/reset-password/confirm")}`;
      const retired = await fixture.request(legacyCallback);
      expect(retired.status).toBe(404);
      await expect(retired.json()).resolves.toMatchObject({ status: 404, code: "NOT_FOUND" });

      const callback = `/api/v1/auth/reset-password/${encodeURIComponent(resetToken)}?callbackURL=${encodeURIComponent("/recover")}`;
      const opened = await fixture.request(callback);
      expect(opened.status).toBe(302);
      const destination = new URL(opened.headers.get("location")!, "http://localhost:8787");
      expect(destination.pathname).toBe("/recover");
      expect(destination.searchParams.has("token")).toBe(false);
      const token = new URLSearchParams(destination.hash.slice(1)).get("token");
      expect(token).toBeTruthy();

      // The opening browser must continue explicitly before it may write.
      const openerHeaders = new Headers(requestHeaders);
      const bound = await fixture.request("/api/v1/auth/password-reset/open", {
        method: "POST", headers: openerHeaders, body: JSON.stringify({ token }),
      });
      expect(bound.status).toBe(200);
      mergeSetCookies(openerHeaders, bound);
      const reset = await fixture.request("/api/v1/auth/reset-password", {
        method: "POST", headers: openerHeaders,
        body: JSON.stringify({ token, newPassword: "new-local-password" }),
      });
      expect(reset.status).toBe(200);
      const signedIn = await fixture.request("/api/v1/auth/sign-in/email", {
        method: "POST", headers: requestHeaders,
        body: JSON.stringify({ email: session.user.email, password: "new-local-password" }),
      });
      expect(signedIn.status).toBe(200);
    } finally {
      await fixture.close();
    }
  });
});
