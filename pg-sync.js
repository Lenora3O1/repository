'use strict';
// PostgreSQL 連接層：提供和 better-sqlite3 相同的同步介面（prepare / get / all / run / exec / transaction），
// 系統其他程式不用改寫。SQL 仍以 SQLite 寫法撰寫，這裡自動轉成 PostgreSQL：
//   ? → $1、INSERT OR IGNORE → ON CONFLICT DO NOTHING、LIKE → ILIKE（SQLite 的 LIKE 不分大小寫）、
//   建表型別（INTEGER PRIMARY KEY → BIGSERIAL、INTEGER → BIGINT/NUMERIC、REAL → DOUBLE PRECISION）、
//   PRAGMA table_info、新增資料後回傳 id（lastInsertRowid）。
// 查詢在獨立執行緒（pg-worker.js）執行，主程式以 Atomics.wait 等結果，因此行為（含交易）和 SQLite 一樣是一次一句、依序執行。
const path = require('path');
const { Worker, MessageChannel, receiveMessageOnPort } = require('worker_threads');

const TIMEOUT_MS = Number(process.env.PG_QUERY_TIMEOUT_MS || 60000);
const LOG = process.env.PG_SQL_LOG === '1';
const NO_CACHE = process.env.PG_NO_READ_CACHE === '1';

// ---------- SQL 轉換 ----------
function lex(sql) {
  const segs = []; let i = 0, code = '';
  const flush = () => { if (code) { segs.push({ t: 'k', v: code }); code = ''; } };
  while (i < sql.length) {
    const c = sql[i], n = sql[i + 1];
    if (c === "'" || c === '"' || c === '`') {
      flush(); const q = c; let j = i + 1;
      while (j < sql.length) { if (sql[j] === q) { if (sql[j + 1] === q) { j += 2; continue; } break; } j++; }
      let v = sql.slice(i, j + 1);
      if (q === '`') v = '"' + v.slice(1, -1).replace(/"/g, '""') + '"';
      segs.push({ t: q === "'" ? 's' : 'i', v }); i = j + 1; continue;
    }
    if (c === '$') {
      const tag = sql.slice(i).match(/^\$([A-Za-z_]\w*)?\$/);
      if (tag) { flush(); const end = sql.indexOf(tag[0], i + tag[0].length); const j = end < 0 ? sql.length : end + tag[0].length; segs.push({ t: 's', v: sql.slice(i, j) }); i = j; continue; }
    }
    if (c === '-' && n === '-') { flush(); let j = sql.indexOf('\n', i); if (j < 0) j = sql.length; segs.push({ t: 'c', v: ' ' }); i = j; continue; }
    if (c === '/' && n === '*') { flush(); let j = sql.indexOf('*/', i + 2); j = j < 0 ? sql.length : j + 2; segs.push({ t: 'c', v: ' ' }); i = j; continue; }
    code += c; i++;
  }
  flush();
  return segs;
}

// 依「;」拆成多句（字串內的不算），每句以「遮罩文字」表示：字串／識別字換成 \u0001序號\u0002，轉換時不會誤改
function splitStatements(sql) {
  const segs = lex(sql); const out = []; let cur = { m: '', lits: [] };
  for (const s of segs) {
    if (s.t === 'k') {
      const parts = s.v.split(';');
      parts.forEach((p, idx) => { if (idx > 0) { out.push(cur); cur = { m: '', lits: [] }; } cur.m += p; });
    } else if (s.t === 'c') cur.m += ' ';
    else { cur.m += '\u0001' + cur.lits.length + '\u0002'; cur.lits.push(s.v); }
  }
  out.push(cur);
  return out.filter(x => x.m.trim());
}
const restore = (m, lits) => m.replace(/\u0001(\d+)\u0002/g, (_, k) => lits[Number(k)]);
const unquote = s => (/^".*"$/.test(s) ? s.slice(1, -1).replace(/""/g, '"') : s);

// 建表欄位型別
function mapColumnDef(def) {
  const m = def.match(/^(\s*)([A-Za-z_][\w]*|\u0001\d+\u0002)(\s+)?([\s\S]*)$/);
  if (!m) return def;
  const [, lead, name, , restRaw] = m;
  const kw = name.toUpperCase();
  if (['PRIMARY', 'UNIQUE', 'FOREIGN', 'CHECK', 'CONSTRAINT'].includes(kw)) return def.replace(/\bAUTOINCREMENT\b/gi, '');
  let rest = restRaw || '';
  const pk = rest.match(/^INT(?:EGER)?\s+PRIMARY\s+KEY(\s+AUTOINCREMENT)?/i);
  if (pk) return `${lead}${name} BIGSERIAL PRIMARY KEY${rest.slice(pk[0].length).replace(/\bAUTOINCREMENT\b/gi, '')}`;
  const tm = rest.match(/^([A-Za-z]+)(\s*\(\s*\d+(?:\s*,\s*\d+)?\s*\))?/);
  const plain = /^[A-Za-z_]\w*$/.test(name) ? name.toLowerCase() : '';
  const keyish = plain === 'id' || /_id$/.test(plain) || /\bREFERENCES\b/i.test(rest);
  let type = tm ? tm[1].toUpperCase() : '';
  const known = ['INTEGER', 'INT', 'BIGINT', 'SMALLINT', 'BOOLEAN', 'BOOL', 'REAL', 'DOUBLE', 'FLOAT', 'NUMERIC', 'DECIMAL', 'TEXT', 'VARCHAR', 'CHAR', 'CLOB', 'BLOB', 'DATETIME', 'DATE', 'TIMESTAMP', 'JSON'];
  let after = rest;
  if (tm && known.includes(type)) after = rest.slice(tm[0].length); else type = '';
  if (type === 'DOUBLE') after = after.replace(/^\s+PRECISION\b/i, '');
  let pgType;
  if (['INTEGER', 'INT', 'BIGINT', 'SMALLINT', 'BOOLEAN', 'BOOL'].includes(type)) pgType = keyish ? 'BIGINT' : 'NUMERIC';
  else if (['REAL', 'DOUBLE', 'FLOAT'].includes(type)) pgType = 'DOUBLE PRECISION';
  else if (['NUMERIC', 'DECIMAL'].includes(type)) pgType = 'NUMERIC';
  else if (type === 'BLOB') pgType = 'BYTEA';
  else pgType = 'TEXT'; // TEXT、VARCHAR、DATETIME、沒寫型別等
  after = after.replace(/\bAUTOINCREMENT\b/gi, '').replace(/\bCOLLATE\s+NOCASE\b/gi, '');
  return `${lead}${name} ${pgType}${after}`;
}

function splitTopLevel(s) {
  const parts = []; let depth = 0, cur = '';
  for (const ch of s) {
    if (ch === '(') depth++; else if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; } else cur += ch;
  }
  parts.push(cur);
  return parts;
}

function fixNumericEmptyDefaults(sqlText) {
  // SQLite 允許數字欄位預設 ''，PostgreSQL 不行：改成預設 NULL（例：price NUMERIC NOT NULL DEFAULT '' → price NUMERIC DEFAULT NULL）
  return sqlText.replace(/\b(BIGINT|NUMERIC|DOUBLE PRECISION)(?:\s+NOT\s+NULL)?\s+DEFAULT\s+''/gi, (s, t) => `${t} DEFAULT NULL`);
}

function translateOne(st, counter) {
  let m = st.m.trim();
  const lits = st.lits;
  const out = { reader: false, insertTable: '', noop: false };

  // PRAGMA
  if (/^PRAGMA\b/i.test(m)) {
    const ti = m.match(/^PRAGMA\s+table_info\s*\(\s*([^)]*?)\s*\)$/i);
    if (ti) {
      const t = unquote(restore(ti[1], lits)).replace(/^main\./i, '');
      out.reader = true;
      out.text = `SELECT ordinal_position-1 AS cid, column_name::text AS name, data_type::text AS type, CASE WHEN is_nullable='NO' THEN 1 ELSE 0 END AS notnull, column_default::text AS dflt_value, 0 AS pk FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='${t.replace(/'/g, "''")}' ORDER BY ordinal_position`;
      return out;
    }
    out.noop = true; return out;
  }
  // 參數 ? → $n；具名參數 @name / :name 也轉成 $n，執行時依名稱取值
  m = m.replace(/\?(\d*)|(?<![:\w])[@:]([A-Za-z_]\w*)/g, (s0, num, name) => { counter.n++; if (name) (counter.names = counter.names || [])[counter.n - 1] = name; return '$' + counter.n; });
  m = m.replace(/==/g, '=');
  // SQLite 的「x IS ?」（? 可能是 NULL 或值）→ IS NOT DISTINCT FROM
  m = m.replace(/\bIS\s+NOT\s+(\$\d+)/gi, 'IS DISTINCT FROM $1').replace(/\bIS\s+(\$\d+)/gi, 'IS NOT DISTINCT FROM $1');
  m = m.replace(/\bLIKE\b/gi, 'ILIKE').replace(/\bNOT\s+ILIKE\b/gi, 'NOT ILIKE');
  let addConflict = false;
  if (/^INSERT\s+OR\s+IGNORE\s+INTO\b/i.test(m)) { m = m.replace(/^INSERT\s+OR\s+IGNORE\s+INTO\b/i, 'INSERT INTO'); addConflict = true; }
  if (/^(INSERT\s+OR\s+REPLACE|REPLACE)\s+INTO\b/i.test(m)) throw new Error('PostgreSQL 不支援 INSERT OR REPLACE，請改寫成 ON CONFLICT：' + restore(m, lits).slice(0, 120));
  if (/^CREATE\s+(TEMP\s+|TEMPORARY\s+)?TRIGGER\b/i.test(m) && !/\bEXECUTE\s+(FUNCTION|PROCEDURE)\b/i.test(m)) throw new Error('SQLite 觸發器需另外改寫成 PostgreSQL：' + restore(m, lits).slice(0, 120));

  // 建表
  const ct = m.match(/^CREATE\s+(TEMP\s+|TEMPORARY\s+)?TABLE\s+(IF\s+NOT\s+EXISTS\s+)?([^\s(]+)\s*\(/i);
  if (ct) {
    const start = ct[0].length; const end = m.lastIndexOf(')');
    const body = m.slice(start, end);
    const defs = splitTopLevel(body).map(mapColumnDef);
    m = m.slice(0, start) + defs.join(',') + m.slice(end).replace(/\bWITHOUT\s+ROWID\b/i, '');
    out.text = fixNumericEmptyDefaults(restore(m, lits));
    return out;
  }
  // 新增欄位：加上 IF NOT EXISTS（程式常用「試著加、失敗就略過」的寫法，PostgreSQL 版不必真的出錯）
  const ac = m.match(/^(ALTER\s+TABLE\s+\S+\s+ADD\s+)(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?([\s\S]*)$/i);
  if (ac) { out.text = fixNumericEmptyDefaults(restore(ac[1] + 'COLUMN IF NOT EXISTS ' + mapColumnDef(ac[2]), lits)); return out; }

  if (/^(SELECT|WITH|VALUES)\b/i.test(m) || /\bRETURNING\b/i.test(m)) out.reader = true;
  const ins = m.match(/^INSERT\s+INTO\s+([A-Za-z_][\w]*|\u0001\d+\u0002)/i);
  if (ins && !/\bRETURNING\b/i.test(m)) out.insertTable = unquote(restore(ins[1], lits)).toLowerCase();
  const wt = m.match(/^(?:INSERT\s+INTO|UPDATE)\s+([A-Za-z_][\w]*|\u0001\d+\u0002)/i);
  if (wt) out.writeTable = unquote(restore(wt[1], lits)).toLowerCase();
  if (/\bORDER\s+BY\b/i.test(m)) m = fixOrderBy(m);
  const io = implicitOrder(m);
  if (io) { m = m.slice(0, io.pos).replace(/\s+$/, '') + '\u0003' + (io.pos < m.length ? ' ' : '') + m.slice(io.pos); out.implicit = { table: io.table, ref: io.ref, eq: io.eq, range: io.range, tie: io.tie }; }
  // 新增時自己指定 id（或整表複製）：之後要把 PostgreSQL 的自動編號往後調，避免下次新增撞號
  if (ins) { const cl = m.slice(ins[0].length).match(/^\s*\(([^)]*)\)/); if (!cl || /(^|,)\s*id\s*(,|$)/i.test(cl[1])) out.bumpSeq = unquote(restore(ins[1], lits)).toLowerCase(); }
  if (addConflict) m += ' ON CONFLICT DO NOTHING';
  out.text = restore(m, lits);
  if (out.insertTable) out.textReturning = out.text + ' RETURNING id';
  if (out.implicit) { out.textMarked = out.text; out.text = out.text.replace('\u0003', ''); }
  return out;
}

// ORDER BY 的 NULL 排序比照 SQLite：由小到大時 NULL 在前、由大到小時 NULL 在後（PostgreSQL 預設相反）
function fixOrderBy(m) {
  let out = '', i = 0;
  const re = /\bORDER\s+BY\b/gi; let mt;
  while ((mt = re.exec(m))) {
    const start = mt.index + mt[0].length;
    let depth = 0, j = start;
    for (; j < m.length; j++) {
      const ch = m[j];
      if (ch === '(') depth++;
      else if (ch === ')') { if (depth === 0) break; depth--; }
      else if (depth === 0 && /[A-Za-z]/.test(ch) && !/[\w$]/.test(m[j - 1] || '') && /^(LIMIT|OFFSET|FETCH|UNION|EXCEPT|INTERSECT|RETURNING|FOR|WINDOW)\b/i.test(m.slice(j))) break;
    }
    const clause = m.slice(start, j);
    const terms = splitTopLevel(clause).map(t => {
      if (!t.trim() || /\bNULLS\s+(FIRST|LAST)\b/i.test(t)) return t;
      const tr = t.replace(/\s+$/, ''), tail = t.slice(tr.length);
      return /\bDESC$/i.test(tr) ? `${tr} NULLS LAST${tail}` : `${tr} NULLS FIRST${tail}`;
    });
    out += m.slice(i, start) + terms.join(',');
    i = j; re.lastIndex = j;
  }
  return out + m.slice(i);
}

// 沒有 ORDER BY 的單表查詢：SQLite 實際上會依新增順序（id）回傳，PostgreSQL 順序不固定（資料更新後會變）。
// 標記插入位置，執行時若資料表有 id 欄位就補上 ORDER BY id，讓列表順序和原本一致。
function implicitOrder(m) {
  if (!/^SELECT\b/i.test(m)) return null;
  let depth = 0; const top = [];
  for (let j = 0; j < m.length; j++) {
    const ch = m[j];
    if (ch === '(') { depth++; continue; } if (ch === ')') { depth--; continue; }
    if (depth === 0 && /[A-Za-z]/.test(ch) && !/[\w$]/.test(m[j - 1] || '')) { const w = m.slice(j).match(/^[A-Za-z_]+/)[0].toUpperCase(); top.push([w, j]); j += w.length - 1; }
  }
  const words = top.map(x => x[0]);
  const hasOrder = words.includes('ORDER');
  if (words.includes('GROUP') || words.includes('UNION') || words.includes('INTERSECT') || words.includes('EXCEPT') || words[1] === 'DISTINCT') return null;
  const fromIdx = top.findIndex(x => x[0] === 'FROM'); if (fromIdx < 0) return null;
  const selList = m.slice(6, top[fromIdx][1]);
  // 去掉子查詢 (SELECT …) 後，選取欄位裡有彙總函數（COUNT、SUM…）就是單列結果，不需排序
  let flat = '', dep = 0, skipFrom = -1;
  for (let j = 0; j < selList.length; j++) {
    const ch = selList[j];
    if (ch === '(') { if (skipFrom < 0 && /^\(\s*SELECT\b/i.test(selList.slice(j))) skipFrom = dep; dep++; if (skipFrom >= 0) continue; }
    else if (ch === ')') { dep--; if (skipFrom >= 0) { if (dep === skipFrom) skipFrom = -1; continue; } }
    if (skipFrom < 0) flat += ch;
  }
  if (/\b(COUNT|SUM|MAX|MIN|AVG|GROUP_CONCAT|TOTAL|STRING_AGG)\s*\(/i.test(flat)) return null;
  const fm = m.slice(top[fromIdx][1] + 4).match(/^\s+([A-Za-z_]\w*)(?:\s+(?:AS\s+)?([A-Za-z_]\w*))?/i);
  if (!fm) return null;
  const KW = /^(WHERE|JOIN|LEFT|RIGHT|INNER|OUTER|CROSS|NATURAL|ON|LIMIT|OFFSET|ORDER|GROUP|HAVING|USING|WINDOW|FOR)$/i;
  const alias = fm[2] && !KW.test(fm[2]) ? fm[2] : '';
  const lim = top.find(x => x[0] === 'LIMIT' || x[0] === 'OFFSET');
  if (hasOrder) {
    // 已有 ORDER BY：最後補上 id 當同分時的順序（SQLite 同分時依新增順序）
    const ord = top.find(x => x[0] === 'ORDER');
    const clause = m.slice(ord[1], lim ? lim[1] : m.length);
    if (new RegExp('(^|[\\s,.])id\\b', 'i').test(clause.replace(/^ORDER\s+BY/i, ' '))) return null;
    return { table: fm[1].toLowerCase(), ref: alias || fm[1], pos: lim ? lim[1] : m.length, tie: true };
  }
  // WHERE 裡用到的欄位（等於／範圍），用來推測 SQLite 會走哪個索引（SQLite 的結果順序就是索引順序）
  const ref = alias || fm[1]; const eq = new Set(), range = new Set();
  const wi = top.find(x => x[0] === 'WHERE');
  if (wi) {
    const endW = lim ? lim[1] : m.length; let w = '', dd = 0;
    for (const ch of m.slice(wi[1] + 5, endW)) { if (ch === '(') dd++; else if (ch === ')') dd--; w += dd === 0 || ch === '(' ? ch : ' '; }
    for (const x of w.matchAll(/(?:^|[\s,])(?:([A-Za-z_]\w*)\.)?([A-Za-z_]\w*)\s*(=|IN\s*\(|BETWEEN\b|>=|<=|>|<|IS\s+NOT\s+DISTINCT)/gi)) {
      if (x[1] && x[1] !== ref) continue;
      const col = x[2].toLowerCase(); if (/^(AND|OR|NOT|WHERE)$/i.test(col)) continue;
      if (/^(=|IN|IS)/i.test(x[3])) eq.add(col); else range.add(col);
    }
  }
  return { table: fm[1].toLowerCase(), ref, pos: lim ? lim[1] : m.length, eq: [...eq], range: [...range] };
}

function translate(sql) {
  const sts = splitStatements(sql);
  const counter = { n: 0 };
  const list = sts.map(st => translateOne(st, counter));
  if (counter.names) for (const x of list) x.names = counter.names;
  return { list, params: counter.n };
}

// ---------- 值轉換與錯誤 ----------
function conv(v) {
  if (v === undefined) return null;
  if (v === true) return 1; if (v === false) return 0;
  if (typeof v === 'bigint') return v.toString();
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'number' && !Number.isFinite(v)) return null;
  return v;
}
function flatArgs(args) {
  const a = [];
  for (const x of args) { if (Array.isArray(x)) a.push(...x); else a.push(x); }
  return a.map(conv);
}
function mapError(e, sql) {
  const map = {
    23505: ['SQLITE_CONSTRAINT_UNIQUE', `UNIQUE constraint failed: ${e.table || ''} ${e.detail || ''}`],
    23503: ['SQLITE_CONSTRAINT_FOREIGNKEY', 'FOREIGN KEY constraint failed'],
    23502: ['SQLITE_CONSTRAINT_NOTNULL', `NOT NULL constraint failed: ${e.table || ''}.${e.column || ''}`],
    23514: ['SQLITE_CONSTRAINT_CHECK', 'CHECK constraint failed'],
    '42P01': ['SQLITE_ERROR', `no such table (${e.message})`],
    42703: ['SQLITE_ERROR', `no such column (${e.message})`],
    42701: ['SQLITE_ERROR', `duplicate column name (${e.message})`],
  };
  const [code, msg] = map[e.code] || ['SQLITE_ERROR', e.message];
  const err = new Error(msg);
  err.code = code; err.pgCode = e.code; err.sql = sql;
  if (LOG || process.env.NODE_ENV !== 'production') console.error('[pg] 查詢錯誤：', e.code, e.message, '\n      SQL：', String(sql).replace(/\s+/g, ' ').slice(0, 400));
  return err;
}

// ---------- 連線（同步呼叫） ----------
class Statement {
  constructor(db, source) {
    this.db = db; this.source = source;
    const tr = db._translate(source);
    if (tr.list.length !== 1) throw new TypeError('一次只能準備一句 SQL：' + source.slice(0, 100));
    this.tr = tr.list[0];
    this.reader = this.tr.reader;
    this._bound = null; this._pluck = false;
  }
  _exec(args) { return this.db._query(this.tr, this._bound || this._values(args)); }
  _values(args) {
    const names = this.tr.names;
    if (names && args.length === 1 && args[0] && typeof args[0] === 'object' && !Array.isArray(args[0]) && !Buffer.isBuffer(args[0])) {
      const o = args[0]; return names.map(n => conv(o[n]));
    }
    return flatArgs(args);
  }
  get(...a) { const r = this._exec(a).rows[0]; return this._pluck && r ? Object.values(r)[0] : r; }
  all(...a) { const rows = this._exec(a).rows; return this._pluck ? rows.map(r => Object.values(r)[0]) : rows; }
  iterate(...a) { return this.all(...a)[Symbol.iterator](); }
  run(...a) { const r = this._exec(a); return { changes: r.rowCount, lastInsertRowid: r.rows[0] && r.rows[0].id !== undefined ? r.rows[0].id : 0 }; }
  bind(...a) { this._bound = this._values(a); return this; }
  pluck(on = true) { this._pluck = on !== false; return this; }
  raw() { return this; }
  safeIntegers() { return this; }
  expand() { return this; }
}

class PgSyncDatabase {
  constructor(url, opts = {}) {
    this.isPg = true; this.name = 'postgres'; this.open = true; this.memory = false; this.readonly = false;
    this._depth = 0; this._cache = new Map(); this._hasId = new Map();
    this._sab = new SharedArrayBuffer(4); this._flag = new Int32Array(this._sab);
    const { port1, port2 } = new MessageChannel(); this._port = port1;
    this._worker = new Worker(path.join(__dirname, 'pg-worker.js'), { workerData: { url, sab: this._sab, port: port2, ssl: opts.ssl || process.env.PG_SSL || '' }, transferList: [port2] });
    this._worker.unref();
    this._call({ op: 'ping' });
    this._init();
  }
  _call(msg) {
    // 不在交易中才可以斷線重試（交易中斷線，整筆交易已失效，只能回報錯誤）
    if (this._depth === 0 && (msg.op === 'query' || msg.op === 'ping' || (msg.op === 'simple' && /^\s*BEGIN\b/i.test(msg.text)))) msg.retry = true;
    Atomics.store(this._flag, 0, 0);
    this._worker.postMessage(msg);
    const w = Atomics.wait(this._flag, 0, 0, TIMEOUT_MS);
    const got = receiveMessageOnPort(this._port);
    if (!got) throw new Error(w === 'timed-out' ? `資料庫查詢逾時（${TIMEOUT_MS / 1000} 秒）` : '資料庫連線沒有回應');
    const r = got.message;
    if (!r.ok) throw mapError(r.error, msg.text);
    // 執行緒間傳遞會把 Buffer 變成 Uint8Array，還原成 Buffer（和 SQLite 的 BLOB 一樣）
    if (r.rows && r.rows.length) for (const row of r.rows) for (const k in row) { const v = row[k]; if (v instanceof Uint8Array && !Buffer.isBuffer(v)) row[k] = Buffer.from(v.buffer, v.byteOffset, v.byteLength); }
    return r;
  }
  _simple(text) { return this._call({ op: 'simple', text }); }
  // 內部查詢（資料表結構等）：交易中加儲存點，失敗也不會讓整筆交易失效
  _meta(text, values = []) { return this._call({ op: 'query', text, values, sp: this._depth > 0 }); }
  _translate(sql) {
    let t = this._cache.get(sql);
    if (!t) { t = translate(sql); if (this._cache.size > 5000) this._cache.clear(); this._cache.set(sql, t); }
    return t;
  }
  _tableHasId(table) {
    if (!this._hasId.has(table)) {
      const r = this._meta("SELECT COUNT(*) AS n, COALESCE(bool_or(column_name='id'), false) AS has_id FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=$1", [table]).rows[0];
      if (!r || !r.n) return false; // 資料表可能還沒建立，不快取
      this._hasId.set(table, !!r.has_id);
    }
    return this._hasId.get(table);
  }

  _serialSeq(table) {
    this._seqCache = this._seqCache || new Map();
    if (!this._seqCache.has(table)) { let q = null; if (this._tableHasId(table)) { try { q = this._meta("SELECT pg_get_serial_sequence($1,'id') AS s", [table]).rows[0]?.s || null; } catch {} } this._seqCache.set(table, q); }
    return this._seqCache.get(table);
  }
  // 預設排序欄位：id，沒有 id 就用主鍵
  _indexes(table) {
    this._ixCache = this._ixCache || new Map();
    if (!this._ixCache.has(table)) {
      const rows = this._meta("SELECT i.indexrelid::text AS ix, i.indisprimary AS pk, a.attname::text AS c, k.ord FROM pg_index i JOIN pg_class t ON t.oid=i.indrelid JOIN pg_namespace n ON n.oid=t.relnamespace JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord) ON true LEFT JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum=k.attnum WHERE t.relname=$1 AND n.nspname=current_schema() AND i.indpred IS NULL ORDER BY i.indexrelid, k.ord", [table]).rows;
      const by = new Map(); for (const r of rows) { if (!by.has(r.ix)) by.set(r.ix, []); by.get(r.ix).push(r.c); }
      this._ixCache.set(table, [...by.values()].filter(cols => cols.every(Boolean)));
    }
    return this._ixCache.get(table);
  }
  // 預設排序：仿照 SQLite（走符合 WHERE 條件的索引 → 依索引其餘欄位排序，再依 id）；沒有適合的索引就依 id（或主鍵）
  _orderKey(table, eq = [], range = []) {
    const base = this._baseKey(table); if (!base) return base;
    if (!eq.length && !range.length) return base;
    const E = new Set(eq), R = new Set(range); let best = null, bestScore = 0;
    for (const cols of this._indexes(table)) {
      let k = 0; while (k < cols.length && E.has(cols[k])) k++;
      let score = k; if (k < cols.length && R.has(cols[k])) score += 0.5;
      if (score > bestScore) { bestScore = score; best = cols.slice(k); }
    }
    if (!best) return base;
    const keys = [...best]; for (const c of base) if (!keys.includes(c)) keys.push(c);
    return keys;
  }
  _baseKey(table) {
    this._okCache = this._okCache || new Map();
    if (!this._okCache.has(table)) {
      let k = null;
      if (this._tableHasId(table)) k = ['id'];
      else {
        const r = this._meta("SELECT a.attname::text AS c FROM pg_index i JOIN pg_class t ON t.oid=i.indrelid JOIN pg_namespace n ON n.oid=t.relnamespace JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord) ON true JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum=k.attnum WHERE i.indisprimary AND t.relname=$1 AND n.nspname=current_schema() ORDER BY k.ord", [table]).rows;
        if (r.length) k = r.map(x => /^[a-z_][a-z0-9_]*$/.test(x.c) ? x.c : `"${x.c}"`);
        else { const ex = this._meta('SELECT 1 FROM information_schema.tables WHERE table_schema=current_schema() AND table_name=$1', [table]).rows.length; if (!ex) return null; }
      }
      this._okCache.set(table, k);
    }
    return this._okCache.get(table);
  }
  // 同一個請求處理過程中（同一輪事件）重複的相同查詢直接用剛才的結果；有任何寫入就清掉，下一輪事件也清掉。
  // 例：組織圖每個人都查一次公司設定，原本幾百次查詢，快取後只剩幾十次。
  _cacheClear() { if (this._rc && this._rc.size) this._rc.clear(); }
  _cacheGet(key) {
    const hit = this._rc && this._rc.get(key); if (!hit) return null;
    return { rows: hit.rows.map(r => ({ ...r })), rowCount: hit.rowCount };
  }
  _cachePut(key, r) {
    if (!this._rc) this._rc = new Map();
    if (!this._rcTick) { this._rcTick = true; setImmediate(() => { this._rcTick = false; this._cacheClear(); }); }
    if (this._rc.size > 2000) this._rc.clear();
    this._rc.set(key, { rows: r.rows.map(x => ({ ...x })), rowCount: r.rowCount });
  }
  _query(tr, values) {
    if (tr.noop) return { rows: [], rowCount: 0 };
    const cacheable = !NO_CACHE && tr.reader && /^\s*(SELECT|WITH)\b/i.test(tr.text) && !/\b(random|now|nextval|setval|clock_timestamp)\s*\(|\bCURRENT_(DATE|TIME|TIMESTAMP)\b|\bFOR\s+UPDATE\b/i.test(tr.text);
    let ckey = null;
    if (cacheable && !values.some(v => v && typeof v === 'object')) { ckey = tr.text + '\u0000' + JSON.stringify(values); const hit = this._cacheGet(ckey); if (hit) return hit; }
    else this._cacheClear();
    const r = this._queryDb(tr, values);
    if (ckey) this._cachePut(ckey, r);
    return r;
  }
  _queryDb(tr, values) {
    let text = tr.text;
    if (tr.insertTable && this._tableHasId(tr.insertTable)) text = tr.textReturning;
    else if (tr.implicit) { if (tr.textOrdered === undefined) { const k = tr.implicit.tie ? this._baseKey(tr.implicit.table) : this._orderKey(tr.implicit.table, tr.implicit.eq, tr.implicit.range); if (k || (this._okCache && this._okCache.has(tr.implicit.table))) tr.textOrdered = !k ? null : tr.implicit.tie ? (k[0] === 'id' ? tr.textMarked.replace('\u0003', `, ${tr.implicit.ref}.id`) : null) : tr.textMarked.replace('\u0003', ' ORDER BY ' + k.map(c => `${tr.implicit.ref}.${c}`).join(',')); } if (tr.textOrdered) text = tr.textOrdered; }
    try {
      const r = this._call({ op: 'query', text, values, sp: this._depth > 0 && !/^\s*(SAVEPOINT|RELEASE|ROLLBACK|BEGIN|COMMIT|END)\b/i.test(text) });
      // 寫入後的處理（個資欄位加密，見 field-crypto.js）
      if (tr.bumpSeq && r.rowCount && this._serialSeq(tr.bumpSeq)) this._call({ op: 'query', text: `SELECT setval($1, (SELECT COALESCE(MAX(id),0)+1 FROM ${tr.bumpSeq}), false)`, values: [this._serialSeq(tr.bumpSeq)], sp: this._depth > 0 });
      if (tr.writeTable && r.rowCount && this.afterWrite && !this._inHook) { this._inHook = true; try { this.afterWrite(tr.writeTable); } finally { this._inHook = false; } }
      return r;
    } catch (e) {
      // SQLite 數字欄位可以存空字串；PostgreSQL 不行。依參數型別把空字串轉成 NULL 後重試一次
      if (e.pgCode === '22P02' && values.length && !values._coerced) {
        const fixed = this._coerce(text, values);
        if (fixed) { fixed._coerced = true; return this._queryDb(tr, fixed); }
      }
      // SQLite 型別寬鬆：拿文字去比數字欄位只是「查不到」；PostgreSQL 會報錯。查詢時比照 SQLite 回傳空結果。
      if (tr.reader && e.pgCode === '22P02' && /^\s*(SELECT|WITH)\b/i.test(text)) return { rows: [], rowCount: 0 };
      throw e;
    }
  }
  _paramTypes(text) {
    this._ptCache = this._ptCache || new Map();
    if (!this._ptCache.has(text)) {
      let types = [];
      try {
        this._call({ op: 'query', text: 'PREPARE _hesi_pt AS ' + text, values: [], sp: this._depth > 0 });
        types = this._call({ op: 'query', text: "SELECT parameter_types::text[] AS t FROM pg_prepared_statements WHERE name='_hesi_pt'", values: [], sp: this._depth > 0 }).rows[0]?.t || [];
      } catch {} finally { try { this._call({ op: 'query', text: 'DEALLOCATE _hesi_pt', values: [], sp: this._depth > 0 }); } catch {} }
      this._ptCache.set(text, types);
    }
    return this._ptCache.get(text);
  }
  _coerce(text, values) {
    const types = this._paramTypes(text); let changed = false;
    const out = values.map((v, i) => {
      const t = String(types[i] || '');
      if (!/^(numeric|bigint|integer|smallint|double precision|real)$/.test(t) || typeof v !== 'string') return v;
      const s = v.trim();
      if (s === '') { changed = true; return null; }
      if (Number.isFinite(Number(s))) { if (t === 'bigint' || t === 'integer' || t === 'smallint') { changed = true; return Math.round(Number(s)); } return s; }
      changed = true; console.warn('[pg] 數字欄位收到非數字內容，改存 NULL：', JSON.stringify(v).slice(0, 60), '\n      SQL：', text.replace(/\s+/g, ' ').slice(0, 200));
      return null;
    });
    return changed ? out : null;
  }
  prepare(sql) { return new Statement(this, String(sql)); }
  exec(sql) {
    this._cacheClear();
    const tr = this._translate(String(sql));
    if (tr.params) throw new TypeError('exec 不能帶參數');
    const texts = tr.list.filter(x => !x.noop).map(x => x.text);
    if (!texts.length) return this;
    // 程式自己下的交易控制（SAVEPOINT／RELEASE／ROLLBACK TO）不能再包儲存點，否則會被一起釋放
    const TXC = /^\s*(SAVEPOINT|RELEASE|ROLLBACK|BEGIN|COMMIT|END)\b/i;
    if (this._depth > 0) { for (const t of texts) this._call({ op: 'query', text: t, values: [], sp: !TXC.test(t) }); }
    else this._simple(texts.join(';\n'));
    return this;
  }
  pragma(s, opts = {}) {
    const ti = String(s).match(/^\s*table_info\s*\(\s*(.+?)\s*\)\s*$/i);
    if (ti) { const rows = this.prepare(`PRAGMA table_info(${ti[1]})`).all(); return opts.simple ? rows[0] : rows; }
    return opts.simple ? undefined : [];
  }
  function() { return this; } // SQLite 自訂函數：PostgreSQL 版改在程式中處理（見 field-crypto.js）
  aggregate() { return this; }
  transaction(fn) {
    const db = this;
    const wrapped = function (...args) {
      db._cacheClear();
      const d = db._depth;
      db._simple(d === 0 ? 'BEGIN' : `SAVEPOINT tx${d}`);
      db._depth++;
      try {
        const r = fn.apply(this, args);
        db._depth--;
        db._simple(d === 0 ? 'COMMIT' : `RELEASE SAVEPOINT tx${d}`);
        return r;
      } catch (e) {
        db._depth--; db._cacheClear();
        try { db._simple(d === 0 ? 'ROLLBACK' : `ROLLBACK TO SAVEPOINT tx${d}; RELEASE SAVEPOINT tx${d}`); } catch {}
        throw e;
      }
    };
    wrapped.deferred = wrapped.immediate = wrapped.exclusive = wrapped.default = wrapped;
    return wrapped;
  }
  get inTransaction() { return this._depth > 0; }
  close() { this.open = false; try { this._worker.terminate(); } catch {} }
  // SQLite 的相容函數（GROUP_CONCAT、datetime）與 sqlite_master 檢視
  _init() {
    this._simple(`
      CREATE OR REPLACE FUNCTION _gc_acc(s text, v text) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT CASE WHEN v IS NULL THEN s WHEN s IS NULL THEN v ELSE s || ',' || v END $$;
      CREATE OR REPLACE FUNCTION _gc_acc2(s text, v text, sep text) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT CASE WHEN v IS NULL THEN s WHEN s IS NULL THEN v ELSE s || sep || v END $$;
      CREATE OR REPLACE FUNCTION _gc_accn(s text, v numeric) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT _gc_acc(s, v::text) $$;
      CREATE OR REPLACE AGGREGATE group_concat(text) (SFUNC = _gc_acc, STYPE = text);
      CREATE OR REPLACE AGGREGATE group_concat(text, text) (SFUNC = _gc_acc2, STYPE = text);
      CREATE OR REPLACE AGGREGATE group_concat(numeric) (SFUNC = _gc_accn, STYPE = text);
      CREATE OR REPLACE FUNCTION datetime(t text) RETURNS text LANGUAGE sql STABLE AS $$ SELECT CASE WHEN t IS NULL THEN NULL WHEN t='now' THEN to_char(now() AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS') ELSE to_char(t::timestamptz AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS') END $$;
      CREATE OR REPLACE FUNCTION datetime(t text, m text) RETURNS text LANGUAGE sql STABLE AS $$ SELECT to_char(((CASE WHEN t='now' THEN now() ELSE t::timestamptz END) AT TIME ZONE 'UTC') + m::interval,'YYYY-MM-DD HH24:MI:SS') $$;
      CREATE OR REPLACE VIEW sqlite_master AS SELECT 'table'::text AS type, table_name::text AS name, table_name::text AS tbl_name, ''::text AS sql FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE';
    `);
  }
}

module.exports = { PgSyncDatabase, translate };
