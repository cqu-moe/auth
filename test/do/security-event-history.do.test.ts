import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import { createApiFixture, withFakeResend } from "./api-fixture";
import { maintainSecurityEvents, securityEvent } from "../../src/services/security-events";

it("retries delivery of the same event, pages owner history in stable order and deletes at 90 days", async () => {
  const api = await createApiFixture();
  const headers = await api.signIn("user");
  headers.set("origin", env.BETTER_AUTH_URL);
  headers.set("content-type", "application/json");
  const identity = await (
    await api.request("/api/v1/auth/get-session", { headers })
  ).json<{ user: { id: string; email: string } }>();
  const { id: userId, email } = identity.user;
  const events = Array.from({ length: 3 }, () => securityEvent(env, { userId, email, type: "totp_changed" }));
  const stamp = new Date().toISOString();
  await env.DATABASE.batch([
    ...events.map((event) => event.statement),
    env.DATABASE.prepare(
      "UPDATE account_security_event SET createdAt=? WHERE targetId=? AND type='totp_changed'",
    ).bind(stamp, userId),
  ]);
  const history = (suffix = "") => api.request("/api/v1/auth/security/events?limit=2" + suffix, { headers });
  expect((await history()).status).toBe(403);
  await api.request("/api/v1/auth/security/challenge", {
    method: "POST",
    headers,
    body: JSON.stringify({ purpose: "sudo", password: "local-test-password" }),
  });
  const delivered: string[] = [];
  await withFakeResend(events[0].notify, env.BETTER_AUTH_URL, () => {
    throw new Error("synthetic delivery interruption");
  });
  const pending = () =>
    env.DATABASE.prepare(
      "SELECT count(*) AS n FROM account_security_event WHERE targetId=? AND type='totp_changed' AND recipient IS NOT NULL",
    )
      .bind(userId)
      .first<number>("n");
  expect(await pending()).toBe(3);
  const retry = () =>
    withFakeResend(
      () => maintainSecurityEvents(env, Date.now() + 3_600_000),
      env.BETTER_AUTH_URL,
      (mail) => {
        if (mail.subject.includes("更换了身份验证器")) delivered.push(mail.text ?? "");
      },
    );
  await retry();
  await retry();
  expect(delivered).toHaveLength(3);
  expect(delivered[0]).toContain("/settings/security/two-factor");
  expect(await pending()).toBe(0);

  const page = await (await history()).json<{ data: { id: string }[]; nextCursor: string }>();
  const more = await (await history("&cursor=" + page.nextCursor)).json<{ data: { id: string }[] }>();
  const expected = events
    .map((event) => event.id)
    .sort()
    .reverse();
  expect([...page.data, ...more.data].map((e) => e.id).filter((id) => expected.includes(id))).toEqual(
    expected,
  );
  await maintainSecurityEvents(env, Date.parse(stamp) + 90 * 86_400_000);
  expect(
    await env.DATABASE.prepare(
      "SELECT count(*) AS n FROM account_security_event WHERE targetId=? AND type='totp_changed'",
    )
      .bind(userId)
      .first("n"),
  ).toBe(0);
});

it("delivers later notices even when the oldest full batch keeps failing", async () => {
  await createApiFixture();
  const start = Date.now();
  const recipient = "deliverable@example.com";
  const failed = "undeliverable@example.com";
  const events = Array.from({ length: 41 }, (_, index) =>
    securityEvent(env, { userId: "mail-test", email: index < 40 ? failed : recipient, type: "totp_changed" }),
  );
  await env.DATABASE.batch(events.map(event => event.statement));
  await env.DATABASE.prepare("UPDATE account_security_event SET createdAt=? WHERE id=?")
    .bind(new Date(start + 60_000).toISOString(), events[40].id).run();
  const attempts: string[] = [];
  const deliver = (now: number) => withFakeResend(() => maintainSecurityEvents(env, now), env.BETTER_AUTH_URL, mail => {
    const address = Array.isArray(mail.to) ? mail.to[0] : mail.to;
    attempts.push(address);
    if (address === failed) throw new Error("synthetic permanent delivery failure");
  });
  await deliver(start);
  expect(attempts).toEqual(Array(40).fill(failed));
  await deliver(start + 3_600_000);
  await deliver(start + 3_600_000);
  expect(attempts.filter(address => address === recipient)).toHaveLength(1);
  expect(await env.DATABASE.prepare("SELECT recipient FROM account_security_event WHERE id=?").bind(events[40].id).first())
    .toEqual({ recipient: null });
});
