import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAuth } from "../../src/auth";
import { createApiFixture } from "./api-fixture";
import { readStorage, seedSession } from "./helpers";

afterEach(() => vi.restoreAllMocks());

async function userIdOf(headers: Headers) {
  const session = await createAuth(env, new Request(env.BETTER_AUTH_URL))
    .api.getSession({ headers });
  return session!.user.id;
}

/** Keep the session-level strong proof but expire the five-minute admin proof. */
async function expireRecentAdminProof(headers: Headers) {
  const session = await createAuth(env, new Request(env.BETTER_AUTH_URL))
    .api.getSession({ headers });
  await env.DATABASE.prepare(
    "UPDATE verification SET expiresAt = '2000-01-01T00:00:00.000Z' WHERE identifier = ?"
  ).bind(`security-proof:${session!.session.id}:admin`).run();
}

async function seedTarget(userId: string, credentialsStatus = "active") {
  const stub = env.CQU_SESSION.get(env.CQU_SESSION.idFromName(userId));
  await seedSession(stub, { userId });
  await env.DATABASE.prepare(
    "INSERT INTO cqu_credentials (id,user_id,student_id,encrypted_password,iv,status) VALUES (?,?,?,?,'iv',?) ON CONFLICT(user_id) DO UPDATE SET status = excluded.status"
  ).bind(`cred-${userId}`, userId, "2020000001", "ciphertext", credentialsStatus).run();
  return stub;
}

async function statuses(userId: string) {
  const address = await env.DATABASE.prepare(
    "SELECT status FROM cqu_bind_addresses WHERE user_id = ?"
  ).bind(userId).first<{ status: string }>();
  const credentials = await env.DATABASE.prepare(
    "SELECT status FROM cqu_credentials WHERE user_id = ?"
  ).bind(userId).first<{ status: string }>();
  return { address: address?.status, credentials: credentials?.status };
}

describe("admin CQU binding API v1", () => {
  it("flips D1 and the session DO together without a recent-auth proof", async () => {
    const fixture = await createApiFixture();
    try {
      const admin = await fixture.signIn("admin", true);
      await expireRecentAdminProof(admin);
      admin.set("content-type", "application/json");
      const target = await fixture.signIn("user");
      const userId = await userIdOf(target);
      const stub = await seedTarget(userId);

      const revoked = await fixture.request(`/api/v1/admin/users/${userId}/cqu-binding`, {
        method: "PATCH", headers: admin, body: JSON.stringify({ status: "revoked" }),
      });
      expect(revoked.status).toBe(200);
      expect(revoked.headers.get("cache-control")).toBe("no-store");
      expect(await revoked.json()).toEqual({ data: { status: "revoked" } });
      expect(await statuses(userId)).toEqual({ address: "revoked", credentials: "revoked" });
      expect(await readStorage(stub, "status")).toBe("revoked");

      const reactivated = await fixture.request(`/api/v1/admin/users/${userId}/cqu-binding`, {
        method: "PATCH", headers: admin, body: JSON.stringify({ status: "active" }),
      });
      expect(reactivated.status).toBe(200);
      expect(await statuses(userId)).toEqual({ address: "active", credentials: "active" });
      // /unrevoke parks the DO as expired and lets the alarm revalidate the cookies.
      expect(await readStorage(stub, "status")).toBe("expired");
    } finally {
      await fixture.close();
    }
  });

  it("refuses while a self-service deletion is still draining and reports DO failures as problems", async () => {
    const fixture = await createApiFixture();
    try {
      const admin = await fixture.signIn("admin", true);
      await expireRecentAdminProof(admin);
      admin.set("content-type", "application/json");
      const target = await fixture.signIn("user");
      const userId = await userIdOf(target);
      const stub = await seedTarget(userId, "deleting");

      const draining = await fixture.request(`/api/v1/admin/users/${userId}/cqu-binding`, {
        method: "PATCH", headers: admin, body: JSON.stringify({ status: "active" }),
      });
      expect(draining.status).toBe(409);
      expect(await draining.json()).toMatchObject({
        code: "CQU_BINDING_UPDATE_FAILED",
        detail: "解绑尚未完成，请先重试解绑",
      });
      expect(await statuses(userId)).toEqual({ address: "active", credentials: "deleting" });

      const invalid = await fixture.request(`/api/v1/admin/users/${userId}/cqu-binding`, {
        method: "PATCH", headers: admin, body: JSON.stringify({ status: "paused" }),
      });
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toMatchObject({ code: "INVALID_STATUS" });

      await env.DATABASE.prepare(
        "UPDATE cqu_credentials SET status = 'active' WHERE user_id = ?"
      ).bind(userId).run();
      // The handler resolves its own stub through env.CQU_SESSION.get(), so the
      // outage has to be injected on the namespace rather than on this stub.
      vi.spyOn(env.CQU_SESSION, "get").mockReturnValue({
        fetch: vi.fn(async () =>
          Response.json({ error: "boom", code: "INTERNAL_ERROR" }, { status: 500 })
        ),
      } as never);
      const failed = await fixture.request(`/api/v1/admin/users/${userId}/cqu-binding`, {
        method: "PATCH", headers: admin, body: JSON.stringify({ status: "revoked" }),
      });
      expect(failed.status).toBe(500);
      expect(failed.headers.get("content-type")).toBe("application/problem+json");
      expect(await failed.json()).toMatchObject({
        code: "CQU_BINDING_UPDATE_FAILED",
        detail: "DO 操作失败，请重试",
      });
      // D1 is already flipped; the caller must see the failure rather than success.
      expect(await statuses(userId)).toEqual({ address: "revoked", credentials: "revoked" });
      vi.restoreAllMocks();
      // The real DO is still untouched by the failed call and keeps its prior state.
      expect(await readStorage(stub, "status")).toBe("active");
    } finally {
      await fixture.close();
    }
  });

  it("keeps the admin role gate and rejects bearer principals", async () => {
    const fixture = await createApiFixture();
    try {
      const user = await fixture.signIn("user");
      user.set("content-type", "application/json");
      const denied = await fixture.request("/api/v1/admin/users/someone/cqu-binding", {
        method: "PATCH", headers: user, body: JSON.stringify({ status: "revoked" }),
      });
      expect(denied.status).toBe(403);
      const anonymous = await fixture.request("/api/v1/admin/users/someone/cqu-binding", {
        method: "PATCH",
        headers: { "content-type": "application/json", authorization: "Bearer x" },
        body: JSON.stringify({ status: "revoked" }),
      });
      expect(anonymous.status).toBe(401);
    } finally {
      await fixture.close();
    }
  });

  it("rejects null, unknown fields, non-JSON bodies and unknown statuses before any write", async () => {
    const fixture = await createApiFixture();
    try {
      const admin = await fixture.signIn("admin", true);
      const target = await fixture.signIn("user");
      const userId = await userIdOf(target);
      const stub = await seedTarget(userId);

      const patch = (body: string, contentType = "application/json") => {
        const headers = new Headers(admin);
        headers.set("content-type", contentType);
        return fixture.request(`/api/v1/admin/users/${userId}/cqu-binding`, {
          method: "PATCH", headers, body,
        });
      };
      const unchanged = async () => {
        expect(await statuses(userId)).toEqual({ address: "active", credentials: "active" });
        expect(await readStorage(stub, "status")).toBe("active");
      };

      const nullBody = await patch("null");
      expect(nullBody.status).toBe(400);
      expect(await nullBody.json()).toMatchObject({ code: "INVALID_BODY" });
      await unchanged();

      const extraField = await patch(JSON.stringify({ status: "revoked", extra: true }));
      expect(extraField.status).toBe(400);
      expect(await extraField.json()).toMatchObject({ code: "INVALID_BODY" });
      await unchanged();

      const plainText = await patch(JSON.stringify({ status: "revoked" }), "text/plain");
      expect(plainText.status).toBe(415);
      expect(await plainText.json()).toMatchObject({ code: "UNSUPPORTED_MEDIA_TYPE" });
      await unchanged();

      // A present-but-invalid status keeps the published INVALID_STATUS code.
      for (const body of [{ status: "paused" }, { status: 1 }, { status: null }, {}]) {
        const invalidStatus = await patch(JSON.stringify(body));
        expect(invalidStatus.status).toBe(400);
        expect(await invalidStatus.json()).toMatchObject({
          code: "INVALID_STATUS",
          detail: 'status 必须是 "revoked" 或 "active"',
        });
      }
      await unchanged();
    } finally {
      await fixture.close();
    }
  });
});
