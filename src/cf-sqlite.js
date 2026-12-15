// Adapts Cloudflare Durable Object SQLite (ctx.storage.sql) to the node:sqlite DatabaseSync subset.

const bind = params => params.map(v => (v === undefined ? null : v));

export function wrapDurableSqlite(storage) {
  const sql = storage.sql;
  return {
    exec(query) {
      sql.exec(query).toArray();
    },
    prepare(query) {
      return {
        get(...params) {
          const rows = sql.exec(query, ...bind(params)).toArray();
          return rows.length ? rows[0] : undefined;
        },
        all(...params) {
          return sql.exec(query, ...bind(params)).toArray();
        },
        run(...params) {
          sql.exec(query, ...bind(params)).toArray();
          const row = sql.exec('SELECT changes() AS changes').toArray()[0];
          return { changes: Number(row?.changes ?? 0) };
        }
      };
    },
    transaction(fn) {
      return storage.transactionSync(fn);
    }
  };
}
