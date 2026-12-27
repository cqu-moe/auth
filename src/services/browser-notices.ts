import { createHMAC } from "@better-auth/utils/hmac";
import { createCookieGetter } from "better-auth/cookies";
import type { GenericEndpointContext } from "better-auth";
import Bowser from "bowser";
import { securityEvent } from "./security-events";
import type { Env } from "../types";

/**
 * A browser remembers which random markers it has used. The cookie holds no
 * account information: the server hashes every candidate with the account that
 * is signing in and looks the digest up, so switching A → B → A needs no
 * reminder when A returns with the marker it used before.
 */
export const BROWSER_NOTICE_COOKIE = "browser_notice";
const noticeLifetime = 90 * 24 * 60 * 60 * 1000;
const markerLimit = 8;
const markerPattern = /^[a-f0-9]{64}$/;
export type NoticeContext = Pick<
  GenericEndpointContext,
  "context" | "setSignedCookie" | "getSignedCookie" | "setHeader"
>;

export function browserName(userAgent: string | null | undefined): string {
  if (!userAgent) return "未知浏览器";
  try {
    return Bowser.getParser(userAgent).getBrowserName() || "未知浏览器";
  } catch {
    return "未知浏览器";
  }
}

export async function markerDigest(secret: string, userId: string, marker: string) {
  return createHMAC("SHA-256", "base64urlnopad").sign(secret, `${userId}:${marker}`);
}

export function noticeCookie(ctx: NoticeContext) {
  const createCookie = createCookieGetter(ctx.context.options);
  return createCookie(BROWSER_NOTICE_COOKIE, {
    ...createCookie("session_token").attributes,
    maxAge: noticeLifetime / 1000,
  });
}

export async function readBrowserNoticeMarkers(ctx: NoticeContext): Promise<string[]> {
  const cookie = noticeCookie(ctx);
  const raw = await ctx.getSignedCookie(cookie.name, ctx.context.secret);
  if (typeof raw !== "string") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter((entry): entry is string => typeof entry === "string" && markerPattern.test(entry))
    .slice(0, markerLimit);
}

/**
 * Stale entries are dropped and the newest marker leads, so an account that is
 * signed in regularly never falls off the end of the bounded list.
 */
function orderedMarkers(existing: string[], active: string) {
  return [active, ...existing.filter((marker) => marker !== active)].slice(0, markerLimit);
}

async function writeBrowserNoticeMarkers(ctx: NoticeContext, markers: string[]) {
  const cookie = noticeCookie(ctx);
  await ctx.setSignedCookie(cookie.name, JSON.stringify(markers), ctx.context.secret, cookie.attributes);
}

/** Omitting the digest means "every browser of this account" and is only for all-device logout. */
export function browserNoticeRevocationStatement(env: Env, userId: string, markerDigest?: string | null) {
  if (!markerDigest)
    return env.DATABASE.prepare("DELETE FROM browser_notice_marker WHERE userId=?").bind(userId);
  return env.DATABASE.prepare("DELETE FROM browser_notice_marker WHERE userId=? AND markerHash=?").bind(
    userId,
    markerDigest,
  );
}

/**
 * Called after a successful interactive login. Returns the digest that the
 * login session should carry so a later device revocation can forget exactly
 * this browser. A new or expired marker writes one audit event and sends one
 * mail; two requests racing on the same marker still produce one event.
 */
export async function recordNewBrowserLogin(
  env: Env,
  ctx: NoticeContext,
  input: {
    userId: string;
    email: string;
    sessionId: string;
    userAgent: string | null | undefined;
    ip: string | null | undefined;
  },
): Promise<string> {
  const db = env.DATABASE;
  const now = Date.now();
  const expiresAt = now + noticeLifetime;
  const existing = await readBrowserNoticeMarkers(ctx);
  for (const marker of existing) {
    const digest = await markerDigest(env.BETTER_AUTH_SECRET, input.userId, marker);
    const [renewed] = await db.batch([
      db
        .prepare(
          "UPDATE browser_notice_marker SET expiresAt=? WHERE userId=? AND markerHash=? AND expiresAt>?",
        )
        .bind(expiresAt, input.userId, digest, now),
      db
        .prepare(
          `UPDATE session SET browserNoticeMarker=? WHERE id=? AND userId=? AND EXISTS
        (SELECT 1 FROM browser_notice_marker WHERE userId=? AND markerHash=? AND expiresAt>?)`,
        )
        .bind(digest, input.sessionId, input.userId, input.userId, digest, now),
    ]);
    if (!renewed.meta.changes) continue;
    await writeBrowserNoticeMarkers(ctx, orderedMarkers(existing, marker));
    return digest;
  }
  const marker = randomMarker();
  const digest = await markerDigest(env.BETTER_AUTH_SECRET, input.userId, marker);
  const event = securityEvent(env, {
    userId: input.userId,
    email: input.email,
    type: "new_browser",
    browserName: browserName(input.userAgent),
    ip: input.ip ?? undefined,
  });
  await db.batch([
    db
      .prepare("INSERT INTO browser_notice_marker(userId,markerHash,expiresAt,notifiedAt) VALUES(?,?,?,?)")
      .bind(input.userId, digest, expiresAt, now),
    db
      .prepare("UPDATE session SET browserNoticeMarker=? WHERE id=? AND userId=?")
      .bind(digest, input.sessionId, input.userId),
    event.statement,
  ]);
  await event.notify();
  await writeBrowserNoticeMarkers(ctx, orderedMarkers(existing, marker));
  return digest;
}

/**
 * Only authenticated activity rolls the marker forward. Anonymous calls leave
 * it untouched. Runs on every authenticated read, including reads that do not
 * reach Better Auth's session-update write threshold.
 */
export async function prepareBrowserNoticeRenewal(env: Env, ctx: NoticeContext, userId: string) {
  const db = env.DATABASE;
  const markers = await readBrowserNoticeMarkers(ctx);
  if (!markers.length) return;
  const now = Date.now();
  const digests = await Promise.all(
    markers.map((marker) => markerDigest(env.BETTER_AUTH_SECRET, userId, marker)),
  );
  const rows = await db
    .prepare(
      `SELECT markerHash, expiresAt FROM browser_notice_marker
    WHERE userId=? AND markerHash IN (${digests.map(() => "?").join(",")}) AND expiresAt>?`,
    )
    .bind(userId, ...digests, now)
    .all<{ markerHash: string; expiresAt: number }>();
  const live = new Map(rows.results.map(row => [row.markerHash, row.expiresAt]));
  const renewalThreshold = now + noticeLifetime - 86_400_000;
  // Only the first live marker in cookie order is eligible. Recheck expiry
  // in SQL in case another request renewed or revoked it since the read.
  for (const [index, digest] of digests.entries()) {
    const expiresAt = live.get(digest);
    if (expiresAt === undefined) continue;
    if (expiresAt >= renewalThreshold) return;
    return async (response: NoticeContext) => {
      const changed = await db
        .prepare(
          "UPDATE browser_notice_marker SET expiresAt=? WHERE userId=? AND markerHash=? AND expiresAt>? AND expiresAt<?",
        )
        .bind(now + noticeLifetime, userId, digest, Date.now(), renewalThreshold)
        .run();
      if (changed.meta.changes) await writeBrowserNoticeMarkers(response, orderedMarkers(markers, markers[index]));
    };
  }
}

export async function maintainBrowserNoticeMarkers(env: Env, now = Date.now()) {
  await env.DATABASE.prepare("DELETE FROM browser_notice_marker WHERE expiresAt<=?").bind(now).run();
}

function randomMarker() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
