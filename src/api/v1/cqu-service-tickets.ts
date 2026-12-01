import { Hono } from "hono";
import type { Context } from "hono";
import type { z } from "@hono/zod-openapi";
import { drizzle } from "drizzle-orm/d1";
import { eq } from "drizzle-orm";
import type { HonoEnv } from "../../types";
import { requireBearer } from "../../middleware/authentication";
import { oauthClientCquScopes } from "../../db/schema";
import { scopeSatisfies } from "../../services/oauth-scopes";
import { validateCquServiceUrl } from "../../services/service-url";
import { problem } from "../problem";
import { JsonBodyError, jsonBodyProblem, parseJsonBody } from "../validation";
import { TicketTargetSchema } from "./cqu-service-tickets.schema";
import { cquTicketScope } from "../../../shared/cqu-service-scopes";

type TicketTarget = z.infer<typeof TicketTargetSchema>;

async function cquScopeRejection(
  c: Context<HonoEnv>,
  service: string
): Promise<Response | null> {
  const principal = c.get("principal");
  if (!principal || principal.kind !== "bearer") {
    return problem(c, "UNAUTHORIZED", "取票需要 Bearer 访问令牌", 401);
  }

  const requiredScope = cquTicketScope(service);
  if (!scopeSatisfies(principal.scopes, requiredScope)) {
    return problem(c, "FORBIDDEN", `缺少所需的 scope: ${requiredScope}`, 403);
  }

  const rows = await drizzle(c.env.DATABASE)
    .select()
    .from(oauthClientCquScopes)
    .where(eq(oauthClientCquScopes.clientId, principal.clientId))
    .all();
  if (!scopeSatisfies(rows.map((row) => row.scope), requiredScope)) {
    return problem(c, "FORBIDDEN", "该应用未被授权访问此 CQU 服务", 403);
  }

  return null;
}

export function createCquServiceTicketsApi() {
  const api = new Hono<HonoEnv>();
  api.post("/", requireBearer, async (c) => {
    c.header("Cache-Control", "no-store");
    let input: TicketTarget;
    try {
      input = await parseJsonBody(c.req.raw, TicketTargetSchema);
    } catch (error) {
      if (error instanceof JsonBodyError) {
        if (error.code === "UNSUPPORTED_MEDIA_TYPE") return jsonBodyProblem(c, error);
        const raw = await c.req.raw.clone().json().catch(() => null) as Record<string, unknown> | null;
        if (raw && raw.service === undefined && raw.serviceUrl === undefined) {
          return problem(c, "MISSING_SERVICE", "缺少 service 或 serviceUrl", 400);
        }
        if (raw && raw.service !== undefined && raw.serviceUrl !== undefined) {
          return problem(c, "INVALID_TARGET", "service 与 serviceUrl 只能提供一个", 400);
        }
        return problem(c, "INVALID_TARGET", "出票目标无效", 400);
      }
      throw error;
    }

    // 阶段一：先校验 serviceUrl 并构造 DO 请求，再查 scope。所有 400 都早于 scope 检查与 DO 调用。
    const doUrl = new URL("https://do/service-ticket");
    doUrl.searchParams.set("clientId", c.get("clientId") ?? "");
    doUrl.searchParams.set("source", "route");
    if ("serviceUrl" in input) {
      let canonical: string;
      try {
        canonical = validateCquServiceUrl(input.serviceUrl);
      } catch {
        return problem(c, "INVALID_SERVICE_URL", "非法的 serviceUrl", 400);
      }
      doUrl.searchParams.set("serviceUrl", canonical);
      const rejected = await cquScopeRejection(c, "any");
      if (rejected) return rejected;
    } else {
      doUrl.searchParams.set("service", input.service);
      const rejected = await cquScopeRejection(c, input.service);
      if (rejected) return rejected;
    }

    // 阶段二：scope 通过后才调用 DO；只转发 canonical serviceUrl。
    const user = c.get("user") as { id: string };
    const stub = c.env.CQU_SESSION.get(c.env.CQU_SESSION.idFromName(user.id));
    const response = await stub.fetch(new Request(doUrl));
    if (!response.ok) {
      // 只回稳定 code；绝不回显 DO 的 error/message，避免泄露学校节点细节。
      const error = await response
        .json<{ error?: string; code?: string }>()
        .catch(() => ({}) as { error?: string; code?: string });
      return problem(
        c,
        typeof error.code === "string" ? error.code : "ST_FAILED",
        "取票失败",
        response.status
      );
    }

    const body = await response.json() as { ticket: string };
    return c.json({ data: { ticket: body.ticket } }, 201);
  });
  return api;
}
