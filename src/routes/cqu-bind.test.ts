import { afterEach, describe, expect, it, vi } from "vitest";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { Hono } from "hono";
import { cquBinding } from "./cqu-bind";
import type { Env, HonoEnv } from "../types";
import { createSqliteD1 } from "../test-utils/d1";

vi.mock("../auth", () => ({
  createAuth: () => ({
    // #21：带 Authorization 头的请求视为无 session cookie（浏览器不会在
    // SPA fetch 里混用两种凭据），用于回归 bearer-only 访问被拒。
    api: {
      getSession: async ({ headers }: { headers: Headers }) =>
        headers.get("Authorization") ? null : { user: { id: "current-user" } },
    },
  }),
}));

vi.mock("../services/auth-access-token", () => ({
  // #21：让「有效签名、任意 scope」的 token 在旧代码里能通过 bearer 分支，
  // 从而证明路由层不再依赖 bearer 鉴权。
  verifyAuthAccessTokenRequest: async () => ({
    sub: "current-user",
    azp: "evil-client",
    scope: "openid",
  }),
  verifyJwsAccessToken: async () => {
    throw new Error("unused in this suite");
  },
}));

const path = "/api/v1/cqu/binding";
const app = new Hono<HonoEnv>().route(path, cquBinding);

const databases: DatabaseSync[] = [];
afterEach(() => databases.splice(0).forEach((database) => database.close()));

describe("binding HTTP boundary", () => {
  it("rejects a query before starting a session or opening the event stream", async () => {
    const response = await app.request(`${path}/events?extra=1`, {}, {} as Env);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "INVALID_QUERY" });
  });

  it("maps a native DO failure during a WebSocket handshake to the public problem", async () => {
    const fetch = vi.fn(async (request: Request) => {
      expect(new URL(request.url).pathname).toBe("/events");
      expect(request.headers.get("upgrade")).toBe("websocket");
      return Response.json({ error: "fixture cleanup failure", code: "INTERNAL_ERROR" }, { status: 503 });
    });
    const response = await app.request(`${path}/events`, {
      headers: { upgrade: "websocket", origin: "https://auth.example.test" },
    }, {
      BETTER_AUTH_URL: "https://auth.example.test",
      CQU_SESSION: { idFromName: (id: string) => id, get: () => ({ fetch }) },
    } as unknown as Env);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: "INTERNAL_ERROR", detail: "服务器内部错误" });
  });
});

function bindingResponse(
  credentialsStatus: string | null,
  addressStatus: string | null,
  kind: "direct" | "forward" = "direct",
  senderWhitelist = '["sso@cqu.edu.cn"]',
) {
  const database = new DatabaseSync(":memory:");
  databases.push(database);
  database.exec(`
    CREATE TABLE cqu_credentials (user_id TEXT, status TEXT);
    CREATE TABLE cqu_bind_addresses (
      token TEXT, user_id TEXT, kind TEXT, sender_whitelist TEXT,
      status TEXT, bound_at TEXT, last_code_at TEXT
    );
    INSERT INTO cqu_credentials VALUES ('other-user', 'active');
    INSERT INTO cqu_bind_addresses
      (token, user_id, kind, sender_whitelist, status)
      VALUES ('other-address', 'other-user', 'forward', '["private@other.test"]', 'active');
  `);
  if (credentialsStatus) {
    database.prepare("INSERT INTO cqu_credentials VALUES (?, ?)")
      .run("current-user", credentialsStatus);
  }
  if (addressStatus) {
    database.prepare(
      "INSERT INTO cqu_bind_addresses (token, user_id, kind, sender_whitelist, status) VALUES (?, ?, ?, ?, ?)"
    ).run("test-address", "current-user", kind, senderWhitelist, addressStatus);
  }

  const env = {
    DATABASE: {
      prepare(sql: string) {
        return {
          bind(...params: SQLInputValue[]) {
            return {
              async raw() {
                const statement = database.prepare(sql);
                statement.setReturnArrays(true);
                return statement.all(...params);
              },
            };
          },
        };
      },
    },
    BIND_EMAIL_DOMAIN: "example.test",
    CQU_SESSION: {
      idFromName: (id: string) => id,
      get: () => ({ fetch: async () => Response.json({ status: "idle" }) }),
    },
    BETTER_AUTH_URL: "https://auth.example.test",
  } as unknown as Env;
  return app.request(path, {}, env);
}

describe("#21 bearer rejection", () => {
  it.each(["GET", "POST", "DELETE"])("rejects an any-scope bearer token on %s /", async (method) => {
    const response = await app.request(path, {
      method,
      headers: { Authorization: "Bearer forged-but-valid.openid.scope" },
    }, {
      BETTER_AUTH_URL: "https://auth.example.test",
    } as unknown as Env);
    expect(response.status).toBe(401);
  });

  it("rejects an any-scope bearer token on PUT /credentials", async () => {
    const response = await app.request(`${path}/credentials`, {
      method: "PUT",
      headers: {
        Authorization: "Bearer forged-but-valid.openid.scope",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ studentId: "2023123456", password: "attacker-password" }),
    }, {
      BETTER_AUTH_URL: "https://auth.example.test",
    } as unknown as Env);
    expect(response.status).toBe(401);
  });
});

describe("GET CQU binding status", () => {
  it.each([
    ["legacy active credentials without an address", "active", null, "active"],
    ["active credentials with an unfinished address", "active", "pending", "active"],
    ["revoked credentials with an old active address", "revoked", "active", "revoked"],
    ["pending credentials with an old active address", "pending", "active", "pending"],
    ["current active binding", "active", "active", "active"],
    ["address setup in progress", null, "pending", "pending"],
    ["revoked address", null, "revoked", "revoked"],
    ["no records for this user", null, null, "unbound"],
  ])("reports %s", async (_, credentials, address, expected) => {
    const response = await bindingResponse(credentials, address);
    expect(response.status).toBe(200);
    expect((await response.json<{ data: unknown }>()).data).toEqual({
      ...(address ? { address: "test-address@example.test" } : {}),
      ...(address ? { kind: "direct" } : {}),
      bindStatus: expected,
      sessionStatus: { status: "idle" },
    });
  });

  it("returns a validated forward recovery address without exposing another user", async () => {
    const response = await bindingResponse(
      null,
      "pending",
      "forward",
      '["owner@example.com","sso@cqu.edu.cn"]',
    );

    expect((await response.json<{ data: unknown }>()).data).toEqual({
      address: "test-address@example.test",
      bindStatus: "pending",
      kind: "forward",
      forwardAddress: "owner@example.com",
      sessionStatus: { status: "idle" },
    });
  });

  it.each([
    "not-json",
    '{}',
    '["owner@example.com",7]',
  ])("omits an invalid forward recovery whitelist: %s", async (senderWhitelist) => {
    const response = await bindingResponse(null, "pending", "forward", senderWhitelist);
    expect((await response.json<{ data: unknown }>()).data).toEqual({
      address: "test-address@example.test",
      bindStatus: "pending",
      kind: "forward",
      sessionStatus: { status: "idle" },
    });
  });
});

function createBindingFixture() {
  const database = new DatabaseSync(":memory:");
  databases.push(database);
  database.exec(`
    CREATE TABLE user (id TEXT PRIMARY KEY, banned INTEGER, banExpires TEXT);
    INSERT INTO user VALUES ('current-user', 0, NULL);
    CREATE TABLE cqu_credentials (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL UNIQUE,
      student_id TEXT NOT NULL,
      encrypted_password TEXT NOT NULL,
      iv TEXT NOT NULL,
      bound_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_login_at TEXT,
      status TEXT NOT NULL DEFAULT 'active'
    );
    CREATE TABLE cqu_bind_addresses (
      token TEXT PRIMARY KEY,
      user_id TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL DEFAULT 'direct',
      sender_whitelist TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      bound_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_code_at TEXT
    );
  `);

  let releaseInit: ((body: { success: boolean; error?: string; code?: string }) => void) | undefined;
  let startedResolve: (() => void) | undefined;
  let failNextBatch = false;
  const started = new Promise<void>((resolve) => { startedResolve = resolve; });
  const d1 = createSqliteD1(database);
  const env = {
    DATABASE: {
      ...d1,
      async batch(statements: D1PreparedStatement[]) {
        if (failNextBatch) {
          failNextBatch = false;
          throw new Error("forced activation batch failure");
        }
        return d1.batch(statements);
      },
    },
    BIND_EMAIL_DOMAIN: "example.test",
    ENCRYPTION_KEY: "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=",
    CQU_SESSION: {
      idFromName: (id: string) => id,
      get: () => ({
        fetch: async (request: Request) => {
          if (new URL(request.url).pathname === "/init") {
            startedResolve?.();
            return await new Promise<Response>((resolve) => {
              releaseInit = (body) => resolve(Response.json(body));
            });
          }
          return Response.json({ status: "idle" });
        },
      }),
    },
  } as unknown as Env;

  return {
    async insertAddress(userId: string, status: "pending" | "active" = "pending") {
      database.prepare(
        "INSERT INTO cqu_bind_addresses (token, user_id, sender_whitelist, status) VALUES (?, ?, ?, ?)"
      ).run("test-address", userId, '["sso@cqu.edu.cn"]', status);
    },
    async insertCredential(userId: string, status: "pending" | "active" | "revoked") {
      database.prepare(
        "INSERT INTO cqu_credentials (id, user_id, student_id, encrypted_password, iv, status) VALUES (?, ?, ?, ?, ?, ?)"
      ).run(`${userId}-credential`, userId, "20260000", "ciphertext", "iv", status);
    },
    deferInit() {
      return {
        started,
        resolve(body: { success: boolean; error?: string; code?: string }) {
          releaseInit?.(body);
        },
      };
    },
    putCredentials(body: { studentId: string; password: string }) {
      return app.request(`${path}/credentials`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }, env);
    },
    async getBinding() {
      const response = await app.request(path, {}, env);
      return (await response.json<{ data: { bindStatus: string } }>()).data;
    },
    credentialStatus(userId = "current-user") {
      return (database.prepare("SELECT status FROM cqu_credentials WHERE user_id = ?").get(userId) as {
        status: string;
      } | undefined)?.status;
    },
    credentialRecord(userId = "current-user") {
      return database.prepare(
        "SELECT student_id, encrypted_password, iv, status FROM cqu_credentials WHERE user_id = ?"
      ).get(userId) as {
        student_id: string;
        encrypted_password: string;
        iv: string;
        status: string;
      } | undefined;
    },
    failActivationBatch() {
      failNextBatch = true;
    },
    banOwner(expires: string | null) {
      database.prepare("UPDATE user SET banned=1, banExpires=? WHERE id='current-user'").run(expires);
    },
    close() {
      const index = databases.indexOf(database);
      if (index >= 0) databases.splice(index, 1);
      database.close();
    },
  };
}

describe("PUT CQU binding credentials", () => {
  // The real-container journey covers ban during browser I/O. These existing
  // SQLite/DO-response seams isolate the remaining D1 activation race window.
  it.each([null, "", "2099-01-01T00:00:00.000Z"])("does not activate an owner banned after login admission (expiry %s)", async (expires) => {
    const fixture = createBindingFixture();
    await fixture.insertAddress("current-user");
    const init = fixture.deferInit();
    const request = fixture.putCredentials({ studentId: "20260001", password: "test-only" });
    await init.started;
    fixture.banOwner(expires);
    init.resolve({ success: true });
    const response = await request;
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "BINDING_UNAVAILABLE" });
    expect(fixture.credentialStatus()).toBeUndefined();
    expect((await fixture.getBinding()).bindStatus).toBe("pending");
    fixture.close();
  });

  it("retains the existing expired-ban semantics at activation", async () => {
    const fixture = createBindingFixture();
    await fixture.insertAddress("current-user");
    const init = fixture.deferInit();
    const request = fixture.putCredentials({ studentId: "20260001", password: "test-only" });
    await init.started;
    fixture.banOwner("2000-01-01T00:00:00.000Z");
    init.resolve({ success: true });
    expect((await request).status).toBe(200);
    expect((await fixture.getBinding()).bindStatus).toBe("active");
    fixture.close();
  });

  it("does not persist a new credential before init succeeds", async () => {
    const fixture = createBindingFixture();
    await fixture.insertAddress("current-user", "pending");
    const init = fixture.deferInit();
    const request = fixture.putCredentials({ studentId: "20260001", password: "test-only" });
    await init.started;
    expect((await fixture.getBinding()).bindStatus).toBe("pending");
    init.resolve({ success: true });
    expect((await request).status).toBe(200);
    expect((await fixture.getBinding()).bindStatus).toBe("active");
    fixture.close();
  });

  it("does not insert a credential when init fails", async () => {
    const fixture = createBindingFixture();
    await fixture.insertAddress("current-user");
    await fixture.insertCredential("other-user", "active");
    const init = fixture.deferInit();
    const request = fixture.putCredentials({ studentId: "20260001", password: "test-only" });
    await init.started;
    init.resolve({ success: false, error: "invalid password" });

    expect((await request).status).toBe(400);
    expect(fixture.credentialStatus()).toBeUndefined();
    expect(fixture.credentialStatus("other-user")).toBe("active");
    fixture.close();
  });

  it("keeps an existing credential when its init retry fails", async () => {
    const fixture = createBindingFixture();
    await fixture.insertAddress("current-user");
    await fixture.insertCredential("current-user", "active");
    const init = fixture.deferInit();
    const request = fixture.putCredentials({ studentId: "20260001", password: "test-only" });
    await init.started;
    init.resolve({ success: false, error: "temporary failure" });

    expect((await request).status).toBe(400);
    expect(fixture.credentialRecord()).toEqual({
      student_id: "20260000",
      encrypted_password: "ciphertext",
      iv: "iv",
      status: "active",
    });
    fixture.close();
  });

  it("returns a distinct conflict when another CQU login is still in flight", async () => {
    const fixture = createBindingFixture();
    await fixture.insertAddress("current-user");
    await fixture.insertCredential("current-user", "active");
    const init = fixture.deferInit();
    const request = fixture.putCredentials({ studentId: "20260001", password: "test-only" });
    await init.started;
    init.resolve({
      success: false,
      code: "CQU_LOGIN_IN_FLIGHT",
      error: "CQU 登录正在进行中（请勿重复提交）",
    });

    const response = await request;
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: "CQU_LOGIN_IN_FLIGHT",
      detail: "CQU 登录正在进行中（请勿重复提交）",
    });
    expect(fixture.credentialStatus()).toBe("active");
    fixture.close();
  });

  it("returns BIND_ACTIVATE_FAILED when the activation batch cannot commit", async () => {
    const fixture = createBindingFixture();
    await fixture.insertAddress("current-user");
    const init = fixture.deferInit();
    const request = fixture.putCredentials({ studentId: "20260001", password: "test-only" });
    await init.started;
    fixture.failActivationBatch();
    init.resolve({ success: true });

    const response = await request;
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      code: "BIND_ACTIVATE_FAILED",
    });
    expect((await fixture.getBinding()).bindStatus).toBe("pending");
    fixture.close();
  });
});
