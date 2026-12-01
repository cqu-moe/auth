import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { createAuth } from "../../src/auth";
import { revokeOAuthTokens } from "../../src/services/oauth-tokens";
import { createOAuthFixture, OTHER_CLIENT_ID } from "./quicklogin-oauth-fixture";

const TARGET_GRANT = "grant-target";
const SIBLING_GRANT = "grant-sibling";
const PREVIOUS_REVOKED_AT = "2020-01-01T00:00:00.000Z";
const TARGET_ROWS = 201;

beforeAll(async () => applyD1Migrations(env.DATABASE, env.TEST_MIGRATIONS));
beforeEach(async () => {
  for (const table of [
    "oauthAccessToken", "oauthRefreshToken", "oauthConsent", "oauthClient",
    "session", "account", "user", "jwks",
  ]) await env.DATABASE.prepare(`DELETE FROM ${table}`).run();
});

/**
 * Seeds one fixed layout with a single D1 statement, then returns the
 * production adapter with its bulk writes and per-row fallbacks spied on.
 *
 *   rows 0..200            target grant, pending         (revoked by scope)
 *   row 201                same client, sibling grant    (must survive)
 *   row 202                other client                  (must survive)
 *   row 203                target grant, already revoked (timestamp must survive)
 */
async function revocationFixture() {
  const { websiteSession } = await createOAuthFixture(env);
  const userId = websiteSession.userId;
  const now = new Date();
  await env.DATABASE.prepare(`
    WITH RECURSIVE seq(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM seq WHERE n < 203)
    INSERT INTO oauthRefreshToken
      (id, token, clientId, sessionId, userId, referenceId, expiresAt, createdAt, revoked, scopes)
    SELECT
      'refresh-' || n,
      'token-' || n,
      CASE WHEN n = 202 THEN ? ELSE ? END,
      NULL,
      ?,
      CASE WHEN n = 201 THEN ? ELSE ? END,
      ?,
      ?,
      CASE WHEN n = 203 THEN ? ELSE NULL END,
      '["openid","offline_access"]'
    FROM seq
  `).bind(
    OTHER_CLIENT_ID, env.QUICKLOGIN_CLIENT_ID, userId,
    SIBLING_GRANT, TARGET_GRANT,
    new Date(now.getTime() + 3_600_000).toISOString(), now.toISOString(),
    PREVIOUS_REVOKED_AT,
  ).run();

  const { adapter } = await createAuth(env, new Request(env.BETTER_AUTH_URL)).$context;
  const realUpdateMany = adapter.updateMany.bind(adapter);
  const realDeleteMany = adapter.deleteMany.bind(adapter);
  const updateMany = vi.spyOn(adapter, "updateMany");
  const deleteMany = vi.spyOn(adapter, "deleteMany");
  const update = vi.spyOn(adapter, "update");
  const findMany = vi.spyOn(adapter, "findMany");
  return { userId, adapter, updateMany, deleteMany, update, findMany, realUpdateMany, realDeleteMany };
}

function affected(mock: MockInstance) {
  return mock.mock.settledResults.map(result => {
    expect(result.type).toBe("fulfilled");
    return result.value;
  });
}

async function insertAccessRow(id: string, referenceId: string) {
  await env.DATABASE.prepare(`
    INSERT INTO oauthAccessToken
      (id, token, clientId, sessionId, userId, referenceId, expiresAt, createdAt, scopes)
    SELECT ?, ?, clientId, NULL, userId, ?, ?, ?, '["openid"]'
    FROM oauthRefreshToken WHERE id = 'refresh-0'
  `).bind(id, `${id}-token`, referenceId,
    new Date(Date.now() + 3_600_000).toISOString(), new Date().toISOString()).run();
}

async function insertLateRefreshRow() {
  await env.DATABASE.prepare(`
    INSERT INTO oauthRefreshToken
      (id, token, clientId, sessionId, userId, referenceId, expiresAt, createdAt, scopes)
    SELECT 'refresh-late', 'token-late', clientId, NULL, userId, ?, ?, ?, scopes
    FROM oauthRefreshToken WHERE id = 'refresh-0'
  `).bind(TARGET_GRANT,
    new Date(Date.now() + 3_600_000).toISOString(), new Date().toISOString()).run();
}

async function liveRefreshIds(userId: string) {
  const rows = await env.DATABASE.prepare(
    "SELECT id FROM oauthRefreshToken WHERE userId = ? AND revoked IS NULL ORDER BY id"
  ).bind(userId).all<{ id: string }>();
  return rows.results.map(row => row.id);
}

function grantScope(fixture: { userId: string }) {
  return {
    kind: "grant" as const,
    userId: fixture.userId,
    clientId: env.QUICKLOGIN_CLIENT_ID,
    grantId: TARGET_GRANT,
  };
}

describe("revokeOAuthTokens", () => {
  it("user scope: pending rows take one batch plus a zero-row confirmation, with no per-row queries", async () => {
    const fixture = await revocationFixture();
    await revokeOAuthTokens(fixture.adapter, { kind: "user", userId: fixture.userId });

    expect(affected(fixture.updateMany)).toEqual([203, 0]);
    expect(fixture.findMany).not.toHaveBeenCalled();
    expect(fixture.update).not.toHaveBeenCalled();
    expect(await liveRefreshIds(fixture.userId)).toEqual([]);
    const kept = await env.DATABASE.prepare(
      "SELECT revoked FROM oauthRefreshToken WHERE id = 'refresh-203'"
    ).first<string>("revoked");
    expect(kept).toBe(PREVIOUS_REVOKED_AT);

    // Idempotent re-run is a single zero-row statement.
    fixture.updateMany.mockClear();
    await revokeOAuthTokens(fixture.adapter, { kind: "user", userId: fixture.userId });
    expect(affected(fixture.updateMany)).toEqual([0]);
  });

  it("grant scope: only the target family is revoked and the trailing access sweep follows the refresh loop", async () => {
    const fixture = await revocationFixture();
    await insertAccessRow("access-target", TARGET_GRANT);
    await insertAccessRow("access-sibling", SIBLING_GRANT);
    // An opaque access row lands after the first real sweep, as a refresh
    // racing the revocation would produce. Only the trailing sweep may remove it.
    fixture.deleteMany.mockImplementationOnce(async input => {
      const count = await fixture.realDeleteMany(input);
      await insertAccessRow("access-late", TARGET_GRANT);
      return count;
    });

    await revokeOAuthTokens(fixture.adapter, grantScope(fixture));

    expect(affected(fixture.deleteMany)).toEqual([1, 1]);
    expect(affected(fixture.updateMany)).toEqual([TARGET_ROWS, 0]);
    expect(fixture.deleteMany.mock.invocationCallOrder[0]).toBeLessThan(fixture.updateMany.mock.invocationCallOrder[0]);
    expect(fixture.updateMany.mock.invocationCallOrder[1]).toBeLessThan(fixture.deleteMany.mock.invocationCallOrder[1]);
    expect(new Set(await liveRefreshIds(fixture.userId))).toEqual(new Set(["refresh-201", "refresh-202"]));
    const refresh = await env.DATABASE.prepare(
      "SELECT id, revoked FROM oauthRefreshToken WHERE id IN ('refresh-200', 'refresh-203')"
    ).all<{ id: string; revoked: string | null }>();
    const byId = new Map(refresh.results.map(row => [row.id, row.revoked]));
    expect(byId.get("refresh-203")).toBe(PREVIOUS_REVOKED_AT);
    expect(byId.get("refresh-200")).toEqual(expect.any(String));
    expect(byId.get("refresh-200")).not.toBe(PREVIOUS_REVOKED_AT);
    const access = await env.DATABASE.prepare("SELECT id FROM oauthAccessToken ORDER BY id").all<{ id: string }>();
    expect(access.results.map(row => row.id)).toEqual(["access-sibling"]);
  });

  it("a refresh row granted between statements is caught because the loop exits only on zero", async () => {
    const fixture = await revocationFixture();
    fixture.updateMany.mockImplementationOnce(async input => {
      const count = await fixture.realUpdateMany(input);
      await insertLateRefreshRow();
      return count;
    });

    await revokeOAuthTokens(fixture.adapter, grantScope(fixture));

    // Statement 1 revokes the 201 seeded rows; statement 2 catches the row
    // granted after it; statement 3 observes zero and lets the loop return.
    expect(affected(fixture.updateMany)).toEqual([TARGET_ROWS, 1, 0]);
    expect(await liveRefreshIds(fixture.userId)).toEqual(["refresh-201", "refresh-202"]);
  });

  it("an updateMany failure propagates without retry or per-row fallback", async () => {
    const fixture = await revocationFixture();
    const failure = new Error("synthetic updateMany failure");
    fixture.updateMany.mockRejectedValueOnce(failure);

    await expect(revokeOAuthTokens(fixture.adapter, grantScope(fixture))).rejects.toBe(failure);
    expect(fixture.updateMany).toHaveBeenCalledTimes(1);
    expect(fixture.update).not.toHaveBeenCalled();
    expect(await liveRefreshIds(fixture.userId)).toHaveLength(203);
  });
});
