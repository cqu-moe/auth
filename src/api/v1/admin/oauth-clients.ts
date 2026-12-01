import { Hono, type Context } from "hono";
import { drizzle } from "drizzle-orm/d1";
import { eq } from "drizzle-orm";
import { createAuth } from "../../../auth";
import { oauthClientCquScopes } from "../../../db/schema";
import { requireRecentAdmin } from "../../../middleware/authentication";
import { authDatabase } from "../../../services/auth-reset-revision";
import type { HonoEnv } from "../../../types";
import { problem } from "../../problem";
import { JsonBodyError, jsonBodyProblem, parseJsonBody } from "../../validation";
import {
  DEFAULT_TOKEN_ENDPOINT_AUTH_METHOD,
  OAuthClientCreateBody,
  OAuthClientPatchBody,
  OAuthClientScopesBody,
  OAuthClientSecretBody,
} from "./oauth-clients.schema";
import {
  mintHashedClientSecret,
  oauthClientAdminFailure,
  oauthClientAdminView,
  oauthClientUpdateToSchema,
  validateOAuthClientUpdate,
  type OAuthClientRow,
} from "../../../services/oauth-client-admin";

const CQU_TICKET_SCOPE = /^cqu:ticket:([\w*]+)$/;

type AdminContext = Context<HonoEnv>;
type Auth = ReturnType<typeof createAuth>;
type AuthAdapter = Awaited<Auth["$context"]>["adapter"];

async function parseBody<T>(
  c: AdminContext,
  schema: Parameters<typeof parseJsonBody<T>>[1],
  optionalEmpty = false
): Promise<T | Response> {
  try {
    return await parseJsonBody(c.req.raw, schema, { optionalEmpty });
  } catch (error) {
    if (error instanceof JsonBodyError) return jsonBodyProblem(c, error);
    throw error;
  }
}

function adminError(c: AdminContext, error: unknown) {
  const { code, message, status } = oauthClientAdminFailure(error);
  return problem(c, code, message, status);
}

/**
 * Gate OAuth-client writes by the oauthClient ACL. The admin middleware only
 * checks the role string; a plain admin holds oauthClient:["read"] while
 * superAdmin holds create/update/delete. These routes mutate the adapter
 * directly, bypassing the plugin's own checks.
 */
async function hasOAuthClientPermission(
  auth: Auth,
  headers: Headers,
  action: "create" | "update" | "delete"
) {
  const result = await auth.api.userHasPermission({
    headers,
    body: { permissions: { oauthClient: [action] } },
  });
  return result.success === true;
}

async function hasCquScopePermission(c: AdminContext) {
  const auth = createAuth(c.env, c.req.raw);
  const result = await auth.api.userHasPermission({
    headers: c.req.raw.headers,
    body: { permissions: { cquScope: ["assign", "revoke"] } },
  });
  return result.success === true;
}

function rejected(c: AdminContext, message: string) {
  return problem(c, "FORBIDDEN", message, 403);
}

function findClient(adapter: AuthAdapter, clientId: string) {
  return adapter.findOne<OAuthClientRow>({
    model: "oauthClient",
    where: [{ field: "clientId", value: clientId }],
  });
}

async function updateClient(c: AdminContext, adapter: AuthAdapter, existing: OAuthClientRow, update: Record<string, unknown>) {
  // Both conversion and rotation decide which secret to reveal from this snapshot.
  const count = await adapter.updateMany({
    model: "oauthClient",
    where: [
      { field: "clientId", value: existing.clientId },
      { field: "tokenEndpointAuthMethod", value: existing.tokenEndpointAuthMethod ?? null },
      { field: "clientSecret", value: existing.clientSecret ?? null },
    ],
    update,
  });
  if (count === 1) return;
  if (await findClient(adapter, existing.clientId)) {
    return problem(c, "OAUTH_CLIENT_CHANGED", "客户端凭据已变更，请刷新后重试", 409);
  }
  return problem(c, "NOT_FOUND", "客户端不存在", 404);
}

export function createAdminOAuthClientsApi() {
  const api = new Hono<HonoEnv>();

  api.get("/", async (c) => {
    const ctx = await createAuth(c.env, c.req.raw).$context;
    const clients = await ctx.adapter.findMany<OAuthClientRow>({ model: "oauthClient" });
    return c.json({ data: clients.map(oauthClientAdminView) });
  });

  api.post("/", requireRecentAdmin, async (c) => {
    const auth = createAuth(c.env, c.req.raw);
    if (!(await hasOAuthClientPermission(auth, c.req.raw.headers, "create"))) {
      return rejected(c, "需要 OAuth 客户端写权限");
    }
    const input = await parseBody(c, OAuthClientCreateBody);
    if (input instanceof Response) return input;
    try {
      const result = await auth.api.adminCreateOAuthClient({
        headers: c.req.raw.headers,
        body: {
          ...input,
          application_type: input.type === "native" ? "native" : "web",
          require_pkce: true,
        } as never,
      });
      return c.json({ data: result }, 201);
    } catch (error) {
      return adminError(c, error);
    }
  });

  api.patch("/:id", requireRecentAdmin, async (c) => {
    const auth = createAuth(c.env, c.req.raw);
    if (!(await hasOAuthClientPermission(auth, c.req.raw.headers, "update"))) {
      return rejected(c, "需要 OAuth 客户端写权限");
    }
    const input = await parseBody(c, OAuthClientPatchBody);
    if (input instanceof Response) return input;
    // A null method resets to the provider default. Validate and persist the
    // same method and use it to decide whether this edit needs a new secret.
    if (input.token_endpoint_auth_method === null) {
      input.token_endpoint_auth_method = DEFAULT_TOKEN_ENDPOINT_AUTH_METHOD;
    }
    const clientId = c.req.param("id");
    const dbUpdate = oauthClientUpdateToSchema(input);
    if (Object.keys(dbUpdate).length === 0) {
      return problem(c, "NO_UPDATE", "没有可更新的字段", 400);
    }
    const { adapter } = await auth.$context;
    const existing = await findClient(adapter, clientId);
    if (!existing) return problem(c, "NOT_FOUND", "客户端不存在", 404);
    // Validate the merged config the way the provider's create path does, since
    // the adapter-direct write skips checkOAuthClient.
    const invalid = validateOAuthClientUpdate(existing, input);
    if (invalid) return problem(c, "INVALID_CLIENT_METADATA", invalid, 400);
    // Keep the secret consistent with the auth method (the create path does the
    // same via isPublic). Switching a public client to confidential mints one and
    // returns it once, or the token endpoint can neither require nor validate it.
    let revealedSecret: string | undefined;
    if (typeof input.token_endpoint_auth_method === "string") {
      if (input.token_endpoint_auth_method === "none") {
        dbUpdate.clientSecret = null;
      } else if (!existing.clientSecret) {
        const minted = await mintHashedClientSecret();
        revealedSecret = minted.plaintext;
        dbUpdate.clientSecret = minted.hashed;
      }
    }
    const failure = await updateClient(c, adapter, existing, { ...dbUpdate, updatedAt: new Date() });
    if (failure) return failure;
    return c.json(
      revealedSecret
        ? { data: { client_id: clientId, client_secret: revealedSecret } }
        : { data: { client_id: clientId } }
    );
  });

  api.delete("/:id", requireRecentAdmin, async (c) => {
    const auth = createAuth(c.env, c.req.raw);
    if (!(await hasOAuthClientPermission(auth, c.req.raw.headers, "delete"))) {
      return rejected(c, "需要 OAuth 客户端写权限");
    }
    const clientId = c.req.param("id");
    const db = authDatabase(c.env.DATABASE, c.req.raw);
    // Access tokens reference refresh tokens. School scopes have no FK and
    // must commit with the provider rows under the same auth revision check.
    await db.batch([
      db.prepare("DELETE FROM oauthAccessToken WHERE clientId = ?").bind(clientId),
      db.prepare("DELETE FROM oauthRefreshToken WHERE clientId = ?").bind(clientId),
      db.prepare("DELETE FROM oauthConsent WHERE clientId = ?").bind(clientId),
      db.prepare("DELETE FROM oauthClient WHERE clientId = ?").bind(clientId),
      db.prepare("DELETE FROM oauth_client_cqu_scopes WHERE client_id = ?").bind(clientId),
    ]);
    return c.body(null, 204);
  });

  api.get("/:id/scopes", async (c) => {
    const clientId = c.req.param("id");
    const db = drizzle(c.env.DATABASE);
    const rows = await db
      .select()
      .from(oauthClientCquScopes)
      .where(eq(oauthClientCquScopes.clientId, clientId))
      .all();
    return c.json({ data: { client_id: clientId, scopes: rows.map((row) => row.scope) } });
  });

  api.put("/:id/scopes", requireRecentAdmin, async (c) => {
    if (!(await hasCquScopePermission(c))) {
      return rejected(c, "需要 CQU scope 写权限");
    }
    const input = await parseBody(c, OAuthClientScopesBody);
    if (input instanceof Response) return input;
    const clientId = c.req.param("id");
    const { scopes } = input;
    // The schema already rejects duplicates; the ticket pattern is the remaining rule.
    for (const scope of scopes) {
      if (!CQU_TICKET_SCOPE.test(scope)) {
        return problem(c, "INVALID_SCOPE", `无效的 scope: ${scope}`, 400);
      }
    }

    const db = drizzle(c.env.DATABASE);
    const del = db.delete(oauthClientCquScopes).where(eq(oauthClientCquScopes.clientId, clientId));
    if (scopes.length > 0) {
      const ins = db
        .insert(oauthClientCquScopes)
        .values(scopes.map((scope) => ({ clientId, scope })));
      await db.batch([del, ins]);
    } else {
      await del;
    }
    return c.json({ data: { client_id: clientId, scopes } });
  });

  api.post("/:id/secrets", requireRecentAdmin, async (c) => {
    const auth = createAuth(c.env, c.req.raw);
    if (!(await hasOAuthClientPermission(auth, c.req.raw.headers, "update"))) {
      return rejected(c, "需要 OAuth 客户端写权限");
    }
    const input = await parseBody(c, OAuthClientSecretBody, true);
    if (input instanceof Response) return input;
    const clientId = c.req.param("id");
    const { adapter } = await auth.$context;
    const existing = await findClient(adapter, clientId);
    if (!existing) return problem(c, "NOT_FOUND", "客户端不存在", 404);
    // Public clients have no secret (mirrors the plugin's rotate): the token
    // endpoint still accepts requests without one, so writing one is misleading.
    if (existing.tokenEndpointAuthMethod === "none" || !existing.clientSecret) {
      return problem(
        c,
        "PUBLIC_CLIENT_NO_SECRET",
        "公开客户端没有可轮换的密钥，请先将其改为机密客户端",
        400
      );
    }
    const { plaintext, hashed } = await mintHashedClientSecret();
    const failure = await updateClient(c, adapter, existing, { clientSecret: hashed });
    if (failure) return failure;
    return c.json({ data: { client_id: clientId, client_secret: plaintext } }, 201);
  });

  return api;
}
