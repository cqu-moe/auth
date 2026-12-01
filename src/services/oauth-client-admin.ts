import { APIError } from "better-auth/api";
import { isLoopbackHost } from "@better-auth/core/utils/host";
import type { z } from "@hono/zod-openapi";
import { OAUTH_CLIENT_SCOPES } from "./oauth-scopes";
import {
  hashOAuthClientSecret,
  generateOAuthClientSecret,
} from "../utils/oauth-secret";
import type { OAuthClientPatchBody } from "../api/v1/admin/oauth-clients.schema";

/** camelCase row as returned by the Better Auth adapter for `oauthClient`. */
export interface OAuthClientRow {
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

/** Raw D1 values used to validate an edit and condition its commit. */
export type OAuthClientWriteSnapshot = {
  clientId: string;
  clientSecret: string | null;
  tokenEndpointAuthMethod: string | null;
  applicationType: string | null;
  grantTypes: string | null;
  responseTypes: string | null;
  redirectUris: string;
};

function parseJsonArray(value: string): string[] {
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** The sqlite adapter may hand back a raw JSON string for array columns. */
function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? (value as string[])
    : typeof value === "string"
      ? parseJsonArray(value)
      : [];
}

/**
 * Plugin endpoints (adminCreateOAuthClient) throw APIError on validation or
 * authorization failures. Reduce one to the `code`/`status`/`message` triple the
 * Problem Details body needs, preserving the provider's error_description.
 */
export function oauthClientAdminFailure(error: unknown): {
  code: string;
  message: string;
  status: number;
} {
  if (error instanceof APIError) {
    const body = error.body as
      | { error_description?: string; message?: string }
      | undefined;
    // APIError.status can be a string name ("BAD_REQUEST") or a number; the
    // companion statusCode is always numeric, so prefer it for the HTTP status.
    return {
      code: "OAUTH_CLIENT_ERROR",
      message: body?.error_description ?? body?.message ?? "OAuth 客户端操作失败",
      status: typeof error.statusCode === "number" ? error.statusCode : 400,
    };
  }
  return { code: "INTERNAL_ERROR", message: "服务器内部错误", status: 500 };
}

/**
 * Map the API's snake_case update fields to the oauthClient DB model (camelCase),
 * mirroring the plugin's oauthToSchema. The plugin update endpoint enforces a
 * userId owner check admins cannot satisfy, so admin writes go via the adapter.
 */
export function oauthClientUpdateToSchema(
  update: z.infer<typeof OAuthClientPatchBody>
): Record<string, unknown> {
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
    if (update[snake as keyof typeof update] !== undefined) {
      out[camel] = update[snake as keyof typeof update];
    }
  }
  // scope is a space-delimited string in the OAuth API but stored as scopes[]
  if (typeof update.scope === "string") {
    out.scopes = update.scope.split(" ").filter(Boolean);
  }
  if (update.type === "user-agent-based") out.applicationType = "web";
  return out;
}

const DANGEROUS_URI_SCHEMES = ["javascript:", "data:", "vbscript:"];

/**
 * Mirror the provider's SafeUrlSchema redirect-URI validation: parseable URL,
 * no javascript:/data:/vbscript: scheme, and HTTPS unless the host is loopback.
 */
function badRedirectUri(uris: string[]): string | null {
  for (const uri of uris) {
    let parsed: URL;
    try {
      parsed = new URL(uri);
    } catch {
      return `回调 URI 不是合法 URL：${uri}`;
    }
    if (DANGEROUS_URI_SCHEMES.includes(parsed.protocol)) {
      return `回调 URI 不允许使用 ${parsed.protocol} 协议：${uri}`;
    }
    // Use the provider's own loopback semantics (127.0.0.0/8, ::1, *.localhost)
    // so we don't reject loopback redirect URIs the create path accepted.
    if (parsed.protocol === "http:" && !isLoopbackHost(parsed.host)) {
      return `回调 URI 必须使用 HTTPS（仅 loopback 主机可用 HTTP）：${uri}`;
    }
  }
  return null;
}

/**
 * Mirror the structural checks from the provider's checkOAuthClient against the
 * merged (existing + update) config. The create path runs that validation but the
 * adapter-direct PATCH bypasses it. Returns a human message when invalid, else null.
 */
export function validateOAuthClientUpdate(
  existing: OAuthClientWriteSnapshot,
  update: z.infer<typeof OAuthClientPatchBody>
): string | null {
  const authMethod =
    update.token_endpoint_auth_method ?? existing.tokenEndpointAuthMethod ?? undefined;
  const type = update.type ?? (existing.applicationType === "native"
    ? "native"
    : existing.tokenEndpointAuthMethod === "none" ? "user-agent-based" : "web");
  const isPublic = authMethod === "none";
  if (isPublic && type !== "native" && type !== "user-agent-based") {
    return "公开客户端 (token_endpoint_auth_method=none) 的类型必须是 native 或 user-agent-based";
  }
  if (!isPublic && type !== "web") {
    return "机密客户端的类型必须是 web";
  }
  // The provider treats NULL and stored empty grants as authorization_code.
  // The request schema requires at least one grant when an array is supplied.
  const grants = update.grant_types === undefined ? existing.grantTypes : update.grant_types;
  const grantTypes = asStringArray(grants);
  const hasCodeGrant = grantTypes.length === 0 || grantTypes.includes("authorization_code");
  const redirectUris = update.redirect_uris !== undefined
    ? asStringArray(update.redirect_uris)
    : asStringArray(existing.redirectUris);
  if (hasCodeGrant && redirectUris.length === 0) {
    return "authorization_code 授权类型需要至少一个回调 URI";
  }
  const responses = update.response_types === undefined ? existing.responseTypes : update.response_types;
  const hasCodeResponse = responses == null ? hasCodeGrant : asStringArray(responses).includes("code");
  if (hasCodeGrant !== hasCodeResponse) {
    return "authorization_code 授权类型与 code 响应类型必须同时配置";
  }
  // Validate redirect URI formats supplied by this update; existing values were
  // already validated at create time.
  if (update.redirect_uris !== undefined) {
    const bad = badRedirectUri(asStringArray(update.redirect_uris));
    if (bad) return bad;
  }
  if (update.post_logout_redirect_uris !== undefined) {
    const bad = badRedirectUri(asStringArray(update.post_logout_redirect_uris));
    if (bad) return bad;
  }
  // Scopes must stay within the provider's configured allowlist.
  if (typeof update.scope === "string") {
    const allowed = new Set(OAUTH_CLIENT_SCOPES);
    const bad = update.scope.split(" ").filter(Boolean).find((scope) => !allowed.has(scope));
    if (bad) return `不支持的 scope：${bad}`;
  }
  return null;
}

/**
 * Public list projection in the create/update API's snake_case vocabulary. The
 * seven fields beyond the documented OAuthClientView (tos_uri, policy_uri,
 * contacts, type, dpop_bound_access_tokens, subject_type, metadata) are read
 * by the deployed admin editor and must stay. client_secret is never projected.
 */
export function oauthClientAdminView(client: OAuthClientRow) {
  return {
    client_id: client.clientId,
    client_name: client.name ?? null,
    client_uri: client.uri ?? null,
    logo_uri: client.icon ?? null,
    tos_uri: client.tos ?? null,
    policy_uri: client.policy ?? null,
    contacts: asStringArray(client.contacts),
    redirect_uris: asStringArray(client.redirectUris),
    post_logout_redirect_uris: asStringArray(client.postLogoutRedirectUris),
    token_endpoint_auth_method: client.tokenEndpointAuthMethod ?? null,
    grant_types: asStringArray(client.grantTypes),
    response_types: asStringArray(client.responseTypes),
    // DB stores scopes as string[]; the API contract uses a space-delimited string.
    scope: asStringArray(client.scopes).join(" "),
    type: client.applicationType === "native"
      ? "native"
      : client.tokenEndpointAuthMethod === "none" ? "user-agent-based" : "web",
    dpop_bound_access_tokens: client.dpopBoundAccessTokens ?? false,
    require_pkce: client.requirePKCE ?? false,
    skip_consent: client.skipConsent ?? false,
    enable_end_session: client.enableEndSession ?? false,
    subject_type: client.subjectType ?? null,
    disabled: client.disabled ?? false,
    metadata: client.metadata ?? null,
  };
}

/** Match the token endpoint's hashed-client-secret mode when minting a secret. */
export async function mintHashedClientSecret() {
  const plaintext = generateOAuthClientSecret();
  return { plaintext, hashed: await hashOAuthClientSecret(plaintext) };
}
