'use strict';
// 檔案存進資料庫（PostgreSQL 模式）：上傳檔案（合約、SOP、假單證明、貼圖…）與設定檔（表單、目錄、平台規則、
// 總後台兩步驟驗證…）原本放在 DATA_DIR 資料夾；免費主機重新啟動後資料夾會清空，所以同步存一份在資料庫。
//   - 寫入：DATA_DIR 底下的檔案一寫入／搬移／刪除，就同步更新資料庫的 stored_files 資料表
//   - 啟動：把資料庫裡的檔案還原到 DATA_DIR（本機當快取）
//   - 讀取：本機沒有時（例如另一台主機剛寫入）再到資料庫找
// 程式其他地方照常使用 fs 讀寫，不用改。
const fs = require('fs');
const path = require('path');

module.exports = function installFileStore(db, DATA_DIR, opts = {}) {
  const root = path.resolve(DATA_DIR);
  const EXCLUDE = opts.exclude || (rel => (/^(backups|generated|tmp)(\/|$)/.test(rel) && rel !== 'backups/state.json') || /(^|\/)data\.sqlite(-wal|-shm|-journal)?$/.test(rel) || /\.tmp$/.test(rel) || /(^|\/)\.session-secret$/.test(rel) || /(^|\/)shadow\.log$/.test(rel) || /(^|\/)\.restore/.test(rel));
  const MAX = Number(process.env.FILE_STORE_MAX_MB || 25) * 1024 * 1024;

  db.exec(`CREATE TABLE IF NOT EXISTS stored_files (path TEXT PRIMARY KEY, data BLOB NOT NULL, size INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL)`);
  const sel = db.prepare('SELECT data FROM stored_files WHERE path=?');
  const up = db.prepare('INSERT INTO stored_files (path,data,size,updated_at) VALUES (?,?,?,?) ON CONFLICT(path) DO UPDATE SET data=excluded.data,size=excluded.size,updated_at=excluded.updated_at');
  const del = db.prepare('DELETE FROM stored_files WHERE path=? OR path LIKE ?');

  const o = {}; for (const k of ['writeFileSync', 'appendFileSync', 'copyFileSync', 'renameSync', 'unlinkSync', 'rmSync', 'existsSync', 'statSync', 'readFileSync', 'accessSync', 'createReadStream', 'createWriteStream', 'stat', 'readFile', 'writeFile', 'unlink', 'rename', 'mkdirSync']) o[k] = fs[k];
  const P = fs.promises; const op = { writeFile: P.writeFile, appendFile: P.appendFile, unlink: P.unlink, rename: P.rename, copyFile: P.copyFile, rm: P.rm, readFile: P.readFile, stat: P.stat };

  const relOf = p => {
    if (typeof p !== 'string' && !(p instanceof URL) && !Buffer.isBuffer(p)) return null;
    const abs = path.resolve(String(p instanceof URL ? p.pathname : p));
    if (abs !== root && !abs.startsWith(root + path.sep)) return null;
    const rel = path.relative(root, abs).split(path.sep).join('/');
    return rel && !EXCLUDE(rel) ? rel : null;
  };
  const warn = (what, rel, e) => console.error(`[檔案] ${what}失敗：${rel}：${e.message}`);
  function persist(rel) {
    try {
      const abs = path.join(root, rel); const st = o.statSync.call(fs, abs);
      if (!st.isFile()) return;
      if (st.size > MAX) { console.warn(`[檔案] ${rel} 超過 ${MAX / 1048576} MB，未存入資料庫（主機重啟後會消失）`); return; }
      up.run(rel, o.readFileSync.call(fs, abs), st.size, new Date().toISOString());
      misses.delete(rel);
    } catch (e) { warn('存入資料庫', rel, e); }
  }
  function remove(rel) { try { del.run(rel, rel.replace(/[%_\\]/g, '\\$&') + '/%'); } catch (e) { warn('從資料庫刪除', rel, e); } }
  // 本機沒有 → 到資料庫找（沒有的結果記 60 秒，避免一直查）
  const misses = new Map();
  function fetch(p) {
    const rel = relOf(p); if (!rel) return false;
    const abs = path.join(root, rel);
    if (o.existsSync.call(fs, abs)) return true;
    const m = misses.get(rel); if (m && Date.now() - m < 60000) return false;
    try {
      const r = sel.get(rel);
      if (!r) { misses.set(rel, Date.now()); if (misses.size > 5000) misses.clear(); return false; }
      o.mkdirSync.call(fs, path.dirname(abs), { recursive: true });
      o.writeFileSync.call(fs, abs, Buffer.from(r.data));
      return true;
    } catch (e) { warn('從資料庫讀取', rel, e); return false; }
  }

  // ---- 寫入 ----
  fs.writeFileSync = function (f, ...a) { const r = o.writeFileSync.call(fs, f, ...a); if (typeof f !== 'number') { const rel = relOf(f); if (rel) persist(rel); } return r; };
  fs.appendFileSync = function (f, ...a) { const r = o.appendFileSync.call(fs, f, ...a); if (typeof f !== 'number') { const rel = relOf(f); if (rel) persist(rel); } return r; };
  fs.copyFileSync = function (s, d, ...a) { fetch(s); const r = o.copyFileSync.call(fs, s, d, ...a); const rel = relOf(d); if (rel) persist(rel); return r; };
  fs.renameSync = function (s, d) { fetch(s); const r = o.renameSync.call(fs, s, d); const rs = relOf(s), rd = relOf(d); if (rs) remove(rs); if (rd) persist(rd); return r; };
  fs.unlinkSync = function (f) { const rel = relOf(f); if (rel) remove(rel); try { return o.unlinkSync.call(fs, f); } catch (e) { if (rel && e.code === 'ENOENT') return; throw e; } };
  fs.rmSync = function (f, ...a) { const rel = relOf(f); if (rel) remove(rel); return o.rmSync.call(fs, f, ...a); };
  fs.createWriteStream = function (f, ...a) {
    const ws = o.createWriteStream.call(fs, f, ...a); const rel = relOf(f);
    if (rel) ws.on('finish', () => persist(rel));
    return ws;
  };
  const wrapCb = (fn, after) => function (...a) { const cb = typeof a[a.length - 1] === 'function' ? a.pop() : null; return fn.call(fs, ...a, (err, ...r) => { if (!err) after(...a); if (cb) cb(err, ...r); }); };
  fs.writeFile = wrapCb(o.writeFile, f => { const rel = relOf(f); if (rel) persist(rel); });
  fs.unlink = wrapCb(o.unlink, f => { const rel = relOf(f); if (rel) remove(rel); });
  fs.rename = wrapCb(o.rename, (s, d) => { const rs = relOf(s), rd = relOf(d); if (rs) remove(rs); if (rd) persist(rd); });
  P.writeFile = async (f, ...a) => { const r = await op.writeFile.call(P, f, ...a); const rel = relOf(f); if (rel) persist(rel); return r; };
  P.appendFile = async (f, ...a) => { const r = await op.appendFile.call(P, f, ...a); const rel = relOf(f); if (rel) persist(rel); return r; };
  P.copyFile = async (s, d, ...a) => { fetch(s); const r = await op.copyFile.call(P, s, d, ...a); const rel = relOf(d); if (rel) persist(rel); return r; };
  P.unlink = async f => { const rel = relOf(f); if (rel) remove(rel); return op.unlink.call(P, f); };
  P.rm = async (f, ...a) => { const rel = relOf(f); if (rel) remove(rel); return op.rm.call(P, f, ...a); };
  P.rename = async (s, d) => { fetch(s); const r = await op.rename.call(P, s, d); const rs = relOf(s), rd = relOf(d); if (rs) remove(rs); if (rd) persist(rd); return r; };

  // ---- 讀取（本機沒有就到資料庫找） ----
  fs.existsSync = function (f) { if (o.existsSync.call(fs, f)) return true; return relOf(f) ? fetch(f) : false; };
  fs.statSync = function (f, ...a) { fetch(f); return o.statSync.call(fs, f, ...a); };
  fs.readFileSync = function (f, ...a) { if (typeof f !== 'number') fetch(f); return o.readFileSync.call(fs, f, ...a); };
  fs.accessSync = function (f, ...a) { fetch(f); return o.accessSync.call(fs, f, ...a); };
  fs.createReadStream = function (f, ...a) { fetch(f); return o.createReadStream.call(fs, f, ...a); };
  fs.stat = function (f, ...a) { fetch(f); return o.stat.call(fs, f, ...a); };
  fs.readFile = function (f, ...a) { if (typeof f !== 'number') fetch(f); return o.readFile.call(fs, f, ...a); };
  P.readFile = async (f, ...a) => { if (typeof f !== 'number' && typeof f !== 'object') fetch(f); return op.readFile.call(P, f, ...a); };
  P.stat = async (f, ...a) => { fetch(f); return op.stat.call(P, f, ...a); };

  // ---- 啟動時還原 ----
  let restored = 0, bytes = 0;
  try {
    for (const r of db.prepare('SELECT path,size FROM stored_files').all()) {
      const abs = path.join(root, r.path);
      if (!abs.startsWith(root + path.sep)) continue;
      try { const st = o.statSync.call(fs, abs); if (st.size === Number(r.size)) continue; } catch {}
      const d = sel.get(r.path); if (!d) continue;
      o.mkdirSync.call(fs, path.dirname(abs), { recursive: true });
      o.writeFileSync.call(fs, abs, Buffer.from(d.data)); restored++; bytes += Number(r.size) || 0;
    }
  } catch (e) { console.error('[檔案] 從資料庫還原檔案失敗：', e.message); }
  if (restored) console.log(`[檔案] 已從資料庫還原 ${restored} 個檔案（${(bytes / 1048576).toFixed(1)} MB）`);

  function usage() { try { return db.prepare('SELECT COUNT(*) n, COALESCE(SUM(size),0) bytes FROM stored_files').get(); } catch { return { n: 0, bytes: 0 }; } }
  return { persist, remove, usage };
};
