import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import { createApiFixture } from "./api-fixture";
import { createOAuthFixture, authorizeOfficialInstall } from "./quicklogin-oauth-fixture";

it("revokes existing sessions and OAuth grants once while preserving clients and subsequent rolling sessions", async () => {
  const api = await createApiFixture();
  const oauth = await createOAuthFixture(env);
  const authorize = (websiteSession: typeof oauth.websiteSession) =>
    authorizeOfficialInstall(oauth, { websiteSession });
  const previous = await authorize(oauth.websiteSession);
  const migration = env.TEST_MIGRATIONS.find((m) => m.name === "0023_retire_legacy_auth_writes.sql")!;
  const apply = () => env.DATABASE.batch(migration.queries.map((sql) => env.DATABASE.prepare(sql)));
  const getSession = async (headers: Headers) =>
    (await api.request("/api/v1/auth/get-session", { headers })).json<{
      session: { id: string; expiresAt: string };
      user: { id: string };
    } | null>();
  expect(await getSession(oauth.websiteSession.headers)).toBeTruthy();
  await env.DATABASE.prepare("DELETE FROM auth_model_cutover WHERE version=2").run();
  const legacyRevision = () => env.DATABASE.prepare("SELECT revision FROM auth_reset_revision WHERE id=1").first<number>("revision");
  const previousRevision = await legacyRevision();
  await apply();
  // The deployed adapter prepends this guard to each native write on D1.
  // Exercise both a request already in flight and a newly started old worker.
  for (const revision of [previousRevision, await legacyRevision()]) {
    const id = crypto.randomUUID();
    const legacyGuard = env.DATABASE.prepare("UPDATE auth_reset_revision SET revision = CASE WHEN revision = ? THEN revision ELSE NULL END WHERE id = 1").bind(revision);
    const session = env.DATABASE.prepare("INSERT INTO session(id,userId,token,expiresAt,createdAt,updatedAt) VALUES(?,?,?,datetime('now','+1 day'),datetime('now'),datetime('now'))")
      .bind(id, oauth.websiteSession.userId, crypto.randomUUID());
    await expect(env.DATABASE.batch([legacyGuard, session])).rejects.toThrow(/Authentication model has changed/);
    expect(await env.DATABASE.prepare("SELECT id FROM session WHERE id=?").bind(id).first()).toBeNull();
  }
  expect(await getSession(oauth.websiteSession.headers)).toBeNull();
  await expect(previous.refresh()).rejects.toMatchObject({ stage: "refresh" });

  const fresh = await api.signIn("user");
  const session = (await getSession(fresh))!;
  const renewed = await authorize({ userId: session.user.id, headers: fresh });
  await apply();
  expect((await getSession(fresh))?.user.id).toBe(session.user.id);
  await expect(renewed.refresh()).resolves.toBeDefined();
  const nearExpiry = new Date(Date.now() + 86_400_000).toISOString();
  await env.DATABASE.prepare("UPDATE session SET createdAt=?,updatedAt=?,expiresAt=? WHERE id=?")
    .bind("2020-01-01T00:00:00Z", "2020-01-01T00:00:00Z", nearExpiry, session.session.id)
    .run();
  const active = await getSession(fresh);
  expect(Date.parse(active!.session.expiresAt)).toBeGreaterThan(Date.now() + 6 * 86_400_000);
});
