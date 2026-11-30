import { tryGetCurrentAuthEndpointContext } from "@better-auth/core/context";
import { APIError } from "better-auth/api";

const revisions = new WeakMap<Request, Promise<number>>();
export function authResetRevision(db: D1Database, request: Request): Promise<number> {
  let revision = revisions.get(request);
  if (!revision) {
    revision = db.prepare("SELECT revision FROM auth_reset_revision WHERE id = 1").first<{ revision: number }>().then(row => {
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
  const originals = new WeakMap<object, { statement: D1PreparedStatement; sql: string; readonly: boolean }>();
  const execute = async (statements: D1PreparedStatement[]) => {
    const expected = await revision();
    const entries = statements.map(statement => {
      const entry = originals.get(statement);
      if (!entry) throw new Error("Unbound authentication statement");
      return entry;
    });
    if (entries.every(entry => entry.readonly)) return db.batch(entries.map(entry => entry.statement));
    const context = tryGetCurrentAuthEndpointContext();
    const additional = context && userUpdates.get(context);
    if (additional && (entries.length !== 1 || !/^\s*update\s+["`]?user["`]?\s+set\s/i.test(entries[0].sql))) {
      throw new Error("Expected Better Auth to update the user inside the role-change transaction");
    }
    const guard = context && removalGuard?.(db, context);
    try {
      const results = await db.batch([
        db.prepare("UPDATE auth_reset_revision SET revision = CASE WHEN revision = ? THEN revision ELSE NULL END WHERE id = 1").bind(expected),
        ...(additional ?? []),
        ...entries.map(entry => entry.statement),
        ...(guard ? [guard] : []),
      ]);
      if (additional && context) {
        userUpdates.delete(context);
        revisions.set(request, Promise.resolve(expected + 1));
      }
      return results.slice(1 + (additional?.length ?? 0), guard ? -1 : undefined);
    } catch (error) {
      const latest = await db.prepare("SELECT revision FROM auth_reset_revision WHERE id = 1").first<{ revision: number }>();
      if (!latest || latest.revision !== expected) throw new APIError("CONFLICT", { code: "AUTH_STATE_CHANGED", message: "认证状态已变化，请重新开始操作" });
      if (error instanceof Error && error.message.includes("auth_reset_revision.revision")) {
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
      async all() { await revision(); return readonly ? statement.all() : (await execute([wrapped]))[0]; },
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
