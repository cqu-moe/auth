import { APIError, createAuthEndpoint, sessionMiddleware } from "better-auth/api";
import { z } from "zod";
import { deleteSessionCookie } from "better-auth/cookies";
import type { BetterAuthPlugin } from "better-auth";
import { browserName, browserNoticeRevocationStatement } from "./browser-notices";
import type { Env } from "../types";
import { authDatabase } from "./auth-reset-revision";
import type { RevokeGrants } from "./credential-change";

export const adminDeviceReferencePrefix = "device:";

type DeviceSession = {
  id: string;
  createdAt: string;
  updatedAt: string;
  userAgent: string | null;
  ipAddress: string | null;
};

export function deviceManagement(env: Env, request: Request, revoke: RevokeGrants): BetterAuthPlugin {
  const db = env.DATABASE;
  return {
    id: "account-device-management",
    endpoints: {
      listSessions: createAuthEndpoint(
        "/list-sessions",
        { method: "GET", use: [sessionMiddleware] },
        async (ctx) => {
          ctx.setHeader("Cache-Control", "no-store");
          const currentId = ctx.context.session.session.id;
          const { results } = await db.prepare(
            `SELECT id,createdAt,updatedAt,userAgent,ipAddress FROM session
             WHERE userId=? AND julianday(expiresAt)>julianday('now') ORDER BY updatedAt DESC,id`
          ).bind(ctx.context.session.user.id).all<DeviceSession>();
          return ctx.json(results.map(session => ({
            id: session.id,
            current: session.id === currentId,
            createdAt: new Date(session.createdAt).toISOString(),
            updatedAt: new Date(session.updatedAt).toISOString(),
            lastActiveAt: new Date(session.updatedAt).toISOString(),
            browserName: browserName(session.userAgent),
            ip: session.ipAddress,
          })));
        },
      ),
      revokeSession: createAuthEndpoint(
        "/revoke-session",
        {
          method: "POST",
          use: [sessionMiddleware],
          body: z.object({ sessionId: z.string().min(1).max(128) }),
        },
        async (ctx) => {
          ctx.setHeader("Cache-Control", "no-store");
          const current = ctx.context.session;
          const target = await db.prepare(
            `SELECT id,token,browserNoticeMarker FROM session
             WHERE userId=? AND id=? AND julianday(expiresAt)>julianday('now')`
          ).bind(current.user.id, ctx.body.sessionId).first<{ id: string; token: string; browserNoticeMarker: string | null }>();
          if (!target)
            throw new APIError("NOT_FOUND", { code: "SESSION_NOT_FOUND", message: "设备不存在或已退出" });
          const isCurrent = target.id === current.session.id;
          const marker = target.browserNoticeMarker;
          // A session without a marker mapping forgets nothing: deleting every
          // marker here would surprise the other browsers still signed in.
          if (marker)
            await browserNoticeRevocationStatement(env, current.user.id, marker).run();
          await ctx.context.internalAdapter.deleteSession(target.token);
          if (isCurrent) {
            deleteSessionCookie(ctx, true);
          }
          return ctx.json({ status: true });
        },
      ),
      revokeSessions: createAuthEndpoint(
        "/revoke-sessions",
        { method: "POST", use: [sessionMiddleware] },
        async (ctx) => {
          ctx.setHeader("Cache-Control", "no-store");
          const userId = ctx.context.session.user.id;
          await browserNoticeRevocationStatement(env, userId).run();
          await ctx.context.internalAdapter.deleteUserSessions(userId);
          deleteSessionCookie(ctx, true);
          return ctx.json({ status: true });
        },
      ),
      revokeOtherSessions: createAuthEndpoint(
        "/revoke-other-sessions",
        { method: "POST", use: [sessionMiddleware] },
        async (ctx) => {
          ctx.setHeader("Cache-Control", "no-store");
          const current = ctx.context.session;
          const userId = current.user.id;
          const keepId = current.session.id;
          // Capture session ownership inside the same transaction, before the
          // session foreign key on OAuth rows is cleared by ON DELETE SET NULL.
          const targets = "SELECT id FROM session WHERE userId=? AND id<>?";
          const guarded = authDatabase(db, request);
          await revoke(userId, ctx.context);
          await guarded.batch([
            guarded.prepare(`DELETE FROM browser_notice_marker WHERE userId=?
              AND markerHash IN (SELECT browserNoticeMarker FROM session WHERE userId=? AND id<>?)
              AND markerHash IS NOT (SELECT browserNoticeMarker FROM session WHERE id=?)`)
              .bind(userId, userId, keepId, keepId),
            guarded.prepare(`UPDATE oauthRefreshToken SET revoked=? WHERE revoked IS NULL
              AND sessionId IN (${targets})`).bind(new Date().toISOString(), userId, keepId),
            guarded.prepare(`DELETE FROM session WHERE userId=? AND id<>?`).bind(userId, keepId),
          ]);
          return ctx.json({ status: true });
        },
      ),
    },
  };
}
