import { createSqliteD1 } from "./d1";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, URL as NodeURL } from "node:url";
import { hashPassword } from "better-auth/crypto";
import { createAuth } from "../auth";
import type { Env } from "../types";

export const TEST_AUTH_ORIGIN = "http://localhost:8787";
export const TEST_AUTH_SECRET = "test-secret-that-is-long-enough-for-better-auth";

export function createTestAuth(options: { origin?: string } = {}) {
  const origin = options.origin ?? TEST_AUTH_ORIGIN;
  const database = new DatabaseSync(":memory:");
  const migrations = new NodeURL("../../drizzle/migrations/", import.meta.url);
  for (const name of readdirSync(fileURLToPath(migrations)).filter(name => name.endsWith(".sql")).sort()) {
    database.exec(readFileSync(new NodeURL(name, migrations), "utf8"));
  }
  const env = {
    DATABASE: createSqliteD1(database),
    PASSWORD_ATTEMPTS: { limit: async () => ({ success: true }) },
    BETTER_AUTH_URL: origin,
    BETTER_AUTH_SECRET: TEST_AUTH_SECRET,
    AUTH_RESEND_API_KEY: "re_test_placeholder",
  } as unknown as Env;

  return {
    auth: createAuth(env, new Request(`${origin}/settings`)),
    database,
    env,
    close: () => database.close(),
  };
}

export function cookieFromHeaders(headers: Headers): string {
  const setCookies = (headers as Headers & { getSetCookie?: () => string[] }).getSetCookie?.() ??
    (headers.get("set-cookie")?.split(/,(?=[^;]+?=)/) ?? []);
  const cookies = new Map<string, string>();
  for (const setCookie of setCookies) {
    const [nameValue] = setCookie.split(";", 1);
    const [name, value] = nameValue.split("=", 2);
    cookies.set(name, `${name}=${value}`);
  }
  return [...cookies.values()]
    .filter((cookie) => !cookie.endsWith("="))
    .join("; ");
}

/**
 * Explicit factory for pre-existing accounts. It writes the user and
 * credential directly, so production registration rules such as the email
 * proof and the breach check never apply to synthetic fixtures.
 */
export async function createHistoricalAccount(
  auth: ReturnType<typeof createAuth>,
  input: { email: string; password: string; name: string; emailVerified?: boolean },
) {
  const context = await auth.$context;
  const db = context.adapter;
  const now = new Date();
  const user = await db.create({
    model: "user",
    data: { email: input.email, name: input.name, emailVerified: input.emailVerified ?? true, createdAt: now, updatedAt: now },
  });
  if (input.password) {
    await db.create({
      model: "account",
      data: {
        userId: user.id, accountId: user.id, providerId: "credential",
        password: await hashPassword(input.password), createdAt: now, updatedAt: now,
      },
    });
  }
  if (input.emailVerified === false) {
    return { user, headers: new Headers() };
  }
  const signedIn = await auth.api.signInEmail({
    body: { email: input.email, password: input.password }, returnHeaders: true,
  });
  return {
    user: (signedIn as { user?: typeof user }).user ?? user,
    headers: new Headers({ cookie: cookieFromHeaders(signedIn.headers) }),
  };
}
