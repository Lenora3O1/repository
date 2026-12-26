#!/usr/bin/env node
// 把備份資料寫回 PostgreSQL（會先清空資料庫裡的資料）
//   來源可以是：
//     database.jsonl —— 本系統 PostgreSQL 備份（先用 scripts/restore-backup.js 解開加密備份檔）
//     data.sqlite    —— 舊版 SQLite 資料庫（從 SQLite 搬到 PostgreSQL）
//   步驟：
//     1. 先讓系統用新的 DATABASE_URL 啟動一次（建立資料表），然後停止
//     2. DATABASE_URL=... node scripts/restore-to-postgres.js <database.jsonl 或 data.sqlite> --yes
//     3. 重新啟動系統
'use strict';
const fs = require('fs'); const path = require('path'); const readline = require('readline');
const { Client } = require('pg');

const args = process.argv.slice(2); const src = args.find(a => !a.startsWith('--'));
if (!src || !process.env.DATABASE_URL) { console.error('用法：DATABASE_URL=... node scripts/restore-to-postgres.js <database.jsonl 或 data.sqlite> --yes'); process.exit(1); }
if (!args.includes('--yes')) { console.error('這會「清空」目標資料庫裡現有的資料再寫入備份內容。確定的話請加上 --yes'); process.exit(1); }

async function* readSource(file) {
  if (/\.sqlite$|\.db$/i.test(file)) {
    const Database = require('better-sqlite3'); const s = new Database(file, { readonly: true });
    for (const { name } of s.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()) {
      const cols = s.prepare(`PRAGMA table_info("${name}")`).all().map(c => c.name);
      yield { t: name, cols };
      for (const r of s.prepare(`SELECT * FROM "${name}"`).iterate()) yield { r: cols.map(c => r[c]) };
    }
    s.close(); return;
  }
  const rl = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
  for await (const line of rl) { if (!line.trim()) continue; const o = JSON.parse(line); if (o.r) o.r = o.r.map(v => (v && typeof v === 'object' && v.$b64 !== undefined ? Buffer.from(v.$b64, 'base64') : v)); yield o; }
}

(async () => {
  const url = process.env.DATABASE_URL;
  const c = new Client({ connectionString: url, ssl: /sslmode=(require|verify)/.test(url) ? true : undefined }); await c.connect();
  const meta = new Map();
  for (const r of (await c.query("SELECT c.table_name, c.column_name, c.data_type FROM information_schema.columns c JOIN information_schema.tables t ON t.table_schema=c.table_schema AND t.table_name=c.table_name WHERE c.table_schema=current_schema() AND t.table_type='BASE TABLE'")).rows) {
    if (!meta.has(r.table_name)) meta.set(r.table_name, new Map()); meta.get(r.table_name).set(r.column_name, r.data_type);
  }
  if (!meta.size) { console.error('目標資料庫還沒有資料表：請先讓系統用這個 DATABASE_URL 啟動一次，再執行還原'); process.exit(1); }
  const NUM = new Set(['numeric', 'bigint', 'integer', 'smallint', 'double precision', 'real']);
  await c.query('BEGIN');
  // 外鍵先拿掉、資料寫完再加回（加回時會重新檢查全部資料），就不用管資料表的先後順序
  const fks = (await c.query("SELECT conrelid::regclass::text AS t, conname AS n, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE contype='f' AND connamespace=current_schema()::regnamespace")).rows;
  for (const f of fks) await c.query(`ALTER TABLE ${f.t} DROP CONSTRAINT "${f.n}"`);
  // 觸發器（例如新帳號強制改密碼）在還原時不該作用，寫完再打開
  const tables = [...meta.keys()];
  for (const t of tables) await c.query(`ALTER TABLE "${t}" DISABLE TRIGGER USER`);
  await c.query(`TRUNCATE ${[...meta.keys()].filter(t => t !== 'http_sessions').map(t => `"${t}"`).join(',')} RESTART IDENTITY CASCADE`);
  let cur = null, batch = [], total = 0, warned = 0; const counts = {};
  const flush = async () => {
    if (!cur || !batch.length) { batch = []; return; }
    const cols = cur.use; const vals = []; const rows = batch.map(r => `(${cols.map(i => { vals.push(r[i]); return '$' + vals.length; }).join(',')})`);
    await c.query(`INSERT INTO "${cur.t}" (${cols.map(i => `"${cur.cols[i]}"`).join(',')}) VALUES ${rows.join(',')}`, vals);
    total += batch.length; counts[cur.t] = (counts[cur.t] || 0) + batch.length; batch = [];
  };
  for await (const o of readSource(path.resolve(src))) {
    if (o.t) {
      await flush();
      const m = meta.get(o.t);
      if (!m || o.t === 'http_sessions') { cur = null; if (!m) console.warn(`略過：目標資料庫沒有資料表 ${o.t}`); continue; }
      cur = { t: o.t, cols: o.cols, use: o.cols.map((col, i) => (m.has(col) ? i : -1)).filter(i => i >= 0), types: o.cols.map(col => m.get(col)) };
      continue;
    }
    if (!o.r || !cur) continue;
    const r = o.r.map((v, i) => {
      if (v === true) v = 1; if (v === false) v = 0;
      if (NUM.has(cur.types[i]) && typeof v === 'string') { const s = v.trim(); if (s === '' || !Number.isFinite(Number(s))) { if (s && warned++ < 20) console.warn(`  ${cur.t}.${cur.cols[i]}：「${s.slice(0, 30)}」不是數字，改存空白`); return null; } }
      return v;
    });
    batch.push(r);
    if (batch.length * cur.use.length > 20000 || batch.length >= 500) await flush();
  }
  await flush();
  // 自動編號接在最大 id 之後
  for (const [t, m] of meta) {
    if (!m.has('id')) continue;
    const s = (await c.query("SELECT pg_get_serial_sequence($1,'id') AS s", [t])).rows[0].s; if (!s) continue;
    await c.query(`SELECT setval($1, (SELECT COALESCE(MAX(id),0)+1 FROM "${t}"), false)`, [s]);
  }
  for (const t of tables) await c.query(`ALTER TABLE "${t}" ENABLE TRIGGER USER`);
  for (const f of fks) await c.query(`ALTER TABLE ${f.t} ADD CONSTRAINT "${f.n}" ${f.def}`);
  await c.query('COMMIT'); await c.end();
  console.log(`已還原 ${total} 筆資料（${Object.keys(counts).length} 個資料表）`);
})().catch(e => { console.error('還原失敗（資料庫沒有變更）：', e.message); process.exit(1); });
