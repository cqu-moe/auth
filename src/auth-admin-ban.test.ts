import * as passwordReset from "./services/password-reset";
import { symmetricDecrypt } from "better-auth/crypto";
import { createOTP } from "@better-auth/utils/otp";
import { createHistoricalAccount, createTestAuth } from "./test-utils/auth";
import { enrollStrongSession } from "./test-utils/auth-strength";
import { describe, expect, it, vi } from "vitest";
import { getMigrations } from "better-auth/db/migration";
import { createAuth } from "./auth";

const sendEmail = vi.hoisted(() => vi.fn(async () => ({ data: { id: "mail-1" }, error: null })));

vi.mock("resend", () => ({
  Resend: class {
    emails = { send: sendEmail };
  },
}));

function authForTest() {
  vi.spyOn(passwordReset, "passwordIsCompromised").mockResolvedValue(false);
  return createTestAuth();
}

function cookieFromHeaders(headers: Headers): string {
  const setCookies = headers.getSetCookie?.() ?? [];
  return setCookies.map((c) => c.split(";", 1)[0]).filter((c) => !c.endsWith("=")).join("; ");
}

async function signUp(auth: ReturnType<typeof createAuth>, email: string) {
  return (await createHistoricalAccount(auth, { email, password: "local-test-password", name: "Test User" })).headers;
}

async function signIn(auth: ReturnType<typeof createAuth>, database: ReturnType<typeof createTestAuth>["database"], email: string) {
  const result = await auth.api.signInEmail({
    body: { email, password: "local-test-password" },
    returnHeaders: true,
  });
  const enrolled = await enrollStrongSession(auth, new Headers({ cookie: cookieFromHeaders(result.headers) }), "local-test-password");
  const challenged = await auth.handler(new Request("http://localhost:8787/api/v1/auth/security/challenge", {
    method: "POST",
    headers: new Headers({ ...Object.fromEntries(enrolled), origin: "http://localhost:8787", "content-type": "application/json" }),
    body: JSON.stringify({ password: "local-test-password", purpose: "admin" }),
  }));
  const { challenge } = await challenged.json() as { challenge: string };
  const factor = database.prepare('SELECT secret FROM "twoFactor" WHERE userId = (SELECT id FROM "user" WHERE email = ?)').get(email) as { secret: string };
  const secret = await symmetricDecrypt({ key: (await auth.$context).secretConfig, data: factor.secret });
  const completed = await auth.handler(new Request("http://localhost:8787/api/v1/auth/security/complete", {
    method: "POST",
    headers: new Headers({ ...Object.fromEntries(enrolled), origin: "http://localhost:8787", "content-type": "application/json" }),
    body: JSON.stringify({ challenge, method: "totp", code: await createOTP(secret).totp() }),
  }));
  expect(completed.status).toBe(200);
  return enrolled;
}

async function post(auth: ReturnType<typeof createAuth>, path: string, headers: Headers, body: Record<string, unknown>) {
  return auth.handler(new Request(`http://localhost:8787/api/v1/auth${path}`, {
    method: "POST",
    headers: new Headers({
      cookie: headers.get("cookie") ?? "",
      "content-type": "application/json",
      origin: "http://localhost:8787",
    }),
    body: JSON.stringify(body),
  }));
}

describe("admin ban role hierarchy", () => {
  it("blocks admin banning superAdmin, allows the reverse and keeps unban open", async () => {
    const { auth, database } = authForTest();
    const { runMigrations } = await getMigrations(auth.options);
    await runMigrations();

    await signUp(auth, "admin@example.com");
    await signUp(auth, "super@example.com");
    await signUp(auth, "user@example.com");
    const setRole = (email: string, role: string) =>
      database.prepare('UPDATE "user" SET role = ?, emailVerified = 1 WHERE email = ?').run(role, email);
    setRole("admin@example.com", "admin");
    setRole("super@example.com", "superAdmin");
    const adminHeaders = await signIn(auth, database, "admin@example.com");
    const superHeaders = await signIn(auth, database, "super@example.com");
    const userId = (email: string) =>
      (database.prepare('SELECT id FROM "user" WHERE email = ?').get(email) as { id: string }).id;
    const unauthenticated = await post(auth, "/admin/ban-user", new Headers(), { userId: userId("user@example.com") });
    expect(unauthenticated.status).toBe(401);

    const blocked = await post(auth, "/admin/ban-user", adminHeaders, { userId: userId("super@example.com") });
    expect(blocked.status).toBe(403);
    expect(await blocked.json()).toMatchObject({ code: "CANNOT_BAN_ADMINS" });
    const unbanBlocked = await post(auth, "/admin/unban-user", adminHeaders, { userId: userId("super@example.com") });
    expect(unbanBlocked.status).toBe(403);
    expect(await unbanBlocked.json()).toMatchObject({ code: "CANNOT_UNBAN_ADMINS" });
    expect(database.prepare('SELECT banned FROM "user" WHERE email = ?').get("super@example.com")).toMatchObject({ banned: 0 });

    const allowed = await post(auth, "/admin/ban-user", adminHeaders, { userId: userId("user@example.com") });
    expect(allowed.status).toBe(200);

    const unban = await post(auth, "/admin/unban-user", adminHeaders, { userId: userId("user@example.com") });
    expect(unban.status).toBe(200);

    const escalate = await post(auth, "/admin/ban-user", superHeaders, { userId: userId("admin@example.com") });
    expect(escalate.status).toBe(200);
    expect(database.prepare('SELECT banned FROM "user" WHERE email = ?').get("admin@example.com")).toMatchObject({ banned: 1 });
  });
});
