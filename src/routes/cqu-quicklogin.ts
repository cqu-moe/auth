import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { Hono, type MiddlewareHandler } from "hono";
import { problem } from "../api/problem";
import { userEntitlement } from "../db/schema";
import { requireSession } from "../middleware/authentication";
import { QuickloginAccountClient } from "../services/quicklogin/account-client";
import { hasQuickloginAccess } from "../services/quicklogin/eligibility";
import { parseEnabled, QuickloginHttpError, readJson } from "../services/quicklogin/http";
import { quickloginDeviceModeEnabled } from "../services/quicklogin/mode";
import type { HonoEnv } from "../types";

const cquQuicklogin = new Hono<HonoEnv>();

// Only a website session can read or change the owner's preference.
const requireWebsiteSession: MiddlewareHandler<HonoEnv> = async (c, next) => {
  c.header("Cache-Control", "no-store");
  if (c.req.header("Authorization")) return problem(c, "UNAUTHORIZED", "未登录", 401);
  return requireSession(c, next);
};

const SUBSYSTEM = "cqu";
const CAPABILITY = "quicklogin";

function consentRow(userId: string) {
  return and(
    eq(userEntitlement.userId, userId),
    eq(userEntitlement.subsystem, SUBSYSTEM),
    eq(userEntitlement.capability, CAPABILITY),
  );
}

function devicePreference(list: { masterEnabled: boolean; deviceLimit: number; used: number }) {
  return { eligible: true, masterEnabled: list.masterEnabled, deviceLimit: list.deviceLimit, used: list.used };
}

cquQuicklogin.get("/", requireWebsiteSession, async (c) => {
  const userId = c.get("user").id;
  if (quickloginDeviceModeEnabled(c.env)) {
    if (!(await hasQuickloginAccess(c.env, userId))) return c.json({ data: { eligible: false } });
    const list = await new QuickloginAccountClient(c.env).listDevices(userId, Date.now());
    return c.json({ data: devicePreference(list) });
  }

  // Deployments with device mode off keep the original per-user entitlement.
  const [eligible, consent] = await Promise.all([
    hasQuickloginAccess(c.env, userId),
    drizzle(c.env.DATABASE).select({ value: userEntitlement.value }).from(userEntitlement).where(consentRow(userId)).get(),
  ]);
  return c.json({ data: { eligible, enabled: consent?.value === "1" } });
});

cquQuicklogin.put("/", requireWebsiteSession, async (c) => {
  const userId = c.get("user").id;
  if (c.req.header("Origin") !== new URL(c.env.BETTER_AUTH_URL).origin) {
    return problem(c, "FORBIDDEN", "禁止访问", 403);
  }
  if (!(await hasQuickloginAccess(c.env, userId))) {
    return problem(c, "FORBIDDEN", "未开放浏览器插件快捷登录功能", 403);
  }

  let enabled: boolean;
  try {
    enabled = parseEnabled(await readJson(c.req.raw));
    if (quickloginDeviceModeEnabled(c.env)) {
      const list = await new QuickloginAccountClient(c.env).setMasterEnabled(userId, enabled);
      return c.json({ data: devicePreference(list) });
    }
  } catch (error) {
    if (error instanceof QuickloginHttpError) return problem(c, error.code, error.code, error.status);
    throw error;
  }

  const db = drizzle(c.env.DATABASE);
  if (enabled) {
    await db.insert(userEntitlement)
      .values({ userId, subsystem: SUBSYSTEM, capability: CAPABILITY, value: "1" })
      .onConflictDoUpdate({
        target: [userEntitlement.userId, userEntitlement.subsystem, userEntitlement.capability],
        set: { value: "1" },
      });
  } else {
    await db.delete(userEntitlement).where(consentRow(userId));
  }
  return c.json({ data: { enabled } });
});

export { cquQuicklogin };
