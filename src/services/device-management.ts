import { APIError, createAuthEndpoint, sessionMiddleware } from "better-auth/api";
import { deleteSessionCookie } from "better-auth/cookies";
import type { BetterAuthPlugin, GenericEndpointContext } from "better-auth";
import { browserName, browserNoticeRevocationStatement, type NoticeContext } from "./browser-notices";
import type { Env } from "../types";
import { z } from "zod";

export const adminDeviceReferencePrefix = "device:";

type DeviceSession = {
  id: string;
  token: string;
  userId: string;
  createdAt: Date;
  updatedAt: Date;
  expiresAt: Date;
  ipAddress: string | null;
  userAgent: string | null;
};
type DeviceContext = NoticeContext &
  GenericEndpointContext & {
    context: GenericEndpointContext["context"] & {
      session: { user: { id: string }; session: { id: string; token: string } };
      internalAdapter: GenericEndpointContext["context"]["internalAdapter"] & {
        listSessions(userId: string, options?: { onlyActiveSessions?: boolean }): Promise<DeviceSession[]>;
      };
    };
  };

/**
 * The browser marker column was added after Better Auth's schema was fixed, so
 * its adapter never selects it. Read the marker each session was issued with
 * straight from D1 instead of relying on the native session shape.
 */
async function sessionMarkers(env: Env, userId: string) {
  const rows = await env.DATABASE.prepare(
    "SELECT id, browserNoticeMarker FROM session WHERE userId=? AND browserNoticeMarker IS NOT NULL",
  )
    .bind(userId)
    .all<{ id: string; browserNoticeMarker: string }>();
  return new Map(rows.results.map((row) => [row.id, row.browserNoticeMarker]));
}

export function deviceManagement(env: Env): BetterAuthPlugin {
  const listOwnedSessions = async (ctx: DeviceContext) =>
    (await ctx.context.internalAdapter.listSessions(ctx.context.session.user.id, {
      onlyActiveSessions: true,
    })) as DeviceSession[];
  return {
    id: "account-device-management",
    endpoints: {
      listSessions: createAuthEndpoint(
        "/list-sessions",
        { method: "GET", use: [sessionMiddleware] },
        async (ctx) => {
          ctx.setHeader("Cache-Control", "no-store");
          const context = ctx as unknown as DeviceContext;
          const currentId = context.context.session.session.id;
          const sessions = await listOwnedSessions(context);
          return ctx.json(
            sessions
              .filter((session) => session.expiresAt > new Date())
              .map((session) => ({
                id: session.id,
                current: session.id === currentId,
                createdAt: session.createdAt.toISOString(),
                updatedAt: session.updatedAt.toISOString(),
                lastActiveAt: session.updatedAt.toISOString(),
                browserName: browserName(session.userAgent),
                ip: session.ipAddress,
              })),
          );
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
          const context = ctx as unknown as DeviceContext;
          const current = context.context.session;
          // The body carries a management reference, never a login token. Native
          // lookup is by token, so resolve the id through the owner's session list.
          const target = (await listOwnedSessions(context)).find(
            (session) => session.id === ctx.body.sessionId,
          );
          if (!target)
            throw new APIError("NOT_FOUND", { code: "SESSION_NOT_FOUND", message: "设备不存在或已退出" });
          const isCurrent = target.id === current.session.id;
          const marker = (await sessionMarkers(env, current.user.id)).get(target.id);
          await context.context.internalAdapter.deleteSession(target.token);
          // A session without a marker mapping forgets nothing: deleting every
          // marker here would surprise the other browsers still signed in.
          if (marker)
            await env.DATABASE.batch([browserNoticeRevocationStatement(env, current.user.id, marker)]);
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
          const context = ctx as unknown as DeviceContext;
          const userId = context.context.session.user.id;
          await context.context.internalAdapter.deleteUserSessions(userId);
          await env.DATABASE.batch([browserNoticeRevocationStatement(env, userId)]);
          deleteSessionCookie(ctx, true);
          return ctx.json({ status: true });
        },
      ),
      revokeOtherSessions: createAuthEndpoint(
        "/revoke-other-sessions",
        { method: "POST", use: [sessionMiddleware] },
        async (ctx) => {
          ctx.setHeader("Cache-Control", "no-store");
          const context = ctx as unknown as DeviceContext;
          const current = context.context.session;
          const sessions = await listOwnedSessions(context);
          const others = sessions.filter(
            (session) => session.id !== current.session.id && session.expiresAt > new Date(),
          );
          if (!others.length) return ctx.json({ status: true });
          // Forget only the browsers behind the sessions being ended. The current
          // session keeps its marker so this browser is still recognised.
          const markers = await sessionMarkers(env, current.user.id);
          const statements = [
            ...new Set(
              others
                .map((session) => markers.get(session.id))
                .filter((marker): marker is string => !!marker && marker !== markers.get(current.session.id)),
            ),
          ].map((marker) => browserNoticeRevocationStatement(env, current.user.id, marker));
          for (const session of others) {
            await context.context.internalAdapter.deleteSession(session.token);
          }
          if (statements.length) await env.DATABASE.batch(statements);
          return ctx.json({ status: true });
        },
      ),
    },
  };
}
