import { afterEach, describe, expect, it, vi } from "vitest";
import { createAuth } from "./auth";
import { createHistoricalAccount, createTestAuth, TEST_AUTH_ORIGIN } from "./test-utils/auth";
import { maintainSecurityEvents } from "./services/security-events";
import { processScheduleNotificationBatch } from "./queue/schedule-notifications";

describe("Auth email sender configuration", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it.each([
    { name: "unset default", configured: undefined, expected: "CQU Auth <noreply@auth.cqu.moe>" },
    { name: "empty fallback", configured: "", expected: "CQU Auth <noreply@auth.cqu.moe>" },
    { name: "whitespace fallback", configured: " \t\n ", expected: "CQU Auth <noreply@auth.cqu.moe>" },
    { name: "trusted override", configured: "受信任部署 <noreply@auth.cqu.moe>", expected: "受信任部署 <noreply@auth.cqu.moe>" },
    { name: "trimmed sender", configured: " 受信任部署 <noreply@auth.cqu.moe> \n", expected: "受信任部署 <noreply@auth.cqu.moe>" },
  ])("uses $name for registration proof and password reset mail", async ({ configured, expected }) => {
    const messages: { from: string; to: string; subject: string; authorization: string }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string, init: RequestInit) => {
      if (input !== "https://api.resend.com/emails" || init.method !== "POST") {
        throw new Error("Unexpected outbound request during Auth email test");
      }
      const { from, to, subject } = JSON.parse(init.body as string);
      messages.push({ from, to, subject, authorization: new Headers(init.headers).get("authorization")! });
      return Response.json({ id: "test-email" });
    }));

    const fixture = createTestAuth();
    const auth = createAuth({
      ...fixture.env,
      AUTH_EMAIL_FROM: configured,
    }, new Request(TEST_AUTH_ORIGIN));
    const post = (path: string, body: Record<string, string>) => auth.handler(
      new Request(`${TEST_AUTH_ORIGIN}/api/v1/auth${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: TEST_AUTH_ORIGIN },
        body: JSON.stringify(body),
      }),
    );
    try {
      fixture.database.prepare("INSERT OR REPLACE INTO entitlement_config(key,value) VALUES ('invitation_required','0')").run();
      const signup = await post("/registration/requests", { email: "sender-test@example.com" });
      expect(signup.status).toBe(200);
      await createHistoricalAccount(auth, { email: "sender-test@example.com", password: "synthetic-password-test", name: "Sender Test", emailVerified: false });
      fixture.database.exec("UPDATE user SET emailVerified=1 WHERE email='sender-test@example.com'");
      const reset = await post("/request-password-reset", { email: "sender-test@example.com" });
      expect(reset.status).toBe(200);
      expect(messages).toEqual([
        {
          from: expected,
          to: "sender-test@example.com",
          subject: "确认注册邮箱",
          authorization: "Bearer re_test_placeholder",
        },
        {
          from: expected,
          to: "sender-test@example.com",
          subject: "重置密码 - CQU Auth",
          authorization: "Bearer re_test_placeholder",
        },
      ]);
    } finally {
      fixture.close();
    }
  });

  it("reports password reset delivery failure when Resend returns an error", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string, init: RequestInit) => {
      if (input !== "https://api.resend.com/emails" || init.method !== "POST") {
        throw new Error("Unexpected outbound request during Auth email test");
      }
      const body = JSON.parse(init.body as string);
      if (body.subject.includes("重置密码")) {
        return Response.json({
          name: "validation_error",
          statusCode: 422,
          message: "invalid sender",
        }, { status: 422 });
      }
      return Response.json({ data: { id: "test-email" }, error: null });
    }));

    const fixture = createTestAuth();
    const auth = createAuth(fixture.env, new Request(TEST_AUTH_ORIGIN));
    try {
      await createHistoricalAccount(auth, { email: "resend-failure@example.com", password: "synthetic-password-test", name: "Resend Failure", emailVerified: false });
      fixture.database.exec("UPDATE user SET emailVerified=1 WHERE email='resend-failure@example.com'");

      const reset = await auth.handler(new Request(`${TEST_AUTH_ORIGIN}/api/v1/auth/request-password-reset`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: TEST_AUTH_ORIGIN },
        body: JSON.stringify({ email: "resend-failure@example.com" }),
      }));
      expect(reset.status).toBe(503);
      expect(await reset.json()).toMatchObject({ code: "EMAIL_DELIVERY_FAILED" });
    } finally {
      fixture.close();
    }
  });

  it("delivers security event notices through the shared sender with idempotency", async () => {
    const messages: { from: string; to: string; subject: string; idempotencyKey: string | null }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string, init: RequestInit) => {
      if (input !== "https://api.resend.com/emails" || init.method !== "POST") {
        throw new Error("Unexpected outbound request during Auth email test");
      }
      const { from, to, subject } = JSON.parse(init.body as string);
      messages.push({
        from,
        to,
        subject,
        idempotencyKey: new Headers(init.headers).get("idempotency-key"),
      });
      return Response.json({ id: "test-security-event" });
    }));

    const fixture = createTestAuth();
    fixture.env.AUTH_EMAIL_FROM = " 受信任部署 <noreply@auth.cqu.moe> ";
    const auth = createAuth(fixture.env, new Request(TEST_AUTH_ORIGIN));
    try {
      await createHistoricalAccount(auth, { email: "security-notice@example.com", password: "synthetic-password-test", name: "Security Notice", emailVerified: false });
      const user = fixture.database.prepare("SELECT id FROM user WHERE email='security-notice@example.com'").get() as { id: string };
      fixture.database.prepare(
        `INSERT INTO account_security_event
        (id, targetId, actorId, type, outcome, createdAt, recipient, detail, browserName, ip, nextAttemptAt)
        VALUES ('event-1', ?, ?, 'password_changed', 'success', ?, 'security-notice@example.com', NULL, NULL, NULL, 0)`,
      ).run(user.id, user.id, new Date().toISOString());

      await maintainSecurityEvents(fixture.env);

      expect(messages).toEqual([
        {
          from: "受信任部署 <noreply@auth.cqu.moe>",
          to: "security-notice@example.com",
          subject: "账号安全提醒 · 修改了登录密码",
          idempotencyKey: "account-security/event-1",
        },
      ]);
      expect(fixture.database.prepare("SELECT recipient FROM account_security_event WHERE id='event-1'").get())
        .toEqual({ recipient: null });
    } finally {
      fixture.close();
    }
  });

  it("builds auth without its mail key and rejects delivery even with a legacy ambient key", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_legacy_fixture");
    const send = vi.fn(async () => Response.json({ id: "unexpected-delivery" }));
    vi.stubGlobal("fetch", send);

    const fixture = createTestAuth();
    const env = { ...fixture.env, AUTH_RESEND_API_KEY: "" };
    try {
      const auth = createAuth(env, new Request(TEST_AUTH_ORIGIN));
      fixture.database.prepare("INSERT OR REPLACE INTO entitlement_config(key,value) VALUES ('invitation_required','0')").run();
      const signup = await auth.handler(new Request(`${TEST_AUTH_ORIGIN}/api/v1/auth/registration/requests`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: TEST_AUTH_ORIGIN },
        body: JSON.stringify({ email: "missing-key@example.com" }),
      }));
      expect(signup.status).toBe(503);
      expect(await signup.json()).toMatchObject({ code: "EMAIL_DELIVERY_FAILED" });
      expect(send).not.toHaveBeenCalled();
    } finally {
      fixture.close();
    }
  });

  it("rejects a notification batch without its dedicated Schedule key", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_legacy_fixture");
    const fixture = createTestAuth();
    const batch: MessageBatch = {
      queue: "schedule-notifications", messages: [],
      metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
      ackAll: vi.fn(), retryAll: vi.fn(),
    };
    try {
      await expect(processScheduleNotificationBatch(batch, {
        ...fixture.env, SCHEDULE_RESEND_API_KEY: "",
      })).rejects.toThrow();
    } finally {
      fixture.close();
    }
  });
});
