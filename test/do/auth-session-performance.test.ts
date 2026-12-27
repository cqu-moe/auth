import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from "jose";
import { expect, it, vi } from "vitest";
import { createApp } from "../../src/app";
import { createApiFixture } from "./api-fixture";
import { measuredDatabase } from "./measured-database";
import { pauseBatch } from "./pause-batch";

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

it("completes a warm session in six D1 calls with three independent reads in parallel", async () => {
  const fixture = await createApiFixture();
  const headers = await fixture.signIn("user");
  const app = createApp();
  const release = Promise.withResolvers<void>();
  const started: string[] = [];
  let hold = false;
  const { database, count } = measuredDatabase(env.DATABASE, sql => {
    const table = sql.match(/from "?(user_entitlement|browser_notice_marker|jwks)\b/i)?.[1];
    if (table) started.push(table);
    if (table === "user_entitlement" && hold) return release.promise;
  });
  const read = () => app.request(`${env.BETTER_AUTH_URL}/api/v1/auth/get-session`, { headers }, { ...env, DATABASE: database });
  expect((await read()).status).toBe(200); // Complete schema validation and initial key creation.
  const initial = count();
  started.length = 0;
  hold = true;
  const response = read();
  const tables = ["browser_notice_marker", "jwks", "user_entitlement"];
  try {
    await vi.waitFor(() => expect([...started].sort()).toEqual(tables), { timeout: 3000 });
  } finally {
    release.resolve();
  }
  expect((await response).headers.has("set-auth-jwt")).toBe(true);
  expect(started.sort()).toEqual(tables);
  // Revision, guarded rate limit, session + user, then the three reads above.
  expect(count() - initial).toBe(6);
});

it("rolls back the session quota when the authentication revision changes", async () => {
  const fixture = await createApiFixture();
  const headers = await fixture.signIn("user");
  const barrier = pauseBatch(/insert into "?rateLimit\b/i);
  const pending = createApp().request(`${env.BETTER_AUTH_URL}/api/v1/auth/get-session`, { headers },
    { ...env, DATABASE: barrier.database });
  try {
    await Promise.race([barrier.arrived, Promise.resolve(pending).then(() => {
      throw new Error("Request completed before charging the quota");
    })]);
    await env.DATABASE.prepare("UPDATE auth_model_revision SET revision=revision+1 WHERE id=1").run();
  } finally {
    barrier.resume();
  }
  const rejected = await pending;
  expect(rejected.status).toBe(500);
  expect(rejected.headers.has("set-auth-jwt")).toBe(false);
  expect(await env.DATABASE.prepare("SELECT count FROM rateLimit WHERE key=?")
    .bind(`${headers.get("cf-connecting-ip")}|/get-session`).first()).toBeNull();
});

it("serializes competing requests for the final slot and resets the expired window", async () => {
  const fixture = await createApiFixture();
  const headers = await fixture.signIn("user");
  const read = () => fixture.request("/api/v1/auth/get-session", { headers });
  expect((await read()).status).toBe(200);
  const key = `${headers.get("cf-connecting-ip")}|/get-session`;
  const quota = () => fixture.database.prepare('SELECT count, lastRequest FROM rateLimit WHERE key=?')
    .bind(key).first<{ count: number; lastRequest: number }>();
  expect(await quota()).toMatchObject({ count: 1 });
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

it("resets the quota before responding without waiting for stale session buckets to be pruned", async () => {
  const fixture = await createApiFixture();
  const headers = await fixture.signIn("user");
  const key = `${headers.get("cf-connecting-ip")}|/get-session`;
  const expired = Date.now() - 120_000;
  const seed = fixture.database.prepare("INSERT INTO rateLimit(id, key, count, lastRequest) VALUES (?, ?, 30, ?)");
  await fixture.database.batch([
    seed.bind("current", key, expired),
    seed.bind("stale", "old|/get-session", expired),
    seed.bind("live", "active|/get-session", Date.now()),
    seed.bind("other", "old|/sign-in/email", expired),
  ]);
  const rows = () => fixture.database.prepare(
    "SELECT id, count FROM rateLimit WHERE id IN ('current', 'stale', 'live', 'other') ORDER BY id",
  ).raw();
  const barrier = pauseBatch(/delete from rateLimit/i);
  const ctx = createExecutionContext();
  let response: Response | undefined;
  const pending = Promise.resolve(createApp().request(`${env.BETTER_AUTH_URL}/api/v1/auth/get-session`, { headers },
    { ...env, DATABASE: barrier.database }, ctx)).then(r => { response = r; });
  try {
    await barrier.arrived;
    await vi.waitFor(() => expect(response?.status).toBe(200), { timeout: 3000 });
    expect(await rows()).toEqual([["current", 1], ["live", 30], ["other", 30], ["stale", 30]]);
  } finally {
    barrier.resume();
    await pending;
    await waitOnExecutionContext(ctx);
  }
  expect(await rows()).toEqual([["current", 1], ["live", 30], ["other", 30]]);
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
