import { createExecutionContext, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { buildOpenApiDocument } from "../../src/api/openapi/document";
import { createApp } from "../../src/app";
import { hashOAuthClientSecret } from "../../src/utils/oauth-secret";
import { createApiFixture } from "./api-fixture";
import { pauseBatch } from "./pause-batch";

// Hold the stale write before its OAuth client UPDATE commits, run the
// competing request against the real database, then release the stale write.
async function overlapOAuthWrite(
  path: string,
  staleInit: RequestInit,
  concurrentRequest: () => Promise<Response>,
) {
  const barrier = pauseBatch(/update "oauthClient" set/i);
  const pending = Promise.resolve(createApp().request(
    new URL(path, env.BETTER_AUTH_URL), staleInit,
    { ...env, DATABASE: barrier.database }, createExecutionContext()
  ));
  let winner: Response;
  try {
    await Promise.race([barrier.arrived, pending.then(response => {
      throw new Error(`First request completed before the OAuth write: ${response.status}`);
    })]);
    winner = await concurrentRequest();
  } finally {
    barrier.resume();
  }
  return { stale: await pending, winner };
}

describe("admin OAuth API v1", () => {
  it("requires an administrator session to read client configuration and scopes", async () => {
    const fixture = await createApiFixture();
    try {
      for (const path of ["/api/v1/admin/oauth-clients", "/api/v1/admin/oauth-clients/local-client/scopes"]) {
        const response = await fixture.request(path);
        expect(response.status).toBe(401);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(await response.json()).toMatchObject({ code: "UNAUTHORIZED" });
      }
    } finally {
      await fixture.close();
    }
  });

  it("rejects non-JSON and unknown OAuth write fields without side effects", async () => {
    const fixture = await createApiFixture();
    try {
      const headers = await fixture.signIn("superAdmin");
      const before = await fixture.database.prepare("SELECT COUNT(*) AS count FROM oauthClient").first<{ count: number }>();
      for (const [contentType, body, status] of [
        ["text/plain", '{"redirect_uris":[]}', 415],
        ["application/json", '{"redirect_uris":[],"client_secret":"forbidden"}', 400],
        ["application/json", "null", 400],
      ] as const) {
        const requestHeaders = new Headers(headers);
        requestHeaders.set("content-type", contentType);
        const response = await fixture.request("/api/v1/admin/oauth-clients", {
          method: "POST", headers: requestHeaders, body,
        });
        expect(response.status, body).toBe(status);
        expect(response.headers.get("cache-control"), body).toBe("no-store");
      }
      const after = await fixture.database.prepare("SELECT COUNT(*) AS count FROM oauthClient").first<{ count: number }>();
      expect(after?.count).toBe(before?.count);
    } finally {
      await fixture.close();
    }
  });

  it("requires both CQU scope permissions canonically and retires legacy writes", async () => {
    const fixture = await createApiFixture();
    try {
      const headers = await fixture.signIn("admin");
      headers.set("content-type", "application/json");
      const canonical = await fixture.request(
        "/api/v1/admin/oauth-clients/local-client/scopes", {
          method: "PUT", headers, body: JSON.stringify({ scopes: ["cqu:ticket:jwxt"] }),
        });
      expect(canonical.status).toBe(403);
      const legacy = await fixture.request(
        "/api/admin/oauth-clients/local-client/scopes", {
          method: "PUT", headers, body: JSON.stringify({ scopes: ["cqu:ticket:jwxt"] }),
        });
      expect(legacy.status).toBe(404);
      const row = await fixture.database.prepare(
        "SELECT COUNT(*) AS count FROM oauth_client_cqu_scopes WHERE client_id = ?"
      ).bind("local-client").first<{ count: number }>();
      expect(row?.count).toBe(0);
    } finally {
      await fixture.close();
    }
  });

  it("rolls back the entire client deletion when the last cleanup fails, then permits retry", async () => {
    const fixture = await createApiFixture();
    const db = fixture.database;
    const clientId = "admin-delete-rollback";
    const clientPath = `/api/v1/admin/oauth-clients/${clientId}`;
    const records = () => db.prepare(`SELECT
      (SELECT count(*) FROM oauthClient WHERE clientId = ?1) AS client,
      (SELECT count(*) FROM oauthAccessToken WHERE clientId = ?1) AS access,
      (SELECT count(*) FROM oauthRefreshToken WHERE clientId = ?1) AS refresh,
      (SELECT count(*) FROM oauthConsent WHERE clientId = ?1) AS consent,
      (SELECT count(*) FROM oauth_client_cqu_scopes WHERE client_id = ?1) AS scopes`).bind(clientId).first();
    try {
      const headers = await fixture.signIn("superAdmin");
      const session = await fixture.request("/api/v1/auth/get-session", { headers });
      const { user } = await session.json<{ user: { id: string } }>();
      await db.batch([
        db.prepare("INSERT INTO oauthClient(id, clientId, redirectUris) VALUES (?1, ?1, '[]')").bind(clientId),
        db.prepare("INSERT INTO oauthRefreshToken(id, token, clientId, userId, scopes) VALUES (?1, ?1, ?1, ?2, '[]')").bind(clientId, user.id),
        db.prepare("INSERT INTO oauthAccessToken(id, token, clientId, refreshId, scopes) VALUES (?1, ?1, ?1, ?1, '[]')").bind(clientId),
        db.prepare("INSERT INTO oauthConsent(id, clientId, userId, scopes) VALUES (?1, ?1, ?2, '[]')").bind(clientId, user.id),
        db.prepare("INSERT INTO oauth_client_cqu_scopes(client_id, scope) VALUES (?, 'cqu:ticket:jwxt')").bind(clientId),
      ]);
      await db.prepare(`CREATE TRIGGER fail_test_client_scope_delete BEFORE DELETE ON oauth_client_cqu_scopes
        WHEN OLD.client_id = 'admin-delete-rollback' BEGIN SELECT RAISE(ABORT, 'test cleanup failure'); END`).run();
      const failed = await fixture.request(clientPath, { method: "DELETE", headers });
      expect(failed.status).toBe(500);
      expect(await records()).toEqual({ client: 1, access: 1, refresh: 1, consent: 1, scopes: 1 });

      await db.prepare("DROP TRIGGER fail_test_client_scope_delete").run();
      const retried = await fixture.request(clientPath, { method: "DELETE", headers });
      expect(retried.status).toBe(204);
      expect(await records()).toEqual({ client: 0, access: 0, refresh: 0, consent: 0, scopes: 0 });
    } finally {
      await db.prepare("DROP TRIGGER IF EXISTS fail_test_client_scope_delete").run();
      await fixture.close();
    }
  });

  it.each(["conversion", "rotation"] as const)("reveals one committed secret during overlapping %s requests", async operation => {
    const fixture = await createApiFixture();
    try {
      const headers = await fixture.signIn("superAdmin");
      headers.set("content-type", "application/json");
      const converting = operation === "conversion";
      const created = await fixture.request("/api/v1/admin/oauth-clients", {
        method: "POST", headers,
        body: JSON.stringify({
          client_name: "Initial name",
          type: converting ? "user-agent-based" : "web",
          token_endpoint_auth_method: converting ? "none" : "client_secret_basic",
          redirect_uris: ["https://client.example/callback"],
        }),
      });
      expect(created.status).toBe(201);
      const { data: { client_id } } = await created.json<{ data: { client_id: string } }>();
      const path = `/api/v1/admin/oauth-clients/${client_id}${converting ? "" : "/secrets"}`;
      const request = (name: string) => ({
        method: converting ? "PATCH" : "POST",
        headers,
        body: JSON.stringify(converting
          ? { token_endpoint_auth_method: "client_secret_basic", type: "web", client_name: name }
          : {}),
      });
      const { stale, winner } = await overlapOAuthWrite(
        path, request("Stale edit"), () => fixture.request(path, request("Committed edit")),
      );
      expect(winner.status).toBe(converting ? 200 : 201);
      expect(stale.status).toBe(409);
      expect(stale.headers.get("cache-control")).toBe("no-store");
      const conflict = await stale.json();
      expect(conflict).toMatchObject({ code: "OAUTH_CLIENT_CHANGED" });
      expect(conflict).not.toHaveProperty("data");
      const { data: { client_secret } } = await winner.json<{ data: { client_secret: string } }>();
      if (converting) {
        const retried = await fixture.request(path, request("Committed edit"));
        expect(retried.status).toBe(200);
        expect(await retried.json()).toEqual({ data: { client_id } });
      }
      const row = await fixture.database.prepare("SELECT name, clientSecret FROM oauthClient WHERE clientId = ?")
        .bind(client_id).first<{ name: string; clientSecret: string }>();
      expect(row?.name).toBe(converting ? "Committed edit" : "Initial name");
      expect(row?.clientSecret === await hashOAuthClientSecret(client_secret)).toBe(true);
    } finally {
      await fixture.close();
    }
  });

  it("reports a deleted client as 404 when a stale edit loses to deletion", async () => {
    const fixture = await createApiFixture();
    try {
      const headers = await fixture.signIn("superAdmin");
      headers.set("content-type", "application/json");
      const created = await fixture.request("/api/v1/admin/oauth-clients", {
        method: "POST", headers,
        body: JSON.stringify({
          client_name: "Initial name",
          type: "web",
          redirect_uris: ["https://client.example/callback"],
        }),
      });
      expect(created.status).toBe(201);
      const { data: { client_id } } = await created.json<{ data: { client_id: string } }>();
      const path = `/api/v1/admin/oauth-clients/${client_id}`;
      const { stale, winner } = await overlapOAuthWrite(
        path,
        { method: "PATCH", headers, body: JSON.stringify({ client_name: "Stale edit" }) },
        () => fixture.request(path, { method: "DELETE", headers }),
      );
      expect(winner.status).toBe(204);
      expect(stale.status).toBe(404);
      expect(stale.headers.get("cache-control")).toBe("no-store");
      const missing = await stale.json();
      expect(missing).toMatchObject({ code: "NOT_FOUND" });
      expect(missing).not.toHaveProperty("data");
      const row = await fixture.database.prepare("SELECT COUNT(*) AS count FROM oauthClient WHERE clientId = ?")
        .bind(client_id).first<{ count: number }>();
      expect(row?.count).toBe(0);
    } finally {
      await fixture.close();
    }
  });

  it("validates a partial grant edit against the metadata that actually commits", async () => {
    const fixture = await createApiFixture();
    try {
      const headers = await fixture.signIn("superAdmin");
      headers.set("content-type", "application/json");
      const created = await fixture.request("/api/v1/admin/oauth-clients", {
        method: "POST", headers,
        body: JSON.stringify({ redirect_uris: ["https://client.example/callback"] }),
      });
      expect(created.status).toBe(201);
      const { data: { client_id } } = await created.json<{ data: { client_id: string } }>();
      const path = `/api/v1/admin/oauth-clients/${client_id}`;
      const patch = (fields: Record<string, unknown>) => ({ method: "PATCH", headers, body: JSON.stringify(fields) });
      const { stale, winner } = await overlapOAuthWrite(
        path, patch({ grant_types: ["authorization_code", "refresh_token"] }),
        () => fixture.request(path, patch({ grant_types: ["client_credentials"], response_types: [] }))
      );
      expect(winner.status).toBe(200);
      expect(stale.status).toBe(409);
      expect(await stale.json()).toMatchObject({ code: "OAUTH_CLIENT_CHANGED" });
      const stored = await fixture.database.prepare("SELECT grantTypes, responseTypes FROM oauthClient WHERE clientId = ?")
        .bind(client_id).first();
      expect(stored).toEqual({ grantTypes: '["client_credentials"]', responseTypes: "[]" });
    } finally {
      await fixture.close();
    }
  });

  it("returns canonical client fields and atomically replaces scopes", async () => {
    const fixture = await createApiFixture();
    try {
      const headers = await fixture.signIn("superAdmin");
      headers.set("content-type", "application/json");
      const created = await fixture.request("/api/v1/admin/oauth-clients", {
        method: "POST",
        headers,
        body: JSON.stringify({
          client_name: "Local client",
          tos_uri: "https://client.example/terms",
          policy_uri: "https://client.example/privacy",
          contacts: ["admin@client.example"],
          metadata: { team: "example" },
          redirect_uris: ["https://client.example/callback"],
          token_endpoint_auth_method: "client_secret_basic",
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          scope: "openid profile cqu:ticket:friends",
          type: "web",
        }),
      });
      expect(created.status).toBe(201);
      expect(created.headers.get("cache-control")).toBe("no-store");
      const client = await created.json() as { data: { client_id: string; client_secret: string } };
      expect(client.data.client_secret).toBeTruthy();
      const disablePkce = await fixture.request(`/api/v1/admin/oauth-clients/${client.data.client_id}`, {
        method: "PATCH", headers, body: JSON.stringify({ require_pkce: false }),
      });
      expect(disablePkce.status).toBe(400);
      const updated = await fixture.request(`/api/v1/admin/oauth-clients/${client.data.client_id}`, {
        method: "PATCH", headers, body: JSON.stringify({ scope: "openid cqu:ticket:friends" }),
      });
      expect(updated.status).toBe(200);

      const list = await fixture.request("/api/v1/admin/oauth-clients", { headers });
      const item = (await list.json() as { data: Array<Record<string, unknown>> }).data
        .find((entry) => entry.client_id === client.data.client_id)!;
      expect(item).not.toHaveProperty("id");
      expect(item).not.toHaveProperty("clientId");
      expect(item).not.toHaveProperty("name");
      expect(item).not.toHaveProperty("client_secret");
      expect(item).not.toHaveProperty("clientSecret");
      expect(item).toMatchObject({
        scope: "openid cqu:ticket:friends", tos_uri: "https://client.example/terms",
        policy_uri: "https://client.example/privacy", contacts: ["admin@client.example"],
        type: "web", dpop_bound_access_tokens: false, metadata: { team: "example" },
      });
      const view = buildOpenApiDocument([]).components.schemas.OAuthClientView;
      expect(Object.keys(item).sort()).toEqual(Object.keys(view.properties).sort());

      const scopePath = `/api/v1/admin/oauth-clients/${client.data.client_id}/scopes`;
      for (const scopes of [["cqu:ticket:friends"], [], ["cqu:ticket:jwxt", "cqu:ticket:any"]]) {
        const replaced = await fixture.request(scopePath, {
          method: "PUT", headers, body: JSON.stringify({ scopes }),
        });
        expect(replaced.status).toBe(200);
        expect(await replaced.json()).toEqual({ data: { client_id: client.data.client_id, scopes } });
        const readback = await fixture.request(scopePath, { headers });
        expect(readback.status).toBe(200);
        const body = await readback.json() as { data: { client_id: string; scopes: string[] } };
        expect(body.data.client_id).toBe(client.data.client_id);
        expect(body.data.scopes.sort()).toEqual([...scopes].sort());
      }
      const duplicate = await fixture.request(scopePath, {
        method: "PUT", headers,
        body: JSON.stringify({ scopes: ["cqu:ticket:jwxt", "cqu:ticket:jwxt"] }),
      });
      expect(duplicate.status).toBe(400);
      const deviceScope = await fixture.request(scopePath, {
        method: "PUT", headers,
        body: JSON.stringify({ scopes: ["cqu:quicklogin:device"] }),
      });
      expect(deviceScope.status).toBe(400);
      const rows = await fixture.database.prepare(
        "SELECT scope FROM oauth_client_cqu_scopes WHERE client_id = ? ORDER BY scope"
      ).bind(client.data.client_id).all<{ scope: string }>();
      expect(rows.results.map((row) => row.scope)).toEqual(["cqu:ticket:any", "cqu:ticket:jwxt"]);

      const rotated = await fixture.request(
        `/api/v1/admin/oauth-clients/${client.data.client_id}/secrets`,
        { method: "POST", headers, body: "{}" }
      );
      expect(rotated.status).toBe(201);
      expect(rotated.headers.get("cache-control")).toBe("no-store");
      const nextSecret = (await rotated.json() as { data: { client_secret: string } }).data.client_secret;
      expect(nextSecret).toBeTruthy();
      expect(nextSecret).not.toBe(client.data.client_secret);

      const deleted = await fixture.request(
        `/api/v1/admin/oauth-clients/${client.data.client_id}`,
        { method: "DELETE", headers }
      );
      expect(deleted.status).toBe(204);
      const remaining = await fixture.database.prepare(
        "SELECT COUNT(*) AS count FROM oauth_client_cqu_scopes WHERE client_id = ?"
      ).bind(client.data.client_id).first<{ count: number }>();
      expect(remaining?.count).toBe(0);
    } finally {
      await fixture.close();
    }
  });
});
