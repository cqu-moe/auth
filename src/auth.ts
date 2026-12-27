import { isBanned } from "./services/account-status";
import type { BetterAuthPlugin } from "better-auth";
import { defineRequestState, getCurrentAdapter, tryGetCurrentAuthEndpointContext } from "@better-auth/core/context";
import { passkeyRecovery, recoverPasskeyCeremony } from "./services/flow-passkey";
import { registerPasskeyCeremony, verifiedRegistration } from "./services/verified-registration";
import { emailChange } from "./services/email-change";
import { accountFlows, ownedFlow } from "./services/account-flows";
import { blockLegacySession, legacyLogin } from "./services/legacy-login";
import { accountFactors, finishTotpEnrollment } from "./services/account-factors";
import { accountPassword } from "./services/account-password";
import { recoveryCodes, loginRecoveryCodes } from "./services/recovery-code-plugin";
import { securityActivity } from "./services/security-events";
import { adminDeviceReferencePrefix, deviceManagement } from "./services/device-management";
import { prepareBrowserNoticeRenewal, recordNewBrowserLogin } from "./services/browser-notices";
import { sessionRateLimit } from "./services/session-rate-limit";
import { deviceGrantRevocation } from "./services/device-grant-revocation";
import { administratorRecovery } from "./services/admin-recovery";
import { administratorRoles, adminFactorRemovalGuard } from "./services/admin-roles";
import { authDatabase, includeAuthAccount } from "./services/auth-reset-revision";
import {
  bindPasskeyLogin,
  enforcePasskeyRegistration,
  passkeyLogin,
  passkeyStepUp,
  requirePasskeySecondFactor,
  verifiedPasskey,
} from "./services/passkey";
import { authenticationStrength, enforceAuthenticationStrength, recordAuthenticationProof } from "./services/auth-strength";
import { checkLoginBeforeSession, finishPasswordLogin, passwordProofFields, startPasswordAttempt } from "./services/password-login";
import { passwordReset } from "./services/password-reset";
import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { withCloudflare, type CloudflareGeolocation } from "better-auth-cloudflare";
import { admin } from "better-auth/plugins/admin";
import { defaultStatements, adminAc } from "better-auth/plugins/admin/access";
import { jwt, type Jwk } from "better-auth/plugins/jwt";
import { createAccessControl } from "better-auth/plugins/access";
import { customSession, emailOTP, twoFactor } from "better-auth/plugins";
import { oauthProvider } from "@better-auth/oauth-provider";
import type { Env } from "./types";
import {
  sendAuthEmail,
  renderEmailChangeEmail,
  renderPasswordResetEmail,
  renderVerificationEmail,
} from "./services/auth-emails";
import { resolveCaps, resolveSessionCaps, subsystemForAccessToken } from "./services/entitlements";
import { isolatedAuthCookies } from "./services/auth-cookies";
import { enforceFirstPartyConsent } from "./services/first-party-consent";
import { currentDeviceAuthority } from "./services/device-authority";
import { QuickloginAccountClientError } from "./services/quicklogin/account-client";
import { introspectionClaims, introspectionFindOne } from "./services/oauth-introspection";
import { authUrls } from "./auth-config";
import { DEVICE_SCOPE } from "./services/quicklogin/contracts";
import { OAUTH_CLIENT_SCOPES } from "./services/oauth-scopes";
import {
  assertQuickloginRefreshAllowed,
  createQuickloginConsentReference,
  quickloginAccessTokenClaims,
  QuickloginOAuthError,
} from "./services/quicklogin/oauth-grants";
import {
  assertRefreshTokenUserNotBanned,
  authorizationCodeOwner,
  revokeSessionOAuthTokens,
  clearDeviceTrust,
  revokeOAuthTokens,
  type OAuthTokenAdapter,
} from "./services/oauth-tokens";

// Must spread the admin plugin's defaultStatements: its built-in endpoints
// (listUsers/setRole/banUser/...) authorize against actions like
// user:["list","set-role","ban","delete","get"]. Defining a custom `user`
// statement without them strips those actions, so every admin API throws
// FORBIDDEN — which, called via auth.api.* without a catch, surfaces as a 500.
export const statement = {
  ...defaultStatements,
  oauthClient: ["create", "read", "update", "delete"],
  cquScope: ["assign", "revoke"],
  auditLog: ["read"],
  role: ["assign", "revoke"],
  entitlement: ["assign", "revoke"],
} as const;

export const ac = createAccessControl(statement);

export const roles = {
  user: ac.newRole({}),
  admin: ac.newRole({
    user: ["list", "get", "ban"],
    oauthClient: ["read"],
    auditLog: ["read"],
  }),
  superAdmin: ac.newRole({
    ...adminAc.statements,
    oauthClient: ["create", "read", "update", "delete"],
    cquScope: ["assign", "revoke"],
    auditLog: ["read"],
    role: ["assign", "revoke"],
    entitlement: ["assign", "revoke"],
  }),
};

// Scopes the OAuth provider accepts. The ordinary list lives in
// services/oauth-scopes; the device scope is appended only for the provider config.
export const OAUTH_SCOPES = [...OAUTH_CLIENT_SCOPES, DEVICE_SCOPE];

const supersededEmailProofs = new Set([
  "/email-otp/send-verification-otp",
  "/email-otp/check-verification-otp",
  "/email-otp/verify-email",
  "/send-verification-email",
]);

// Each request builds a fresh adapter. Reuse only a successful schema check
// for the same binding in this isolate, never the adapter or any user data.
const checkedSessionSchemas = new WeakSet<D1Database>();

// Share only the reads for this authenticated request with its after hooks.
// Better Auth still selects the live signing key and handles rotation.
const sessionReads = defineRequestState<{
  userId: string;
  keys: Jwk[];
  renew: Awaited<ReturnType<typeof prepareBrowserNoticeRenewal>>;
} | null>(() => null);

export function createAuth(env: Env, request: Request) {
  const urls = authUrls(env.BETTER_AUTH_URL);
  const sessionRead = request.method === "GET" && new URL(request.url).pathname === `${urls.basePath}/get-session`;
  const database = authDatabase(env.DATABASE, request, adminFactorRemovalGuard);
  const quickloginConsentReference = createQuickloginConsentReference(env);
  const { revoke: revokeDeviceGrants, plugin: deviceRevocation } = deviceGrantRevocation(env);
  const oauthAuthority = async (adapter: OAuthTokenAdapter, payload: Record<string, unknown>) => {
    try { return await currentDeviceAuthority(adapter, payload, env); }
    catch (error) {
      if (error instanceof QuickloginAccountClientError && ["FORBIDDEN", "DEVICE_REVOKED"].includes(error.code)) return null;
      throw error;
    }
  };
  const nativePasskey = verifiedPasskey(env.BETTER_AUTH_URL, env);
  const nativeTwoFactor = twoFactor({
    issuer: "auth.cqu.moe",
    twoFactorCookieMaxAge: 600,
    trustDeviceMaxAge: 60 * 60 * 24 * 30,
    totpOptions: { digits: 6, period: 30 },
  });
  const nativeAdmin = admin({ ac, roles, defaultRole: "user", adminRoles: ["admin", "superAdmin"] });
  const recovery = administratorRecovery(env, request, revokeDeviceGrants);
  const factors = accountFactors(env,request,revokeDeviceGrants);
  const codes = recoveryCodes(env,request,revokeDeviceGrants);
  // Retain the native plugins' login hooks, schemas and client API names.
  // Register exactly one handler for each overridden management endpoint.
  for (const plugin of [factors,codes,recovery]) {
    for (const [key,endpoint] of Object.entries(plugin.endpoints ?? {})) {
      const owner: BetterAuthPlugin | undefined = [nativePasskey,nativeTwoFactor,nativeAdmin].find(native=>Object.hasOwn(native.endpoints,key));
      if (owner?.endpoints) {
        owner.endpoints[key] = endpoint;
        delete plugin.endpoints![key];
      }
    }
  }

  return betterAuth({
    baseURL: env.BETTER_AUTH_URL,
    basePath: urls.basePath,
    secret: env.BETTER_AUTH_SECRET,
    ...withCloudflare(
      {
        d1Native: database,
        cf: (request.cf ?? {}) as CloudflareGeolocation,
        autoDetectIpAddress: true,
      },
      {
        session: { expiresIn: 7 * 86400, updateAge: 86400, cookieCache: { enabled: false } },
        emailAndPassword: {
          enabled: true,
          requireEmailVerification: true,
          revokeSessionsOnPasswordReset: true,
          onPasswordReset: async ({ user }) => {
            const { adapter } = await createAuth(env, request).$context;
            await revokeOAuthTokens(adapter, { kind: "user", userId: user.id });
            await clearDeviceTrust(adapter, user.id);
          },
          sendResetPassword: async ({ user, url }) => {
            await sendAuthEmail(env, {
              to: user.email,
              ...renderPasswordResetEmail(url),
            });
          },
        },
        verification: { additionalFields: { passwordLoginProof: { type: "string", required: false, input: false, returned: false }, authUserId: { type: "string", required: false, input: false } } },
        databaseHooks: {
          verification: {
            create: { before: async (verification, context) => {
              const owner = context?.context.session?.user.id ?? context?.context.newSession?.user.id;
              const value = context?.path === "/passkey/generate-authenticate-options"
                ? await bindPasskeyLogin(context, verification.value)
                : verification.value;
              return { data: { ...verification, value, ...await passwordProofFields(context?.path, verification.identifier, value), ...(owner ? { authUserId: owner } : {}) } };
            } },
          },
          session: {
            create: { before: async (session, context) => {
              if (!context) return;
              await includeAuthAccount(session.userId);
              if (await blockLegacySession(env, context, session.userId) === false) return false;
              await checkLoginBeforeSession(env.DATABASE, context, session.userId);
            } },
            delete: {
              before: async (session, context) => {
                const adapter = context?.context.adapter ?? (await createAuth(env, request).$context).adapter;
                await revokeSessionOAuthTokens(adapter, session.id, env.QUICKLOGIN_CLIENT_ID);
              },
            },
          },
          user: {
            update: {
              // Every ban path (native /admin/ban-user, admin routes, v1 API)
              // funnels through updateUser, so this is the single choke point
              // to cascade OAuth token revocation on ban.
              after: async (user, context) => {
                const banned = user as {
                  banned?: boolean | null;
                  banExpires?: Date | string | null;
                };
                if (!context || !isBanned(banned)) return;
                await revokeOAuthTokens(
                  context.context.adapter as OAuthTokenAdapter,
                  { kind: "user", userId: user.id },
                );
              },
            },
          },
        },
        hooks: {
          after: createAuthMiddleware(async (ctx) => {
            const passkeyChallenge = await requirePasskeySecondFactor(ctx);
            if (passkeyChallenge) return passkeyChallenge;
            await finishPasswordLogin(env.DATABASE, ctx);
            if (["/two-factor/verify-totp", "/two-factor/verify-backup-code", "/passkey/verify-authentication"].includes(ctx.path) && ctx.context.newSession && !(ctx.context.returned instanceof APIError)) {
              await recordAuthenticationProof(ctx.context, ctx.context.newSession, "strong", true, ctx.path === "/passkey/verify-authentication" ? "passkey" : "password");
            }
            if (["/sign-in/email", "/two-factor/verify-totp", "/two-factor/verify-backup-code", "/passkey/verify-authentication"].includes(ctx.path) &&
                ctx.context.newSession && !(ctx.context.returned instanceof APIError)) {
              const login = ctx.context.newSession;
              await recordNewBrowserLogin(env, ctx, { userId: login.user.id, email: login.user.email, sessionId: login.session.id,
                userAgent: ctx.headers?.get("user-agent") ?? null, ip: ctx.headers?.get("cf-connecting-ip") ?? null });
            }
            // Signing out ends the session; do not roll its browser marker forward on the way out.
            if (ctx.context.session && ctx.path !== "/sign-out" && !(ctx.context.returned instanceof APIError)) {
              const userId = ctx.context.session.user.id;
              const reads = sessionRead && ctx.path === "/get-session" ? await sessionReads.get() : null;
              const renew = reads?.userId === userId ? reads.renew : await prepareBrowserNoticeRenewal(env, ctx, userId);
              await renew?.(ctx);
            }
            if (!(ctx.context.returned instanceof APIError)) {
              const delivery = await loginRecoveryCodes(env, ctx);
              if (delivery) {
                ctx.setHeader("Cache-Control", "no-store");
                return ctx.json({ ...(ctx.context.returned as object), ...delivery });
              }
            }
            if (["/revoke-sessions", "/revoke-other-sessions"].includes(ctx.path) &&
                !(ctx.context.returned instanceof APIError) && ctx.context.session) {
              // Also covers an empty session deletion; write hooks already revoked non-empty sets.
              await revokeDeviceGrants(ctx.context.session.user.id, ctx.context);
              if (ctx.path === "/revoke-sessions") await revokeOAuthTokens(ctx.context.adapter, { kind: "user", userId: ctx.context.session.user.id });
            }
            if (["/revoke-sessions", "/revoke-other-sessions", "/revoke-session"].includes(ctx.path) &&
                !(ctx.context.returned instanceof APIError) && ctx.context.session) {
              await clearDeviceTrust(ctx.context.adapter, ctx.context.session.user.id);
            }
            if (ctx.path === "/admin/revoke-user-sessions" &&
                !(ctx.context.returned instanceof APIError) && ctx.body?.userId != null) {
              const userId = String(ctx.body.userId);
              await revokeDeviceGrants(userId, ctx.context);
              await revokeOAuthTokens(ctx.context.adapter, { kind: "user", userId });
            }
            if (ctx.path === "/admin/list-user-sessions" && !(ctx.context.returned instanceof APIError)) {
              const result = ctx.context.returned as { sessions: { id: string; token: string }[] };
              ctx.setHeader("Cache-Control", "no-store");
              // Existing administrative clients pass this opaque field back when revoking a device.
              return ctx.json({ sessions: result.sessions.map(session => ({
                ...session, token: adminDeviceReferencePrefix + session.id,
              })) });
            }
            if (ctx.path !== "/oauth2/introspect") return;
            const result = ctx.context.returned as Record<string, unknown> | undefined;
            if (!result || result.active !== true) return;
            const authority = await oauthAuthority(ctx.context.adapter, result);
            if (!authority) return ctx.json({ active: false });
            const { user, client } = authority;
            const sub = subsystemForAccessToken({ user, metadata: client.metadata });
            // skipConsent and subsystem are administrator-controlled client approval.
            // Profile/email remain exclusively in native scope-filtered userinfo.
            const response = { ...result };
            delete response.user;
            delete response.caps;
            delete response.cquBindStatus;
            if (!client.skipConsent || !sub) return ctx.json(response);
            return ctx.json({ ...response, ...await introspectionClaims(env.DATABASE, user, sub) });
          }),
          before: createAuthMiddleware(async (ctx) => {
            // Better Auth awaits schema validation before running endpoint hooks.
            if (sessionRead && ctx.context.checkSchema) checkedSessionSchemas.add(env.DATABASE);
            if (supersededEmailProofs.has(ctx.path)) {
              throw new APIError("BAD_REQUEST",{code:"EMAIL_PROOF_FLOW_REQUIRED",message:"请在注册或登录页面重新申请邮箱验证"});
            }
            if (["/change-email","/email-otp/request-email-change","/email-otp/change-email"].includes(ctx.path)) {
              throw new APIError("BAD_REQUEST",{code:"EMAIL_CHANGE_FLOW_REQUIRED",message:"请在账号安全设置中发起邮箱换绑"});
            }
            await startPasswordAttempt(env, ctx);
            await enforceFirstPartyConsent(ctx);
            if (["/passkey/generate-register-options","/passkey/verify-registration"].includes(ctx.path)) {
              const flowId = ctx.query?.flowId ?? ctx.body?.flowId ?? (ctx.request && new URL(ctx.request.url).searchParams.get("flowId"));
              // One route serves every enrollment context. The application's
              // purpose decides which ceremony may run, so a registration
              // application can never enter the recovery ceremony.
              if (typeof flowId==="string") {
                const flow = await ownedFlow(env, ctx, flowId);
                if (flow.purpose === "passkey_recovery") return recoverPasskeyCeremony(env,request,ctx,flowId,revokeDeviceGrants);
                if (flow.purpose === "registration") return registerPasskeyCeremony(env, ctx, flowId);
                throw new APIError("BAD_REQUEST",{code:"FLOW_EXPIRED",message:"申请无效或已过期"});
              }
            }
            await enforceAuthenticationStrength(ctx);
            if (ctx.path === "/admin/revoke-user-session" && typeof ctx.body?.sessionToken === "string"
                && ctx.body.sessionToken.startsWith(adminDeviceReferencePrefix)) {
              const id = ctx.body.sessionToken.slice(adminDeviceReferencePrefix.length);
              const token = await env.DATABASE.prepare("SELECT token FROM session WHERE id=?").bind(id).first<string>("token");
              if (token) ctx.body.sessionToken = token;
              // The native endpoint checks session:revoke before acting on either form of reference.
            }
            if (ctx.path === "/two-factor/verify-totp" && ctx.body?.enrollmentId) return finishTotpEnrollment(env, request, revokeDeviceGrants, ctx);
            if (ctx.path === "/two-factor/get-totp-uri") throw new APIError("FORBIDDEN", {message:"请重新配置身份验证器"});
            await enforcePasskeyRegistration(ctx);
            if (ctx.path === "/passkey/generate-register-options" && !ctx.query?.flowId) return { context: { query: ctx.query } };
            if (ctx.path === "/two-factor/enable" && ctx.body?.method === "otp") {
              throw new APIError("FORBIDDEN", { message: "邮箱验证码不能作为第二因子" });
            }
            // Our authorization-code policy has no confidential OIDC exception.
            const authorizationQuery = { ...ctx.query, ...ctx.body };
            if (ctx.path === "/oauth2/authorize" &&
                (!authorizationQuery?.code_challenge || authorizationQuery?.code_challenge_method !== "S256")) {
              throw new APIError("BAD_REQUEST", { code: "INVALID_REQUEST", message: "S256 PKCE is required" });
            }
            if (ctx.path === "/oauth2/token") {
              const body = ctx.body as {
                code?: unknown;
                grant_type?: unknown;
                client_id?: unknown;
                refresh_token?: unknown;
              } | undefined;
              try {
                const independentDeviceGrant = await assertQuickloginRefreshAllowed(env, ctx.context.adapter, {
                  grantType: body?.grant_type,
                  clientId: body?.client_id,
                  refreshToken: body?.refresh_token,
                });
                let owner;
                if (body?.grant_type === "refresh_token") {
                  owner = await assertRefreshTokenUserNotBanned(ctx.context.adapter, body.refresh_token, env.QUICKLOGIN_CLIENT_ID, independentDeviceGrant);
                } else if (body?.grant_type === "authorization_code") {
                  owner = await authorizationCodeOwner(env.DATABASE, body.code);
                }
                if (owner) await includeAuthAccount(owner);
              } catch (error) {
                if (error instanceof QuickloginOAuthError) {
                  throw new APIError("BAD_REQUEST", {
                    code: "INVALID_GRANT",
                    message: "invalid refresh token",
                  });
                }
                throw error;
              }
            }
            if (ctx.path === "/admin/ban-user" || ctx.path === "/admin/unban-user") {
              const isUnban = ctx.path === "/admin/unban-user";
              const session = await getSessionFromCtx(ctx);
              const targetId = (ctx.body as { userId?: unknown } | undefined)?.userId;
              // z.coerce.string() downstream accepts non-string ids; normalize the same way so the gate cannot be skipped by type juggling.
              const normalizedId = String(targetId);
              if (session && (isUnban || normalizedId !== session.user.id)) {
                const target = await ctx.context.internalAdapter.findUserById(normalizedId);
                const targetRole = (target as { role?: string | null } | null)?.role ?? "user";
                const targetRoles = targetRole.split(",").map((role) => role.trim());
                const callerRole = (session.user as { role?: string | null }).role ?? "user";
                const callerIsSuperAdmin = callerRole.split(",").map((role) => role.trim()).includes("superAdmin");
                if (targetRoles.some((role) => role === "admin" || role === "superAdmin") && !callerIsSuperAdmin) {
                  throw new APIError("FORBIDDEN", {
                    code: isUnban ? "CANNOT_UNBAN_ADMINS" : "CANNOT_BAN_ADMINS",
                    message: isUnban ? "只有 superAdmin 可以解禁 admin 或 superAdmin" : "只有 superAdmin 可以封禁 admin 或 superAdmin",
                  });
                }
              }
            }
            if (ctx.path === "/oauth2/introspect") {
              return { context: { body: ctx.body, query: ctx.query,
                context: { adapter: { findOne: introspectionFindOne(ctx.context.adapter) } },
              } };
            }
            return { context: { body: ctx.body, query: ctx.query } };
          }),
        },
        emailVerification: {
          sendOnSignUp: true,
          autoSignInAfterVerification: false,
          sendOnSignIn: false,
        },
        disabledPaths: [
          "/two-factor/send-otp",
          "/two-factor/verify-otp",
          "/token",
          "/sign-in/email-otp",
          "/email-otp/request-password-reset",
          "/forget-password/email-otp",
          "/email-otp/reset-password",
          "/verify-email",
        ],
        plugins: [
          deviceRevocation,
          administratorRoles(
            env.DATABASE,
            request,
            revokeDeviceGrants,
          ),
          nativePasskey,
          passkeyLogin(),
          passkeyStepUp(env.BETTER_AUTH_URL),
          securityActivity(env),
          deviceManagement(env, request, revokeDeviceGrants),
          passwordReset(env, request),
          authenticationStrength(env, (headers, method, code) => verifyCurrentFactor(env, request, headers, method, code)),
          nativeAdmin,
          jwt({
            adapter: sessionRead ? {
              async getJwks(ctx) {
                const reads = await sessionReads.get();
                if (reads && ctx.path === "/get-session") return reads.keys;
                return (await getCurrentAdapter(ctx.context.adapter)).findMany<Jwk>({ model: "jwks" });
              },
            } : undefined,
            jwt: { issuer: urls.issuer, audience: urls.issuer },
            jwks: {
              keyPairConfig: { alg: "EdDSA", crv: "Ed25519" },
            },
          }),
          oauthProvider({
            // Covers the extension's 15s timeout plus its first 24–36s retry.
            refreshTokenReuseInterval: 60,
            // Consumers introspect on every protected request, including private
            // Service Binding calls without an IP. Keep a bounded shared budget
            // sized for backend traffic instead of the native 100/min default.
            rateLimit: { introspect: { window: 60, max: 6000 } },
            // Native userinfo has already verified token, DPoP and replay here.
            // Check current authority without consuming the same proof twice.
            customUserInfoClaims: async ({ jwt }) => {
              const { adapter } = await createAuth(env, request).$context;
              if (!(await oauthAuthority(adapter, jwt))) {
                throw new APIError("UNAUTHORIZED", { code: "INVALID_TOKEN", message: "Invalid access token" });
              }
              return {};
            },
            loginPage: "/login",
            consentPage: "/oauth/authorize",
            scopes: OAUTH_SCOPES,
            // A session read never issues OAuth credentials. Seed on OAuth initialization.
            resources: sessionRead ? [] : [urls.issuer],
            // Each Worker has one D1 binding but a fresh adapter per request.
            // Remember only successful insert-only initialization. Audience
            // validation still reads the resource itself from D1.
            resourceSeedScope: "process",
            // Existing clients share this sole legacy resource. Future API/MCP
            // resources must enable per-client links before adding audiences.
            enforcePerClientResources: false,
            postLogin: {
              page: "/oauth/authorize",
              shouldRedirect: async () => false,
              consentReferenceId: quickloginConsentReference,
            },
            // 按 client→subsystem 只盖该片 caps(最小披露);拿不到映射则盖空 {},绝不盖全量。
            // 用 customAccessTokenClaims(oauth-provider)而非 jwt.definePayload:
            // 已核实 OAuth access token 不经 definePayload,且 definePayload 入参无 client_id。
            customAccessTokenClaims: async (info) => {
              const claims: Record<string, unknown> = {};
              const sub = subsystemForAccessToken(info);
              // The provider also rebuilds opaque claims during introspection.
              // Only the after hook can decide whether to disclose live caps.
              if (sub && tryGetCurrentAuthEndpointContext()?.path !== "/oauth2/introspect") {
                claims.caps = await resolveCaps(env.DATABASE, info.user!.id, sub);
              }
              try {
                return {
                  ...claims,
                  ...(await quickloginAccessTokenClaims(env, info)),
                };
              } catch (error) {
                if (error instanceof QuickloginOAuthError) {
                  throw new APIError("FORBIDDEN", {
                    code: error.code,
                    message: error.code,
                  });
                }
                throw error;
              }
            },
          }),
          emailOTP({
            async sendVerificationOTP({ email, otp, type }) {
              await sendAuthEmail(env, {
                to: email,
                ...(type === "change-email"
                  ? renderEmailChangeEmail(otp)
                  : renderVerificationEmail(otp)),
              });
            },
            otpLength: 6,
            expiresIn: 300,
            allowedAttempts: 3,
            storeOTP: "hashed",
            resendStrategy: "rotate",
            disableSignUp: true,
            overrideDefaultEmailVerification: true,
            changeEmail: { enabled: true, verifyCurrentEmail: true },
          }),
          recovery,
          nativeTwoFactor,
          passkeyRecovery(env),
          emailChange(env,request,revokeDeviceGrants),
          accountFlows(env),
          legacyLogin(env),
          verifiedRegistration(env),
          factors,
          accountPassword(env, request, revokeDeviceGrants),
          codes,
          // customSession 必须放在 plugins 数组最后:它内部调用 getSession()
          // 拿到已组装好的 {user, session}(含 admin 的 role),再追加 caps。
          // 返回值会"完全替换" get-session 响应体,故必须显式回传 user+session。
          customSession(async ({ user, session }, ctx) => {
            if (!sessionRead) return { user, session, caps: await resolveSessionCaps(env.DATABASE, user) };
            const adapter = await getCurrentAdapter(ctx.context.adapter);
            const [caps, keys, renew] = await Promise.all([
              resolveSessionCaps(env.DATABASE, user),
              adapter.findMany<Jwk>({ model: "jwks" }),
              prepareBrowserNoticeRenewal(env, ctx, user.id),
            ]);
            await sessionReads.set({ userId: user.id, keys, renew });
            return { user, session, caps };
          }),
        ],
        // OAuth redirects do not grant sibling websites account-mutation trust.
        // The configured Auth origin is already included by Better Auth.
        trustedOrigins: [],
        advanced: {
          ...isolatedAuthCookies(env.BETTER_AUTH_URL),
          ...(sessionRead ? { database: { joins: true, validateSchema: !checkedSessionSchemas.has(env.DATABASE) } } : {}),
        },
        rateLimit: {
          enabled: true,
          window: 60,
          max: 30,
          storage: "database",
          customStorage: sessionRead ? sessionRateLimit(database) : undefined,
          customRules: {
            // Gate and dialog reads share this endpoint without attempting a credential.
            "/security/status": { window: 60, max: 120 },
            "/two-factor/send-otp": { window: 60, max: 3 },
            "/two-factor/verify-totp": { window: 60, max: 5 },
            "/two-factor/verify-otp": { window: 60, max: 5 },
            "/two-factor/verify-backup-code": { window: 60, max: 5 },
            "/email-otp/send-verification-otp": { window: 60, max: 3 },
            "/email-otp/check-verification-otp": { window: 60, max: 5 },
            "/email-otp/verify-email": { window: 60, max: 5 },
            "/email-otp/request-email-change": { window: 60, max: 5 },
            "/email-otp/change-email": { window: 60, max: 5 },
          },
        },
      }
    ),
  });
}

async function verifyCurrentFactor(env: Env, request: Request, headers: Headers, method: "totp" | "backup-code", code: string): Promise<void> {
  const auth = createAuth(env, request);
  if (method === "totp") await auth.api.verifyTOTP({ headers, body: { code, trustDevice: false } });
  else await auth.api.verifyBackupCode({ headers, body: { code, trustDevice: false, disableSession: true } });
}
