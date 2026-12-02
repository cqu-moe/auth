import { env } from "cloudflare:test";
import { symmetricEncrypt } from "better-auth/crypto";
import { expect, it, vi } from "vitest";
import worker from "../../src/index";
import { createAuth } from "../../src/auth";
import { migrateRecoveryCodes } from "../../src/services/recovery-codes";
import { createApiFixture, cookieHeader } from "./api-fixture";

it("continues the hourly migration past a full batch of unreadable legacy groups", async () => {
  await createApiFixture();
  const context = await createAuth(env, new Request(env.BETTER_AUTH_URL)).$context;
  const encrypt = (data: string) => symmetricEncrypt({ key: context.secretConfig, data });
  const malformed = await encrypt("invalid group JSON");
  const code = crypto.randomUUID();
  const valid = await encrypt(JSON.stringify([code]));
  const now = Date.now();
  const stamp = new Date(now).toISOString();
  for (let i = 0; i <= 20; i++) {
    const id = "queue-" + String(i).padStart(2, "0");
    await env.DATABASE.batch([
      env.DATABASE.prepare("INSERT INTO user(id,email,name,createdAt,updatedAt) VALUES(?,?,?,?,?)")
        .bind(id, id + "@example.com", id, stamp, stamp),
      env.DATABASE.prepare("INSERT INTO twoFactor(id,userId,verified,secret,backupCodes) VALUES(?,?,1,?,?)")
        .bind(id, id, "unused", i === 20 ? valid : malformed),
    ]);
  }
  const run = (scheduledTime: number) => worker.scheduled({ scheduledTime, cron: "0 * * * *", noRetry() {} }, env);
  const log = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await run(now);
    expect(await env.DATABASE.prepare("SELECT count(*) n FROM twoFactor WHERE backupCodesLastAttempt=? AND backupCodes=?").bind(now, malformed).first("n")).toBe(20);
    await run(now + 3600000);
    expect(await env.DATABASE.prepare("SELECT backupCodes FROM twoFactor WHERE id='queue-20'").first("backupCodes")).toBe("");
    expect(await env.DATABASE.prepare("SELECT count(*) n FROM account_recovery_code WHERE userId='queue-20'").first("n")).toBe(1);
    expect(await env.DATABASE.prepare("SELECT count(*) n FROM twoFactor WHERE backupCodes=?").bind(malformed).first("n")).toBe(20);
    expect(log.mock.calls.length).toBeGreaterThan(20);
    expect(JSON.stringify(log.mock.calls)).not.toContain(malformed);
    expect(JSON.stringify(log.mock.calls)).not.toContain(code);
  } finally {
    log.mockRestore();
  }
});

it("hashes the surviving legacy codes once and replaces the group only after all login factors succeed", async () => {
  const api = await createApiFixture();
  const original = await api.signIn("user");
  const identity = await (
    await api.request("/api/v1/auth/get-session", { headers: original })
  ).json<{ user: { id: string; email: string } }>();
  const { id, email } = identity.user;
  const context = await createAuth(env, new Request(env.BETTER_AUTH_URL)).$context;
  const unused = [crypto.randomUUID(), crypto.randomUUID()];
  const used = crypto.randomUUID();
  const encrypt = (data: string) => symmetricEncrypt({ key: context.secretConfig, data });
  await env.DATABASE.batch([
    env.DATABASE.prepare(
      "INSERT INTO twoFactor(id,userId,verified,secret,backupCodes) VALUES(?,?,1,?,?)",
    ).bind(
      crypto.randomUUID(),
      id,
      await encrypt(crypto.randomUUID()),
      await encrypt(JSON.stringify(unused)),
    ),
    env.DATABASE.prepare("UPDATE user SET twoFactorEnabled=1 WHERE id=?").bind(id),
  ]);
  const migrate = () => migrateRecoveryCodes(env, { context }, id);
  await Promise.all([migrate(), migrate()]);
  const count = () =>
    env.DATABASE.prepare("SELECT count(*) AS n FROM account_recovery_code WHERE userId=?")
      .bind(id)
      .first<number>("n");
  expect(await count()).toBe(2);
  expect(
    await env.DATABASE.prepare("SELECT backupCodes FROM twoFactor WHERE userId=?")
      .bind(id)
      .first("backupCodes"),
  ).toBe("");
  const headers = new Headers({ origin: env.BETTER_AUTH_URL, "content-type": "application/json" });
  const post = (path: string, body: unknown) =>
    api.request("/api/v1/auth/" + path, { method: "POST", headers, body: JSON.stringify(body) });
  const first = async () => {
    headers.delete("cookie");
    const result = await post("sign-in/email", { email, password: "local-test-password" });
    expect(await result.clone().json()).toMatchObject({ twoFactorRedirect: true });
    headers.set("cookie", cookieHeader(result.headers));
  };
  await first();
  expect(await count()).toBe(2);
  expect((await post("two-factor/verify-backup-code", { code: used })).status).toBe(401);
  const loggedIn = await post("two-factor/verify-backup-code", { code: unused[0] });
  expect(loggedIn.status).toBe(200);
  const { backupCodes, recoveryCodeOwnerId } = await loggedIn.json<{ backupCodes: string[]; recoveryCodeOwnerId: string }>();
  expect(recoveryCodeOwnerId).toBe(id);
  expect(backupCodes?.length).toBe(10);
  await migrate();
  expect(await count()).toBe(10);
  await first();
  expect((await post("two-factor/verify-backup-code", { code: unused[1] })).status).toBe(401);
  const nextLogin = await post("two-factor/verify-backup-code", { code: backupCodes[0] });
  expect(nextLogin.status).toBe(200);
  expect(await nextLogin.json()).not.toHaveProperty("backupCodes");
  await migrate();
  expect(await count()).toBe(9);
});
