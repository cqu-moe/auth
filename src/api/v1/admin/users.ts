import { Hono } from "hono";
import { z } from "@hono/zod-openapi";
import { APIError } from "better-auth/api";
import { createAuth } from "../../../auth";
import type { HonoEnv } from "../../../types";
import { problem } from "../../problem";
import { JsonBodyError, jsonBodyProblem, parseJsonBody } from "../../validation";
import {
  CquBindingStatusSchema,
  parsePositiveInteger,
  UserPatchSchema,
} from "./users.schema";

function apiError(c: Parameters<typeof problem>[0], error: unknown) {
  if (error instanceof APIError) {
    if (error.body?.code === "RECENT_AUTH_REQUIRED" || error.body?.code === "STRONG_AUTH_REQUIRED") {
      return problem(c, error.body.code, error.message, 403);
    }
    if (error.body?.code === "ADMIN_STRONG_FACTOR_REQUIRED" || error.body?.code === "ROLE_CHANGE_NOT_APPLIED") {
      return problem(c, error.body.code, error.message, 409);
    }
    return problem(c, "AUTH_ADMIN_ERROR", "管理操作被拒绝", error.statusCode || 400);
  }
  return problem(c, "INTERNAL_ERROR", "服务器内部错误", 500);
}

export function createAdminUsersApi() {
  const api = new Hono<HonoEnv>();

  api.get("/", async (c) => {
    const page = parsePositiveInteger(c.req.query("page"), 1);
    const limit = parsePositiveInteger(c.req.query("limit"), 20, 100);
    if (page === null || limit === null) return problem(c, "INVALID_PAGINATION", "分页参数无效", 400);
    const auth = createAuth(c.env, c.req.raw);
    try {
      const result = await auth.api.listUsers({
        headers: c.req.raw.headers,
        query: { limit, offset: (page - 1) * limit },
      });
      return c.json({
        data: result.users,
        pagination: {
          page,
          limit,
          total: result.total,
          totalPages: Math.max(1, Math.ceil(result.total / limit)),
        },
      });
    } catch (error) {
      return apiError(c, error);
    }
  });

  api.get("/:id", async (c) => {
    const auth = createAuth(c.env, c.req.raw);
    try {
      const user = await auth.api.getUser({
        headers: c.req.raw.headers,
        query: { id: c.req.param("id") },
      });
      if (!user) return problem(c, "NOT_FOUND", "用户不存在", 404);
      return c.json({ data: user });
    } catch (error) {
      return apiError(c, error);
    }
  });

  api.patch("/:id", async (c) => {
    try {
      const input = await parseJsonBody(c.req.raw, UserPatchSchema);
      const auth = createAuth(c.env, c.req.raw);
      const userId = c.req.param("id");
      if ("banned" in input) {
        if (input.banned) await auth.api.banUser({ headers: c.req.raw.headers, body: { userId } });
        else await auth.api.unbanUser({ headers: c.req.raw.headers, body: { userId } });
        return c.json({ data: { id: userId, banned: input.banned } });
      }
      await auth.api.setRole({
        headers: c.req.raw.headers,
        body: { userId, role: input.role },
      });
      return c.json({ data: { id: userId, role: input.role } });
    } catch (error) {
      if (error instanceof JsonBodyError) return jsonBodyProblem(c, error);
      return apiError(c, error);
    }
  });

  api.patch("/:id/cqu-binding", async (c) => {
    const userId = c.req.param("id");
    let status: "active" | "revoked";
    try {
      ({ status } = await parseJsonBody(c.req.raw, CquBindingStatusSchema));
    } catch (error) {
      if (!(error instanceof JsonBodyError)) throw error;
      // This operation also publishes INVALID_STATUS for a status field that is
      // missing or holds an unknown value. Every other malformed body keeps the
      // shared INVALID_BODY and 415 responses.
      const invalidStatus = error.cause instanceof z.ZodError &&
        error.cause.issues.some((issue) => issue.path[0] === "status");
      if (invalidStatus) {
        return problem(c, "INVALID_STATUS", 'status 必须是 "revoked" 或 "active"', 400);
      }
      return jsonBodyProblem(c, error);
    }

    try {
      // Refuse while a self-service unbind is still draining; a reactivation
      // must never erase that deletion intent.
      const pending = await c.env.DATABASE.prepare(
        "SELECT 1 AS pending FROM cqu_bind_addresses WHERE user_id = ? AND status = 'deleting' UNION ALL SELECT 1 FROM cqu_credentials WHERE user_id = ? AND status = 'deleting'"
      ).bind(userId, userId).first();
      if (pending) {
        return problem(c, "CQU_BINDING_UPDATE_FAILED", "解绑尚未完成，请先重试解绑", 409);
      }
      // Include legacy credentials-only accounts; preserve a concurrently started
      // deletion by excluding 'deleting' rows from the flip.
      await c.env.DATABASE.batch([
        c.env.DATABASE.prepare("UPDATE cqu_bind_addresses SET status = ? WHERE user_id = ? AND status != 'deleting'").bind(status, userId),
        c.env.DATABASE.prepare("UPDATE cqu_credentials SET status = ? WHERE user_id = ? AND status != 'deleting'").bind(status, userId),
      ]);

      // revoked → DO /revoke (status → revoked, stop keepalive/relogin alarm);
      // active → DO /unrevoke (status → expired + fire alarm now).
      // An uninitialised DO is a safe no-op that only stores the status.
      const action = status === "revoked" ? "revoke" : "unrevoke";
      const stub = c.env.CQU_SESSION.get(c.env.CQU_SESSION.idFromName(userId));
      // The DO reports inner failures as 500 JSON without rejecting. Without
      // this check D1 would already be flipped while the caller sees success.
      const response = await stub.fetch(
        new Request(`https://do/${action}`, { method: "POST" })
      );
      if (!response.ok) {
        return problem(c, "CQU_BINDING_UPDATE_FAILED", "DO 操作失败，请重试", 500);
      }
      return c.json({ data: { status } });
    } catch (error) {
      console.error(
        `[admin] cqu-binding ${status} failed for userId=${userId}: ${error instanceof Error ? error.message : String(error)}`
      );
      return problem(c, "CQU_BINDING_UPDATE_FAILED", "更新 CQU 绑定状态失败", 500);
    }
  });

  return api;
}
