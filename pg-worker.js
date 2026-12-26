'use strict';
// PostgreSQL 連線執行緒：主程式以同步方式呼叫（見 pg-sync.js），這裡用 pg 套件實際連線查詢。
const { workerData, parentPort } = require('worker_threads');
const { Client, types } = require('pg');

// 讓查詢結果的型別和 SQLite 一致：整數、小數都回傳 JS 數字；比較結果（true/false）回傳 1/0
types.setTypeParser(20, v => (v === null ? null : Number(v)));      // bigint（COUNT 等）
types.setTypeParser(1700, v => (v === null ? null : Number(v)));    // numeric（SUM 等）
types.setTypeParser(16, v => (v === null ? null : (v === 't' ? 1 : 0))); // boolean

const flag = new Int32Array(workerData.sab);
const port = workerData.port;
let client = null;

function reply(msg) {
  port.postMessage(msg);
  Atomics.store(flag, 0, 1);
  Atomics.notify(flag, 0);
}

async function connect() {
  const url = workerData.url;
  const cfg = { connectionString: url, application_name: 'hesi-property', keepAlive: true, connectionTimeoutMillis: 30000 };
  if (/sslmode=(require|verify-ca|verify-full|prefer)/.test(url) || workerData.ssl) cfg.ssl = workerData.ssl === 'insecure' ? { rejectUnauthorized: false } : true;
  client = new Client(cfg);
  client.on('error', e => { console.error('[pg] 連線中斷：', e.message); client = null; });
  await client.connect();
}

async function run(m) {
  if (!client) await connect();
  if (m.op === 'ping') return { rows: [] };
  if (m.op === 'simple') { const r = await client.query(m.text); return { rows: [], rowCount: Array.isArray(r) ? r.reduce((s, x) => s + (x.rowCount || 0), 0) : r.rowCount || 0 }; }
  if (m.op === 'query') {
    // 交易中每一句先設儲存點：某一句失敗時只取消那一句（和 SQLite 一樣），交易可以繼續
    if (m.sp) await client.query('SAVEPOINT _q');
    try {
      const values = (m.values || []).map(v => (v instanceof Uint8Array && !Buffer.isBuffer(v) ? Buffer.from(v.buffer, v.byteOffset, v.byteLength) : v));
      const r = await client.query({ text: m.text, values });
      if (m.sp) await client.query('RELEASE SAVEPOINT _q');
      return { rows: r.rows, rowCount: r.rowCount || 0 };
    } catch (e) {
      if (m.sp) { try { await client.query('ROLLBACK TO SAVEPOINT _q'); await client.query('RELEASE SAVEPOINT _q'); } catch {} }
      throw e;
    }
  }
  throw new Error('unknown op ' + m.op);
}

// 連線中斷（例如 Neon 閒置休眠、網路瞬斷）：不在交易中的查詢自動重連再試一次
const CONN_ERR = e => !e.code || /^(08|57P0)/.test(e.code) || /ECONNRESET|ETIMEDOUT|EPIPE|ECONNREFUSED|terminat|Connection|not queryable/i.test(e.message || '');
parentPort.on('message', async m => {
  try {
    let r;
    try { r = await run(m); }
    catch (e) {
      if (!m.retry || !CONN_ERR(e)) throw e;
      console.warn('[pg] 連線中斷，重新連線後再試一次：', e.message);
      try { await client?.end(); } catch {}
      client = null; r = await run(m);
    }
    reply({ ok: true, rows: r.rows, rowCount: r.rowCount });
  } catch (e) {
    reply({ ok: false, error: { message: e.message, code: e.code, detail: e.detail, constraint: e.constraint, table: e.table, column: e.column } });
  }
});
