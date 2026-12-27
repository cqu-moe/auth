import type { DBAdapter } from "@better-auth/core/db/adapter";
import { and, eq } from "drizzle-orm";
import type { BatchResponse } from "drizzle-orm/batch";
import { drizzle } from "drizzle-orm/d1";
import type { Subsystem } from "../../shared/capabilities";
import { cquBindAddresses, cquCredentials, userEntitlement } from "../db/schema";
import { cquBindingStatus } from "./cqu-binding";
import { readWithAuthAdapter } from "./auth-reset-revision";
import { isBanned } from "./account-status";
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

function claimReads(database: D1Database, userId: string, subsystem: Subsystem) {
  const db = drizzle(database);
  return [
    db.select({ status: cquCredentials.status }).from(cquCredentials)
      .where(eq(cquCredentials.userId, userId)),
    db.select({ status: cquBindAddresses.status }).from(cquBindAddresses)
      .where(eq(cquBindAddresses.userId, userId)),
    db.select({
      subsystem: userEntitlement.subsystem,
      capability: userEntitlement.capability,
      value: userEntitlement.value,
    }).from(userEntitlement)
      .where(and(eq(userEntitlement.userId, userId), eq(userEntitlement.subsystem, subsystem))),
  ] as const;
}

type ClaimRows = BatchResponse<ReturnType<typeof claimReads>>;

function claims([credentials, addresses, entitlements]: ClaimRows, subsystem: Subsystem, role?: string | null) {
  return {
    caps: rowsToCaps(entitlements, subsystem, role),
    cquBindStatus: cquBindingStatus(credentials[0], addresses[0]),
  };
}

// For approved, session-bound clients, keep the final user check at the
// disclosure boundary. The provider's earlier opaque user read can be stale.
export async function introspectionUser<T extends {
  id: string; role?: string | null; banned?: boolean | null; banExpires?: Date | string | null;
}>(db: D1Database, id: string, subsystem: Subsystem, lookup: () => Promise<T | null>) {
  const queries = claimReads(db, id, subsystem);
  const { row, results } = await readWithAuthAdapter(lookup, queries.map(query => query.toSQL()));
  if (!row || row.id !== id || isBanned(row)) return null;
  // All three projections contain only text fields with their original names.
  const rows = results.map(result => result.results) as [...ClaimRows];
  return { user: row, claims: claims(rows, subsystem, row.role) };
}

// QuickLogin must confirm its live Account DO grant before reading claims.
export async function introspectionClaims(db: D1Database, user: { id: string; role?: string | null }, subsystem: Subsystem) {
  const rows = await drizzle(db).batch(claimReads(db, user.id, subsystem));
  return claims(rows, subsystem, user.role);
}
