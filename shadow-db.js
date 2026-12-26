'use strict';
// 測試用：同時對 SQLite 與 PostgreSQL 執行每一句 SQL，比對結果，不一致就記錄（環境變數 DB_SHADOW_URL 啟用）。
// 程式實際使用 SQLite 的結果，PostgreSQL 出錯不影響流程，所以一次操作就能找出所有轉換問題。
const fs = require('fs');
const { PgSyncDatabase } = require('./pg-sync');

module.exports = function createShadow(sqlite, url, logFile) {
  const pg = new PgSyncDatabase(url);
  const seen = new Set();
  const log = (kind, sql, detail) => {
    const key = kind + '|' + sql;
    if (seen.has(key)) return; seen.add(key);
    fs.appendFileSync(logFile, JSON.stringify({ kind, sql: String(sql).replace(/\s+/g, ' ').slice(0, 600), detail, stack: new Error().stack.split('\n').slice(3, 6).map(s => s.trim()).join(' < ') }) + '\n');
  };
  const norm = v => (v === undefined ? null : Buffer.isBuffer(v) ? v.toString('hex') : (typeof v === 'bigint' ? Number(v) : v));
  // 沒取名的運算欄位（SELECT 1、COUNT(*)）兩邊欄位名稱不同，只比內容
  const normRow = r => { if (!r || typeof r !== 'object') return norm(r); const ks = Object.keys(r); if (ks.length === 1 && (ks[0] === '?column?' || /[^\w]/.test(ks[0]) || /^\d/.test(ks[0]))) return { _: norm(r[ks[0]]) }; const o = {}; for (const k of ks.sort()) o[k] = norm(r[k]); return o; };
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  function compare(sql, a, b, mode) {
    if (/^\s*PRAGMA\b/i.test(sql)) { a = a.map(r => r.name); b = b.map(r => r.name); if (!same(a, b)) log('diff-pragma', sql, { sqlite: a, pg: b }); return; }
    if (/sqlite_master/i.test(sql) && /\bsql\b/.test(sql)) return;
    if (mode === 'get') { const x = normRow(a), y = normRow(b); if (!same(x, y)) log('diff-get', sql, { sqlite: x, pg: y }); return; }
    if (mode === 'all') {
      const x = a.map(normRow), y = b.map(normRow);
      if (same(x, y)) return;
      const sx = x.map(r => JSON.stringify(r)).sort(), sy = y.map(r => JSON.stringify(r)).sort();
      if (same(sx, sy)) log('diff-order', sql, { sqlite: x.slice(0, 5), pg: y.slice(0, 5) });
      else { const i = x.findIndex((r, k) => !same(r, y[k])); log('diff-all', sql, { n: [x.length, y.length], first_sqlite: x[i], first_pg: y[i] }); }
      return;
    }
    if (mode === 'run') { const ins = /^\s*INSERT\b/i.test(sql) && !/ON\s+CONFLICT/i.test(sql) && typeof b.lastInsertRowid === 'number' && b.lastInsertRowid; if (a.changes !== b.changes || (ins && Number(a.lastInsertRowid) !== Number(b.lastInsertRowid))) log('diff-run', sql, { sqlite: { changes: a.changes, id: Number(a.lastInsertRowid) }, pg: { changes: b.changes, id: b.lastInsertRowid } }); }
  }
  function both(sql, fa, fb, mode) {
    let ra, ea, rb, eb;
    try { ra = fa(); } catch (e) { ea = e; }
    try { rb = fb(); } catch (e) { eb = e; }
    if (ea && !eb) log('pg-no-error', sql, { sqlite_error: ea.message });
    if (!ea && eb) log('pg-error', sql, { error: eb.message, pgCode: eb.pgCode });
    if (!ea && !eb && mode) compare(sql, ra, rb, mode);
    if (ea) throw ea;
    return ra;
  }
  const wrapStmt = (sql, sa) => {
    let sb = null, pe = null; try { sb = pg.prepare(sql); } catch (e) { pe = e; log('pg-prepare-error', sql, { error: e.message }); }
    const pgf = (m, args) => () => { if (pe) throw pe; return sb[m](...args); };
    const st = {
      reader: sa.reader, source: sql,
      get: (...a) => both(sql, () => sa.get(...a), pgf('get', a), 'get'),
      all: (...a) => both(sql, () => sa.all(...a), pgf('all', a), 'all'),
      run: (...a) => {
        // 比對模式：PostgreSQL 新增失敗或略過時也會用掉編號，兩邊 id 會錯開；新增前把 PostgreSQL 的下一個編號對齊 SQLite
        let ra;
        return both(sql, () => (ra = sa.run(...a)), () => {
          const t = sb && sb.tr && sb.tr.insertTable;
          if (t && ra && ra.changes && !/ON\s+CONFLICT/i.test(sql) && pg._serialSeq(t)) pg._call({ op: 'query', text: 'SELECT setval($1, $2, false)', values: [pg._serialSeq(t), Number(ra.lastInsertRowid)], sp: pg._depth > 0 });
          return pgf('run', a)();
        }, 'run');
      },
      iterate: (...a) => st.all(...a)[Symbol.iterator](),
      bind: (...a) => { sa.bind(...a); if (sb) sb.bind(...a); return st; },
      pluck: (...a) => { sa.pluck(...a); if (sb) sb.pluck(...a); return st; },
      raw: () => st, safeIntegers: () => st, expand: () => st,
    };
    return st;
  };
  const shadow = Object.create(sqlite);
  shadow.isShadow = true; shadow.pg = pg; shadow.sqlite = sqlite;
  shadow.prepare = sql => wrapStmt(String(sql), sqlite.prepare(sql));
  shadow.exec = sql => { both(sql, () => sqlite.exec(sql), () => pg.exec(sql)); return shadow; };
  shadow.pragma = (s, o) => sqlite.pragma(s, o);
  shadow.function = (...a) => sqlite.function(...a);
  shadow.transaction = fn => { const inner = pg.transaction(fn); return sqlite.transaction(function (...args) { return inner.apply(this, args); }); };
  shadow.backup = (...a) => sqlite.backup(...a);
  shadow.close = () => { sqlite.close(); pg.close(); };
  Object.defineProperty(shadow, 'inTransaction', { get: () => sqlite.inTransaction });
  return shadow;
};
