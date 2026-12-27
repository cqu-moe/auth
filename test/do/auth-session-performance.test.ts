import { env } from "cloudflare:test";
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from "jose";
import { expect, it, vi } from "vitest";
import { createApp } from "../../src/app";
import { createApiFixture } from "./api-fixture";

async function queriesDuring(run: () => Promise<void>) {
  const prepare = vi.spyOn(env.DATABASE, "prepare");
  try {
    await run();
    return prepare.mock.calls.map(([query]) => query);
  } finally {
    prepare.mockRestore();
  }
}

type SessionBody = {
  user: { id: string; role?: string | null };
  session: { id: string; expiresAt: string };
  caps: {
    calendar: { sync: boolean };
    feed: { access: boolean; admin: boolean };
    cqu?: unknown;
  };
};

it("does not initialize OAuth resources or read account data for a guest session", async () => {
  const fixture = await createApiFixture();
  const queries = await queriesDuring(async () => {
    const response = await fixture.request("/api/v1/auth/get-session");
    expect(response.status).toBe(200);
    expect(await response.json()).toBeNull();
    expect(response.headers.has("set-auth-jwt")).toBe(false);
  });
  expect(queries.filter(sql => /from ["`]?(oauthResource|user_entitlement|browser_notice_marker|jwks)\b/i.test(sql))).toEqual([]);
});

it("checks the schema once, then joins the current user without repeating the role query", async () => {
  const fixture = await createApiFixture();
  const headers = await fixture.signIn("user");
  // Give this test a fresh binding identity even if other tests read a session first.
  const database = new Proxy(env.DATABASE, {
    get(db, key) {
      const value = Reflect.get(db, key);
      return typeof value === "function" ? value.bind(db) : value;
    },
  });
  const app = createApp();
  const request = () => app.request(`${env.BETTER_AUTH_URL}/api/v1/auth/get-session`, { headers }, { ...env, DATABASE: database });
  const read = async () => {
    const response = await request();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ user: { id: expect.any(String) }, caps: expect.any(Object) });
  };

  // A failed schema lookup must never mark the binding as validated.
  const prepare = env.DATABASE.prepare.bind(env.DATABASE);
  const failure = vi.spyOn(env.DATABASE, "prepare").mockImplementation(sql => {
    // Kysely falls back to per-table PRAGMA reads if enumeration fails.
    if (/sqlite_master|pragma table_info/i.test(sql)) throw new Error("schema lookup failed");
    return prepare(sql);
  });
  try {
    const failed = await request();
    expect(failed.status).toBe(500);
    expect(failed.headers.has("set-auth-jwt")).toBe(false);
  } finally {
    failure.mockRestore();
  }

  const first = await queriesDuring(read);
  expect(first.some(query => query.includes("sqlite_master"))).toBe(true);
  const queries = await queriesDuring(read);
  expect(queries.filter(query => /sqlite_master|pragma_table_info|PRAGMA index_list/i.test(query))).toEqual([]);
  expect(queries.some(query => /from "session".*join "user"/i.test(query))).toBe(true);
  expect(queries.filter(query => /from "user"|from \(select \* from "user"/i.test(query))).toEqual([]);
  expect(queries.filter(query => query.includes("user_entitlement"))).toHaveLength(1);
});

it("starts the marker and JWT key reads without waiting for entitlements", async () => {
  const fixture = await createApiFixture();
  const headers = await fixture.signIn("user");
  const request = () => fixture.request("/api/v1/auth/get-session", { headers });
  await request(); // Complete schema validation and initial key creation.
  const release = Promise.withResolvers<void>();
  const prepare = env.DATABASE.prepare.bind(env.DATABASE);
  const started: string[] = [];
  const spy = vi.spyOn(env.DATABASE, "prepare").mockImplementation(sql => {
    const statement = prepare(sql);
    const table = sql.match(/from "?(user_entitlement|browser_notice_marker|jwks)\b/i)?.[1];
    if (!table) return statement;
    // The auth adapter can prepare both bound and unbound statements. Count executions only.
    const bind = statement.bind.bind(statement);
    vi.spyOn(statement, "bind").mockImplementation((...args) => {
      const bound = bind(...args);
      if (table === "user_entitlement") {
        const raw = bound.raw.bind(bound);
        vi.spyOn(bound, "raw").mockImplementation(async () => {
          started.push(table);
          await release.promise;
          return raw();
        });
      } else {
        const all = bound.all.bind(bound);
        vi.spyOn(bound, "all").mockImplementation(async () => {
          started.push(table);
          return all();
        });
      }
      return bound;
    });
    return statement;
  });
  const response = request();
  const tables = ["browser_notice_marker", "jwks", "user_entitlement"];
  try {
    await vi.waitFor(() => expect([...started].sort()).toEqual(tables));
    release.resolve();
    expect((await response).headers.has("set-auth-jwt")).toBe(true);
    expect(started.sort()).toEqual(tables);
  } finally {
    release.resolve();
    spy.mockRestore();
    await response;
  }
});

it("charges the shared session quota in a single guarded D1 batch", async () => {
  const fixture = await createApiFixture();
  const headers = await fixture.signIn("user");
  const read = () => fixture.request("/api/v1/auth/get-session", { headers });
  expect((await read()).status).toBe(200);
  const batch = vi.spyOn(env.DATABASE, "batch");
  try {
    expect((await read()).status).toBe(200);
    // Revision check, quota snapshot and conditional increment share one transaction.
    expect(batch.mock.calls.map(([statements]) => statements.length)).toEqual([3]);
  } finally {
    batch.mockRestore();
  }
  const key = `${headers.get("cf-connecting-ip")}|/get-session`;
  const quota = () => fixture.database.prepare('SELECT count, lastRequest FROM rateLimit WHERE key=?')
    .bind(key).first<{ count: number; lastRequest: number }>();
  expect(await quota()).toMatchObject({ count: 2 });
  await fixture.database.prepare('UPDATE rateLimit SET count=29 WHERE key=?').bind(key).run();
  const app = createApp();
  const parallel = () => app.request(`${env.BETTER_AUTH_URL}/api/v1/auth/get-session`, { headers }, env);
  const results = await Promise.all([parallel(), parallel(), parallel()]);
  expect(results.map(r => r.status).sort()).toEqual([200, 429, 429]);
  const full = await quota();
  expect(full?.count).toBe(30);
  expect((await read()).status).toBe(429);
  expect(await quota()).toEqual(full);
  await fixture.database.prepare('UPDATE rateLimit SET lastRequest=? WHERE key=?')
    .bind(Date.now() - 60_001, key).run();
  expect((await read()).status).toBe(200);
  expect(await quota()).toMatchObject({ count: 1 });
});

it("refreshes an aging session and signs with a live key after key expiry", async () => {
  const fixture = await createApiFixture();
  const headers = await fixture.signIn("user");
  const read = () => fixture.request("/api/v1/auth/get-session", { headers });
  const verify = async (response: Response) => {
    const jwks = await fixture.request("/api/v1/auth/jwks").then(r => r.json<JSONWebKeySet>());
    const token = response.headers.get("set-auth-jwt");
    if (!token) throw new Error("Missing session JWT");
    return jwtVerify(token, createLocalJWKSet(jwks));
  };
  const first = await read();
  const { user, session } = await first.json<SessionBody>();
  const original = await verify(first);
  expect(original.payload.sub).toBe(user.id);
  await fixture.database.batch([
    fixture.database.prepare("UPDATE jwks SET expiresAt=?").bind(new Date(Date.now() - 60_000).toISOString()),
    fixture.database.prepare("UPDATE session SET expiresAt=? WHERE id=?")
      .bind(new Date(Date.now() + 86_400_000).toISOString(), session.id),
  ]);
  const refreshed = await read();
  const renewed = await refreshed.json<SessionBody>();
  expect(renewed.session.id).toBe(session.id);
  expect(Date.parse(renewed.session.expiresAt)).toBeGreaterThan(Date.now() + 6 * 86_400_000);
  expect(refreshed.headers.get("set-cookie")).toContain("session_token=");
  const current = await verify(refreshed);
  expect(current.payload.sub).toBe(user.id);
  expect(current.protectedHeader.kid).not.toBe(original.protectedHeader.kid);
});

it("keeps the session protocol and reads role and entitlement changes immediately", async () => {
  const fixture = await createApiFixture();
  const headers = await fixture.signIn("user");
  const firstResponse = await fixture.request("/api/v1/auth/get-session", { headers });
  expect(firstResponse.status).toBe(200);
  expect(firstResponse.headers.get("cache-control")).toBe("no-store");
  expect(firstResponse.headers.get("pragma")).toBe("no-cache");
  expect(firstResponse.headers.get("access-control-expose-headers")).toContain("set-auth-jwt");
  expect(firstResponse.headers.get("set-auth-jwt")).toMatch(/^[^.]+\.[^.]+\.[^.]+$/);
  expect((firstResponse.headers as Headers & { getSetCookie(): string[] }).getSetCookie()).toEqual([]);
  const first = await firstResponse.json() as SessionBody;
  expect(first).not.toHaveProperty("caps.cqu");
  expect(first.caps.calendar.sync).toBe(false);
  expect(first.caps.feed).toEqual({ access: false, admin: false });

  await fixture.database.batch([
    fixture.database.prepare("INSERT INTO user_entitlement(user_id,subsystem,capability,value) VALUES(?,'calendar','sync','1')")
      .bind(first.user.id),
    fixture.database.prepare("INSERT INTO user_entitlement(user_id,subsystem,capability,value) VALUES(?,'feed','access','1')")
      .bind(first.user.id),
  ]);
  await fixture.database.prepare("UPDATE user SET role='superAdmin' WHERE id=?").bind(first.user.id).run();
  const changed = await fixture.request("/api/v1/auth/get-session", { headers }).then((response) => {
    expect(response.status).toBe(200);
    return response.json() as Promise<SessionBody>;
  });
  expect(changed.user.role).toBe("superAdmin");
  expect(changed.caps.calendar.sync).toBe(true);
  expect(changed.caps.feed).toEqual({ access: true, admin: true });

  await fixture.database.prepare("DELETE FROM user_entitlement WHERE user_id=?").bind(first.user.id).run();
  await fixture.database.prepare("UPDATE user SET role='user' WHERE id=?").bind(first.user.id).run();
  const removed = await fixture.request("/api/v1/auth/get-session", { headers }).then((response) => {
    expect(response.status).toBe(200);
    return response.json() as Promise<SessionBody>;
  });
  expect(removed.user.role).toBe("user");
  expect(removed.caps.calendar.sync).toBe(false);
  expect(removed.caps.feed).toEqual({ access: false, admin: false });

  const superAdmin = await fixture.signIn("superAdmin");
  superAdmin.set("content-type", "application/json");
  const banned = await fixture.request(`/api/v1/admin/users/${first.user.id}`, {
    method: "PATCH", headers: superAdmin, body: JSON.stringify({ banned: true }),
  });
  expect(banned.status).toBe(200);
  expect(await fixture.request("/api/v1/auth/get-session", { headers }).then((response) => response.json()))
    .toBeNull();
  const unbanned = await fixture.request(`/api/v1/admin/users/${first.user.id}`, {
    method: "PATCH", headers: superAdmin, body: JSON.stringify({ banned: false }),
  });
  expect(unbanned.status).toBe(200);
  expect(await fixture.request("/api/v1/auth/get-session", { headers }).then((response) => response.json()))
    .toBeNull();
});

it("rejects a revoked cookie without issuing another session JWT", async () => {
  const fixture = await createApiFixture();
  const headers = await fixture.signIn("user");
  expect((await fixture.request("/api/v1/auth/get-session", { headers })).status).toBe(200);
  headers.set("origin", env.BETTER_AUTH_URL);
  headers.set("content-type", "application/json");
  const signOut = await fixture.request("/api/v1/auth/sign-out", { method: "POST", headers, body: "{}" });
  expect(signOut.status).toBe(200);
  const revoked = await fixture.request("/api/v1/auth/get-session", { headers });
  expect(revoked.status).toBe(200);
  expect(await revoked.json()).toBeNull();
  expect(revoked.headers.get("set-auth-jwt")).toBeNull();
  expect(revoked.headers.get("cache-control")).toBe("no-store");
  expect(revoked.headers.get("pragma")).toBe("no-cache");
});

it("retains the per-IP get-session rate limit", async () => {
  const fixture = await createApiFixture();
  const headers = await fixture.signIn("user");
  for (let attempt = 0; attempt < 30; attempt += 1) {
    expect((await fixture.request("/api/v1/auth/get-session", { headers })).status).toBe(200);
  }
  const blocked = await fixture.request("/api/v1/auth/get-session", { headers });
  expect(blocked.status).toBe(429);
  expect(blocked.headers.get("x-retry-after")).toMatch(/^\d+$/);
  const row = await fixture.database.prepare("SELECT count FROM rateLimit WHERE key=?")
    .bind(`${headers.get("cf-connecting-ip")}|/get-session`).first<{ count: number }>();
  expect(row).toEqual({ count: 30 });
});

it("keeps runtime schema validation on other auth endpoints", async () => {
  const fixture = await createApiFixture();
  const queries = await queriesDuring(async () => {
    expect((await fixture.request("/api/v1/auth/ok")).status).toBe(200);
  });
  expect(queries.some(query => query.includes("sqlite_master"))).toBe(true);
});
