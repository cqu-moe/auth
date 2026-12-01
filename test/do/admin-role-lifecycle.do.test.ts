import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiFixture } from "./api-fixture";
import { authorizeWithOverrides, createOAuthFixture, OTHER_CLIENT_ID, OTHER_REDIRECT_URI } from "./quicklogin-oauth-fixture";
import { createOTP } from "@better-auth/utils/otp";
import { base32 } from "@better-auth/utils/base32";
import { createAuth } from "../../src/auth";
import { QuickloginAccountClient } from "../../src/services/quicklogin/account-client";

const LOCAL_PASSWORD = "local-test-password";

/** Real public HTTP enrollment: password proof, TOTP setup, first-code verification. */
async function enrollTotp(api: Awaited<ReturnType<typeof createApiFixture>>, headers: Headers) {
  headers.set("origin", env.BETTER_AUTH_URL);
  headers.set("content-type", "application/json");
  const absorb = (response: Response) => {
    const cookies = new Map((headers.get("cookie") ?? "").split("; ").map((pair) => pair.split(/=(.*)/s) as [string, string]));
    for (const cookie of (response.headers as Headers & { getSetCookie(): string[] }).getSetCookie()) {
      const pair = cookie.split(";")[0];
      cookies.set(pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1));
    }
    headers.set("cookie", [...cookies].map(([name, value]) => `${name}=${value}`).join("; "));
    return response;
  };
  const post = async (path: string, body: unknown) => absorb(await api.request(`/api/v1/auth${path}`, { method: "POST", headers, body: JSON.stringify(body) }));
  expect((await post("/security/challenge", { password: LOCAL_PASSWORD, purpose: "sudo" })).status).toBe(200);
  const enabled = await post("/two-factor/enable", { password: LOCAL_PASSWORD });
  expect(enabled.status).toBe(200);
  const enrollment = await enabled.json() as { totpURI: string; enrollmentId: string };
  const secret = new TextDecoder().decode(base32.decode(new URL(enrollment.totpURI).searchParams.get("secret")!));
  const verified = await post("/two-factor/verify-totp", { code: await createOTP(secret).totp(), enrollmentId: enrollment.enrollmentId });
  expect(verified.status).toBe(200);
  return secret;
}

beforeAll(async () => applyD1Migrations(env.DATABASE, env.TEST_MIGRATIONS));
beforeEach(async () => {
  for (const table of ["oauthAccessToken", "oauthRefreshToken", "oauthConsent", "oauthClient", "session", "account", "user", "jwks", "rateLimit"])
    await env.DATABASE.prepare(`DELETE FROM ${table}`).run();
});

async function roleFixture(options: { enrollTarget?: boolean } = {}) {
  const api = await createApiFixture();
  const operator = await api.signIn("superAdmin");
  operator.set("content-type", "application/json");
  operator.set("origin", env.BETTER_AUTH_URL);
  const oauth = await createOAuthFixture(env);
  const targetHeaders = await api.signIn("user");
  if (options.enrollTarget) await enrollTotp(api, targetHeaders);
  const target = await (await api.request("/api/v1/auth/get-session", { headers: targetHeaders }))
    .json() as { user: { id: string; email: string; role: string } };
  const send = (entrypoint: "canonical" | "native", role: string) => api.request(
    entrypoint === "canonical"
      ? `/api/v1/admin/users/${target.user.id}`
      : "/api/v1/auth/admin/set-role",
    {
      method: entrypoint === "canonical" ? "PATCH" : "POST",
      headers: operator,
      body: JSON.stringify(entrypoint === "canonical" ? { role } : { userId: target.user.id, role }),
    },
  );
  return { api, operator, oauth, target, targetHeaders, send };
}

describe("administrator role lifecycle", () => {
  /** Cookie-jar HTTP client; every call goes through the real Worker route. */
  function cookieClient(api: Awaited<ReturnType<typeof createApiFixture>>, headers: Headers) {
    const absorb = (response: Response) => {
      const cookies = new Map((headers.get("cookie") ?? "").split("; ").map((pair) => pair.split(/=(.*)/s).slice(0, 2) as [string, string]));
      for (const cookie of (response.headers as Headers & { getSetCookie(): string[] }).getSetCookie()) {
        const [name, value] = cookie.split(";")[0].split(/=(.*)/s);
        cookies.set(name, value);
      }
      headers.set("cookie", [...cookies].map(([name, value]) => `${name}=${value}`).join("; "));
      return response;
    };
    return {
      headers,
      get: async (path: string) => absorb(await api.request(`/api/v1/auth${path}`, { headers })),
      post: async (path: string, body: unknown) => absorb(await api.request(`/api/v1/auth${path}`, { method: "POST", headers, body: JSON.stringify(body) })),
    };
  }

  it.each(["canonical", "native"] as const)("rejects promotion without a strong factor through %s role assignment", async (entrypoint) => {
    const { send, api, operator, target } = await roleFixture();

    const rejected = await send(entrypoint, "admin");

    expect(rejected.status).toBe(409);
    expect(await rejected.json()).toMatchObject({ code: "ADMIN_STRONG_FACTOR_REQUIRED" });
    expect(await (await api.request(`/api/v1/admin/users/${target.user.id}`, { headers: operator })).json()).toMatchObject({ data: { role: "user" } });
  });

  it.each(["canonical", "native"] as const)("revokes target sessions and OAuth refresh after %s role changes", async (entrypoint) => {
    const { api, operator, oauth, target, targetHeaders, send } = await roleFixture({ enrollTarget: true });
    const install = await authorizeWithOverrides(oauth, {
      websiteSession: { userId: target.user.id, headers: targetHeaders },
      clientId: OTHER_CLIENT_ID,
      redirectUri: OTHER_REDIRECT_URI,
      scopes: ["openid", "offline_access"],
    });
    expect((await install.refresh()).request()).toBeDefined();
    await api.reauthenticateAdmin(operator);

    const promoted = await send(entrypoint, "admin");

    expect(promoted.status, await promoted.clone().text()).toBe(200);
    expect(await (await api.request("/api/v1/auth/get-session", { headers: targetHeaders })).json()).toBeNull();
    await expect(install.refresh()).rejects.toMatchObject({ stage: "refresh", status: 400 });
    expect(await (await api.request(`/api/v1/admin/users/${target.user.id}`, { headers: operator })).json()).toMatchObject({ data: { role: "admin" } });
  });

  async function targetStillSignedIn(api: Awaited<ReturnType<typeof createApiFixture>>, targetHeaders: Headers, install: Awaited<ReturnType<typeof authorizeWithOverrides>>) {
    expect(await (await api.request("/api/v1/auth/get-session", { headers: targetHeaders })).json()).toMatchObject({ user: { role: expect.any(String) } });
    const rotated = await install.refresh();
    expect(rotated.request()).toBeDefined();
    return rotated;
  }

  it("keeps the target's session and OAuth refresh when the request is denied", async () => {
    const { api, oauth, target, targetHeaders } = await roleFixture({ enrollTarget: true });
    const install = await authorizeWithOverrides(oauth, {
      websiteSession: { userId: target.user.id, headers: targetHeaders },
      clientId: OTHER_CLIENT_ID, redirectUri: OTHER_REDIRECT_URI, scopes: ["openid", "offline_access"],
    });
    // An ordinary admin holds no user:set-role permission, so the endpoint refuses before any write.
    const admin = await api.signIn("admin");
    admin.set("content-type", "application/json");
    admin.set("origin", env.BETTER_AUTH_URL);

    const denied = await api.request(`/api/v1/admin/users/${target.user.id}`, { method: "PATCH", headers: admin, body: JSON.stringify({ role: "superAdmin" }) });

    expect(denied.status).toBe(403);
    expect(await (await api.request(`/api/v1/admin/users/${target.user.id}`, { headers: admin })).json()).toMatchObject({ data: { role: "user" } });
    await targetStillSignedIn(api, targetHeaders, install);
  });

  it("keeps the target's session and OAuth refresh when the request fails mid-change", async () => {
    const { api, oauth, target, targetHeaders, operator, send } = await roleFixture({ enrollTarget: true });
    const install = await authorizeWithOverrides(oauth, {
      websiteSession: { userId: target.user.id, headers: targetHeaders },
      clientId: OTHER_CLIENT_ID, redirectUri: OTHER_REDIRECT_URI, scopes: ["openid", "offline_access"],
    });
    const failure = vi.spyOn(QuickloginAccountClient.prototype, "revokeAllGrants").mockRejectedValue(new Error("Synthetic DO outage"));
    try {
      const failed = await send("canonical", "admin");
      expect(failed.status).toBe(500);
    } finally {
      failure.mockRestore();
    }

    expect(await (await api.request(`/api/v1/admin/users/${target.user.id}`, { headers: operator })).json()).toMatchObject({ data: { role: "user" } });
    await targetStillSignedIn(api, targetHeaders, install);
  });

  it("keeps the target's session and OAuth refresh when the requested role is already in effect", async () => {
    const { api, oauth, target, operator, send } = await roleFixture({ enrollTarget: true });
    expect((await send("canonical", "admin")).status).toBe(200);
    // The real change signed every device out; sign in again, then resubmit the
    // same role from the operator's still-open page.
    const relogin = cookieClient(api, new Headers({ origin: env.BETTER_AUTH_URL, "content-type": "application/json" }));
    const login = await relogin.post("/sign-in/email", { email: target.user.email, password: LOCAL_PASSWORD });
    expect(login.status).toBe(200);
    const factor = await env.DATABASE.prepare("SELECT secret FROM twoFactor WHERE userId = ?").bind(target.user.id).first<{ secret: string }>();
    const { symmetricDecrypt } = await import("better-auth/crypto");
    const secret = await symmetricDecrypt({ key: env.BETTER_AUTH_SECRET, data: factor!.secret });
    const signedIn = await relogin.post("/two-factor/verify-totp", { code: await createOTP(secret).totp() });
    expect(signedIn.status).toBe(200);
    const installAfter = await authorizeWithOverrides(oauth, {
      websiteSession: { userId: target.user.id, headers: relogin.headers },
      clientId: OTHER_CLIENT_ID, redirectUri: OTHER_REDIRECT_URI, scopes: ["openid", "offline_access"],
    });

    const noop = await api.request(`/api/v1/admin/users/${target.user.id}`, { method: "PATCH", headers: operator, body: JSON.stringify({ role: "admin" }) });

    expect(noop.status, await noop.clone().text()).toBe(200);
    expect(await (await api.request("/api/v1/auth/get-session", { headers: relogin.headers })).json()).toMatchObject({ user: { id: target.user.id } });
    const rotated = await installAfter.refresh();
    expect(rotated.request()).toBeDefined();
  });

  it.each(["admin", "strong"])("rolls back the role and central credentials if the %s proof expires during revocation", async (purpose) => {
    const { api, operator, oauth, target, targetHeaders, send } = await roleFixture({ enrollTarget: true });
    const install = await authorizeWithOverrides(oauth, {
      websiteSession: { userId: target.user.id, headers: targetHeaders },
      clientId: OTHER_CLIENT_ID, redirectUri: OTHER_REDIRECT_URI, scopes: ["openid", "offline_access"],
    });
    const actor = await createAuth(env, new Request(env.BETTER_AUTH_URL)).api.getSession({ headers: operator });
    const revoke = QuickloginAccountClient.prototype.revokeAllGrants;
    const spy = vi.spyOn(QuickloginAccountClient.prototype, "revokeAllGrants").mockImplementationOnce(async function(this: QuickloginAccountClient, ...args) {
      const result = await revoke.apply(this, args);
      await env.DATABASE.prepare("UPDATE verification SET expiresAt=? WHERE identifier=?")
        .bind(new Date(0).toISOString(), `security-proof:${actor!.session.id}:${purpose}`).run();
      return result;
    });
    try {
      const response = await send("canonical", "admin");
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: "ROLE_CHANGE_NOT_APPLIED" });
      expect(spy).toHaveBeenCalledOnce();
    } finally {
      spy.mockRestore();
    }
    expect(await env.DATABASE.prepare("SELECT role FROM user WHERE id=?").bind(target.user.id).first("role")).toBe("user");
    await targetStillSignedIn(api, targetHeaders, install);
  });

  it("rejects role changes when the operator's admin-purpose proof is stale", async () => {
    const { api, operator, target, send } = await roleFixture({ enrollTarget: true });
    const auth = createAuth(env, new Request(env.BETTER_AUTH_URL));
    const context = await auth.$context;
    const actor = await auth.api.getSession({ headers: operator });
    await context.adapter.update({
      model: "verification",
      where: [{ field: "identifier", value: `security-proof:${actor!.session.id}:admin` }],
      update: { expiresAt: new Date(Date.now() - 1) },
    });

    const rejected = await send("canonical", "admin");

    expect(rejected.status).toBe(403);
    expect(await rejected.json()).toMatchObject({ code: "RECENT_AUTH_REQUIRED" });
    expect(await (await api.request(`/api/v1/admin/users/${target.user.id}`, { headers: operator })).json()).toMatchObject({ data: { role: "user" } });
  });

  it("lets a superAdmin open the admin page, then rejects a stale page's next write after self-demotion", async () => {
    const { api, operator, send } = await roleFixture();
    const actor = await (await api.request("/api/v1/auth/get-session", { headers: operator })).json() as { user: { id: string } };
    expect((await api.request("/api/v1/admin/users", { headers: operator })).status).toBe(200);

    // The operator keeps a strong factor, so demotion is permitted; every device must re-login.
    const demoted = await api.request(`/api/v1/admin/users/${actor.user.id}`, {
      method: "PATCH", headers: operator, body: JSON.stringify({ role: "user" }),
    });

    expect(demoted.status, await demoted.clone().text()).toBe(200);
    expect(await (await api.request("/api/v1/auth/get-session", { headers: operator })).json()).toBeNull();
    const stale = await send("canonical", "admin");
    expect(stale.status).toBe(401);
    expect(await (await api.request(`/api/v1/admin/users/${actor.user.id}`, { method: "PATCH", headers: operator, body: JSON.stringify({ role: "superAdmin" }) })).status).toBe(401);
  });

  it("leaves the role unchanged when device-grant revocation fails, then succeeds on retry", async () => {
    const { api, operator, target, send } = await roleFixture({ enrollTarget: true });
    const auth = createAuth(env, new Request(env.BETTER_AUTH_URL));
    const context = await auth.$context;
    expect(await context.internalAdapter.findUserById(target.user.id)).toMatchObject({ role: "user" });
    const failure = vi.spyOn(QuickloginAccountClient.prototype, "revokeAllGrants").mockRejectedValueOnce(new Error("Synthetic DO outage"));
    try {
      expect((await send("canonical", "admin")).status).toBe(500);
    } finally {
      failure.mockRestore();
    }
    expect(await context.internalAdapter.findUserById(target.user.id)).toMatchObject({ role: "user" });
    const retried = await send("canonical", "admin");
    expect(retried.status, await retried.clone().text()).toBe(200);
  });

  it.each([
    ["role", (email: string) => ({ email, name: "Legacy admin", role: "superAdmin" })],
    ["data.role", (email: string) => ({ email, name: "Legacy admin", data: { role: ["admin"] } })],
  ] as Array<[string, (email: string) => Record<string, unknown>]>)(
    "refuses to create an account holding a management role via %s before any factor can exist",
    async (_label, body) => {
      const api = await createApiFixture();
      const operator = await api.signIn("superAdmin");
      operator.set("content-type", "application/json");
      operator.set("origin", env.BETTER_AUTH_URL);
      const email = `created-${crypto.randomUUID()}@example.com`;

      const rejected = await api.request("/api/v1/auth/admin/create-user", { method: "POST", headers: operator, body: JSON.stringify(body(email)) });

      expect(rejected.status).toBe(409);
      expect(await rejected.json()).toMatchObject({ code: "ADMIN_STRONG_FACTOR_REQUIRED" });
      expect(await env.DATABASE.prepare("SELECT count(*) AS count FROM user WHERE email = ?").bind(email).first<{ count: number }>()).toEqual({ count: 0 });
      const ordinary = await api.request("/api/v1/auth/admin/create-user", { method: "POST", headers: operator, body: JSON.stringify({ email: `created-${crypto.randomUUID()}@example.com`, name: "Ordinary", role: "user" }) });
      expect(ordinary.status).toBe(200);
    },
  );

  it("keeps state consistent when two role changes race", async () => {
    const { api, target, operator, send } = await roleFixture({ enrollTarget: true });

    const [first, second] = await Promise.all([send("canonical", "admin"), send("native", "superAdmin")]);

    const statuses = [first.status, second.status].sort();
    expect(statuses.some((status) => status === 200)).toBe(true);
    expect(statuses.every((status) => status === 200 || status === 409)).toBe(true);
    const stored = await env.DATABASE.prepare("SELECT role FROM user WHERE id = ?").bind(target.user.id).first<{ role: string }>();
    const winners = await Promise.all([first, second].filter((response) => response.status === 200).map((response) => response.json() as Promise<{ data?: { role?: string }; user?: { role?: string } }>));
    const applied = winners.map((body) => body.data?.role ?? body.user?.role);
    expect(applied).toContain(stored!.role);
    expect(await env.DATABASE.prepare("SELECT count(*) AS count FROM session WHERE userId = ?").bind(target.user.id).first<{ count: number }>()).toEqual({ count: 0 });
    expect(await env.DATABASE.prepare("SELECT revision FROM auth_model_revision WHERE id = 1").first<{ revision: number }>()).toMatchObject({ revision: expect.any(Number) });
  });

  it("blocks an administrator from disabling TOTP while it is the only strong factor", async () => {
    const { api, operator, target, send } = await roleFixture({ enrollTarget: true });
    expect((await send("canonical", "admin")).status).toBe(200);
    // The target must log in again after the role change.
    const fresh = new Headers({ origin: env.BETTER_AUTH_URL, "content-type": "application/json" });
    const login = await api.request("/api/v1/auth/sign-in/email", { method: "POST", headers: fresh, body: JSON.stringify({ email: target.user.email, password: LOCAL_PASSWORD }) });
    expect(login.status).toBe(200);
    const cookies = new Map<string, string>();
    for (const cookie of (login.headers as Headers & { getSetCookie(): string[] }).getSetCookie()) {
      const pair = cookie.split(";")[0];
      cookies.set(pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1));
    }
    fresh.set("cookie", [...cookies].map(([name, value]) => `${name}=${value}`).join("; "));
    // The password step leaves a pending second-factor cookie; complete it with TOTP.
    const factor = await env.DATABASE.prepare("SELECT secret FROM twoFactor WHERE userId = ?").bind(target.user.id).first<{ secret: string }>();
    const { symmetricDecrypt } = await import("better-auth/crypto");
    const secret = await symmetricDecrypt({ key: env.BETTER_AUTH_SECRET, data: factor!.secret });
    const verified = await api.request("/api/v1/auth/two-factor/verify-totp", { method: "POST", headers: fresh, body: JSON.stringify({ code: await createOTP(secret).totp() }) });
    expect(verified.status).toBe(200);
    for (const cookie of (verified.headers as Headers & { getSetCookie(): string[] }).getSetCookie()) {
      const pair = cookie.split(";")[0];
      cookies.set(pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1));
    }
    fresh.set("cookie", [...cookies].map(([name, value]) => `${name}=${value}`).join("; "));
    const post = (path: string, body: unknown) => api.request(`/api/v1/auth${path}`, { method: "POST", headers: fresh, body: JSON.stringify(body) });

    // Factor management sits behind personal sudo, which the fresh login lacks.
    const locked = await post("/two-factor/disable", { password: LOCAL_PASSWORD });
    expect(locked.status).toBe(403);
    expect(await locked.json()).toMatchObject({ code: "SUDO_REQUIRED" });
    const challenged = await post("/security/challenge", { password: LOCAL_PASSWORD, purpose: "sudo" });
    expect(challenged.status).toBe(200);
    const { challenge } = await challenged.json<{ challenge: string }>();
    const proved = await post("/security/complete", { challenge, method: "totp", code: await createOTP(secret).totp() });
    expect(proved.status, await proved.clone().text()).toBe(200);
    const rejected = await api.request("/api/v1/auth/two-factor/disable", { method: "POST", headers: fresh, body: JSON.stringify({ password: LOCAL_PASSWORD }) });

    expect(rejected.status).toBe(409);
    expect(await rejected.json()).toMatchObject({ code: "LAST_STRONG_FACTOR" });
    expect(await (await api.request(`/api/v1/admin/users/${target.user.id}`, { headers: operator })).json()).toMatchObject({ data: { role: "admin" } });
  });

  it("blocks deleting the last Passkey of an administrator but allows removing one of several", async () => {
    const { authenticator } = await import("./passkey-authenticator");
    const api = await createApiFixture();
    const target = cookieClient(api, await api.signIn("user"));
    target.headers.set("origin", env.BETTER_AUTH_URL);
    target.headers.set("content-type", "application/json");
    expect((await target.post("/security/challenge", { password: LOCAL_PASSWORD, purpose: "sudo" })).status).toBe(200);
    const devices = [await authenticator(), await authenticator()];
    for (const [index, device] of devices.entries()) {
      const options = await (await target.get("/passkey/generate-register-options")).json<{ challenge: string }>();
      const bound = await target.post("/passkey/verify-registration", { response: await device.register(options.challenge) });
      expect(bound.status, await bound.clone().text()).toBe(200);
      if (index === 0) {
        // The first strong factor replaced the session with an ordinary one and ended sudo.
        expect(await bound.json()).toMatchObject({ sessionRotated: true, backupCodes: expect.any(Array) });
        expect(await (await target.get("/security/status?purpose=sudo")).json()).toMatchObject({ verified: false });
        const stepUp = await (await target.post("/security/passkey/options", { purpose: "sudo" })).json<{ challengeId: string; options: { challenge: string } }>();
        expect((await target.post("/security/passkey/complete", { challengeId: stepUp.challengeId, response: await device.authenticate(stepUp.options.challenge) })).status).toBe(200);
      } else {
        // A backup key keeps the current session.
        expect(await bound.json()).not.toMatchObject({ sessionRotated: true });
      }
    }
    const me = await (await target.get("/get-session")).json() as { user: { id: string } };
    const operator = await api.signIn("superAdmin");
    operator.set("content-type", "application/json");
    operator.set("origin", env.BETTER_AUTH_URL);
    const promoted = await api.request(`/api/v1/admin/users/${me.user.id}`, { method: "PATCH", headers: operator, body: JSON.stringify({ role: "admin" }) });
    expect(promoted.status, await promoted.clone().text()).toBe(200);
    // The role change revoked every central session; sign in with the second key.
    const anonymous = cookieClient(api, new Headers({ origin: env.BETTER_AUTH_URL, "content-type": "application/json" }));
    const loginOptions = await (await anonymous.get("/passkey/generate-authenticate-options")).json<{ challenge: string }>();
    const signedIn = await anonymous.post("/passkey/verify-authentication", { response: await devices[1].authenticate(loginOptions.challenge) });
    expect(signedIn.status, await signedIn.clone().text()).toBe(200);
    // Key management needs personal sudo, which a Passkey login does not grant by itself.
    const lockedList = await anonymous.get("/passkey/list-user-passkeys");
    expect(lockedList.status).toBe(403);
    expect(await lockedList.json()).toMatchObject({ code: "SUDO_REQUIRED" });
    const prove = async (device: Awaited<ReturnType<typeof authenticator>>) => {
      const stepUp = await (await anonymous.post("/security/passkey/options", { purpose: "sudo" })).json<{ challengeId: string; options: { challenge: string } }>();
      const proved = await anonymous.post("/security/passkey/complete", { challengeId: stepUp.challengeId, response: await device.authenticate(stepUp.options.challenge) });
      expect(proved.status, await proved.clone().text()).toBe(200);
    };
    await prove(devices[1]);
    const listed = await (await anonymous.get("/passkey/list-user-passkeys")).json() as Array<{ id: string; credentialID: string }>;
    expect(listed).toHaveLength(2);
    // Removing a key revokes every session and issues an ordinary one, so of two
    // concurrent removals exactly one can commit on the proven session.
    const removals = await Promise.all(listed.map(key => anonymous.post("/passkey/delete-passkey", { id: key.id })));
    expect(removals.filter(result => result.status === 200)).toHaveLength(1);
    expect(removals.filter(result => result.status !== 200)).toHaveLength(1);
    expect(await (await anonymous.get("/security/status?purpose=sudo")).json()).toMatchObject({ verified: false });
    // Prove with whichever key survived the race, then the final key is protected.
    const survivor = listed.find((_, index) => removals[index].status !== 200)!;
    await prove(devices.find(device => device.id === survivor.credentialID)!);
    const last = await (await anonymous.get("/passkey/list-user-passkeys")).json() as Array<{ id: string; credentialID: string }>;
    expect(last).toEqual([expect.objectContaining({ id: survivor.id, credentialID: survivor.credentialID })]);
    const rejected = await anonymous.post("/passkey/delete-passkey", { id: last[0].id });
    expect(rejected.status).toBe(409);
    expect(await rejected.json()).toMatchObject({ code: "LAST_STRONG_FACTOR" });
  });
});
