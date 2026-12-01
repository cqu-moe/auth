import { deletePendingOAuthCodes } from "./oauth-tokens";
import type { BetterAuthPlugin } from "better-auth";
import { APIError } from "better-auth/api";
import { bumpAccountRevision, includeAuthAccount, authResetRevision, batchWithUserUpdate } from "./auth-reset-revision";

const roleAssignmentPaths = new Set(["/admin/set-role", "/admin/update-user"]);
const factorRemovalPaths = new Set(["/two-factor/disable", "/security/passkey/two-factor/disable", "/passkey/delete-passkey"]);

function roleList(value: unknown): string[] {
  return (Array.isArray(value) ? value : [value]).flatMap(role =>
    typeof role === "string" ? role.split(",").map(part => part.trim()) : []);
}
const isManagementRole = (role: string) => role === "admin" || role === "superAdmin";
type RoleEndpointContext = NonNullable<ReturnType<typeof import("@better-auth/core/context").tryGetCurrentAuthEndpointContext>>;

export function adminFactorRemovalGuard(db: D1Database, ctx: RoleEndpointContext) {
  if (!ctx.path || !factorRemovalPaths.has(ctx.path)) return;
  const userId = ctx.context.session?.user.id;
  if (!userId) return;
  // Check the state left by the native write. D1 rolls the write back if two
  // simultaneous removals would leave the administrator without a factor.
  return db.prepare(`UPDATE auth_model_revision SET revision = CASE WHEN EXISTS (
    SELECT 1 FROM user u WHERE u.id = ?
      AND (instr(',' || u.role || ',', ',admin,') > 0 OR instr(',' || u.role || ',', ',superAdmin,') > 0)
      AND NOT EXISTS (SELECT 1 FROM passkey WHERE userId = u.id)
      AND NOT (coalesce(u.twoFactorEnabled, 0) = 1 AND EXISTS (SELECT 1 FROM twoFactor WHERE userId = u.id AND verified = 1))
  ) THEN NULL ELSE revision END WHERE id = 1`).bind(userId);
}

async function assertTargetHasStrongFactor(adapter: RoleEndpointContext["context"]["adapter"], userId: string, roles: string[]): Promise<void> {
  if (!roles.some(isManagementRole)) return;
  const [passkeys, factors] = await Promise.all([
    adapter.findMany({ model: "passkey", where: [{ field: "userId", value: userId }] }),
    adapter.findMany<{ verified: boolean }>({ model: "twoFactor", where: [{ field: "userId", value: userId }] }),
  ]);
  if (!passkeys.length && !factors.some((factor) => factor.verified === true)) {
    throw new APIError("CONFLICT", {
      code: "ADMIN_STRONG_FACTOR_REQUIRED",
      message: "授予管理角色前，目标账号须绑定已验证的 Passkey 或 TOTP",
    });
  }
}

export function administratorRoles(
  db: D1Database,
  request: Request,
  revokeDeviceGrants: (userId: string, context: object) => Promise<void>,
): BetterAuthPlugin {
  const apply = async (ctx: RoleEndpointContext, userId: string, previousRole: string | null, nextRole: string) => {
    if (nextRole === previousRole) return;
    const actor = ctx.context.session;
    if (!actor) throw new APIError("UNAUTHORIZED", { message: "请先登录" });
    const roles = roleList(nextRole);
    await assertTargetHasStrongFactor(ctx.context.adapter, userId, roles);
    const expected = await authResetRevision(db, request);
    const now = new Date().toISOString();
    const needsFactor = roles.some(isManagementRole) ? "management" : "";
    const statements = [
      bumpAccountRevision(db, userId, expected),
      // Fences the actor's authority, the target's prior role and the target's
      // strong factor inside the same transaction as the revocation writes.
      db.prepare(`UPDATE auth_model_revision SET revision = CASE WHEN EXISTS (SELECT 1 FROM session s JOIN user u ON u.id = s.userId
          WHERE (u.id = ? OR u.authRevision <= ?) AND s.id = ? AND s.userId = ? AND julianday(s.expiresAt) > julianday('now')
          AND (coalesce(u.banned, 0) = 0 OR julianday(u.banExpires) <= julianday('now'))
          AND instr(',' || u.role || ',', ',superAdmin,') > 0)
        AND EXISTS (SELECT 1 FROM user WHERE id = ? AND role IS ?)
        AND (? <> 'management' OR EXISTS (SELECT 1 FROM passkey WHERE userId = ?)
          OR EXISTS (SELECT 1 FROM twoFactor f JOIN user u ON u.id = f.userId WHERE f.userId = ? AND f.verified = 1 AND u.twoFactorEnabled = 1))
        THEN revision ELSE NULL END WHERE id = 1`).bind(
        userId, expected, actor.session.id, actor.user.id, userId, previousRole,
        needsFactor, userId, userId,
      ),
      db.prepare("DELETE FROM oauthAccessToken WHERE userId = ? OR refreshId IN (SELECT id FROM oauthRefreshToken WHERE userId = ?)").bind(userId, userId),
      deletePendingOAuthCodes(db, userId),
      db.prepare("UPDATE oauthRefreshToken SET revoked = ? WHERE userId = ? AND revoked IS NULL").bind(now, userId),
      db.prepare("DELETE FROM session WHERE userId = ?").bind(userId),
    ];
    // External revocation goes first: a DO failure leaves every D1 row untouched.
    await revokeDeviceGrants(userId, ctx.context);
    await includeAuthAccount(userId);
    batchWithUserUpdate(ctx, statements);
  };

  return {
    id: "administrator-roles",
    init: () => ({
      options: {
        databaseHooks: {
          user: {
            update: {
              before: async (data, ctx) => {
                if (!ctx?.path || !roleAssignmentPaths.has(ctx.path) || !("role" in data) || typeof data.role !== "string") return;
                const target = await ctx.context.internalAdapter.findUserById(ctx.body.userId) as { role?: string | null } | null;
                if (target) await apply(ctx, ctx.body.userId, target.role ?? null, data.role);
              },
            },
            create: {
              // A newly created account cannot hold a verified factor yet, so
              // a management role at creation is always refused.
              before: async (data, ctx) => {
                if (ctx?.path !== "/admin/create-user") return;
                const roles = roleList((data as { role?: unknown }).role);
                if (roles.some(isManagementRole)) {
                  throw new APIError("CONFLICT", {
                    code: "ADMIN_STRONG_FACTOR_REQUIRED",
                    message: "新账号尚未绑定强认证因子，请先以普通角色创建后再授予管理角色",
                  });
                }
              },
            },
          },
        },
      },
    }),
  };
}
