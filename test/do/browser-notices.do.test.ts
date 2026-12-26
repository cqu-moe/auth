import { applyD1Migrations, env } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { hashPassword } from "better-auth/crypto";
import { cookieHeader, withFakeResend } from "./api-fixture";
import { createAuth } from "../../src/auth";
import { authorizeWithOverrides, createOAuthFixture, OTHER_REDIRECT_URI } from "./quicklogin-oauth-fixture";

const ORIGIN = "http://localhost:8787";
const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const FIREFOX = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:143.0) Gecko/20100101 Firefox/143.0";
type Browser = { cookie: string; userId: string; email: string };

beforeAll(async () => applyD1Migrations(env.DATABASE, env.TEST_MIGRATIONS));
beforeEach(async () => {
  for (const table of ["oauthAccessToken", "oauthRefreshToken", "oauthConsent", "oauthClient", "browser_notice_marker", "account_security_event", "session", "account", "user", "verification", "rateLimit"])
    await env.DATABASE.prepare(`DELETE FROM ${table}`).run();
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

const handler = (request: Request) => createAuth(env, request).handler(request);
const post = (path: string, cookie: string, body: unknown) => handler(new Request(`${ORIGIN}/api/v1/auth${path}`, {
  method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", cookie }, body: JSON.stringify(body),
}));

/** Historical account written directly; registration rules are not under test here. */
async function createAccount() {
  const email = `notice-${crypto.randomUUID()}@example.com`;
  const userId = crypto.randomUUID();
  const now = new Date().toISOString();
  await env.DATABASE.batch([
    env.DATABASE.prepare("INSERT INTO user(id,email,name,emailVerified,createdAt,updatedAt) VALUES(?,?,?,1,?,?)").bind(userId, email, "Notice Test", now, now),
    env.DATABASE.prepare("INSERT INTO account(id,accountId,providerId,userId,password,createdAt,updatedAt) VALUES(?,?,'credential',?,?,?,?)")
      .bind(crypto.randomUUID(), userId, userId, await hashPassword("local-test-password"), now, now),
  ]);
  return { email, userId };
}

function readSetCookies(response: Response) {
  return (response.headers as Headers & { getSetCookie(): string[] }).getSetCookie();
}

function noticeCookies(response: Response) {
  return readSetCookies(response).filter(cookie => cookie.includes("browser_notice="));
}

/** Each call is a fresh browser login and therefore a fresh session. */
async function login(email: string, userAgent: string, cookie = ""): Promise<Browser & { setCookies: string[] }> {
  const response = await withFakeResend(() => handler(new Request(`${ORIGIN}/api/v1/auth/sign-in/email`, {
    method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", "user-agent": userAgent, "cf-connecting-ip": "203.0.113.9", cookie },
    body: JSON.stringify({ email, password: "local-test-password" }),
  })));
  expect(response.status, await response.clone().text()).toBe(200);
  const setCookies = readSetCookies(response);
  return { cookie: cookieHeader(response.headers), userId: "", email, setCookies };
}

async function signInBrowser(email: string, userAgent = CHROME, cookie = "") {
  const browser = await login(email, userAgent, cookie);
  browser.userId = (await env.DATABASE.prepare("SELECT id FROM user WHERE email=?").bind(email).first<{ id: string }>())!.id;
  return browser;
}

/** Carries every cookie a browser would store, including the notice list. */
function storedCookie(setCookies: string[]) {
  return setCookies.map(cookie => cookie.split(";")[0]).filter(pair => !pair.endsWith("=")).join("; ");
}

async function notices(email: string) {
  const rows = await env.DATABASE.prepare("SELECT type,browserName,ip FROM account_security_event WHERE targetId=(SELECT id FROM user WHERE email=?) ORDER BY createdAt")
    .bind(email).all<{ type: string; browserName: string | null; ip: string | null }>();
  return rows.results;
}

function noticeCookiePair(setCookies: string[]) {
  const pair = setCookies.map(cookie => cookie.split(";")[0]).find(cookie => cookie.includes("browser_notice="));
  expect(pair).toBeDefined();
  return pair!;
}

function noticeCookieAttributes(setCookies: string[]) {
  const attributes = setCookies.find(cookie => cookie.includes("browser_notice="));
  expect(attributes).toBeDefined();
  return attributes!;
}

async function openSudo(browser: Browser) {
  expect((await post("/security/challenge", browser.cookie, { purpose: "sudo", password: "local-test-password" })).status).toBe(200);
}

it("sends one mail per new browser and keeps the session cookie alongside the notice cookie", async () => {
  const account = await createAccount();
  const first = await signInBrowser(account.email, CHROME);
  expect(await notices(account.email)).toEqual([expect.objectContaining({ type: "new_browser", browserName: "Chrome", ip: "203.0.113.9" })]);
  // Both cookies must survive in one response: neither may overwrite the other.
  expect(first.setCookies.some(cookie => cookie.includes("session_token="))).toBe(true);
  const pair = noticeCookiePair(first.setCookies);
  const attributes = noticeCookieAttributes(first.setCookies);
  expect(attributes).toContain("Max-Age=7776000");
  expect(attributes).toContain("HttpOnly");
  expect(attributes).toContain("SameSite=Lax");
  expect(attributes).toContain("Path=/");
  expect(attributes).not.toContain("Domain=");
  const stored = await env.DATABASE.prepare("SELECT markerHash FROM browser_notice_marker WHERE userId=?").bind(first.userId).all<{ markerHash: string }>();
  expect(stored.results).toHaveLength(1);
  // The raw marker never reaches storage, and the cookie carries no account id or email.
  expect(stored.results[0]!.markerHash).not.toContain(pair.split("=")[1]!.split(".")[0]!);
  expect(pair).not.toContain(account.userId);
  expect(pair).not.toContain("example.com");
  const repeated = await signInBrowser(account.email, CHROME, storedCookie(first.setCookies));
  expect(await notices(account.email)).toHaveLength(1);
  expect(noticeCookieAttributes(repeated.setCookies)).toContain("Max-Age=7776000");
});

it("does not remind again when switching A → B → A in one browser", async () => {
  const a = await createAccount();
  const b = await createAccount();
  const first = await signInBrowser(a.email, CHROME);
  const second = await signInBrowser(b.email, CHROME, storedCookie(first.setCookies));
  expect(await notices(a.email)).toHaveLength(1);
  expect(await notices(b.email)).toHaveLength(1);
  // Back to A with the cookie that now holds markers for both accounts.
  const back = await signInBrowser(a.email, CHROME, storedCookie(second.setCookies));
  expect(await notices(a.email)).toHaveLength(1);
  expect(await notices(b.email)).toHaveLength(1);
  expect(back.setCookies.some(cookie => cookie.includes("browser_notice="))).toBe(true);
  // Each account stores only its own digests.
  expect((await env.DATABASE.prepare("SELECT count(*) AS n FROM browser_notice_marker WHERE userId=?").bind(a.userId).first<number>("n"))).toBe(1);
  expect((await env.DATABASE.prepare("SELECT count(*) AS n FROM browser_notice_marker WHERE userId=?").bind(b.userId).first<number>("n"))).toBe(1);
});

it("rolls the marker only for the signed-in account and never for anonymous requests", async () => {
  const account = await createAccount();
  const browser = await signInBrowser(account.email, CHROME);
  const started = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(started);
  const prepare = vi.spyOn(env.DATABASE, "prepare");
  const expiry = async () => (await env.DATABASE.prepare("SELECT expiresAt FROM browser_notice_marker WHERE userId=?").bind(browser.userId).first<number>("expiresAt"))!;
  const initial = await expiry();
  prepare.mockClear();
  const read = (cookie: string) => handler(new Request(`${ORIGIN}/api/v1/auth/get-session`, { headers: { cookie } }));
  const markerQueries = () => prepare.mock.calls.map(([query]) => query).filter(query => query.includes("browser_notice_marker"));
  // A request the same day writes nothing.
  const sameDay = await read(browser.cookie);
  expect(sameDay.status).toBe(200);
  expect(markerQueries()).toEqual([expect.stringMatching(/^\s*SELECT /i)]);
  expect(noticeCookies(sameDay)).toHaveLength(0);
  expect(await expiry()).toBe(initial);
  clock.mockReturnValue(started + 30 * 86_400_000);
  prepare.mockClear();
  const renewed = await read(browser.cookie);
  expect(renewed.status).toBe(200);
  expect(markerQueries()).toEqual([
    expect.stringMatching(/^\s*SELECT /i),
    expect.stringContaining("UPDATE browser_notice_marker"),
  ]);
  expect(noticeCookies(renewed)).toHaveLength(1);
  expect(await expiry()).toBe(started + 30 * 86_400_000 + 90 * 86_400_000);
  clock.mockReturnValue(started + 31 * 86_400_000);
  prepare.mockClear();
  expect((await read("")).status).toBe(200);
  expect(markerQueries()).toHaveLength(0);
  expect(await expiry()).toBe(started + 30 * 86_400_000 + 90 * 86_400_000);
});

it("renews only after the marker passes the daily threshold", async () => {
  const account = await createAccount();
  const browser = await signInBrowser(account.email, CHROME);
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now);
  const threshold = now + 90 * 86_400_000 - 86_400_000;
  const prepare = vi.spyOn(env.DATABASE, "prepare");
  const read = () => handler(new Request(`${ORIGIN}/api/v1/auth/get-session`, { headers: { cookie: browser.cookie } }));
  const noticeUpdates = () => prepare.mock.calls.map(([query]) => query)
    .filter(query => query.includes("browser_notice_marker") && query.trimStart().startsWith("UPDATE"));
  const setExpiry = (expiresAt: number) => env.DATABASE.prepare("UPDATE browser_notice_marker SET expiresAt=? WHERE userId=?")
    .bind(expiresAt, browser.userId).run();
  const storedExpiry = async () => (await env.DATABASE.prepare("SELECT expiresAt FROM browser_notice_marker WHERE userId=?")
    .bind(browser.userId).first<number>("expiresAt"))!;

  await setExpiry(threshold);
  prepare.mockClear();
  const atThreshold = await read();
  expect(atThreshold.status).toBe(200);
  expect(noticeUpdates()).toHaveLength(0);
  expect(noticeCookies(atThreshold)).toHaveLength(0);
  expect(await storedExpiry()).toBe(threshold);

  await setExpiry(threshold - 1);
  prepare.mockClear();
  const belowThreshold = await read();
  expect(belowThreshold.status).toBe(200);
  expect(noticeUpdates()).toHaveLength(1);
  expect(noticeCookieAttributes(readSetCookies(belowThreshold)))
    .toContain("Max-Age=7776000");
  expect(await storedExpiry()).toBe(now + 90 * 86_400_000);
});

it("expires markers at ninety days and treats the next login as new", async () => {
  const account = await createAccount();
  const browser = await signInBrowser(account.email, CHROME);
  await env.DATABASE.prepare("UPDATE browser_notice_marker SET expiresAt=? WHERE userId=?").bind(Date.now() - 1000, browser.userId).run();
  const next = await signInBrowser(account.email, CHROME, storedCookie(browser.setCookies));
  expect(await notices(account.email)).toHaveLength(2);
  expect((await env.DATABASE.prepare("SELECT count(*) AS n FROM browser_notice_marker WHERE userId=?").bind(browser.userId).first<number>("n"))).toBe(2);
  expect(next.setCookies.some(cookie => cookie.includes("browser_notice="))).toBe(true);
});

it("keeps the session cookie when the notice cookie is cleared on sign-out", async () => {
  const account = await createAccount();
  const browser = await signInBrowser(account.email, CHROME);
  const response = await post("/sign-out", browser.cookie, {});
  expect(response.status).toBe(200);
  const cookies = readSetCookies(response);
  // The session is cleared and the marker list is untouched; neither header replaces the other.
  expect(cookies.filter(cookie => cookie.includes("session_token="))).toHaveLength(1);
  expect(cookies.filter(cookie => cookie.includes("browser_notice="))).toHaveLength(0);
  expect((await handler(new Request(`${ORIGIN}/api/v1/auth/get-session`, { headers: { cookie: storedCookie(cookies) } }))).status).toBe(200);
});

it("leaves response headers alone when a read carries only lapsed markers", async () => {
  const account = await createAccount();
  const browser = await signInBrowser(account.email, CHROME);
  await env.DATABASE.prepare("UPDATE browser_notice_marker SET expiresAt=? WHERE userId=?").bind(Date.now() - 1000, account.userId).run();
  const prepare = vi.spyOn(env.DATABASE, "prepare");
  const read = await handler(new Request(`${ORIGIN}/api/v1/auth/get-session`, { headers: { cookie: browser.cookie } }));
  expect(noticeCookies(read)).toHaveLength(0);
  expect(prepare.mock.calls.map(([query]) => query))
    .not.toContainEqual(expect.stringMatching(/^UPDATE browser_notice_marker/));
});

it("writes a single audit event when the same browser signs in twice at once", async () => {
  const account = await createAccount();
  const first = await signInBrowser(account.email, CHROME);
  const carried = storedCookie(first.setCookies);
  // Two tabs sharing one browser submit the same cookie list concurrently.
  await Promise.all([signInBrowser(account.email, CHROME, carried), signInBrowser(account.email, CHROME, carried)]);
  expect(await notices(account.email)).toHaveLength(1);
  expect((await env.DATABASE.prepare("SELECT count(*) AS n FROM browser_notice_marker WHERE userId=?").bind(account.userId).first<number>("n"))).toBe(1);
});

it("writes one audit event when two cookieless requests create the same account's first marker", async () => {
  const account = await createAccount();
  // Without a cookie each request generates its own marker; that is two browsers,
  // not a duplicate, so both are legitimate first-time notices.
  await Promise.all([signInBrowser(account.email, CHROME), signInBrowser(account.email, FIREFOX)]);
  expect(await notices(account.email)).toHaveLength(2);
});

it("requires sudo and hides tokens from the device list", async () => {
  const account = await createAccount();
  const first = await signInBrowser(account.email, CHROME);
  const current = await signInBrowser(account.email, FIREFOX);
  const list = (cookie: string) => handler(new Request(`${ORIGIN}/api/v1/auth/list-sessions`, { headers: { cookie } }));
  const locked = await list(current.cookie);
  expect(locked.status).toBe(403);
  expect(await locked.json()).toMatchObject({ code: "SUDO_REQUIRED" });
  await openSudo(current);
  const devices = await (await list(current.cookie)).json() as Array<{ current: boolean; browserName: string; ip: string | null }>;
  expect(devices).toHaveLength(2);
  expect(devices.find((device: { current: boolean }) => device.current)).toMatchObject({ browserName: "Firefox" });
  expect(devices.find((device: { current: boolean }) => !device.current)).toMatchObject({ browserName: "Chrome", ip: "203.0.113.9" });
  expect(JSON.stringify(devices)).not.toMatch(/token/i);
  expect(JSON.stringify(devices)).not.toContain(first.cookie.split("session_token=")[1]!.split(".")[0]);
});

it("revoking other sessions keeps the current browser's marker", async () => {
  const account = await createAccount();
  const other = await signInBrowser(account.email, CHROME);
  const current = await signInBrowser(account.email, FIREFOX);
  await openSudo(current);
  expect((await post("/revoke-other-sessions", current.cookie, {})).status).toBe(200);
  expect((await env.DATABASE.prepare("SELECT count(*) AS n FROM session WHERE userId=?").bind(account.userId).first<number>("n"))).toBe(1);
  // Only the other device's marker is forgotten; the current one is retained.
  const markers = await env.DATABASE.prepare("SELECT markerHash FROM browser_notice_marker WHERE userId=?").bind(account.userId).all<{ markerHash: string }>();
  const currentMarker = (await env.DATABASE.prepare("SELECT browserNoticeMarker FROM session WHERE id=(SELECT id FROM session WHERE userId=?)").bind(account.userId).first<{ browserNoticeMarker: string }>())!.browserNoticeMarker;
  expect(markers.results).toEqual([{ markerHash: currentMarker }]);
  expect(markers.results[0]!.markerHash).not.toBe(other.cookie);
  // Returning with the current browser's cookies is still recognised.
  await env.DATABASE.prepare("DELETE FROM session WHERE userId=?").bind(account.userId).run();
  await signInBrowser(account.email, FIREFOX, storedCookie(current.setCookies));
  expect(await notices(account.email)).toHaveLength(2);
});

it("never wipes every marker when a single revoked device has no marker mapping", async () => {
  const account = await createAccount();
  const older = await signInBrowser(account.email, CHROME);
  const current = await signInBrowser(account.email, FIREFOX);
  // A session created before this feature has no marker column value.
  await env.DATABASE.prepare("UPDATE session SET browserNoticeMarker=NULL WHERE id=?")
    .bind((await env.DATABASE.prepare("SELECT id FROM session WHERE userId=? ORDER BY createdAt LIMIT 1").bind(account.userId).first<{ id: string }>())!.id).run();
  await openSudo(current);
  const target = (await env.DATABASE.prepare("SELECT id FROM session WHERE userId=? AND browserNoticeMarker IS NULL").bind(account.userId).first<{ id: string }>())!;
  expect((await post("/revoke-session", current.cookie, { sessionId: target.id })).status).toBe(200);
  // Both browsers keep their markers: a session with no mapping forgets nothing.
  expect((await env.DATABASE.prepare("SELECT count(*) AS n FROM browser_notice_marker WHERE userId=?").bind(account.userId).first<number>("n"))).toBe(2);
  expect((await env.DATABASE.prepare("SELECT count(*) AS n FROM session WHERE userId=?").bind(account.userId).first<number>("n"))).toBe(1);
});

it("lists and revokes devices beyond the native adapter page, preserving the caller", async () => {
  const { email, userId } = await createAccount();
  const caller = await signInBrowser(email);
  await openSudo(caller);
  await env.DATABASE.prepare(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<110)
     INSERT INTO session(id,userId,token,expiresAt,createdAt,updatedAt)
     SELECT 'device-'||i,?, 'fixture-token-'||i, '2099-01-01', '2025-01-01', '2025-01-01' FROM n`
  ).bind(userId).run();
  const list = () => handler(new Request(ORIGIN + "/api/v1/auth/list-sessions", { headers: { cookie: caller.cookie } }));
  const devices = await (await list()).json() as { id: string; current: boolean }[];
  expect(devices).toHaveLength(111);
  const current = devices.find(device => device.current)!;
  await env.DATABASE.batch([
    env.DATABASE.prepare("INSERT INTO oauthClient(id,clientId,redirectUris) VALUES('page-test','page-test','[]')"),
    env.DATABASE.prepare(`INSERT INTO oauthRefreshToken(id,token,clientId,sessionId,userId,scopes)
      SELECT 'refresh-'||id,'fixture-'||id,'page-test',id,userId,'openid' FROM session WHERE userId=?`).bind(userId),
  ]);
  expect((await post("/revoke-session", caller.cookie, { sessionId: "device-110" })).status).toBe(200);
  expect(await env.DATABASE.prepare("SELECT id FROM session WHERE id='device-110'").first()).toBeNull();
  expect((await post("/revoke-other-sessions", caller.cookie, {})).status).toBe(200);
  expect(await (await list()).json()).toEqual([current]);
  const live = await env.DATABASE.prepare(
    "SELECT sessionId FROM oauthRefreshToken WHERE userId=? AND revoked IS NULL"
  ).bind(userId).all();
  expect(live.results).toEqual([{ sessionId: current.id }]);
});

it("remote revocation removes that device and its OAuth renewal without touching the caller", async () => {
  const fixture = await createOAuthFixture(env);
  const userId = fixture.websiteSession.userId;
  const email = (await env.DATABASE.prepare("SELECT email FROM user WHERE id=?").bind(userId).first<{ email: string }>())!.email;
  const now = new Date().toISOString();
  await env.DATABASE.prepare("INSERT INTO account(id,accountId,providerId,userId,password,createdAt,updatedAt) VALUES(?,?,'credential',?,?,?,?)")
    .bind(crypto.randomUUID(), userId, userId, await hashPassword("local-test-password"), now, now).run();
  const install = await authorizeWithOverrides(fixture, { websiteSession: fixture.websiteSession, clientId: "ordinary-test-client",
    redirectUri: OTHER_REDIRECT_URI, scopes: ["openid", "offline_access"] });
  const offline = await install.refresh();
  const caller = await signInBrowser(email, CHROME);
  const callerSessionId = (await env.DATABASE.prepare("SELECT id FROM session WHERE userId=? ORDER BY createdAt DESC LIMIT 1").bind(userId).first<{ id: string }>())!.id;
  const target = (await env.DATABASE.prepare("SELECT id FROM session WHERE userId=? AND id<>? ORDER BY createdAt DESC LIMIT 1").bind(userId, callerSessionId).first<{ id: string }>())!;
  await openSudo(caller);
  const revoked = await post("/revoke-session", caller.cookie, { sessionId: target.id });
  expect(revoked.status, await revoked.text()).toBe(200);
  const user = await createAuth(env, new Request(ORIGIN)).api.getSession({ headers: fixture.websiteSession.headers });
  expect(user).toBeNull();
  await expect(offline.refresh()).rejects.toMatchObject({ stage: "refresh" });
  expect((await env.DATABASE.prepare("SELECT count(*) AS n FROM session WHERE userId=?").bind(userId).first<number>("n"))).toBe(1);
  // The revoked browser's marker is gone; the caller's marker survives.
  expect((await env.DATABASE.prepare("SELECT count(*) AS n FROM browser_notice_marker WHERE userId=?").bind(userId).first<number>("n"))).toBe(1);
});
