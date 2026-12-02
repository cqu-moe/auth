import { expect, it } from "vitest";
import { env } from "cloudflare:test";
import { createApiFixture } from "./api-fixture";
import { authenticator } from "./passkey-authenticator";

async function setup() {
const mail: Array<{ to: string | string[]; subject: string; text?: string; html?: string }> = [];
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
  await env.DATABASE.prepare("INSERT INTO user_entitlement(user_id,subsystem,capability,value) VALUES(?,?,?,?)")
    .bind(user.id, "example", "retained-capability", "true").run();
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
  expect(notices[0].html).toContain("账号安全提醒");
  expect(notices[0].html).toContain(">新邮箱为 n***@example.test。<");
  expect(notices[0].html).not.toContain(`>${newEmail}<`);
  expect(notices[0].html).not.toContain("/settings/security/");
  const proof = mail.find((m) => m.subject === "确认更换登录邮箱" && [m.to].flat().includes(newEmail));
  expect(proof?.html).toContain("确认更换登录邮箱");
  expect(proof?.html).toContain("这是新邮箱的确认步骤");
  expect(proof?.html).not.toContain("拟换入的新邮箱");
  expect(proof?.html).toContain('class="email-button"');
  const oldMailboxProof = mail.find((m) => m.subject === "确认更换登录邮箱" && [m.to].flat().includes(user.email));
  expect(oldMailboxProof?.html).toContain("拟换入的新邮箱");
  expect(oldMailboxProof?.html).toContain(`>${newEmail}<`);
  expect(oldMailboxProof?.html).toContain("新邮箱还会收到一封确认邮件");

  await env.DATABASE.prepare("INSERT OR REPLACE INTO entitlement_config(key,value) VALUES('invitation_required','0')").run();
  const newOwner = browser();
  const application = await newOwner.call("registration/requests", { email: user.email });
  const { data } = await application.json<{ data: { flowId: string } }>();
  expect((await newOwner.call("email-proofs/confirm", { token: emailToken(user.email) })).status).toBe(200);
  expect((await newOwner.call("sign-up/email", { flowId: data.flowId, email: user.email, password: "different-fixture-password", name: "New owner" })).ok).toBe(true);
  const registered = await (await newOwner.call("get-session")).json<{ user: { id: string } }>();
  expect(registered.user.id).not.toBe(user.id);
  const retained = await env.DATABASE.prepare("SELECT user_id FROM user_entitlement WHERE subsystem='example' AND capability='retained-capability'").all();
  expect(retained.results).toEqual([{ user_id: user.id }]);
});

it("replacing a change-email application invalidates its proofs and shares the old mailbox cooldown", async () => {
  const { current, user, mail, emailToken } = await setup();
  const start = async (local: string) => {
    const res = await current.call("security/email-changes", { newEmail: local + "@example.test" });
    expect(res.status).toBe(200);
    return (await res.json<{ data: { flowId: string; resendAt: string; emailSent: boolean } }>()).data;
  };
  const first = await start("first");
  const stale = emailToken(user.email);
  const second = await start("second");
  expect(first.emailSent).toBe(true);
  expect(second.emailSent).toBe(false);
  expect(await (await current.call("flows/" + second.flowId)).json()).toMatchObject({ data: { emailSent: false } });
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
  const resent = await current.call("flows/" + second.flowId + "/resend", {});
  expect(resent.status).toBe(200);
  expect(await resent.json()).toMatchObject({ data: { emailSent: true } });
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
  owner.headers.set("x-auth-return-to", encodeURIComponent("/settings/cqu"));
  const requested = await owner.call("passkey-recovery/requests", { email: user.email });
  expect(requested.status).toBe(200);
  const { data: { flowId, emailSent } } = await requested.json<{ data: { flowId: string; emailSent: boolean } }>();
  expect(emailSent).toBe(true);
  const repeat = await owner.call("passkey-recovery/requests", { email: user.email });
  const { data: second } = await repeat.json<{ data: { flowId: string; emailSent: boolean } }>();
  expect(second.emailSent).toBe(false);
  expect(await (await owner.call("flows/" + second.flowId)).json()).toMatchObject({ data: { emailSent: false } });
  const confirmation = await phone.call("email-proofs/confirm", { token: emailToken(user.email) });
  expect(confirmation.status).toBe(200);
  expect(await confirmation.json()).toEqual({ data: { stage: "email_verified", continueAt: "original_browser" } });
  expect((await phone.call("passkey-recovery/authorize", { flowId, recoveryCode: backupCodes[0] })).ok).toBe(false);
  expect((await owner.call("passkey-recovery/authorize", { flowId, recoveryCode: backupCodes[0] })).status).toBe(200);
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

it("binds registration proofs to one application and keeps the link after five wrong codes", async () => {
  const { browser, emailToken, mail } = await setup();
  const email = "flow-proof@example.test";
  await env.DATABASE.prepare("INSERT OR REPLACE INTO entitlement_config(key,value) VALUES('invitation_required','0')").run();
  const original = browser();
  const other = browser();
  const application = await original.call("registration/requests", { email });
  const { data: { flowId, expiresAt } } = await application.json<{ data: { flowId: string; expiresAt: string } }>();
  expect(await (await original.call("entry/resume?from=register")).json()).toEqual({ data: { next: "registration", flowId } });
  expect(await (await other.call("entry/resume?from=register")).json()).toEqual({ data: { next: "login" } });
  expect(Date.parse(expiresAt) - Date.now()).toBeGreaterThan(1790_000);
  expect(Date.parse(expiresAt) - Date.now()).toBeLessThanOrEqual(1800_000);
  const token = emailToken(email);
  const code = mail.findLast(m => [m.to].flat().includes(email))?.text?.match(/验证码 ([A-Z0-9]{8})/)?.[1];
  if (!code) throw new Error("Missing registration code");
  expect((await other.call("email-proofs/confirm", { token })).status).toBe(403);
  expect((await other.call("email-proofs/confirm", { flowId, code })).status).toBe(400);
  for (let i = 0; i < 5; i++) {
    expect((await original.call("email-proofs/confirm", { flowId, code: code === "00000000" ? "11111111" : "00000000" })).status).toBe(400);
  }
  expect((await original.call("email-proofs/confirm", { flowId, code })).status).toBe(400);
  expect((await original.call("email-proofs/confirm", { token })).status).toBe(200);
  const verified = await (await original.call("flows/" + flowId)).json<{ data: { expiresAt: string } }>();
  expect(Date.parse(verified.data.expiresAt) - Date.now()).toBeGreaterThan(86_390_000);
  expect(Date.parse(verified.data.expiresAt) - Date.now()).toBeLessThanOrEqual(86_400_000);
  await env.DATABASE.prepare("UPDATE account_flow SET expiresAt=0 WHERE id=?").bind(flowId).run();
  expect((await original.call("sign-up/email", { flowId, email, password: "qualified-registration-phrase", name: "User" })).status).toBe(400);
  expect(await env.DATABASE.prepare("SELECT id FROM user WHERE email=?").bind(email).first()).toBeNull();
});

it("commits one credential, one session and the invitation once across two verified registration browsers", async () => {
  const { browser, emailToken } = await setup();
  const email = "race-register@example.test";
  const password = "qualified-registration-phrase";
  await env.DATABASE.prepare("INSERT INTO registration_invitation(code,created_by,expires_at) VALUES('ABCDEFGH','fixture','2099-01-01')").run();
  const start = async () => {
    const owner = browser();
    const response = await owner.call("registration/requests", { email, invitationCode: "ABCDEFGH" });
    const { data: { flowId } } = await response.json<{ data: { flowId: string } }>();
    expect((await owner.call("email-proofs/confirm", { token: emailToken(email) })).status).toBe(200);
    return { owner, flowId };
  };
  const first = await start();
  await env.DATABASE.prepare("UPDATE account_email_cooldown SET resendAt=0 WHERE recipient=?").bind(email).run();
  const second = await start();
  const options = await second.owner.call("passkey/generate-register-options?flowId=" + second.flowId);
  const { challenge } = await options.json<{ challenge: string }>();
  const key = await authenticator();
  const credential = await key.register(challenge);
  const results = await Promise.all([
    first.owner.call("sign-up/email", { flowId: first.flowId, email, password, name: "Owner" }),
    second.owner.call("passkey/verify-registration", { flowId: second.flowId, response: credential }),
  ]);
  expect(results.filter(response => response.ok)).toHaveLength(1);
  const sessions = [];
  for (const { owner } of [first, second]) sessions.push(await (await owner.call("get-session")).json());
  expect(sessions.filter(Boolean)).toHaveLength(1);
  const { id } = await env.DATABASE.prepare("SELECT id FROM user WHERE email=?").bind(email).first<{id: string}>() ?? {};
  expect(await env.DATABASE.prepare("SELECT used_by_user_id FROM registration_invitation WHERE code='ABCDEFGH'").first("used_by_user_id")).toBe(id);
  expect(await env.DATABASE.prepare("SELECT (SELECT count(*) FROM passkey WHERE userId=?) + (SELECT count(*) FROM account WHERE userId=?) AS n").bind(id,id).first("n")).toBe(1);
  expect(await env.DATABASE.prepare("SELECT count(*) AS n FROM session WHERE userId=?").bind(id).first("n")).toBe(1);
});
