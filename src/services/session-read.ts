import { defineRequestState, getCurrentAdapter } from "@better-auth/core/context";
import type { GenericEndpointContext } from "better-auth";
import type { Jwk } from "better-auth/plugins/jwt";
import type { Env } from "../types";
import { prepareBrowserNoticeRenewal } from "./browser-notices";
import { resolveSessionCaps } from "./entitlements";

// Better Auth runs customSession and the response hooks with different contexts.
// Share their reads only within the authenticated request, never on the adapter.
const sessionReads = defineRequestState<{
  userId: string;
  keys: Jwk[];
  renew: Awaited<ReturnType<typeof prepareBrowserNoticeRenewal>>;
} | null>(() => null);

async function readKeys(ctx: GenericEndpointContext) {
  const adapter = await getCurrentAdapter(ctx.context.adapter);
  return adapter.findMany<Jwk>({ model: "jwks" });
}

export function sessionReadHooks(env: Env, enabled: boolean) {
  const prepared = (ctx: GenericEndpointContext) =>
    enabled && ctx.path === "/get-session" ? sessionReads.get() : null;

  return {
    async caps(ctx: GenericEndpointContext, user: { id: string; role?: string | null }) {
      if (!enabled) return resolveSessionCaps(env.DATABASE, user);
      const [caps, keys, renew] = await Promise.all([
        resolveSessionCaps(env.DATABASE, user),
        readKeys(ctx),
        prepareBrowserNoticeRenewal(env, ctx, user.id),
      ]);
      await sessionReads.set({ userId: user.id, keys, renew });
      return caps;
    },
    async renewNotice(ctx: GenericEndpointContext, userId: string) {
      const reads = await prepared(ctx);
      const renew = reads?.userId === userId ? reads.renew : await prepareBrowserNoticeRenewal(env, ctx, userId);
      await renew?.(ctx);
    },
    // The JWT plugin still selects the live key and handles rotation.
    jwtAdapter: enabled ? {
      async getJwks(ctx: GenericEndpointContext) {
        return (await prepared(ctx))?.keys ?? readKeys(ctx);
      },
    } : undefined,
  };
}
