import { expect, it } from "vitest";
import { env } from "cloudflare:test";
import { createApiFixture } from "./api-fixture";
import { authenticator } from "./passkey-authenticator";

async function setup() {
  const mail: Array<{ to: string | string[]; subject: string; text?: string }> = [];
  const api = await createApiFixture((message) => mail.push(message));
  const original = await api.signIn("user");
  const emailToken = (address: string) => {
    const message = mail.filter((m) => [m.to].flat().includes(address) && m.text?.includes("#token=")).at(-1);
    const token = message?.text?.match(/#token=([a-zA-Z0-9_-]+)/)?.[1];
    if (!token) throw new Error("Missing email proof for test mailbox");
    return token;
  };
  function browser(seed?: Headers) {
    const headers = new Headers(seed);
    headers.set("origin", env.BETTER_AUTH_URL);
    headers.set("content-type", "application/json");
    async function call(path: string, body?: unknown, method = body === undefined ? "GET" : "POST") {
      const result = await api.request("/api/v1/auth/" + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const cookies = new Map(
        (headers.get("cookie") ?? "")
          .split("; ")
          .filter(Boolean)
          .map((v) => [v.split("=")[0], v]),
      );
      for (const set of (result.headers as Headers & { getSetCookie(): string[] }).getSetCookie()) {
        const pair = set.split(";")[0];
        const name = pair.split("=")[0];
        if (pair.endsWith("=")) cookies.delete(name);
        else cookies.set(name, pair);
      }
      headers.set("cookie", [...cookies.values()].join("; "));
      return result;
    }
    return { call, headers };
  }
  const current = browser(original);
  const { user } = await (await current.call("get-session")).json<{ user: { id: string; email: string } }>();
  const sudo = await current.call("security/challenge", { purpose: "sudo", password: "local-test-password" });
  expect(sudo.status).toBe(200);
  return { api, browser, current, emailToken, mail, user };
}

it("confirms both email addresses on another device and commits only in the original sudo session", async () => {
  const { current, browser, emailToken, user, mail } = await setup();
  const phone = browser();
  const newEmail = "new-" + user.id.toLowerCase() + "@example.test";
  const begin = await current.call("security/email-changes", { newEmail });
  expect(begin.status).toBe(200);
  const {
    data: { flowId },
  } = await begin.json<{ data: { flowId: string } }>();
  const old = emailToken(user.email);
  expect(await (await phone.call("email-proofs/preview", { token: old })).json()).toMatchObject({
    data: { targetEmail: newEmail },
  });
  expect(await (await current.call("flows/" + flowId)).json()).toMatchObject({
    data: { stage: "awaiting_old_email" },
  });
  expect((await phone.call("email-proofs/confirm", { token: old })).ok).toBe(true);
  const next = emailToken(newEmail);
  expect((await phone.call("email-proofs/confirm", { token: next })).ok).toBe(true);
  expect((await phone.call("security/email-changes/" + flowId + "/commit", {})).ok).toBe(false);
  const oldSession = browser(new Headers(current.headers));
  expect((await current.call("security/email-changes/" + flowId + "/commit", {})).status).toBe(200);
  expect(await (await oldSession.call("get-session")).json()).toBeNull();
  expect(await (await current.call("get-session")).json()).toMatchObject({
    user: { id: user.id, email: newEmail },
  });
  expect((await current.call("security/overview")).status).toBe(403);
  const notices = mail.filter((m) => m.subject.includes("更换了登录邮箱"));
  expect(notices).toHaveLength(1);
  expect([notices[0].to].flat()).toEqual([user.email]);
  expect(notices[0].text).toContain("support@cqu.moe");
  expect(notices[0].text).not.toContain(newEmail);
});

it("replacing a change-email application invalidates its proofs and shares the old mailbox cooldown", async () => {
  const { current, user, mail, emailToken } = await setup();
  const start = async (local: string) => {
    const res = await current.call("security/email-changes", { newEmail: local + "@example.test" });
    expect(res.status).toBe(200);
    return (await res.json<{ data: { flowId: string; resendAt: string } }>()).data;
  };
  const first = await start("first");
  const stale = emailToken(user.email);
  const second = await start("second");
  expect(second.resendAt).toBe(first.resendAt);
  expect((await current.call("email-proofs/preview", { token: stale })).ok).toBe(false);
  expect((await current.call("flows/" + first.flowId)).ok).toBe(false);
  const messageCount = () => mail.filter((m) => m.subject === "确认更换登录邮箱").length;
  await current.call("flows/" + second.flowId + "/resend", {});
  expect(messageCount()).toBe(1);
  await env.DATABASE.prepare(
    "UPDATE account_email_cooldown SET resendAt=0 WHERE recipient=? AND purpose='change_email'",
  )
    .bind(user.email)
    .run();
  expect((await current.call("flows/" + second.flowId + "/resend", {})).status).toBe(200);
  expect(messageCount()).toBe(2);
  expect(
    await (await current.call("email-proofs/preview", { token: emailToken(user.email) })).json(),
  ).toMatchObject({ data: { targetEmail: "second@example.test" } });
});

it("email and one code grant only registration of a replacement key on the requesting device", async () => {
  const { current, browser, emailToken, user } = await setup();
  const old = await authenticator();
  const options = await (
    await current.call("passkey/generate-register-options")
  ).json<{ challenge: string }>();
  const registered = await current.call("passkey/verify-registration", {
    response: await old.register(options.challenge),
  });
  expect(registered.status).toBe(200);
  const { backupCodes } = await registered.json<{ backupCodes: string[] }>();
  const unlock = await (
    await current.call("security/passkey/options", { purpose: "sudo" })
  ).json<{ challengeId: string; options: { challenge: string } }>();
  expect(
    (
      await current.call("security/passkey/complete", {
        challengeId: unlock.challengeId,
        response: await old.authenticate(unlock.options.challenge),
      })
    ).status,
  ).toBe(200);
  expect((await current.call("security/password", { confirm: true }, "DELETE")).status).toBe(200);
  const owner = browser();
  const phone = browser();
  const requested = await owner.call("passkey-recovery/requests", { email: user.email });
  expect(requested.status).toBe(200);
  const {
    data: { flowId },
  } = await requested.json<{ data: { flowId: string } }>();
  expect((await phone.call("email-proofs/confirm", { token: emailToken(user.email) })).status).toBe(200);
  expect((await phone.call("passkey-recovery/authorize", { flowId, code: backupCodes[0] })).ok).toBe(false);
  expect((await owner.call("passkey-recovery/authorize", { flowId, code: backupCodes[0] })).status).toBe(200);
  expect((await owner.call("security/overview")).status).toBe(401);
  expect(await (await owner.call("get-session")).json()).toBeNull();
  expect(
    await env.DATABASE.prepare("SELECT count(*) AS n FROM account_recovery_code WHERE userId=?")
      .bind(user.id)
      .first("n"),
  ).toBe(9);
  const fresh = await authenticator();
  const newOpts = await owner.call("passkey/generate-register-options?flowId=" + flowId);
  expect(newOpts.status).toBe(200);
  const { challenge } = await newOpts.json<{ challenge: string }>();
  const finished = await owner.call("passkey/verify-registration", {
    flowId,
    response: await fresh.register(challenge),
  });
  expect(finished.status).toBe(200);
  expect(await (await owner.call("get-session")).json()).toBeNull();
  expect(await (await current.call("get-session")).json()).toBeNull();
  const signIn = async (key: typeof old) => {
    const { challenge } = await (
      await owner.call("passkey/generate-authenticate-options")
    ).json<{ challenge: string }>();
    return owner.call("passkey/verify-authentication", { response: await key.authenticate(challenge) });
  };
  expect((await signIn(old)).ok).toBe(false);
  const success = await signIn(fresh);
  expect(success.status).toBe(200);
  expect((await success.json<{ backupCodes: string[] }>()).backupCodes).toHaveLength(10);
  expect(await (await owner.call("get-session")).json()).toMatchObject({ user: { id: user.id } });
});
