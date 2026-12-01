import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestAuth, cookieFromHeaders, TEST_AUTH_ORIGIN } from "./test-utils/auth";
import { softwareAuthenticator } from "./test-utils/webauthn";
import * as breachApi from "./services/pwned-passwords";
import type { PublicKeyCredentialCreationOptionsJSON } from "@simplewebauthn/server";

const sendEmail = vi.hoisted(() => vi.fn(async () => ({ data: { id: "mail-1" }, error: null })));
vi.mock("resend", () => ({
  Resend: class {
    emails = { send: sendEmail };
  },
}));

const testPassword = "correct-horse-battery-staple-128";
const studentPreset = JSON.stringify([{ subsystem: "calendar", capability: "sync", value: "1" }]);

type Fixture = ReturnType<typeof createTestAuth>;

function fixture() {
  vi.spyOn(breachApi, "passwordIsCompromised").mockResolvedValue(false);
  const created = createTestAuth();
  created.database.exec("INSERT INTO entitlement_config(key,value) VALUES ('invitation_required','0')");
  // A preset that exists only for this test, so a seeded one is never shadowed.
  created.database
    .prepare("INSERT INTO entitlement_preset(name,items) VALUES ('test-registration',?)")
    .run(studentPreset);
  return created;
}

async function post(auth: Fixture["auth"], path: string, body: unknown, cookie = "") {
  return auth.handler(
    new Request(TEST_AUTH_ORIGIN + "/api/v1/auth" + path, {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin: TEST_AUTH_ORIGIN },
      body: JSON.stringify(body),
    }),
  );
}

async function startRegistration(auth: Fixture["auth"], email: string, invitationCode?: string) {
  const response = await post(auth, "/registration/requests", { email, ...(invitationCode ? { invitationCode } : {}) });
  expect(response.status, await response.clone().text()).toBe(200);
  const { data } = (await response.json()) as { data: { flowId: string; stage: string } };
  expect(data.stage).toBe("awaiting_email");
  return { flowId: data.flowId, cookie: cookieFromHeaders(response.headers) };
}

/** The code the last registration mail carried, read from the fake mailbox. */
function mailedCode() {
  const text = sendEmail.mock.calls.at(-1)?.[0]?.text as string | undefined;
  const code = text?.match(/原注册页面输入验证码 ([A-Z0-9]{8})/)?.[1];
  if (!code) throw new Error("registration mail did not carry a code");
  return code;
}

async function verifyInBrowser(auth: Fixture["auth"], flow: { flowId: string; cookie: string }, code = mailedCode()) {
  const response = await post(auth, "/email-proofs/confirm", { flowId: flow.flowId, code }, flow.cookie);
  expect(response.status, await response.clone().text()).toBe(200);
  return flow.cookie;
}

async function completePassword(auth: Fixture["auth"], input: {
  flowId: string; cookie: string; email: string; password?: string; name?: string; invitationCode?: string;
}) {
  return post(auth, "/sign-up/email", {
    flowId: input.flowId,
    email: input.email,
    name: input.name ?? "Synthetic User",
    password: input.password ?? testPassword,
    ...(input.invitationCode ? { invitationCode: input.invitationCode } : {}),
  }, input.cookie);
}

async function passkeyOptions(auth: Fixture["auth"], flow: { flowId: string; cookie: string }) {
  const response = await auth.handler(
    new Request(TEST_AUTH_ORIGIN + "/api/v1/auth/passkey/generate-register-options?flowId=" + flow.flowId, {
      headers: { cookie: flow.cookie, origin: TEST_AUTH_ORIGIN },
    }),
  );
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as PublicKeyCredentialCreationOptionsJSON;
}

function userRow(fixture: Fixture, email: string) {
  return fixture.database.prepare("SELECT id,emailVerified FROM user WHERE email=?").get(email) as
    | { id: string; emailVerified: number }
    | undefined;
}

describe("verified email registration", () => {
  afterEach(() => sendEmail.mockClear());

  it("creates the account only after the original browser proves the mailbox", async () => {
    const { auth, database } = fixture();
    const email = "password@example.test";

    const before = await completePassword(auth, { flowId: "missing", cookie: "", email });
    expect(before.status).toBe(400);
    expect(before.headers.get("set-cookie")).toBeNull();
    expect(database.prepare("SELECT count(*) AS n FROM user").get()).toEqual({ n: 0 });

    const flow = await startRegistration(auth, email);
    const unverified = await completePassword(auth, { ...flow, email });
    expect(unverified.status).toBe(409);
    expect(((await unverified.json()) as { code: string }).code).toBe("EMAIL_NOT_VERIFIED");

    await verifyInBrowser(auth, flow);
    const response = await completePassword(auth, { ...flow, email });
    expect(response.status, await response.clone().text()).toBe(200);
    const body = (await response.json()) as { token: string | null; user: { id: string; emailVerified: boolean } };
    expect(body.token).toBeNull();
    expect(body.user).toMatchObject({ email, emailVerified: true });

    // The account id was reserved with the application.
    const user = userRow({ auth, database }, email)!;
    expect(user.emailVerified).toBe(1);
    expect(database.prepare("SELECT stage FROM account_flow WHERE id=?").get(flow.flowId))
      .toEqual({ stage: "completed" });

    const session = await auth.handler(
      new Request(TEST_AUTH_ORIGIN + "/api/v1/auth/get-session", {
        headers: { cookie: cookieFromHeaders(response.headers), origin: TEST_AUTH_ORIGIN },
      }),
    );
    expect(((await session.json()) as { user?: { id: string } }).user?.id).toBe(user.id);
    expect(database.prepare("SELECT count(*) AS n FROM passkey WHERE userId=?").get(user.id)).toEqual({ n: 0 });
  });

  it("rejects a short or exposed password and leaves the application usable", async () => {
    const { auth, database } = fixture();
    const email = "weak@example.test";
    const flow = await startRegistration(auth, email);
    await verifyInBrowser(auth, flow);

    const short = await completePassword(auth, { ...flow, email, password: "short-password" });
    expect(short.status).toBe(400);
    expect(((await short.json()) as { code: string }).code).toBe("PASSWORD_TOO_SHORT");

    const breachCheck = vi.mocked(breachApi.passwordIsCompromised);
    breachCheck.mockResolvedValue(true);
    const exposed = await completePassword(auth, { ...flow, email });
    expect(exposed.status).toBe(400);
    expect(((await exposed.json()) as { code: string }).code).toBe("PASSWORD_COMPROMISED");
    expect(userRow({ auth, database }, email)).toBeUndefined();
    breachCheck.mockResolvedValue(false);
    // A refused password did not spend the application.
    expect((await completePassword(auth, { ...flow, email })).status).toBe(200);
  });

  it("checks the invitation before mailing and re-checks it in the commit batch", async () => {
    const { auth, database } = fixture();
    database.exec("UPDATE entitlement_config SET value='1' WHERE key='invitation_required'");

    const refused = await post(auth, "/registration/requests", { email: "invited@example.test" });
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { code: string }).code).toBe("INVITATION_REQUIRED");
    expect(sendEmail).not.toHaveBeenCalled();

    database.exec(
      "INSERT INTO registration_invitation(code,created_by,expires_at,preset) VALUES ('ABCDEFGH','owner','2099-01-01T00:00:00.000Z','test-registration')",
    );

    const flow = await startRegistration(auth, "invited@example.test", "abcdefgh");
    await verifyInBrowser(auth, flow);

    // Revoked after the mail: the guard must refuse the whole batch.
    database.exec("UPDATE registration_invitation SET revoked_at='2026-01-01T00:00:00.000Z' WHERE code='ABCDEFGH'");
    const revoked = await completePassword(auth, { ...flow, email: "invited@example.test", invitationCode: "ABCDEFGH" });
    expect(revoked.status).toBe(409);
    expect(((await revoked.json()) as { code: string }).code).toBe("INVALID_INVITATION");
    expect(userRow({ auth, database }, "invited@example.test")).toBeUndefined();

    // Restored, then consumed exactly once with the preset it names.
    database.exec("UPDATE registration_invitation SET revoked_at=NULL WHERE code='ABCDEFGH'");
    const done = await completePassword(auth, { ...flow, email: "invited@example.test", invitationCode: "ABCDEFGH" });
    expect(done.status, await done.clone().text()).toBe(200);
    const user = userRow({ auth, database }, "invited@example.test")!;
    expect(database.prepare("SELECT used_by_user_id FROM registration_invitation WHERE code='ABCDEFGH'").get())
      .toEqual({ used_by_user_id: user.id });
    expect(database.prepare("SELECT subsystem,capability,value FROM user_entitlement WHERE user_id=?").all(user.id))
      .toEqual([{ subsystem: "calendar", capability: "sync", value: "1" }]);
  });

  it("applies the current preset when it changed between the page and the submit", async () => {
    const { auth, database } = fixture();
    database.exec("INSERT INTO entitlement_config(key,value) VALUES ('default_preset','test-registration')");

    const email = "preset@example.test";
    const flow = await startRegistration(auth, email);
    await verifyInBrowser(auth, flow);

    // Simulate an administrator editing the preset while the form is open.
    const readBefore = database.prepare("SELECT items FROM entitlement_preset WHERE name='test-registration'").get();
    expect(readBefore).toBeTruthy();
    database.prepare("UPDATE entitlement_preset SET items=? WHERE name='test-registration'")
      .run(JSON.stringify([{ subsystem: "calendar", capability: "sync", value: "1" }, { subsystem: "calendar", capability: "read", value: "1" }]));

    // The submit re-reads the preset, so it applies the new content and the
    // guard, which compares the same read, still commits.
    const response = await completePassword(auth, { ...flow, email });
    expect(response.status, await response.clone().text()).toBe(200);
    const user = userRow({ auth, database }, email)!;
    expect(database.prepare("SELECT count(*) AS n FROM user_entitlement WHERE user_id=?").get(user.id))
      .toEqual({ n: 2 });
  });

  it("only the first of two verified applications for one address completes", async () => {
    const { auth, database } = fixture();
    const email = "race@example.test";
    const first = await startRegistration(auth, email);
    await verifyInBrowser(auth, first);
    database.prepare("UPDATE account_email_cooldown SET resendAt=0 WHERE recipient=?").run(email);
    const second = await startRegistration(auth, email);
    expect((await completePassword(auth, { ...second, email })).status).toBe(409);

    await verifyInBrowser(auth, second);
    const winner = await completePassword(auth, { ...first, email });
    expect(winner.status, await winner.clone().text()).toBe(200);
    const loser = await completePassword(auth, { ...second, email });
    expect(loser.status).toBe(400);
    expect(((await loser.json()) as { code: string }).code).toBe("FLOW_EXPIRED");
    expect(database.prepare("SELECT count(*) AS n FROM user WHERE email=?").get(email)).toEqual({ n: 1 });
    expect(database.prepare("SELECT count(*) AS n FROM account WHERE providerId='credential'").get()).toEqual({ n: 1 });
    expect(database.prepare("SELECT count(*) AS n FROM session").get()).toEqual({ n: 1 });
    expect(database.prepare("SELECT count(*) AS n FROM account_flow WHERE email=? AND stage='completed'").get(email))
      .toEqual({ n: 2 });
    expect(database.prepare("SELECT count(*) AS n FROM account_flow WHERE email=? AND stage='email_verified'").get(email))
      .toEqual({ n: 0 });
  });

  it("keeps another browser out of the application", async () => {
    const { auth, database } = fixture();
    const email = "takeover@example.test";
    const { flowId } = await startRegistration(auth, email);

    const status = await auth.handler(
      new Request(TEST_AUTH_ORIGIN + "/api/v1/auth/flows/" + flowId, { headers: { origin: TEST_AUTH_ORIGIN } }),
    );
    expect(status.status).toBe(400);
    expect((await completePassword(auth, { flowId, cookie: "", email })).status).toBe(400);
    expect(userRow({ auth, database }, email)).toBeUndefined();
  });

  it("does not let an expired application complete and keeps the global revision", async () => {
    const { auth, database } = fixture();
    const email = "expired@example.test";
    const flow = await startRegistration(auth, email);
    await verifyInBrowser(auth, flow);
    const revisionBefore = database.prepare("SELECT revision FROM auth_model_revision WHERE id=1").get();

    // Expired in the database only: the guard must use the transaction clock.
    database.prepare("UPDATE account_flow SET expiresAt=? WHERE id=?").run(Date.now() - 1000, flow.flowId);
    const expired = await completePassword(auth, { ...flow, email });
    expect(expired.status).toBe(400);
    expect(userRow({ auth, database }, email)).toBeUndefined();
    expect(database.prepare("SELECT revision FROM auth_model_revision WHERE id=1").get()).toEqual(revisionBefore);
  });

  it("registers a Passkey-only account whose user handle is the account id", async () => {
    const { auth, database } = fixture();
    const email = "passkey@example.test";
    const authenticator = softwareAuthenticator(TEST_AUTH_ORIGIN, "localhost");
    const flow = await startRegistration(auth, email);

    const early = await auth.handler(
      new Request(TEST_AUTH_ORIGIN + "/api/v1/auth/passkey/generate-register-options?flowId=" + flow.flowId, {
        headers: { cookie: flow.cookie, origin: TEST_AUTH_ORIGIN },
      }),
    );
    expect(early.status).toBe(409);

    await verifyInBrowser(auth, flow);
    const firstOptions = await passkeyOptions(auth, flow);
    const secondOptions = await passkeyOptions(auth, flow);
    expect(secondOptions.challenge).not.toBe(firstOptions.challenge);
    // A new challenge for the same application keeps the same user handle.
    expect(secondOptions.user.id).toBe(firstOptions.user.id);

    // The browser asks again and uses the newest challenge; the older one is dead.
    const stale = await post(auth, "/passkey/verify-registration", {
      flowId: flow.flowId,
      response: authenticator.registration(firstOptions.challenge),
    }, flow.cookie);
    expect(stale.status).toBe(400);
    expect(((await stale.json()) as { code: string }).code).toBe("PASSKEY_VERIFICATION_FAILED");

    const other = softwareAuthenticator(TEST_AUTH_ORIGIN, "localhost");
    const foreign = await post(auth, "/passkey/verify-registration", {
      flowId: flow.flowId,
      response: other.registration(secondOptions.challenge),
    }, "");
    expect(foreign.status).toBe(400);
    expect(userRow({ auth, database }, email)).toBeUndefined();

    // A cancelled ceremony leaves the application open for a retry.
    const verify = (options: PublicKeyCredentialCreationOptionsJSON) =>
      post(auth, "/passkey/verify-registration", {
        flowId: flow.flowId,
        name: "My Mac",
        response: authenticator.registration(options.challenge),
      }, flow.cookie);
    const response = await verify(await passkeyOptions(auth, flow));
    expect(response.status, await response.clone().text()).toBe(200);
    const body = (await response.json()) as { verified: boolean; backupCodes: string[]; user: { id: string; email: string } };
    expect(body.verified).toBe(true);
    expect(body.backupCodes).toHaveLength(10);

    const user = userRow({ auth, database }, email)!;
    expect(body.user.id).toBe(user.id);
    // The handle inside the credential is the id of the account it belongs to.
    const handle = Buffer.from(secondOptions.user.id, "base64url").toString("utf8");
    expect(handle).toBe(user.id);
    expect(database.prepare("SELECT name FROM passkey WHERE userId=? AND credentialID=?").get(user.id, authenticator.credentialId))
      .toEqual({ name: "My Mac" });
    expect(database.prepare("SELECT count(*) AS n FROM account WHERE userId=?").get(user.id)).toEqual({ n: 0 });
    expect(database.prepare("SELECT count(*) AS n FROM account_recovery_code WHERE userId=?").get(user.id)).toEqual({ n: 10 });
    expect(database.prepare("SELECT count(*) AS n FROM account_security_event WHERE targetId=? AND type='passkey_added'").get(user.id))
      .toEqual({ n: 1 });

    const cookies = cookieFromHeaders(response.headers);
    const marker = cookies.split("; ").find(pair => pair.includes("browser_notice="));
    expect(marker).toBeTruthy();
    const countNotices = () => database.prepare(
      "SELECT COUNT(*) AS n FROM account_security_event WHERE targetId=? AND type='new_browser'"
    ).get(user.id);
    expect(countNotices()).toEqual({ n: 1 });
    expect((await post(auth, "/sign-out", {}, cookies)).status).toBe(200);

    // The same challenge cannot be replayed.
    const replay = await verify(secondOptions);
    expect(replay.status).toBe(400);
    expect(database.prepare("SELECT count(*) AS n FROM user WHERE email=?").get(email)).toEqual({ n: 1 });

    // The account can sign in on its own with the key.
    const options = await auth.handler(new Request(TEST_AUTH_ORIGIN + "/api/v1/auth/passkey/generate-authenticate-options"));
    expect(options.status).toBe(200);
    const { challenge } = (await options.json()) as { challenge: string };
    const signedIn = await post(auth, "/passkey/verify-authentication", {
      response: authenticator.assertion(challenge),
    }, [marker, cookieFromHeaders(options.headers)].join("; "));
    expect(countNotices()).toEqual({ n: 1 });
    expect(signedIn.status, await signedIn.clone().text()).toBe(200);
    expect(cookieFromHeaders(signedIn.headers)).toContain("session_token");
  });
});
