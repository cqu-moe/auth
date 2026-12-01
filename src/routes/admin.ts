import { Hono } from "hono";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { APIError } from "better-auth/api";
import type { HonoEnv } from "../types";
import { createAuth, OAUTH_CLIENT_SCOPES } from "../auth";
import { isLoopbackHost } from "@better-auth/core/utils/host";
import { errorResponse } from "../utils/error";
import { oauthClientCquScopes } from "../db/schema";
import {
  hashOAuthClientSecret,
  generateOAuthClientSecret,
} from "../utils/oauth-secret";
import { drizzle } from "drizzle-orm/d1";
import { eq } from "drizzle-orm";
import { requireAdmin, requireRecentAdmin } from "../middleware/authentication";
import { JsonBodyError, parseJsonBody } from "../api/validation";
import {
  OAuthClientCreateBody,
  OAuthClientPatchBody,
  OAuthClientScopesBody,
  OAuthClientSecretBody,
} from "../api/v1/admin/oauth-clients.schema";

const admin = new Hono<HonoEnv>();

async function parseAdminJson<T>(
  c: Context<HonoEnv>,
  schema: Parameters<typeof parseJsonBody<T>>[1],
  optionalEmpty = false
): Promise<{ ok: true; data: T } | { ok: false; response: Response }> {
  try {
    return { ok: true, data: await parseJsonBody(c.req.raw, schema, { optionalEmpty }) };
  } catch (error) {
    if (!(error instanceof JsonBodyError)) throw error;
    return {
      ok: false,
      response: errorResponse(
        c,
        error.code,
        error.code === "UNSUPPORTED_MEDIA_TYPE" ? "仅支持 JSON 请求体" : "请求体无效",
        error.status
      ),
    };
  }
}

// Plugin endpoints (adminCreateOAuthClient/adminUpdateOAuthClient) throw
// APIError on validation/authorization failures. Called via auth.api.* without
// a catch, those bubble up as opaque 500s — translate them into the project's
// structured errorResponse shape, preserving the OAuth error_description.
function oauthClientError(c: Context<HonoEnv>, e: unknown) {
  if (e instanceof APIError) {
    const body = e.body as
      | { error_description?: string; message?: string }
      | undefined;
    const msg =
      body?.error_description ?? body?.message ?? "OAuth 客户端操作失败";
    // APIError.status can be a string name ("BAD_REQUEST") or a number; the
    // companion statusCode is always numeric, so prefer it for the HTTP status.
    const status = typeof e.statusCode === "number" ? e.statusCode : 400;
    return errorResponse(
      c,
      "OAUTH_CLIENT_ERROR",
      msg,
      status as ContentfulStatusCode
    );
  }
  return errorResponse(c, "INTERNAL_ERROR", "服务器内部错误", 500);
}

// Map OAuth snake_case update fields to the oauthClient DB model (camelCase),
// mirroring the plugin's oauthToSchema. Needed because the plugin update endpoint
// enforces a userId owner check admins can't satisfy, so we write via the adapter.
function oauthClientUpdateToSchema(update: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const map: Record<string, string> = {
    client_name: "name", client_uri: "uri", logo_uri: "icon", tos_uri: "tos",
    policy_uri: "policy", token_endpoint_auth_method: "tokenEndpointAuthMethod",
    type: "applicationType", subject_type: "subjectType", contacts: "contacts",
    redirect_uris: "redirectUris", post_logout_redirect_uris: "postLogoutRedirectUris",
    grant_types: "grantTypes", response_types: "responseTypes",
    skip_consent: "skipConsent", enable_end_session: "enableEndSession",
    require_pkce: "requirePKCE", dpop_bound_access_tokens: "dpopBoundAccessTokens", disabled: "disabled", metadata: "metadata",
  };
  for (const [snake, camel] of Object.entries(map)) {
    if (update[snake] !== undefined) out[camel] = update[snake];
  }
  // scope is a space-delimited string in the OAuth API but stored as scopes[]
  if (typeof update.scope === "string") {
    out.scopes = update.scope.split(" ").filter(Boolean);
  }
  if (update.type === "user-agent-based") out.applicationType = "web";
  return out;
}

// Mirror the provider's SafeUrlSchema redirect-URI validation: parseable URL,
// no javascript:/data:/vbscript: scheme, and HTTPS unless the host is loopback.
// Without this a malformed URI saved on edit makes authorize's new URL(...) throw.
const DANGEROUS_URI_SCHEMES = ["javascript:", "data:", "vbscript:"];
function badRedirectUri(uris: string[]): string | null {
  for (const uri of uris) {
    let u: URL;
    try {
      u = new URL(uri);
    } catch {
      return `回调 URI 不是合法 URL：${uri}`;
    }
    if (DANGEROUS_URI_SCHEMES.includes(u.protocol)) {
      return `回调 URI 不允许使用 ${u.protocol} 协议：${uri}`;
    }
    // Use the provider's own loopback semantics (127.0.0.0/8, ::1, *.localhost)
    // so we don't reject loopback redirect URIs the create path accepted.
    if (u.protocol === "http:" && !isLoopbackHost(u.host)) {
      return `回调 URI 必须使用 HTTPS（仅 loopback 主机可用 HTTP）：${uri}`;
    }
  }
  return null;
}

// Mirror the structural checks from the provider's checkOAuthClient against the
// merged (existing + update) config. The create path runs that validation but the
// adapter-direct PATCH bypasses it, so without this an edit could persist a config
// the provider rejects (e.g. auth method "none" with a non-public type, or
// authorization_code without redirect URIs), breaking later authorize/token flows.
// Returns a human message when invalid, else null.
function validateOAuthClientUpdate(
  existing: OAuthClientRow,
  update: Record<string, unknown>
): string | null {
  const authMethod =
    (update.token_endpoint_auth_method as string | undefined) ??
    existing.tokenEndpointAuthMethod ??
    undefined;
  const type = (update.type as string | undefined) ?? (existing.applicationType === "native" ? "native" : existing.tokenEndpointAuthMethod === "none" ? "user-agent-based" : "web");
  const isPublic = authMethod === "none";
  if (type) {
    if (isPublic && type !== "native" && type !== "user-agent-based") {
      return "公开客户端 (token_endpoint_auth_method=none) 的类型必须是 native 或 user-agent-based";
    }
    if (!isPublic && type !== "web") {
      return "机密客户端的类型必须是 web";
    }
  }
  const grantTypes =
    update.grant_types !== undefined
      ? asArray(update.grant_types)
      : asArray(existing.grantTypes);
  const redirectUris =
    update.redirect_uris !== undefined
      ? asArray(update.redirect_uris)
      : asArray(existing.redirectUris);
  if (
    (grantTypes.length === 0 || grantTypes.includes("authorization_code")) &&
    redirectUris.length === 0
  ) {
    return "authorization_code 授权类型需要至少一个回调 URI";
  }
  const responseTypes =
    update.response_types !== undefined
      ? asArray(update.response_types)
      : asArray(existing.responseTypes);
  if (
    grantTypes.includes("authorization_code") &&
    responseTypes.length > 0 &&
    !responseTypes.includes("code")
  ) {
    return "使用 authorization_code 时 response_types 必须包含 code";
  }
  // Validate redirect URI formats supplied by this update (existing values were
  // already validated at create time).
  if (update.redirect_uris !== undefined) {
    const bad = badRedirectUri(asArray(update.redirect_uris));
    if (bad) return bad;
  }
  if (update.post_logout_redirect_uris !== undefined) {
    const bad = badRedirectUri(asArray(update.post_logout_redirect_uris));
    if (bad) return bad;
  }
  // Scopes must stay within the provider's configured allowlist, else later
  // flows treat the stored client.scopes as valid and can mint unsupported scopes.
  if (typeof update.scope === "string") {
    const allowed = new Set(OAUTH_CLIENT_SCOPES);
    const bad = update.scope
      .split(" ")
      .filter(Boolean)
      .find((s) => !allowed.has(s));
    if (bad) return `不支持的 scope：${bad}`;
  }
  return null;
}

// Gate OAuth-client write endpoints by the oauthClient ACL. The admin middleware
// only checks the admin/superAdmin role string; per the roles config a plain
// admin has oauthClient:["read"] while superAdmin has create/update/delete. The
// write routes mutate the adapter directly (bypassing the plugin's own checks),
// so enforce the permission here or a read-only admin could write.
async function hasOAuthClientPermission(
  c: Context<HonoEnv>,
  auth: ReturnType<typeof createAuth>,
  action: "create" | "update" | "delete"
): Promise<boolean> {
  const res = await auth.api.userHasPermission({
    headers: c.req.raw.headers,
    body: { permissions: { oauthClient: [action] } },
  });
  return res.success === true;
}

async function hasCquScopePermission(
  c: Context<HonoEnv>,
  auth: ReturnType<typeof createAuth>
): Promise<boolean> {
  const res = await auth.api.userHasPermission({
    headers: c.req.raw.headers,
    body: { permissions: { cquScope: ["assign", "revoke"] } },
  });
  return res.success === true;
}

// Middleware: require admin or superAdmin role
admin.use("/*", requireAdmin);

// PATCH /api/admin/users/:id/cqu-binding - Change a user's CQU binding status.
// body { status: "revoked" | "active" } — REST 化的吊销/恢复（取代旧的
// POST .../revoke-cqu 与 .../unrevoke-cqu 两个动词端点），把绑定视作可 PATCH 状态的资源。
//
// 与用户自助解绑（DELETE /api/cqu/binding，删凭证+地址+destroy DO）不同：revoke/active
// 是 admin/系统动作，**保留** state/credentials（留痕审计），仅翻转状态：
//   - revoked：标记 cqu_bind_addresses.status=revoked（邮件管道拒收 revoked 绑定的码）+
//     DO /revoke（status → revoked，停 keepalive/relogin alarm，清在途锁）。
//   - active：翻回 cqu_bind_addresses.status=active（邮件管道恢复收码）+ DO /unrevoke
//     （status → expired + 立即 fire alarm，让保活探测复验存活 cookie 或凭凭证重登）。
// admin/superAdmin gating 由上方 admin.use("/*") 中间件覆盖。
admin.patch("/users/:id/cqu-binding", async (c) => {
  const userId = c.req.param("id");
  const body = await c.req
    .json<{ status?: string }>()
    .catch(() => ({}) as { status?: string });
  const status = body.status;

  if (status !== "revoked" && status !== "active") {
    return errorResponse(
      c,
      "INVALID_STATUS",
      'status 必须是 "revoked" 或 "active"',
      400
    );
  }

  try {
    const pending = await c.env.DATABASE.prepare("SELECT 1 AS pending FROM cqu_bind_addresses WHERE user_id = ? AND status = 'deleting' UNION ALL SELECT 1 FROM cqu_credentials WHERE user_id = ? AND status = 'deleting'").bind(userId, userId).first();
    if (pending) return errorResponse(c, "CQU_BINDING_UPDATE_FAILED", "解绑尚未完成，请先重试解绑", 409);
    // Include legacy credentials-only accounts. Preserve a concurrently started
    // deletion: administrative reactivation must never erase that intent.
    await c.env.DATABASE.batch([
      c.env.DATABASE.prepare("UPDATE cqu_bind_addresses SET status = ? WHERE user_id = ? AND status != 'deleting'").bind(status, userId),
      c.env.DATABASE.prepare("UPDATE cqu_credentials SET status = ? WHERE user_id = ? AND status != 'deleting'").bind(status, userId),
    ]);

    // DO：revoked → /revoke（status → revoked，deleteAlarm，清 loginInFlight）；
    // active → /unrevoke（status → expired，setAlarm now → keepalive/relogin）。
    // 空/未初始化 DO 是安全 no-op（只设 status）。
    const action = status === "revoked" ? "revoke" : "unrevoke";
    const stub = c.env.CQU_SESSION.get(c.env.CQU_SESSION.idFromName(userId));
    // DO 内部异常返回 500 JSON(不 reject)。不查 res.ok 会把它当成功而仍返回
    // {success:true}, 但 D1 已翻转 → 半完成态。显式检查, 让 D1 与 DO 一致。
    const res = await stub.fetch(
      new Request(`https://do/${action}`, { method: "POST" })
    );
    if (!res.ok) {
      return errorResponse(c, "CQU_BINDING_UPDATE_FAILED", "DO 操作失败，请重试", 500);
    }

    return c.json({ success: true, status });
  } catch (e) {
    console.error(
      `[admin] cqu-binding ${status} failed for userId=${userId}: ${e instanceof Error ? e.message : String(e)}`
    );
    return errorResponse(c, "CQU_BINDING_UPDATE_FAILED", "更新 CQU 绑定状态失败", 500);
  }
});

// Shape of a row returned by adapter.findMany({ model: "oauthClient" }).
// Fields are camelCase (the oauthClient DB model's field names). Array/json
// fields are typed as `unknown` because the adapter's output transform may, in
// degenerate cases, hand back a raw string instead of a parsed value — asArray
// normalizes that. clientSecret is intentionally present here (the adapter
// returns it) but never copied into the response.
interface OAuthClientRow {
  clientId: string;
  name?: string | null;
  uri?: string | null;
  icon?: string | null;
  tos?: string | null;
  policy?: string | null;
  contacts?: unknown;
  redirectUris?: unknown;
  postLogoutRedirectUris?: unknown;
  tokenEndpointAuthMethod?: string | null;
  grantTypes?: unknown;
  responseTypes?: unknown;
  scopes?: unknown;
  applicationType?: string | null;
  requirePKCE?: boolean | null;
  dpopBoundAccessTokens?: boolean | null;
  skipConsent?: boolean | null;
  enableEndSession?: boolean | null;
  subjectType?: string | null;
  disabled?: boolean | null;
  metadata?: unknown;
  clientSecret?: string | null;
}

// Parse a value that should be a JSON array; returns [] on anything malformed.
function safeJsonArray(v: string): string[] {
  try {
    const parsed = JSON.parse(v);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

// Defensive coercion to a string[]. The D1/sqlite adapter has
// supportsArrays === false, so its output transform runs safeJSONParse on
// string[] fields and normally yields a real array. We still guard against a
// raw JSON string slipping through, so this endpoint is robust regardless of
// the underlying adapter's serialization behavior.
function asArray(v: unknown): string[] {
  return Array.isArray(v)
    ? (v as string[])
    : typeof v === "string"
      ? safeJsonArray(v)
      : [];
}

// GET /api/admin/oauth-clients - List all registered OAuth clients with their
// full configuration (snake_case, matching the create/update API contract so
// the edit form reads and writes the same field names).
admin.get("/oauth-clients", async (c) => {
  const auth = createAuth(c.env, c.req.raw);
  const ctx = await auth.$context;
  const clients = await ctx.adapter.findMany<OAuthClientRow>({
    model: "oauthClient",
  });

  // Key by the public client_id: scope storage + the scope middleware both
  // match on it (payload.azp ?? payload.client_id), so the frontend's
  // client.id must be that same value for the scope round-trip to line up.
  return c.json({
    data: clients.map((client) => ({
      // Legacy fields kept for the already-deployed frontend, which reads
      // id / clientId / name. Do not remove.
      id: client.clientId,
      clientId: client.clientId,
      name: client.name ?? client.clientId,
      // Full config in snake_case for the edit form.
      client_id: client.clientId,
      client_name: client.name ?? null,
      client_uri: client.uri ?? null,
      logo_uri: client.icon ?? null,
      tos_uri: client.tos ?? null,
      policy_uri: client.policy ?? null,
      contacts: asArray(client.contacts),
      redirect_uris: asArray(client.redirectUris),
      post_logout_redirect_uris: asArray(client.postLogoutRedirectUris),
      token_endpoint_auth_method: client.tokenEndpointAuthMethod ?? null,
      grant_types: asArray(client.grantTypes),
      response_types: asArray(client.responseTypes),
      // DB stores scopes as string[]; the API contract uses a space-delimited
      // string. Use asArray so a raw JSON-string value (sqlite serialization)
      // is parsed too, not joined as the literal "[\"openid\",...]" token.
      scope: asArray(client.scopes).join(" "),
      type: client.applicationType === "native" ? "native" : client.tokenEndpointAuthMethod === "none" ? "user-agent-based" : "web",
      dpop_bound_access_tokens: client.dpopBoundAccessTokens ?? false,
      require_pkce: client.requirePKCE ?? false,
      skip_consent: client.skipConsent ?? false,
      enable_end_session: client.enableEndSession ?? false,
      subject_type: client.subjectType ?? null,
      disabled: client.disabled ?? false,
      metadata: client.metadata ?? null,
      // client_secret is intentionally omitted: it is stored hashed and is
      // sensitive — it must never be returned by a list endpoint.
    })),
  });
});

// PUT /api/admin/oauth-clients/:id/scopes - Configure CQU scopes for an OAuth client
admin.put("/oauth-clients/:id/scopes", requireRecentAdmin, async (c) => {
  const auth = createAuth(c.env, c.req.raw);
  if (!(await hasCquScopePermission(c, auth))) {
    return errorResponse(c, "FORBIDDEN", "需要 CQU scope 写权限", 403);
  }
  const parsed = await parseAdminJson(c, OAuthClientScopesBody);
  if (!parsed.ok) return parsed.response;
  const clientId = c.req.param("id");
  const { scopes } = parsed.data;

  // Validate scope format: cqu:ticket:<service> or cqu:ticket:*
  const validPattern = /^cqu:ticket:([\w*]+)$/;
  if (new Set(scopes).size !== scopes.length) {
    return errorResponse(c, "INVALID_SCOPES", "scopes 不能重复", 400);
  }
  for (const scope of scopes) {
    if (!validPattern.test(scope)) {
      return errorResponse(c, "INVALID_SCOPE", `无效的 scope: ${scope}`, 400);
    }
  }

  const db = drizzle(c.env.DATABASE);

  const del = db
    .delete(oauthClientCquScopes)
    .where(eq(oauthClientCquScopes.clientId, clientId));

  if (scopes.length > 0) {
    const ins = db
      .insert(oauthClientCquScopes)
      .values(scopes.map((scope) => ({ clientId, scope })));
    await db.batch([del, ins]);
  } else await del;

  return c.json({ success: true, clientId, scopes });
});

// GET /api/admin/oauth-clients/:id/scopes - Get CQU scopes for an OAuth client
admin.get("/oauth-clients/:id/scopes", async (c) => {
  const clientId = c.req.param("id");
  const db = drizzle(c.env.DATABASE);
  const rows = await db
    .select()
    .from(oauthClientCquScopes)
    .where(eq(oauthClientCquScopes.clientId, clientId))
    .all();

  return c.json({ clientId, scopes: rows.map((r) => r.scope) });
});

// POST /api/admin/oauth-clients - Register a new OAuth client.
// adminCreateOAuthClient is a SERVER_ONLY plugin endpoint; body is snake_case
// (redirect_uris, client_name, ...). The plaintext client_secret is returned
// exactly once here and never again — the frontend must surface it immediately.
admin.post("/oauth-clients", requireRecentAdmin, async (c) => {
  const auth = createAuth(c.env, c.req.raw);
  if (!(await hasOAuthClientPermission(c, auth, "create"))) {
    return errorResponse(c, "FORBIDDEN", "需要 OAuth 客户端写权限", 403);
  }
  const parsed = await parseAdminJson(c, OAuthClientCreateBody);
  if (!parsed.ok) return parsed.response;
  try {
    const result = await auth.api.adminCreateOAuthClient({
      headers: c.req.raw.headers,
      body: {
        ...parsed.data,
        application_type: parsed.data.type === "native" ? "native" : "web",
        require_pkce: true,
      } as never,
    });
    return c.json({ data: result });
  } catch (e) {
    return oauthClientError(c, e);
  }
});

// PATCH /api/admin/oauth-clients/:id - Edit a client. The plugin update endpoint
// enforces a userId owner check admins can't satisfy for clients they don't own,
// so map snake_case -> DB model and write via the adapter (same as rotate/delete).
admin.patch("/oauth-clients/:id", requireRecentAdmin, async (c) => {
  const auth = createAuth(c.env, c.req.raw);
  if (!(await hasOAuthClientPermission(c, auth, "update"))) {
    return errorResponse(c, "FORBIDDEN", "需要 OAuth 客户端写权限", 403);
  }
  const parsed = await parseAdminJson(c, OAuthClientPatchBody);
  if (!parsed.ok) return parsed.response;
  const clientId = c.req.param("id");
  const update = parsed.data as Record<string, unknown>;
  const dbUpdate = oauthClientUpdateToSchema(update);
  if (Object.keys(dbUpdate).length === 0) {
    return errorResponse(c, "NO_UPDATE", "没有可更新的字段", 400);
  }
  const ctx = await auth.$context;
  // Validate the merged config (existing + this update) the way the provider's
  // create path does, since the adapter-direct write skips checkOAuthClient.
  const existing = await ctx.adapter.findOne<OAuthClientRow>({
    model: "oauthClient",
    where: [{ field: "clientId", value: clientId }],
  });
  if (!existing) return errorResponse(c, "NOT_FOUND", "客户端不存在", 404);
  const invalid = validateOAuthClientUpdate(existing, update);
  if (invalid) return errorResponse(c, "INVALID_CLIENT_METADATA", invalid, 400);
  // Keep the secret consistent with the auth method (the create path does the
  // same via isPublic). Public clients hold no secret; switching a public client
  // to confidential must mint one — returned once — or the token endpoint can
  // neither require nor validate a secret and the client breaks.
  let revealedSecret: string | undefined;
  if (typeof update.token_endpoint_auth_method === "string") {
    if (update.token_endpoint_auth_method === "none") {
      dbUpdate.clientSecret = null;
    } else if (!existing.clientSecret) {
      revealedSecret = generateOAuthClientSecret();
      dbUpdate.clientSecret = await hashOAuthClientSecret(revealedSecret);
    }
  }
  const updated = await ctx.adapter.update({
    model: "oauthClient",
    where: [{ field: "clientId", value: clientId }],
    update: { ...dbUpdate, updatedAt: new Date() },
  });
  if (!updated) return errorResponse(c, "NOT_FOUND", "客户端不存在", 404);
  return c.json(
    revealedSecret
      ? { success: true, data: { client_id: clientId, client_secret: revealedSecret } }
      : { success: true }
  );
});

// POST /api/admin/oauth-clients/:id/rotate-secret - Issue a fresh client secret.
// The plugin's own rotate endpoint enforces an owner check that admins can't
// satisfy, so we write directly via the adapter. The stored value must match
// the plugin's "hashed" mode (SHA-256/base64url) or validateClientCredentials
// rejects it; the plaintext is returned once.
admin.post("/oauth-clients/:id/rotate-secret", requireRecentAdmin, async (c) => {
  const auth = createAuth(c.env, c.req.raw);
  if (!(await hasOAuthClientPermission(c, auth, "update"))) {
    return errorResponse(c, "FORBIDDEN", "需要 OAuth 客户端写权限", 403);
  }
  const parsed = await parseAdminJson(c, OAuthClientSecretBody, true);
  if (!parsed.ok) return parsed.response;
  const clientId = c.req.param("id");
  const ctx = await auth.$context;
  const existing = await ctx.adapter.findOne<OAuthClientRow>({
    model: "oauthClient",
    where: [{ field: "clientId", value: clientId }],
  });
  if (!existing) return errorResponse(c, "NOT_FOUND", "客户端不存在", 404);
  // Public clients have no secret (mirrors the plugin's rotate, which rejects
  // them): writing one would be misleading since the token endpoint still
  // accepts requests without it. Make it confidential first.
  if (existing.tokenEndpointAuthMethod === "none" || !existing.clientSecret) {
    return errorResponse(
      c,
      "PUBLIC_CLIENT_NO_SECRET",
      "公开客户端没有可轮换的密钥，请先将其改为机密客户端",
      400
    );
  }
  const secret = generateOAuthClientSecret();
  const hashed = await hashOAuthClientSecret(secret);
  const updated = await ctx.adapter.update({
    model: "oauthClient",
    where: [{ field: "clientId", value: clientId }],
    update: { clientSecret: hashed },
  });
  if (!updated) return errorResponse(c, "NOT_FOUND", "客户端不存在", 404);
  return c.json({ data: { client_id: clientId, client_secret: secret } });
});

// DELETE /api/admin/oauth-clients/:id - Remove a client and its CQU scopes.
// The plugin delete endpoint also enforces an owner check, so we delete via the
// adapter and cascade-clean oauth_client_cqu_scopes (keyed by public client_id)
// since there's no DB-level foreign key.
admin.delete("/oauth-clients/:id", requireRecentAdmin, async (c) => {
  const auth = createAuth(c.env, c.req.raw);
  if (!(await hasOAuthClientPermission(c, auth, "delete"))) {
    return errorResponse(c, "FORBIDDEN", "需要 OAuth 客户端写权限", 403);
  }
  const clientId = c.req.param("id");
  const ctx = await auth.$context;
  // Provider tables (oauthAccessToken/oauthRefreshToken/oauthConsent) reference
  // oauthClient(clientId) without ON DELETE CASCADE, so remove dependent rows
  // first or deleting a used client FK-errors (→500) / orphans rows. Access
  // tokens reference refresh tokens, so they must go before refresh tokens.
  for (const model of [
    "oauthAccessToken",
    "oauthRefreshToken",
    "oauthConsent",
  ]) {
    await ctx.adapter.deleteMany({
      model,
      where: [{ field: "clientId", value: clientId }],
    });
  }
  await ctx.adapter.delete({
    model: "oauthClient",
    where: [{ field: "clientId", value: clientId }],
  });
  const db = drizzle(c.env.DATABASE);
  await db
    .delete(oauthClientCquScopes)
    .where(eq(oauthClientCquScopes.clientId, clientId));
  return c.json({ success: true });
});

export { admin };
