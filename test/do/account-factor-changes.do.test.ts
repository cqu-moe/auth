import { expect, it } from "vitest";
import { env } from "cloudflare:test";
import { createOTP } from "@better-auth/utils/otp";
import { base32 } from "@better-auth/utils/base32";
import { createOAuthFixture, authorizeOfficialInstall } from "./quicklogin-oauth-fixture";
import { createApiFixture, cookieHeader } from "./api-fixture";

it("commits the first TOTP and one-time recovery codes only after proving the pending secret", async () => {
  const api = await createApiFixture();
  const headers = await api.signIn("user");
  headers.set("content-type", "application/json");
  headers.set("origin", env.BETTER_AUTH_URL);
  const post = (path: string, body: unknown) =>
    api.request("/api/v1/auth/" + path, { method: "POST", headers, body: JSON.stringify(body) });
  expect(
    (await post("security/challenge", { purpose: "sudo", password: "local-test-password" })).status,
  ).toBe(200);
  const begin = await post("two-factor/enable", {});
  expect(begin.status, await begin.clone().text()).toBe(200);
  const pending = await begin.json<{ totpURI: string; enrollmentId: string }>();
  expect(pending).not.toHaveProperty("backupCodes");
  const secret = new TextDecoder().decode(
    base32.decode(new URL(pending.totpURI).searchParams.get("secret")!),
  );
  const code = await createOTP(secret).totp();
  const wrong = await post("two-factor/verify-totp", { enrollmentId: pending.enrollmentId, code: "invalid" });
  expect(wrong.ok).toBe(false);
  const complete = await post("two-factor/verify-totp", { enrollmentId: pending.enrollmentId, code });
  expect(complete.status, await complete.clone().text()).toBe(200);
  const { backupCodes, recoveryCodeOwnerId } = await complete.json<{ backupCodes: string[]; recoveryCodeOwnerId: string }>();
  expect(backupCodes).toHaveLength(10);
  const old = await api.request("/api/v1/auth/security/overview", { headers });
  expect(old.status).toBe(401);
  headers.set("cookie", cookieHeader(complete.headers));
  expect((await api.request("/api/v1/auth/security/overview", { headers })).status).toBe(403);
  const user = await (
    await api.request("/api/v1/auth/get-session", { headers })
  ).json<{ user: { id: string; email: string; twoFactorEnabled: boolean } }>();
  expect(user.user.twoFactorEnabled).toBe(true);
  expect(recoveryCodeOwnerId).toBe(user.user.id);
  expect(
    await env.DATABASE.prepare("SELECT backupCodes FROM twoFactor WHERE userId=?")
      .bind(user.user.id)
      .first("backupCodes"),
  ).toBe("");
  const stored = await env.DATABASE.prepare("SELECT salt,digest FROM account_recovery_code WHERE userId=?")
    .bind(user.user.id)
    .all<{ salt: string; digest: string }>();
  expect(new Set(stored.results.map((row) => row.salt)).size).toBe(10);
  expect(JSON.stringify(stored.results)).not.toContain(backupCodes[0]);
  const oauth = await createOAuthFixture(env);
  const install = await authorizeOfficialInstall(oauth, { websiteSession: { userId: user.user.id, headers: new Headers(headers) } });
  const challenge = await (await post("security/challenge", { password: "local-test-password", purpose: "sudo" })).json<{ challenge: string }>();
  expect((await post("security/complete", { challenge: challenge.challenge, method: "totp", code: await createOTP(secret).totp() })).status).toBe(200);
  const normal = await (await post("two-factor/enable", {})).json<{ enrollmentId: string; totpURI: string }>();
  const normalSecret = new TextDecoder().decode(base32.decode(new URL(normal.totpURI).searchParams.get("secret")!));
  const changed = await post("two-factor/verify-totp", { enrollmentId: normal.enrollmentId, code: await createOTP(normalSecret).totp() });
  expect(await changed.json()).toEqual({ status: true });
  expect((await api.request("/api/v1/auth/security/overview", { headers })).status).toBe(200);
  const retainedGrant = await install.refresh();
  const kept = await env.DATABASE.prepare("SELECT salt,digest FROM account_recovery_code WHERE userId=?").bind(user.user.id).all();
  expect(kept.results).toEqual(stored.results);
  headers.delete("cookie");
  const login = await post("sign-in/email", { email: user.user.email, password: "local-test-password" });
  expect(await login.clone().json()).toMatchObject({ twoFactorRedirect: true });
  headers.set("cookie", cookieHeader(login.headers));
  const recovered = await post("two-factor/verify-backup-code", { code: backupCodes[0] });
  expect(recovered.status, await recovered.clone().text()).toBe(200);
  expect(await recovered.clone().json()).toMatchObject({ next: "replace_factor" });
  expect((await post("two-factor/verify-backup-code", { code: backupCodes[0] })).ok).toBe(false);
  headers.set("cookie", cookieHeader(recovered.headers));
  expect(await (await api.request("/api/v1/auth/security/overview", { headers })).json()).toMatchObject({
    data: { recoveryCodesRemaining: 9 },
  });

  const replacement = await (
    await post("two-factor/enable", {})
  ).json<{ enrollmentId: string; totpURI: string }>();
  const before = await env.DATABASE.prepare("SELECT secret FROM twoFactor WHERE userId=?")
    .bind(user.user.id)
    .first("secret");
  expect(
    (await post("two-factor/verify-totp", { enrollmentId: replacement.enrollmentId, code: "invalid" })).ok,
  ).toBe(false);
  expect(
    await env.DATABASE.prepare("SELECT secret FROM twoFactor WHERE userId=?")
      .bind(user.user.id)
      .first("secret"),
  ).toBe(before);
  const nextSecret = new TextDecoder().decode(
    base32.decode(new URL(replacement.totpURI).searchParams.get("secret")!),
  );
  const replaced = await post("two-factor/verify-totp", {
    enrollmentId: replacement.enrollmentId,
    code: await createOTP(nextSecret).totp(),
  });
  expect(replaced.status).toBe(200);
  const fresh = await replaced.json<{ backupCodes: string[]; sessionRotated: boolean }>();
  expect(fresh.sessionRotated).toBe(true);
  await expect(retainedGrant.refresh()).rejects.toMatchObject({ stage: "refresh" });
  expect(fresh.backupCodes.length).toBe(10);
  expect(fresh.backupCodes.some((code) => backupCodes.includes(code))).toBe(false);
  expect(await (await api.request("/api/v1/auth/get-session", { headers })).json()).toBeNull();
  headers.set("cookie", cookieHeader(replaced.headers));
  expect((await api.request("/api/v1/auth/security/overview", { headers })).status).toBe(403);
});
