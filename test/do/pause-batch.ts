import { env } from "cloudflare:test";

// Hold the first matching D1 batch immediately before it commits. Reads and
// subsequent batches still use the actual database.
export function pauseBatch(pattern: RegExp) {
  let arrive!: () => void;
  let resume!: () => void;
  const arrived = new Promise<void>(resolve => { arrive = resolve; });
  const released = new Promise<void>(resolve => { resume = resolve; });
  const originals = new WeakMap<D1PreparedStatement, { sql: string; statement: D1PreparedStatement }>();
  const prepare = (sql: string, values: unknown[] = []): D1PreparedStatement => {
    const statement = env.DATABASE.prepare(sql).bind(...values);
    const wrapped = new Proxy(statement, { get(target, key) {
      if (key === "bind") return (...args: unknown[]) => prepare(sql, args);
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    originals.set(wrapped, { sql, statement });
    return wrapped;
  };
  let paused = false;
  const database = {
    prepare,
    async batch(statements: D1PreparedStatement[]) {
      const entries = statements.map(statement => originals.get(statement)!);
      if (!paused && entries.some(entry => pattern.test(entry.sql))) {
        paused = true;
        arrive();
        await released;
      }
      return env.DATABASE.batch(entries.map(entry => entry.statement));
    },
  } as unknown as D1Database;
  return { database, arrived, resume };
}
