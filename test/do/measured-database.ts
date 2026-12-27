// Count calls on the HTTP request only. A batch is one trip, independent of
// statement count. Never record bound values or credentials.
export function measuredDatabase(
  source: D1Database,
  beforeExecute?: (sql: string) => Promise<void> | void,
) {
  let calls = 0;
  const originals = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
  function wrap(stmt: D1PreparedStatement, sql: string): D1PreparedStatement {
    const proxy = new Proxy(stmt, { get(target, key) {
      if (key === "bind") return (...values: unknown[]) => wrap(target.bind(...values), sql);
      const method = Reflect.get(target, key);
      if (typeof method !== "function") return method;
      return async (...args: unknown[]) => {
        calls++;
        if (beforeExecute) await beforeExecute(sql);
        return method.apply(target, args);
      };
    } });
    originals.set(proxy, stmt);
    return proxy;
  }
  const database = new Proxy(source, { get(target, key) {
    if (key === "prepare") return (sql: string) => wrap(target.prepare(sql), sql);
    if (key === "batch") return (statements: D1PreparedStatement[]) => {
      calls++;
      return target.batch(statements.map(s => originals.get(s) ?? s));
    };
    return Reflect.get(target, key);
  } });
  return { database, count: () => calls };
}
