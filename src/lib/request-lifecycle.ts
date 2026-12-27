import type { Context } from "hono";
import type { HonoEnv } from "../types";

export type Lifecycle = Pick<ExecutionContext, "waitUntil">;

export function lifecycleFromContext(c: Context<HonoEnv>): Lifecycle | undefined {
  try {
    return c.executionCtx;
  } catch {
    // Direct app.request calls may omit the Workers execution context.
    return undefined;
  }
}
