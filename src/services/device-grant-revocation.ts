import type { BetterAuthPlugin } from "better-auth";
import type { Env } from "../types";
import { QuickloginAccountClient } from "./quicklogin/account-client";
import { isBanned } from "./account-status";

// Native endpoints validate credentials/permissions before these write hooks.
// Revoke first: a DO failure must not commit a password, ban or session deletion.
export function deviceGrantRevocation(env: Env) {
  // Native endpoint context is new for each dispatch, including server-side API calls.
  const requests = new WeakMap<object, Map<string, Promise<void>>>();
  const revoke = (userId: string, context: object): Promise<void> => {
    if (!env.QUICKLOGIN_CLIENT_ID) return Promise.resolve();
    let users = requests.get(context);
    if (!users) { users = new Map(); requests.set(context, users); }
    let pending = users.get(userId);
    if (!pending) {
      pending = new QuickloginAccountClient(env).revokeAllGrants(userId);
      users.set(userId, pending);
    }
    return pending;
  };
  const plugin: BetterAuthPlugin = {
    id: "device-grant-revocation",
    init: () => ({ options: { databaseHooks: {
      account: {
        create: { before: async (account, ctx) => {
          if (ctx?.path === "/admin/set-user-password" && account.password) await revoke(account.userId, ctx.context);
        } },
        update: { before: async (account, ctx) => {
          if (!account.password || !ctx) return;
          if (["/change-password", "/security/passkey/change-password"].includes(ctx.path) && ctx.context.session) {
            await revoke(ctx.context.session.user.id, ctx.context);
          } else if (ctx.path === "/admin/set-user-password") {
            await revoke(ctx.body.userId, ctx.context);
          }
        } },
      },
      verification: { delete: { before: async (verification, ctx) => {
        if (ctx?.path === "/reset-password" && verification.identifier.startsWith("reset-password:") && verification.expiresAt > new Date()) {
          await revoke(verification.value, ctx.context);
        }
      } } },
      session: { delete: { before: async (session, ctx) => {
        if (ctx && ["/change-password", "/security/passkey/change-password", "/reset-password",
          "/revoke-sessions", "/revoke-other-sessions", "/admin/revoke-user-sessions"].includes(ctx.path)) {
          await revoke(session.userId, ctx.context);
        }
      } } },
      user: {
        // Internal deletion without an endpoint still revokes, without sharing a request cache.
        delete: { before: async (user, ctx) => { await revoke(user.id, ctx?.context ?? user); } },
        update: { before: async (user, ctx) => {
          // Native ban/update-user validates body.userId; update data contains no id.
          if (ctx && isBanned(user as { banned?: boolean; banExpires?: Date | null })) await revoke(ctx.body.userId, ctx.context);
        } },
      },
    } } }),
  };
  return { revoke, plugin };
}
