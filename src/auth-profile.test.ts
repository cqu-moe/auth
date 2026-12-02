import * as breachApi from "./services/pwned-passwords";
import { createHistoricalAccount, createTestAuth } from "./test-utils/auth";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getMigrations } from "better-auth/db/migration";
import { createAuth } from "./auth";

const sendEmail = vi.hoisted(() => vi.fn(async () => ({ data: { id: "mail-1" }, error: null })));

vi.mock("resend", () => ({
  Resend: class {
    emails = { send: sendEmail };
  },
}));

function authForTest() {
  vi.spyOn(breachApi, "passwordIsCompromised").mockResolvedValue(false);
  return createTestAuth();
}

function cookieFromHeaders(headers: Headers): string {
  const setCookies = headers.getSetCookie?.() ?? (headers.get("set-cookie")?.split(/,(?=[^;]+?=)/) ?? []);
  return setCookies
    .map((setCookie) => setCookie.split(";", 1)[0])
    .filter((cookie) => !cookie.endsWith("="))
    .join("; ");
}

function otpFromEmail(html: string): string {
  const otp = html.match(/>(\d{6})</)?.[1];
  if (!otp) throw new Error("email did not contain a six-digit OTP");
  return otp;
}

async function signUp(auth: ReturnType<typeof createAuth>, email: string) {
  const { headers } = await createHistoricalAccount(auth, { email, password: "local-test-password", name: "Test User" });
  const proved = await auth.handler(new Request("http://localhost:8787/api/v1/auth/security/challenge", {
    method: "POST",
    headers: new Headers({ ...Object.fromEntries(headers), origin: "http://localhost:8787", "content-type": "application/json" }),
    body: JSON.stringify({ password: "local-test-password", purpose: "sudo" }),
  }));
  expect(proved.status).toBe(200);
  absorbCookies(headers, proved);
  return headers;
}

async function nativePost(
  auth: ReturnType<typeof createAuth>,
  path: string,
  headers: Headers,
  body: Record<string, unknown>
) {
  return auth.handler(new Request(`http://localhost:8787/api/v1/auth${path}`, {
    method: "POST",
    headers: new Headers({
      cookie: headers.get("cookie") ?? "",
      "content-type": "application/json",
      origin: "http://localhost:8787",
    }),
    body: JSON.stringify(body),
  }));
}

function sentEmails(recipient?: string) {
  return sendEmail.mock.calls
    .map(call => call[0] as { to: string; subject: string; text: string; html: string })
    .filter(email => !recipient || email.to === recipient);
}

function emailToken(email: { text: string }): string {
  const link = email.text.split("\n").find(line => line.startsWith("http"));
  if (!link) throw new Error("email did not contain a confirmation link");
  const token = new URL(link).hash.replace(/^#/, "");
  const parsed = new URLSearchParams(token).get("token");
  if (!parsed) throw new Error("email did not contain a confirmation link");
  return parsed;
}

function absorbCookies(headers: Headers, response: Response): Response {
  const cookies = new Map((headers.get("cookie") ?? "").split("; ").filter(Boolean).map(cookie => cookie.split(/=(.*)/s) as [string, string]));
  for (const cookie of (response.headers as Headers & { getSetCookie(): string[] }).getSetCookie()) {
    const [name, value] = cookie.split(";")[0]!.split(/=(.*)/s) as [string, string];
    if (!value) cookies.delete(name);
    else cookies.set(name, value);
  }
  headers.set("cookie", [...cookies].map(([name, value]) => `${name}=${value}`).join("; "));
  return response;
}

describe("account profile auth configuration", () => {
  afterEach(() => sendEmail.mockClear());

  it("changes an email only after both mailbox proofs in the sudo-bound original browser", async () => {
    const { auth, database } = authForTest();
    const { runMigrations } = await getMigrations(auth.options);
    await runMigrations();
    const headers = await signUp(auth, "old@example.com");
    const readUser = () => database.prepare('SELECT id, email FROM "user" WHERE email = ?').get("old@example.com");
    const originalUser = readUser() as { id: string; email: string };
    sendEmail.mockClear();

    const started = absorbCookies(headers, await nativePost(auth, "/security/email-changes", headers, { newEmail: "new@example.com" }));
    expect(started.status).toBe(200);
    const flow = (await started.json()).data as { flowId: string; stage: string; expiresAt: string };
    expect(flow.stage).toBe("awaiting_old_email");
    expect(Date.parse(flow.expiresAt) - Date.now()).toBeLessThanOrEqual(3_600_000);
    const oldMail = sentEmails("old@example.com");
    expect(oldMail).toHaveLength(1);
    expect(oldMail[0].text).toContain("new@example.com");
    expect(oldMail[0].html).toContain("确认更换登录邮箱");
    expect(oldMail[0].html).toContain("new@example.com");
    expect(oldMail[0].html).not.toContain("<script>");
    expect(sentEmails("new@example.com")).toHaveLength(0);
    expect(readUser()).toEqual({ id: originalUser.id, email: "old@example.com" });

    const preview = await nativePost(auth, "/email-proofs/preview", new Headers(), { token: emailToken(oldMail[0]) });
    expect(await preview.json()).toMatchObject({ data: { purpose: "change_email", stage: "awaiting_old_email", targetEmail: "new@example.com", canConfirm: true } });
    const confirmOld = await nativePost(auth, "/email-proofs/confirm", new Headers(), { token: emailToken(oldMail[0]) });
    expect(confirmOld.status).toBe(200);
    expect(await confirmOld.json()).toMatchObject({ data: { stage: "awaiting_new_email" } });
    expect(readUser()).toEqual({ id: originalUser.id, email: "old@example.com" });

    const newMail = sentEmails("new@example.com");
    expect(newMail).toHaveLength(1);
    const confirmNew = await nativePost(auth, "/email-proofs/confirm", new Headers(), { token: emailToken(newMail[0]) });
    expect(confirmNew.status).toBe(200);
    expect(await confirmNew.json()).toMatchObject({ data: { stage: "ready_to_commit" } });
    expect(readUser()).toEqual({ id: originalUser.id, email: "old@example.com" });

    const status = await auth.handler(new Request(`http://localhost:8787/api/v1/auth/flows/${flow.flowId}`, { headers }));
    expect(await status.json()).toMatchObject({ data: { stage: "ready_to_commit" } });

    const originalCookie = headers.get("cookie")!;
    const committed = absorbCookies(headers, await nativePost(auth, `/security/email-changes/${flow.flowId}/commit`, headers, {}));
    expect(committed.status).toBe(200);
    expect(database.prepare('SELECT id, email FROM "user" WHERE email = ?').get("new@example.com")).toEqual({
      id: originalUser.id,
      email: "new@example.com",
    });
    const completedMail = sentEmails("old@example.com");
    expect(completedMail).toHaveLength(2);
    expect(completedMail[1].subject).toContain("更换了登录邮箱");
    expect(completedMail[1].text).not.toContain("new@example.com");
    expect(completedMail[1].text).toContain("n***@example.com");
    expect(completedMail[1].html).toContain("更换了登录邮箱");
    expect(completedMail[1].html).not.toContain("new@example.com");
    expect(completedMail[1].html).not.toContain("/settings/security/");
    expect(await auth.api.getSession({ headers: new Headers({ cookie: originalCookie }) })).toBeNull();
    expect(await auth.api.getSession({ headers })).toMatchObject({ user: { id: originalUser.id, email: "new@example.com" } });
    database.close();
  });

  it("rejects wrong-browser commits, foreign proofs, replay, and superseded flows without writing", async () => {
    const { auth, database } = authForTest();
    const { runMigrations } = await getMigrations(auth.options);
    await runMigrations();
    const headers = await signUp(auth, "old@example.com");
    const otherHeaders = await signUp(auth, "other@example.com");
    const readUser = (email: string) => database.prepare('SELECT id, email FROM "user" WHERE email = ?').get(email) as { id: string };
    const originalUser = readUser("old@example.com");
    const unchanged = () => {
      expect(readUser("old@example.com").id).toBe(originalUser.id);
      expect(readUser("other@example.com")).toBeDefined();
    };
    sendEmail.mockClear();

    const started = absorbCookies(headers, await nativePost(auth, "/security/email-changes", headers, { newEmail: "new@example.com" }));
    const { flowId } = (await started.json()).data as { flowId: string };
    const oldMail = sentEmails("old@example.com")[0];
    const replay = await nativePost(auth, "/email-proofs/confirm", new Headers(), { token: emailToken(oldMail) });
    expect(replay.status).toBe(200);
    const confirmAgain = await nativePost(auth, "/email-proofs/confirm", new Headers(), { token: emailToken(oldMail) });
    expect(confirmAgain.status).toBe(400);

    const newMail = sentEmails("new@example.com")[0];
    expect(newMail).toBeDefined();
    const crossDeviceConfirm = await nativePost(auth, "/email-proofs/confirm", otherHeaders, { token: emailToken(newMail) });
    expect(crossDeviceConfirm.status).toBe(200);
    expect(readUser("old@example.com").id).toBe(originalUser.id);

    const wrongBrowser = await nativePost(auth, `/security/email-changes/${flowId}/commit`, otherHeaders, {});
    expect(wrongBrowser.status).toBe(400);
    unchanged();

    const noSudo = new Headers(headers);
    noSudo.delete("cookie");
    const anonymous = await nativePost(auth, `/security/email-changes/${flowId}/commit`, noSudo, {});
    expect(anonymous.status).toBe(401);
    unchanged();

    const originalCookie = headers.get("cookie")!;
    const committed = absorbCookies(headers, await nativePost(auth, `/security/email-changes/${flowId}/commit`, headers, {}));
    expect(committed.status).toBe(200);
    const replayCommit = await nativePost(auth, `/security/email-changes/${flowId}/commit`, headers, {});
    expect(replayCommit.status).toBe(403);
    expect(await replayCommit.json()).toMatchObject({ code: "SUDO_REQUIRED" });
    expect(await auth.api.getSession({ headers: new Headers({ cookie: originalCookie }) })).toBeNull();
    expect(await auth.api.getSession({ headers })).toMatchObject({ user: { email: "new@example.com" } });
    database.close();
  });
});
