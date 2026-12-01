import { z } from "zod";
import { Hono } from "hono";
import type { HonoEnv } from "../../types";
import { JsonBodyError, jsonBodyProblem, parseJsonBody } from "../validation";
import {
  AuthEntryBody,
  resolveAuthEntry,
} from "../../services/auth-entry";

export function createAuthEntryApi() {
  const api = new Hono<HonoEnv>();
  api.post("/", async (c) => {
    c.header("Cache-Control", "no-store");
    let input: z.infer<typeof AuthEntryBody>;
    try {
      input = await parseJsonBody(c.req.raw, AuthEntryBody);
    } catch (error) {
      if (error instanceof JsonBodyError) return jsonBodyProblem(c, error);
      throw error;
    }
    return c.json({ data: await resolveAuthEntry(c.env.DATABASE, input) }, 200);
  });
  return api;
}
