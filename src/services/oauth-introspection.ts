import type { DBAdapter } from "@better-auth/core/db/adapter";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import type { Subsystem } from "../../shared/capabilities";
import { cquBindAddresses, cquCredentials, userEntitlement } from "../db/schema";
import { cquBindingStatus } from "./cqu-binding";
import { rowsToCaps } from "./entitlements";

// One endpoint invocation, never an Auth instance. The caller and issuer can
// differ. Share only complete rows read by the same unique key, not verdicts.
// The provider still verifies client credentials and token/session validity.
// currentDeviceAuthority additionally checks ownership, strict expiry, client
// approval, the current user and (where applicable) the live Account DO grant.
export function introspectionFindOne(adapter: DBAdapter): DBAdapter["findOne"] {
  const rows = new Map<string, unknown>();
  return async <T>(query: Parameters<DBAdapter["findOne"]>[0]) => {
    const { model, where, select, join } = query;
    const [key] = where;
    if (select || join || where.length !== 1 || key.operator || key.mode ||
        typeof key.value !== "string" ||
        !(model === "oauthClient" && key.field === "clientId" || model === "session" && key.field === "id")) {
      return adapter.findOne<T>(query);
    }
    const id = model + ":" + key.value;
    if (!rows.has(id)) rows.set(id, await adapter.findOne(query));
    return structuredClone(rows.get(id)) as T | null;
  };
}

// Only called for an approved client, with the user just read by currentDeviceAuthority.
export async function introspectionClaims(
  database: D1Database,
  user: { id: string; role?: string | null },
  subsystem: Subsystem,
) {
  const db = drizzle(database);
  const [credentials, addresses, entitlements] = await db.batch([
    db.select({ status: cquCredentials.status }).from(cquCredentials)
      .where(eq(cquCredentials.userId, user.id)),
    db.select({ status: cquBindAddresses.status }).from(cquBindAddresses)
      .where(eq(cquBindAddresses.userId, user.id)),
    db.select({
      subsystem: userEntitlement.subsystem,
      capability: userEntitlement.capability,
      value: userEntitlement.value,
    }).from(userEntitlement)
      .where(and(eq(userEntitlement.userId, user.id), eq(userEntitlement.subsystem, subsystem))),
  ]);
  return {
    caps: rowsToCaps(entitlements, subsystem, user.role),
    cquBindStatus: cquBindingStatus(credentials[0], addresses[0]),
  };
}
