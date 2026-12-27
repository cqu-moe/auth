import { expireLegacyAuthCookies } from "../../services/auth-cookies";
import { inheritAuthResetRevision, prepareIntrospection } from "../../services/auth-reset-revision";
import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { createAuth } from "../../auth";
import { lifecycleFromContext } from "../../lib/request-lifecycle";
import type { HonoEnv } from "../../types";
import { AUTH_OPERATIONS } from "../auth-operations.generated";
import {
  TURNSTILE_ACTIONS,
  TURNSTILE_TOKEN_HEADER,
} from "../../../shared/turnstile";
import { verifyTurnstileToken } from "../../services/turnstile";
import {
  captureAuthFlowFinished,
  captureAuthFlowStarted,
} from "../../lib/posthog";
import {
  authFlowDescriptor,
  classifyAuthFlowResponse,
  readResponseShape,
  responseUserId,
  type AuthFlowDescriptor,
} from "./auth-telemetry";
import { securityModelOperation } from "../openapi/security-model";
import { authProblemBody } from "../problem";

/**
 * #123 custom business endpoints speak RFC 9457. Better Auth converts custom
 * APIError values to its own JSON shape, so adapt only their error responses at
 * the HTTP boundary and preserve native Better Auth endpoints byte-for-byte.
 */
async function securityModelProblemResponse(
  path: string,
  method: string,
  response: Response
) {
  const runtimePath = `/api/v1/auth${path}`.replace(/\{([^}]+)\}/g, ":$1");
  const contract = securityModelOperation(method, runtimePath);
  if (!contract || contract.native || response.status < 400 || response.status >= 600) return response;
  const text = await response.clone().text();
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    return response;
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) return response;
  const error = body as Record<string, unknown>;
  if (typeof error.detail === "string") return new Response(text, response);
  const code = typeof error.code === "string" ? error.code
    : response.status === 401 ? "SESSION_REQUIRED" : "INTERNAL_ERROR";
  const message = typeof error.message === "string" ? error.message
    : response.status === 401 ? "请登录后继续" : "请求未能完成";
  const payload = authProblemBody(response.status, code, message);
  const headers = new Headers(response.headers);
  headers.set("content-type", "application/problem+json");
  headers.set("cache-control", "no-store");
  headers.delete("content-length");
  return new Response(JSON.stringify(payload), {
    status: response.status as ContentfulStatusCode,
    headers,
  });
}

async function finishAuthFlowTelemetry(
  c: Context<HonoEnv>,
  descriptor: AuthFlowDescriptor,
  operationId: string | null,
  startedAt: number,
  response: Response,
  auth: ReturnType<typeof createAuth>
): Promise<void> {
  if (!descriptor.finish || !operationId) return;
  const payload = await readResponseShape(response);
  let distinctId: string | undefined;
  if (descriptor.flow === "login") {
    distinctId = responseUserId(payload);
  } else {
    try {
      const session = await auth.api.getSession({ headers: c.req.raw.headers });
      const userId = (session?.user as { id?: unknown } | undefined)?.id;
      if (typeof userId === "string" && userId) distinctId = userId;
    } catch {
      // Authentication telemetry must not turn a session lookup into a business failure.
    }
  }
  captureAuthFlowFinished(
    c,
    descriptor.flow,
    operationId,
    classifyAuthFlowResponse(descriptor, response, payload),
    {
      operation: descriptor.operation,
      stage: descriptor.stage,
      method: c.req.method,
    },
    { durationMs: Date.now() - startedAt, distinctId }
  );
}

const legacySecondFactorPaths = new Set(["/two-factor/verify-totp", "/two-factor/verify-backup-code", "/passkey/verify-authentication"]);

/**
 * A legacy account that passes its second factor must see the mailbox step
 * as a successful sign-in attempt. The native endpoint reports the refused
 * session as an error status; the plugin has already replaced the body, so
 * only the status still needs to match. Nothing else is rewritten.
 */
async function presentLegacyVerification(path: string, response: Response): Promise<Response> {
  if (!legacySecondFactorPaths.has(path) || response.status === 200 || !response.body) return response;
  const text = await response.text();
  let body: unknown;
  try { body = JSON.parse(text); } catch { return new Response(text, response); }
  const isMailboxStep = typeof body === "object" && body !== null && "emailVerificationRequired" in body && body.emailVerificationRequired === true;
  if (!isMailboxStep) return new Response(text, response);
  return new Response(JSON.stringify(body), { status: 200, headers: response.headers });
}

export function createAuthApi() {
  const router = new Hono<HonoEnv>();
  router.use("*", async (c, next) => {
    await next();
    expireLegacyAuthCookies(c.res.headers, c.req.header("cookie"), c.env.BETTER_AUTH_URL);
  });

  for (const operation of AUTH_OPERATIONS) {
    router.on(operation.method, operation.path, async (c) => {
      if (operation.path === "/error") return c.redirect("/auth/error", 302);

      const turnstileAction = operation.method === "POST"
        ? TURNSTILE_ACTIONS[operation.path as keyof typeof TURNSTILE_ACTIONS]
        : undefined;
      if (turnstileAction) {
        const verification = await verifyTurnstileToken(
          c.env,
          c.req.header(TURNSTILE_TOKEN_HEADER),
          turnstileAction
        );
        if (!verification.ok) {
          const contract = securityModelOperation(operation.method, `/api/v1/auth${operation.path}`);
          if (contract && !contract.native) {
            return c.body(
              JSON.stringify(authProblemBody(verification.status, verification.code, verification.message)),
              verification.status,
              { "content-type": "application/problem+json", "cache-control": "no-store" },
            );
          }
          return c.json(
            { code: verification.code, message: verification.message },
            verification.status
          );
        }
      }

      // Provider DPoP must see the configured public origin, never a proxy's
      // internal bind address or untrusted Forwarded/X-Forwarded-* headers.
      const publicUrl = new URL(c.req.url);
      const origin = new URL(c.env.BETTER_AUTH_URL);
      publicUrl.protocol = origin.protocol;
      publicUrl.host = origin.host;
      const request = new Request(publicUrl, c.req.raw);
      if (operation.method === "POST" && operation.path === "/oauth2/introspect") {
        await prepareIntrospection(c.env.DATABASE, c.req.raw, request);
      } else {
        inheritAuthResetRevision(c.env.DATABASE, c.req.raw, request);
      }
      const auth = createAuth(c.env, request, lifecycleFromContext(c));
      const descriptor = authFlowDescriptor(operation.method, operation.path);
      const operationId = descriptor
        ? captureAuthFlowStarted(c, descriptor.flow, {
          operation: descriptor.operation,
          stage: descriptor.stage,
          method: c.req.method,
        })
        : null;
      const startedAt = Date.now();
      let response: Response;
      try {
        response = await auth.handler(request);
      } catch (error) {
        if (descriptor) {
          captureAuthFlowFinished(
            c,
            descriptor.flow,
            operationId,
            "failure",
            {
              operation: descriptor.operation,
              stage: descriptor.stage,
              method: c.req.method,
              error_code: "AUTH_HANDLER_ERROR",
            },
            { durationMs: Date.now() - startedAt }
          );
        }
        throw error;
      }
      response = await presentLegacyVerification(operation.path, response);
      if (descriptor) {
        const completion = finishAuthFlowTelemetry(
          c,
          descriptor,
          operationId,
          startedAt,
          response,
          auth
        ).catch(() => undefined);
        try {
          c.executionCtx.waitUntil(completion);
        } catch {
          void completion;
        }
      }
      return securityModelProblemResponse(operation.path, operation.method, response);
    });
  }

  return router;
}
