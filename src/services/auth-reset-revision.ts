import { defineRequestState, tryGetCurrentAuthEndpointContext } from "@better-auth/core/context";
import { APIError } from "better-auth/api";

const revisions = new WeakMap<Request, Promise<number>>();
export function authResetRevision(db: D1Database, request: Request): Promise<number> {
  let revision = revisions.get(request);
  if (!revision) {
    revision = db.prepare("SELECT revision FROM auth_model_revision WHERE id = 1").first<{ revision: number }>().then(row => {
      if (!row) throw new Error("Missing authentication reset revision");
      return row.revision;
    });
    revisions.set(request, revision);
  }
  return revision;
}
export function advanceAuthResetRevision(request: Request, revision: number) {
  revisions.set(request, Promise.resolve(revision));
}
export function inheritAuthResetRevision(db: D1Database, source: Request, target: Request) {
  revisions.set(target, authResetRevision(db, source));
}

// Schema changes do not advance the account revision. Compare the complete
// ordered definitions, not a table count, a TTL or the last migration number.
const schemaDefinition = `(SELECT json_group_array(json_array(type,name,tbl_name,sql))
  FROM (SELECT type,name,tbl_name,sql FROM sqlite_master
        WHERE type IN ('table','view','index') ORDER BY type,name))`;
const checkedSchemas = new WeakMap<D1Database, string>();
const checking = new WeakMap<Request, string>();
const validated = new WeakSet<Request>();

export function hasValidatedIntrospectionSchema(request: Request) {
  return validated.has(request);
}

export async function prepareIntrospection(db: D1Database, source: Request, target: Request) {
  if (revisions.has(source)) {
    inheritAuthResetRevision(db, source, target);
    return;
  }
  const row = await db.prepare(
    `SELECT revision, ${schemaDefinition} AS layout FROM auth_model_revision WHERE id=1`
  ).first<{ revision: number; layout: string }>();
  if (!row) throw new Error("Missing authentication reset revision");
  const revision = Promise.resolve(row.revision);
  revisions.set(source, revision);
  revisions.set(target, revision);
  if (row.layout && checkedSchemas.get(db) === row.layout) validated.add(target);
  else checking.set(target, row.layout);
}

// Called only after Better Auth has successfully validated this adapter.
export function confirmIntrospectionSchema(db: D1Database, request: Request) {
  const layout = checking.get(request);
  if (layout) checkedSchemas.set(db, layout);
  checking.delete(request);
}

// A request snapshots the clock before checking credentials. Only a change to
// an account participating in that request can invalidate its credential proof.
export function bumpAccountRevision(db: D1Database, userId: string, expected: number) {
  return db.prepare(`UPDATE user SET authRevision=CASE WHEN authRevision<=?
    THEN (SELECT revision+1 FROM auth_model_revision WHERE id=1) ELSE NULL END
    WHERE id=? RETURNING authRevision`).bind(expected, userId);
}

type EndpointContext = NonNullable<ReturnType<typeof tryGetCurrentAuthEndpointContext>>;

// Scope the companion reads to one adapter lookup in one endpoint. Keep
// Better Auth's query and row decoding, including dates and booleans.
type CompanionReads = { statements: { sql: string; params: unknown[] }[]; results?: D1Result[] };
const companionReads = new WeakMap<EndpointContext, CompanionReads>();
export async function readWithAuthAdapter<T>(lookup: () => Promise<T>, statements: CompanionReads["statements"]) {
  const context = tryGetCurrentAuthEndpointContext();
  if (!context || companionReads.has(context) || statements.some(({ sql }) => !/^select\b/i.test(sql))) {
    throw new Error("Expected an isolated auth lookup with read-only statements");
  }
  const batch: CompanionReads = { statements };
  companionReads.set(context, batch);
  try {
    const row = await lookup();
    if (!batch.results) throw new Error("Auth lookup did not execute the expected read");
    return { row, results: batch.results };
  } finally {
    companionReads.delete(context);
  }
}
// Better Auth creates a separate context object for each middleware and the
// endpoint. Its request state follows the whole exchange across those objects.
const accountScope = defineRequestState(() => new Set<string>());
export async function includeAuthAccount(userId: string) {
  (await accountScope.get()).add(userId);
}

async function participants(context?: EndpointContext | null) {
  if (!context) return [];
  const ids = new Set(await accountScope.get());
  const actor = context.context.session?.user.id;
  // An admin or token endpoint may operate on someone other than the actor.
  // Keep the conservative guard until the target of that operation is known.
  const path = context.path ?? "";
  const interactiveGrant = path === "/oauth2/authorize" || path === "/oauth2/consent" || path === "/oauth2/continue";
  const needsTarget = path.startsWith("/admin/") || (path.startsWith("/oauth2/") && !interactiveGrant);
  if (actor && (ids.size > 0 || !needsTarget)) ids.add(actor);
  return [...ids];
}

export function isAccountRevisionConflict(error: unknown) {
  return error instanceof Error && error.message.includes("user.authRevision");
}

// An authorized admin role change extends Better Auth's native user update.
// Endpoint-local storage also isolates concurrent calls on a shared auth instance.
const userUpdates = new WeakMap<object, D1PreparedStatement[]>();
export function batchWithUserUpdate(context: object, statements: D1PreparedStatement[]) {
  userUpdates.set(context, statements);
}

// Every auth mutation is committed in the same D1 transaction as its revision
// check. A request that started before recovery cannot recreate old credentials.
export function authDatabase(db: D1Database, request: Request, removalGuard?: (db: D1Database, ctx: NonNullable<ReturnType<typeof tryGetCurrentAuthEndpointContext>>) => D1PreparedStatement | undefined): D1Database {
  const revision = () => authResetRevision(db, request);
  // A cold native schema check spans several reads. Compare the definition
  // inside each transaction so a concurrent migration cannot certify a
  // different layout, even if it is rolled back before the endpoint hook.
  const readBatch = async (statements: D1PreparedStatement[]) => {
    const layout = checking.get(request);
    if (!layout) return db.batch(statements);
    const [snapshot, ...results] = await db.batch([
      db.prepare(`SELECT ${schemaDefinition} AS layout`), ...statements,
    ]);
    if ((snapshot.results[0] as { layout: string } | undefined)?.layout !== layout) {
      checking.delete(request);
      throw new Error("Schema changed during authentication");
    }
    return results;
  };
  const originals = new WeakMap<object, { statement: D1PreparedStatement; sql: string; readonly: boolean }>();
  const execute = async (statements: D1PreparedStatement[]) => {
    const expected = await revision();
    const entries = statements.map(statement => {
      const entry = originals.get(statement);
      if (!entry) throw new Error("Unbound authentication statement");
      return entry;
    });
    if (entries.every(entry => entry.readonly)) return readBatch(entries.map(entry => entry.statement));
    const context = tryGetCurrentAuthEndpointContext();
    const additional = context && userUpdates.get(context);
    if (additional && (entries.length !== 1 || !/^\s*update\s+["`]?user["`]?\s+set\s/i.test(entries[0].sql))) {
      throw new Error("Expected Better Auth to update the user inside the role-change transaction");
    }
    const guard = context && removalGuard?.(db, context);
    const owners = await participants(context);
    const predicate = owners.length
      ? "(SELECT count(*) FROM user WHERE id IN (SELECT value FROM json_each(?)) AND authRevision<=?)=?"
      : "revision=?";
    const bindings = owners.length ? [JSON.stringify(owners), expected, owners.length] : [expected];
    try {
      const results = await db.batch([
        db.prepare(`UPDATE auth_model_revision SET revision=CASE WHEN ${predicate} THEN revision ELSE NULL END WHERE id=1`).bind(...bindings),
        ...(additional ?? []),
        ...entries.map(entry => entry.statement),
        ...(guard ? [guard] : []),
      ]);
      if (additional && context) {
        userUpdates.delete(context);
        advanceAuthResetRevision(request, (results[1].results[0] as { authRevision: number }).authRevision);
      }
      return results.slice(1 + (additional?.length ?? 0), guard ? -1 : undefined);
    } catch (error) {
      if (isAccountRevisionConflict(error)) throw new APIError("CONFLICT", { code: "AUTH_STATE_CHANGED", message: "认证状态已变化，请重新开始操作" });
      if (error instanceof Error && error.message.includes("auth_model_revision.revision")) {
        const current = await db.prepare(`SELECT ${predicate} AS current FROM auth_model_revision WHERE id=1`).bind(...bindings).first<number>("current");
        if (!current) throw new APIError("CONFLICT", { code: "AUTH_STATE_CHANGED", message: "认证状态已变化，请重新开始操作" });
        if (guard) throw new APIError("CONFLICT", { code: "LAST_STRONG_FACTOR", message: "持有管理角色期间不能移除最后一个强认证因子" });
        if (additional) throw new APIError("CONFLICT", { code: "ROLE_CHANGE_NOT_APPLIED", message: "目标账号状态已变化，请刷新后重试" });
      }
      throw error;
    }
  };
  const prepare = (sql: string, values: unknown[] = []): D1PreparedStatement => {
    const statement = db.prepare(sql).bind(...values);
    // Only generated SELECT and read-only schema introspection bypass the fence.
    const readonly = /^\s*SELECT\b/i.test(sql) || /^\s*PRAGMA\s+(?:index_list|index_info|table_info)\s*\([^;]*\)\s*;?\s*$/i.test(sql);
    const wrapped = {
      bind: (...args: unknown[]) => prepare(sql, args),
      async all() {
        await revision();
        if (!readonly) return (await execute([wrapped]))[0];
        const context = tryGetCurrentAuthEndpointContext();
        const batch = context && companionReads.get(context);
        if (batch) {
          if (batch.results) throw new Error("Expected a single adapter read");
          const extra = batch.statements.map(({ sql, params }) => db.prepare(sql).bind(...params));
          const [row, ...results] = await readBatch([statement, ...extra]);
          batch.results = results;
          return row;
        }
        return checking.has(request) ? (await readBatch([statement]))[0] : statement.all();
      },
      async run() { return (await execute([wrapped]))[0]; },
      async first(column?: string) {
        const result = await wrapped.all();
        const row = result.results[0] as Record<string, unknown> | undefined;
        return row ? column === undefined ? row : row[column] : null;
      },
      async raw(options?: { columnNames?: boolean }) {
        await revision();
        if (!readonly) throw new Error("Raw authentication mutations are unsupported");
        return options?.columnNames ? statement.raw({ columnNames: true }) : statement.raw();
      },
    } as D1PreparedStatement;
    originals.set(wrapped, { statement, sql, readonly });
    return wrapped;
  };
  return {
    prepare,
    batch: execute,
    exec: async () => { throw new Error("Unprepared authentication SQL is unsupported"); },
    dump: async () => { throw new Error("Authentication database export is unsupported"); },
    withSession: () => { throw new Error("Authentication database sessions are unsupported"); },
  } as unknown as D1Database;
}
