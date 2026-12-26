require('dotenv').config();
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const session = require('express-session');
const multerLib = require('multer');
// 上傳檔名編碼修正：multer/busboy 預設把檔名當 latin1 解讀，中文檔名會變成「ä½æ¶…」亂碼，
// 並且原樣存進資料庫、顯示在畫面、也被拿來當下載檔名。這裡在所有上傳器進入 fileFilter 前先還原成 UTF-8。
const CP1252_REVERSE={0x20AC:0x80,0x201A:0x82,0x0192:0x83,0x201E:0x84,0x2026:0x85,0x2020:0x86,0x2021:0x87,0x02C6:0x88,0x2030:0x89,0x0160:0x8A,0x2039:0x8B,0x0152:0x8C,0x017D:0x8E,0x2018:0x91,0x2019:0x92,0x201C:0x93,0x201D:0x94,0x2022:0x95,0x2013:0x96,0x2014:0x97,0x02DC:0x98,0x2122:0x99,0x0161:0x9A,0x203A:0x9B,0x0153:0x9C,0x017E:0x9E,0x0178:0x9F};
function fixFilenameEncoding(value){
  const s=String(value??'');
  if(!/[\u0080-ÿ]/.test(s)) return s;
  const bytes=[];
  for(const ch of s){const c=ch.codePointAt(0); if(c<=0xff) bytes.push(c); else if(CP1252_REVERSE[c]!==undefined) bytes.push(CP1252_REVERSE[c]); else return s;}
  const out=Buffer.from(bytes).toString('utf8');
  return out.includes('�')?s:out;
}
// 上傳檔案安全檢查（防木馬、巨集、偽裝檔案）：所有上傳器都經過這裡
const uploadScan=require('./upload-scan')();
function multer(options={}){
  const userFilter=options.fileFilter;
  return uploadScan.wrapInstance(multerLib({...options,fileFilter:(req,file,cb)=>{
    file.originalname=fixFilenameEncoding(file.originalname);
    if(typeof userFilter==='function') return userFilter(req,file,cb);
    cb(null,true);
  }}));
}
multer.diskStorage=multerLib.diskStorage;
multer.memoryStorage=multerLib.memoryStorage;
multer.MulterError=multerLib.MulterError;
const XLSX = require('xlsx');
const db = require('./db');
const LI = require('./login-identity')(db);
try{db.prepare('ALTER TABLE tenants ADD COLUMN self_select_deadline INTEGER DEFAULT 0').run();}catch{}
const { generateDocx } = require('./generate');
const { analyzeTemplate } = require('./template-analyzer');

const security = require('./security');
const app = express();

// SOP 模組資料欄位升級：保留『來源負責人』與『實際上傳者』兩個概念。
try {
  const sopCols = db.prepare("PRAGMA table_info(sops)").all().map(x=>String(x.name));
  if (sopCols.length) {
    if (!sopCols.includes('source_manager_staff_id')) db.prepare('ALTER TABLE sops ADD COLUMN source_manager_staff_id INTEGER').run();
    if (!sopCols.includes('source_manager_name')) db.prepare('ALTER TABLE sops ADD COLUMN source_manager_name TEXT').run();
  }
} catch (e) { console.warn('[SOP] 欄位升級略過：', e.message); }
const PORT = process.env.PORT || 3000;
// 組織架構模組（org-routes.js）註冊後提供職位與上下級關係
let orgApi=null;
let securityApi=null; // 資安中心（兩步驟驗證、查看紀錄），在後面註冊
let coverApi=null;
let equipApi;
let acctApi;
let contractApi;
let arApi;
let apApi;
let interviewApi;
let plansApi;
let smartApi=null; // 智慧月班表（草稿中的月份不給現場看） // 代班／加班模組（休假制度說明）
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASS = process.env.ADMIN_PASS || 'admin123';
const { DATA_DIR, ephemeral: DATA_EPHEMERAL } = require('./data-dir');
const TEMPLATES_DIR = path.join(DATA_DIR, 'uploads', 'templates');
const PLATFORM_RESOURCES_DIR = path.join(DATA_DIR, 'uploads', 'platform-resources');
const RESIDENT_IMPORTS_DIR = path.join(DATA_DIR, 'uploads', 'resident-imports');
fs.mkdirSync(PLATFORM_RESOURCES_DIR, { recursive: true });
fs.mkdirSync(RESIDENT_IMPORTS_DIR, { recursive: true });

// 住戶名冊上傳器：必須在所有住戶 API 路由註冊前完成初始化，避免 TDZ / Cannot access before initialization。
const residentUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, RESIDENT_IMPORTS_DIR),
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname || '').toLowerCase();
      const base = path.basename(file.originalname || 'resident', ext)
        .replace(/[^\w\u4e00-\u9fa5.-]/g, '_').slice(0, 80) || 'resident';
      cb(null, `${Date.now()}-${Math.random().toString(36).slice(2,8)}-${base}${ext}`);
    }
  }),
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    cb(['.xlsx','.xls','.csv','.txt'].includes(ext) ? null : new Error('住戶名冊只允許 Excel（xlsx/xls）、CSV 或 TXT'), true);
  }
});
const SOPS_DIR = path.join(DATA_DIR, 'uploads', 'sops');
const GENERATED_DIR = path.join(DATA_DIR, 'generated');
const QUESTIONS_PATH = path.join(__dirname, 'config', 'questions.json');
const FORM_CONFIG_PATH = path.join(DATA_DIR, 'form-config.json');
const MENU_CONFIG_PATH = path.join(DATA_DIR, 'menu-config.json');
const STAFF_UI_COPY_PATH = path.join(DATA_DIR, 'staff-ui-copy.json');
const PLATFORM_UI_COPY_PATH = path.join(DATA_DIR, 'platform-ui-copy.json');
const PLATFORM_RULES_PATH = path.join(DATA_DIR, 'platform-rules.json');
const PLATFORM_RULES_HISTORY_PATH = path.join(DATA_DIR, 'platform-rules-history.json');
const DEFAULT_STAFF_UI_COPY = {
  workspaceLoading: '正在讀取資料，請稍候…',
  moduleDefaultDescription: '這個工作內容已經可以放進工作目錄與個人釘選區，實際資料功能會依平台建置進度陸續加入。',
  moduleDefaultNote: '您可以先把常用的其他工作項目釘選到首頁；未來功能完成後，不需要重新設定釘選。',
  todoDescription: '目前需要處理的工作會顯示在這裡；完成後會自動移到「已封存」。',
  todoEmpty: '目前尚無代辦事項。',
  archivedDescription: '已完成的代辦事項會保留在這裡，不會被刪除。',
  archivedEmpty: '查無符合條件的封存紀錄。',
  handoverDescription: '交接相關工作集中在這裡；完成後不會一直顯示在工作台首頁。',
  handoverEmpty: '目前沒有未完成的交接紀錄。',
  sopIntro: '目前登入職務：{{job}}。{{scope}}只會顯示您目前有權限閱讀的內容。',
  sopEmpty: '目前還沒有可閱讀的 SOP。公司基本 SOP 與本案場注意事項會依您的職務自動分流。',
  managerUploadEyebrow: '📤 經理分流上傳',
  managerUploadTitle: '上傳社區 SOP',
  managerUploadHint: '只要您的身分是經理即可上傳。不論公司內勤或派駐社區的經理，都可以把 SOP 回傳公司管理；駐點經理只會看到自己的派駐社區，內勤經理可選擇本公司啟用中的社區。',
  managerUploadButton: '📤 上傳 SOP',
  managerUploadSubmit: '上傳並回傳公司',
  managerUploadSuccess: '✅ SOP 已上傳，也已回傳公司管理端。',
  moduleDescriptions: {
    'todo': '目前需要處理的工作會顯示在這裡；完成後會自動移到「已封存」。',
    'work-journal': '工作日誌會集中記錄日常工作與處理進度，方便日後追蹤與交接。',
    'finance': '財務相關工作與資料會依目前帳號權限集中顯示在這裡。',
    'committee': '管理委員會相關資料與工作會集中顯示在這裡。',
    'residents': '住戶相關資料與工作會依目前帳號權限顯示在這裡。',
    'vendors': '廠商聯繫與合作資料會集中顯示在這裡，方便查詢與後續處理。',
    'handover': '交接相關工作集中在這裡；完成後不會一直顯示在工作台首頁。',
    'company-resources': '公司提供的文件、資源與工作資訊會集中顯示在這裡。',
    'shift': '班表與勤務相關工作會集中顯示在這裡。',
    'finance-income': '收入報表相關資料會依目前帳號權限顯示在這裡。',
    'finance-payable': '支出與應付相關資料會依目前帳號權限顯示在這裡。',
    'committee-current': '本屆管理委員會相關資料會集中顯示在這裡。',
    'committee-monthly': '管理委員會月例會相關資料會集中顯示在這裡。',
    'committee-owners': '區分所有權人會議相關資料會集中顯示在這裡。',
    'residents-contact': '住戶聯繫相關資料會集中顯示在這裡。',
    'residents-owners': '區分所有權人相關資料會集中顯示在這裡。',
    'residents-tenants': '承租人相關資料會集中顯示在這裡。',
    'vendors-maintenance': '簽約保養廠商相關資料會集中顯示在這裡。',
    'vendors-general': '一般廠商相關資料會集中顯示在這裡。',
    'vendors-special': '特約廠商相關資料會集中顯示在這裡。',
    'handover-manager': '經理交接清冊相關工作會集中顯示在這裡。',
    'handover-secretary': '秘書交接清冊相關工作會集中顯示在這裡。'
  }
};
const DEFAULT_ADMIN_MENU = [
  {id:'platform-rules',parentId:null,icon:'⚙️',label:'平台規則與設定',action:'platform-rules',enabled:true},
  {id:'platform-rules-schedule',parentId:'platform-rules',icon:'↳',label:'班表與排班規則',action:'platform-rules-schedule',enabled:true},
  {id:'platform-rules-attendance',parentId:'platform-rules',icon:'↳',label:'出勤與巡邏規則',action:'platform-rules-attendance',enabled:true}
];
const DEFAULT_PLATFORM_RULES = {
  schemaVersion: 1,
  schedule: {
    max_consecutive: 6,
    cross_month_check: true,
    overflow_action: 'auto_reschedule',
    holiday_source: 'taiwan_government_calendar',
    security: {rest_days: 6, self_select_days: 2, max_consecutive: 6, shift: 'day'},
    mobile: {rest_days: 6, self_select_days: 2, max_consecutive: 6},
    admin: {
      manager: {mode: 'red_holiday', rest_days: 8},
      secretary: {mode: 'rotation', rest_days: 8}
    }
  },
  attendance: {
    enabled: true,
    gps_checkin_enabled: true,
    default_checkin_radius_m: 100,
    max_gps_accuracy_m: 150,
    patrol_enabled: true,
    patrol_qr_enabled: true,
    patrol_qr_radius_m: 30,
    gps_log_enabled: true,
    offline_queue_enabled: true,
    offline_sync_enabled: true
  },
  updated_at: '',
  updated_by: 'system'
};
function cloneJson(x){ return JSON.parse(JSON.stringify(x)); }
function mergePlatformRules(base, incoming){
  const out=cloneJson(base);
  const src=incoming&&typeof incoming==='object'?incoming:{};
  if(src.schedule&&typeof src.schedule==='object'){
    for(const k of ['max_consecutive','cross_month_check','overflow_action','holiday_source']) if(src.schedule[k]!==undefined) out.schedule[k]=src.schedule[k];
    for(const role of ['security','mobile']) if(src.schedule[role]&&typeof src.schedule[role]==='object') out.schedule[role]={...out.schedule[role],...src.schedule[role]};
    if(src.schedule.admin&&typeof src.schedule.admin==='object') for(const role of ['manager','secretary']) if(src.schedule.admin[role]&&typeof src.schedule.admin[role]==='object') out.schedule.admin[role]={...out.schedule.admin[role],...src.schedule.admin[role]};
  }
  if(src.attendance&&typeof src.attendance==='object') out.attendance={...out.attendance,...src.attendance};
  out.schemaVersion=2; return out;
}
function readPlatformRules(){
  let saved={};
  try{if(fs.existsSync(PLATFORM_RULES_PATH)) saved=JSON.parse(fs.readFileSync(PLATFORM_RULES_PATH,'utf-8'));}catch(e){console.error('platform rules read error',e);}
  const rules=mergePlatformRules(DEFAULT_PLATFORM_RULES,saved);
  if(!rules.updated_at){rules.updated_at=now();rules.updated_by='system';try{fs.writeFileSync(PLATFORM_RULES_PATH,JSON.stringify(rules,null,2),'utf-8');}catch{}}
  return rules;
}
function writePlatformRules(input, actor='system'){
  const current=readPlatformRules();
  const next=mergePlatformRules(current,input);
  next.updated_at=now(); next.updated_by=String(actor||'super_admin');
  let history=[];
  try{if(fs.existsSync(PLATFORM_RULES_HISTORY_PATH)) history=JSON.parse(fs.readFileSync(PLATFORM_RULES_HISTORY_PATH,'utf-8'));}catch{}
  if(!Array.isArray(history)) history=[];
  history.unshift({version:history.length+1,updated_at:next.updated_at,updated_by:next.updated_by,rules:cloneJson(next)});
  history=history.slice(0,50);
  fs.writeFileSync(PLATFORM_RULES_PATH,JSON.stringify(next,null,2),'utf-8');
  fs.writeFileSync(PLATFORM_RULES_HISTORY_PATH,JSON.stringify(history,null,2),'utf-8');
  return next;
}
for (const dir of [TEMPLATES_DIR, SOPS_DIR, GENERATED_DIR, RESIDENT_IMPORTS_DIR]) fs.mkdirSync(dir, { recursive: true });

const sopUpload=multer({
  storage:multer.diskStorage({
    destination:(req,file,cb)=>cb(null,SOPS_DIR),
    filename:(req,file,cb)=>{
      const ext=path.extname(file.originalname||'').toLowerCase();
      const safeBase=path.basename(file.originalname||'sop',ext).replace(/[^\w\u4e00-\u9fa5.-]/g,'_').slice(0,80)||'sop';
      cb(null,`${Date.now()}-${Math.random().toString(36).slice(2,8)}-${safeBase}${ext}`);
    }
  }),
  limits:{fileSize:20*1024*1024},
  fileFilter:(req,file,cb)=>{
    const ext=path.extname(file.originalname||'').toLowerCase();
    cb(['.pdf','.doc','.docx','.xls','.xlsx','.xlsm','.txt'].includes(ext)?null:new Error('SOP 僅允許 PDF、Word、Excel 或 TXT 檔案'),true);
  }
});


const perf=require('./perf');
app.disable('x-powered-by');
app.set('trust proxy', 1); // Render／Zeabur 前面有一層代理：取得真正的使用者 IP、判斷是否為 HTTPS
app.use(perf.timing);
app.use(security.headers);
app.use(express.json({ limit: '2mb' }));
app.use(security.loginGuard);
// HTML 一律重新驗證；帶 ?v= 版本號的 JS/CSS 長期快取（改版時版本號會變）；文字檔以 gzip 傳送
const staticGz=perf.staticGzip(path.join(__dirname, 'public'));
app.use(staticGz);
setTimeout(()=>staticGz.warm(),2000).unref?.();
app.use(express.static(path.join(__dirname, 'public'),{setHeaders:perf.staticHeaders}));
app.use('/api',perf.jsonGzip);
app.use('/api',perf.versionHeader(path.join(__dirname,'public')));
app.use(session({
  secret: security.sessionSecret(DATA_DIR),
  // 登入狀態存在資料庫：系統更新或主機重開時不會把大家登出；rolling：有在使用就自動延長
  store: require('./session-store')(session, db) || undefined, rolling: true,
  resave: false, saveUninitialized: false, proxy: true,
  // secure:'auto'：HTTPS 連線時 Cookie 只走加密連線；httpOnly：網頁程式讀不到登入憑證
  cookie: { maxAge: 1000 * 60 * 60 * 12, sameSite: 'lax', httpOnly: true, secure: 'auto' }
}));
// 方案與計費：唯讀（到期）、加值模組、方案上限（模組在後面註冊，這裡延後取用）
app.use((req,res,next)=>plansApi?plansApi.guard(req,res,next):next());
// 敏感資料查看紀錄（住戶名冊、薪資、人事、面試者）
app.use((req,res,next)=>securityApi?securityApi.accessLog(req,res,next):next());

function requireSuperAdmin(req,res,next){ if(req.session?.isAdmin) return next(); res.set('X-Relogin','1'); return res.status(401).json({error:'尚未登入總後臺或登入已過期'}); }
// 第一次登入（或管理員重設密碼後）必須先修改密碼，其他功能暫停使用
const PASSWORD_FREE_PATH=/\/(session|password|password-rule|logout|login|branding|ui-text|menu-config)$/;
function mustChangePassword(req,res,u){ if(u && u.must_change_password && !PASSWORD_FREE_PATH.test(String(req.path||''))){ res.status(403).json({error:'請先修改密碼後再使用系統',must_change_password:true}); return true; } return false; }
function requireStaff(req,res,next){ const u=getUser(req); if(mustChangePassword(req,res,u)) return; const t=u?.tenant_id?db.prepare('SELECT status FROM tenants WHERE id=?').get(u.tenant_id):null; if(u && u.is_active && u.tenant_id && t?.status==='active') return next(); if(!u)res.set('X-Relogin','1'); return res.status(401).json({error:u?'帳號已停用、公司已停用或尚未登入':'登入已逾時，請重新登入',relogin:!u}); }
function requireStaffFiller(req,res,next){ const u=getUser(req); const t=u?.tenant_id?db.prepare('SELECT status FROM tenants WHERE id=?').get(u.tenant_id):null; if(u && u.is_active && u.tenant_id && t?.status==='active' && u.role!=='company_admin' && hasSiteAccess(u)) return next(); return res.status(403).json({error:'此帳號沒有啟用中的駐點案場，請使用公司內部後台或先設定駐點案場'}); }
function requireStaffSopUser(req,res,next){ const u=getUser(req); const t=u?.tenant_id?db.prepare('SELECT status FROM tenants WHERE id=?').get(u.tenant_id):null; if(u && u.is_active && u.tenant_id && t?.status==='active' && u.role!=='company_admin' && (hasSiteAccess(u)||isSiteManager(u))) return next(); return res.status(403).json({error:'只有有效的公司人員或駐點人員可以使用案場 SOP'}); }
function hasSiteAccess(u){ if(!u||!u.tenant_id||u.role==='company_admin') return false; return db.prepare("SELECT 1 FROM staff_communities sc JOIN communities c ON c.id=sc.community_id WHERE sc.staff_id=? AND c.tenant_id=? AND c.status='active' LIMIT 1").get(u.id,u.tenant_id) || db.prepare("SELECT 1 FROM staff_work_assignments a JOIN communities c ON c.id=a.community_id WHERE a.staff_id=? AND a.tenant_id=? AND a.scope_type='site' AND c.status='active' LIMIT 1").get(u.id,u.tenant_id); }
function hasCompanyAccess(u){ return !!u && (u.role==='company_admin' || ['internal','hybrid'].includes(u.work_type||'')); }
function requireCompanyAdmin(req,res,next){ const u=getUser(req); if(mustChangePassword(req,res,u)) return; const t=u?.tenant_id?db.prepare('SELECT status FROM tenants WHERE id=?').get(u.tenant_id):null; if(u && u.is_active && u.tenant_id && t?.status==='active' && hasCompanyAccess(u)) return next(); if(!u){res.set('X-Relogin','1');return res.status(401).json({error:'登入已逾時，請重新登入',relogin:true});} return res.status(403).json({error:'這個帳號沒有公司內部後台權限'}); }
function requireCompanyPermission(key){ return (req,res,next)=>{ const u=getUser(req); if(u?.role==='company_admin') return next(); const a=getCompanyAssignment(u); if(effectivePermissions(u).includes(key)) return next(); return res.status(403).json({error:'您目前沒有這項公司內部功能的權限'}); }; }
function isCompanyRequest(req){ return String(req.path||'').startsWith('/api/company/'); }
function isStaffRequest(req){ return String(req.path||'').startsWith('/api/staff/'); }
function getScopedSessionUserId(req){
  if(isCompanyRequest(req)) return req.session?.companyUserId || (req.session?.entry==='company'?req.session?.userId:null);
  if(isStaffRequest(req)) return req.session?.staffUserId || (req.session?.entry==='staff'?req.session?.userId:null);
  return req.session?.userId || req.session?.companyUserId || req.session?.staffUserId || null;
}
function tenantId(req){
  if(isCompanyRequest(req)) return Number(req.session?.companyTenantId || (req.session?.entry==='company'?req.session?.tenantId:0));
  if(isStaffRequest(req)) return Number(req.session?.staffTenantId || (req.session?.entry==='staff'?req.session?.tenantId:0));
  return Number(req.session?.tenantId || req.session?.companyTenantId || req.session?.staffTenantId || 0);
}
function requireMessageUser(req,res,next){
  const u=getUser(req);
  const t=u?.tenant_id?db.prepare('SELECT status FROM tenants WHERE id=?').get(u.tenant_id):null;
  if(u && u.is_active && u.tenant_id && t?.status==='active' && u.role!=='super_admin') return next();
  return res.status(403).json({error:'目前帳號沒有內部訊息功能權限'});
}
function getMessageAuditSettings(tenantIdValue){
  const row=db.prepare('SELECT * FROM message_audit_settings WHERE tenant_id=?').get(tenantIdValue);
  if(!row) return {enabled:false,auditor_ids:[]};
  let ids=[]; try{const x=JSON.parse(row.auditor_ids_json||'[]'); ids=Array.isArray(x)?x.map(Number).filter(Boolean):[]}catch{}
  return {enabled:!!row.enabled,auditor_ids:ids,updated_at:row.updated_at||''};
}
function canAuditMessages(req){
  const u=getUser(req); if(!u||!u.tenant_id||u.role==='super_admin') return false;
  const cfg=getMessageAuditSettings(u.tenant_id);
  return cfg.enabled && (u.role==='company_admin' || cfg.auditor_ids.includes(Number(u.id)));
}
function requireMessageAuditor(req,res,next){
  if(canAuditMessages(req)) return next();
  return res.status(403).json({error:'目前帳號沒有訊息稽核權限，或公司尚未啟用此功能'});
}

function sanitizeBranding(row){return {tenant_id:row.id,title:row.brand_title||row.name||'物業管理公司',subtitle:row.brand_subtitle||'物業管理公司',loginTitle:row.brand_login_title||'公司管理員登入',loginHint:row.brand_login_hint||'這裡是公司專屬管理後台。登入後可管理人員、社區與公司資料。',intro:row.brand_intro||'這裡只管理您所屬公司的資料。',logoText:row.brand_logo_text||'',accent:row.brand_accent||'#2F6F5E',accentDark:row.brand_accent_dark||'#204F42',bg:row.brand_bg||'#F7F7F4',panel:row.brand_panel||'#FFFFFF'};}
function validHex(v,fallback){const s=String(v||'').trim();return /^#[0-9a-fA-F]{6}$/.test(s)?s:fallback;}
function readJsonObject(filePath){
  try{if(fs.existsSync(filePath))return JSON.parse(fs.readFileSync(filePath,'utf-8'))||{};}catch(e){console.error('ui copy read error:',e);}
  return {};
}
function readPlatformUiCopy(){
  const saved=readJsonObject(PLATFORM_UI_COPY_PATH);
  return {...DEFAULT_STAFF_UI_COPY,...saved,moduleDescriptions:{...DEFAULT_STAFF_UI_COPY.moduleDescriptions,...(saved.moduleDescriptions||{})}};
}
function writePlatformUiCopy(copy){
  const current=readPlatformUiCopy();
  const merged={...current,...copy,moduleDescriptions:{...current.moduleDescriptions,...(copy.moduleDescriptions||{})}};
  fs.writeFileSync(PLATFORM_UI_COPY_PATH,JSON.stringify(merged,null,2),'utf-8');
  return merged;
}
function readStaffUiCopy(tenantIdValue){
  // 現階段所有公司共用「平台預設前台自述」。保留舊的公司版資料檔，供未來真正啟用客製覆寫時使用。
  return readPlatformUiCopy();
}
function writeStaffUiCopy(tenantIdValue,copy){
  let all=readJsonObject(STAFF_UI_COPY_PATH);
  const current=readStaffUiCopy(tenantIdValue);
  all[String(tenantIdValue)]={...current,...copy,moduleDescriptions:{...current.moduleDescriptions,...(copy.moduleDescriptions||{})}};
  fs.writeFileSync(STAFF_UI_COPY_PATH,JSON.stringify(all,null,2),'utf-8');
  return all[String(tenantIdValue)];
}
function sanitizeStaffUiCopy(body,tenantIdValue){
  const current=readStaffUiCopy(tenantIdValue), out={};
  for(const key of Object.keys(DEFAULT_STAFF_UI_COPY)){
    if(key==='moduleDescriptions')continue;
    const v=String(body?.[key]??current[key]??'').trim();
    out[key]=v.slice(0,1000);
  }
  out.moduleDescriptions={};
  const incoming=body?.moduleDescriptions&&typeof body.moduleDescriptions==='object'?body.moduleDescriptions:{};
  for(const key of Object.keys(DEFAULT_STAFF_UI_COPY.moduleDescriptions)){
    const v=String(incoming[key]??current.moduleDescriptions?.[key]??DEFAULT_STAFF_UI_COPY.moduleDescriptions[key]??'').trim();
    out.moduleDescriptions[key]=v.slice(0,1000);
  }
  return out;
}
function sanitizePlatformUiCopy(body){
  const current=readPlatformUiCopy(), out={};
  for(const key of Object.keys(DEFAULT_STAFF_UI_COPY)){
    if(key==='moduleDescriptions')continue;
    const v=String(body?.[key]??current[key]??'').trim();
    out[key]=v.slice(0,1000);
  }
  out.moduleDescriptions={};
  const incoming=body?.moduleDescriptions&&typeof body.moduleDescriptions==='object'?body.moduleDescriptions:{};
  for(const key of Object.keys(DEFAULT_STAFF_UI_COPY.moduleDescriptions)){
    const v=String(incoming[key]??current.moduleDescriptions?.[key]??DEFAULT_STAFF_UI_COPY.moduleDescriptions[key]??'').trim();
    out.moduleDescriptions[key]=v.slice(0,1000);
  }
  return out;
}
function legacyToConfig(){
  const questions = JSON.parse(fs.readFileSync(QUESTIONS_PATH,'utf-8'));
  const sectionNames=[...new Set(questions.map(q=>q.section||'其他'))];
  const pages=sectionNames.map((name,i)=>({id:`page_${i+1}`,title:name,description:''}));
  const pageMap=Object.fromEntries(sectionNames.map((name,i)=>[name,pages[i].id]));
  return {title:'社區交接清冊',subtitle:'物業管理部門',pages,questions:questions.map(q=>({...q,pageId:pageMap[q.section||'其他'],group:'填寫資料'}))};
}
function readFormConfig(){
  if(!fs.existsSync(FORM_CONFIG_PATH)){
    const seedPath=path.join(__dirname,'config','form-config.json');
    const initial=fs.existsSync(seedPath)?JSON.parse(fs.readFileSync(seedPath,'utf-8')):legacyToConfig();
    fs.writeFileSync(FORM_CONFIG_PATH,JSON.stringify(initial,null,2),'utf-8');
  }
  const config=JSON.parse(fs.readFileSync(FORM_CONFIG_PATH,'utf-8'));
  config.pages=Array.isArray(config.pages)?config.pages:[];
  config.questions=Array.isArray(config.questions)?config.questions:[];
  const defaults={companyTitle:'公司管理後台',companySubtitle:'物業管理公司',companyIntro:'這裡只管理您所屬公司的資料。您可以自行開通一般人員、設定社區權限，以及查看本公司的正式交接紀錄。',companyLoginTitle:'公司管理員登入',companyLoginHint:'這裡是公司專屬管理後台。登入後可開通人員、管理社區與查看本公司交接紀錄。',staffLoginTitle:'物業人員登入',staffLoginHint:'請使用您的「員編＋密碼」登入。填寫到一半可以離開，系統會自動保存，下次登入可繼續。'};
  config.uiTexts={...defaults,...(config.uiTexts||{})};
  return config;
}
function writeFormConfig(config){fs.writeFileSync(FORM_CONFIG_PATH,JSON.stringify(config,null,2),'utf-8');}
// 交接清冊：經理版／秘書版分開（handover-forms.js）
const MENU_SPEC=require('./menu-spec');
const handover=require('./handover-forms')({fs,path,DATA_DIR,readFormConfig,writeFormConfig});
const PLATFORM_STAFF_SCHEDULE_MENU = [
  {id:'staff-schedule',parentId:null,icon:'📅',label:'班表',action:'staff-schedule',enabled:true},
  {id:'staff-schedule-community',parentId:'staff-schedule',icon:'↳',label:'案場全班班表',action:'staff-schedule-community',enabled:true},
  {id:'staff-schedule-self-select',parentId:'staff-schedule',icon:'↳',label:'自選休假',action:'staff-schedule-self-select',enabled:true},
  {id:'staff-schedule-rules',parentId:'staff-schedule',icon:'↳',label:'我的休假制度',action:'staff-schedule-rules',enabled:true},
  {id:'staff-schedule-leave',parentId:'staff-schedule',icon:'↳',label:'請假／代班',action:'staff-schedule-leave',enabled:true},
  {id:'staff-schedule-overtime',parentId:'staff-schedule',icon:'↳',label:'加班',action:'staff-schedule-overtime',enabled:true}
];
const PLATFORM_COMPANY_SCHEDULE_MENU = [
  {id:'company-schedule',parentId:null,icon:'📅',label:'班表',action:'schedule',enabled:true},
  {id:'company-schedule-month',parentId:'company-schedule',icon:'↳',label:'月班表',action:'schedule-month',enabled:true},
  {id:'company-schedule-staff',parentId:'company-schedule',icon:'↳',label:'人員班表',action:'schedule-staff',enabled:true},
  {id:'company-schedule-swap',parentId:'company-schedule',icon:'↳',label:'換班紀錄',action:'schedule-swap',enabled:true},
  {id:'company-schedule-leave',parentId:'company-schedule',icon:'↳',label:'請假／代班',action:'schedule-leave',enabled:true},
  {id:'company-schedule-overtime',parentId:'company-schedule',icon:'↳',label:'加班',action:'schedule-overtime',enabled:true},
  {id:'company-schedule-community',parentId:'company-schedule',icon:'↳',label:'班表規則',action:'schedule-community',enabled:true}
];
const PLATFORM_STAFF_ATTENDANCE_MENU = [
  {id:'staff-attendance',parentId:null,icon:'📍',label:'出勤與巡邏',action:'staff-attendance',enabled:true},
  {id:'staff-attendance-checkin',parentId:'staff-attendance',icon:'↳',label:'出勤打卡',action:'staff-attendance-checkin',enabled:true},
  {id:'staff-patrol',parentId:'staff-attendance',icon:'↳',label:'巡邏巡檢',action:'staff-patrol',enabled:true},
  {id:'staff-patrol-records',parentId:'staff-attendance',icon:'↳',label:'巡邏紀錄',action:'staff-patrol-records',enabled:true},
  {id:'staff-punch-fix',parentId:'staff-attendance',icon:'↳',label:'補打卡',action:'staff-punch-fix',enabled:true}
];
const PLATFORM_COMPANY_ATTENDANCE_MENU = [
  {id:'company-attendance',parentId:null,icon:'📍',label:'出勤與巡邏',action:'attendance',enabled:true},
  {id:'company-attendance-locations',parentId:'company-attendance',icon:'↳',label:'出勤打卡點設定',action:'attendance-locations',enabled:true},
  {id:'company-attendance-records',parentId:'company-attendance',icon:'↳',label:'出勤紀錄',action:'attendance-records',enabled:true},
  {id:'company-punch-fix',parentId:'company-attendance',icon:'↳',label:'補打卡審核',action:'punch-fix',enabled:true},
  {id:'company-patrol-management',parentId:'company-attendance',icon:'↳',label:'巡邏點設定',action:'patrol-management',enabled:true},
  {id:'company-patrol-records',parentId:'company-attendance',icon:'↳',label:'巡邏紀錄',action:'patrol-records',enabled:true}
];
function isAttendanceMenuItem(item, scope){
  const id=String(item?.id||'').trim(), action=String(item?.action||'').trim(), label=String(item?.label||'').trim();
  if(scope==='company') return id==='company-attendance'||/^company-attendance(?:-|$)/.test(id)||action==='attendance'||action==='punch-fix'||['出勤與巡邏','出勤打卡','出勤打卡點設定','出勤紀錄','巡邏管理','巡邏點設定','巡邏紀錄','補打卡審核'].includes(label);
  return id==='staff-attendance'||/^staff-(?:attendance|patrol)(?:-|$)/.test(id)||['staff-attendance','staff-attendance-checkin','staff-patrol','staff-patrol-records','staff-punch-fix'].includes(action)||id==='staff-punch-fix'||['出勤與巡邏','出勤打卡','巡邏巡檢','巡邏紀錄','補打卡'].includes(label);
}
function normalizeAttendanceMenu(items, scope){
  const source=Array.isArray(items)?items:[];
  const first=source.findIndex(x=>isAttendanceMenuItem(x,scope));
  const filtered=source.filter(x=>!isAttendanceMenuItem(x,scope));
  const standard=scope==='company'?PLATFORM_COMPANY_ATTENDANCE_MENU:PLATFORM_STAFF_ATTENDANCE_MENU;
  filtered.splice(first<0?filtered.length:first,0,...standard.map(x=>({...x})));
  return filtered;
}
function isScheduleMenuItem(item, scope){
  const id=String(item?.id||'').trim();
  const action=String(item?.action||'').trim();
  const label=String(item?.label||'').trim();
  if(scope==='company') return id==='shift'||action==='shift'||action==='schedule'||/^company-schedule(?:-|$)/.test(id)||['班表','月班表','人員班表','社區班表','班表規則','換班紀錄','請假／代班','加班'].includes(label);
  return id==='shift'||action==='shift'||action==='staff-schedule'||/^staff-schedule(?:-|$)/.test(id)||['班表','排班表','請假／代班','加班'].includes(label);
}
function normalizeScheduleMenu(items, scope){
  const source=Array.isArray(items)?items:[];
  const first=source.findIndex(x=>isScheduleMenuItem(x,scope));
  const filtered=source.filter(x=>!isScheduleMenuItem(x,scope));
  const standard=scope==='company'?PLATFORM_COMPANY_SCHEDULE_MENU:PLATFORM_STAFF_SCHEDULE_MENU;
  filtered.splice(first<0?filtered.length:first,0,...standard.map(x=>({...x})));
  return filtered;
}
function defaultMenuConfig(){
  const seed=path.join(__dirname,'config','menu-config.json');
  if(fs.existsSync(seed)) return JSON.parse(fs.readFileSync(seed,'utf-8'));
  return {staff:[],company:[]};
}
const MENU_STRUCTURE_VERSION=2;
function readMenuConfig(){
  if(!fs.existsSync(MENU_CONFIG_PATH)) fs.writeFileSync(MENU_CONFIG_PATH,JSON.stringify(defaultMenuConfig(),null,2),'utf-8');
  const c=JSON.parse(fs.readFileSync(MENU_CONFIG_PATH,'utf-8'));
  c.staff=Array.isArray(c.staff)?c.staff:[]; c.company=Array.isArray(c.company)?c.company:[];
  const seedConfig=defaultMenuConfig();
  if(!Array.isArray(c.admin)) c.admin=Array.isArray(seedConfig.admin)?seedConfig.admin.map(x=>({...x})):DEFAULT_ADMIN_MENU.map(x=>({...x}));
  // 平台規則中心標準化：保留既有目錄，只在缺少時補上出勤與巡邏規則。
  if(!c.admin.some(x=>String(x.id)==='platform-rules')) c.admin.push({...DEFAULT_ADMIN_MENU[0]});
  if(!c.admin.some(x=>String(x.id)==='platform-rules-schedule')) c.admin.push({...DEFAULT_ADMIN_MENU[1]});
  if(!c.admin.some(x=>String(x.id)==='platform-rules-attendance')) c.admin.push({id:'platform-rules-attendance',parentId:'platform-rules',icon:'↳',label:'出勤與巡邏規則',action:'platform-rules-attendance',enabled:true});
  c.tenants=(c.tenants&&typeof c.tenants==='object')?c.tenants:{};
  // 一次性升級：平台預設目錄補上「禮品推放」（企業覆寫會依 _base 規則自動取得新項目）。
  if(!c._giftsMenuAdded){
    const addAfter=(list,item,afterId)=>{if(list.some(x=>String(x.id)===item.id||String(x.action)==='gifts'&&!x.parentId))return;let i=list.findIndex(x=>String(x.id)===afterId);if(i<0){list.push(item);return;}i++;while(i<list.length&&String(list[i].parentId||'')===afterId)i++;list.splice(i,0,item);};
    addAfter(c.staff,{id:'gifts',parentId:null,icon:'🎁',label:'禮品推放',action:'gifts',enabled:true},'company-resources');
    addAfter(c.company,{id:'company-gifts',parentId:null,icon:'🎁',label:'禮品推放',action:'gifts',enabled:true},'company-general-affairs');
    c._giftsMenuAdded=1;
    try{writeMenuConfig(c);}catch(e){console.error('gifts menu migration error',e);}
  }
  // 一次性升級：會計底下加入薪資三項、人事管理改為人事資料（企業覆寫依 _base 規則自動取得新項目）。
  if(!c._payrollMenuAdded){
    try{
      const acc=c.company.find(x=>String(x.id)==='company-accounting');
      if(acc&&!c.company.some(x=>String(x.action||'').startsWith('payroll-'))){
        let i=c.company.indexOf(acc)+1;while(i<c.company.length&&String(c.company[i].parentId||'')==='company-accounting')i++;
        c.company.splice(i,0,{id:'company-payroll-stats',parentId:'company-accounting',icon:'↳',label:'人員薪資統計表',action:'payroll-stats',enabled:true},{id:'company-payroll-slips',parentId:'company-accounting',icon:'↳',label:'人員薪資單',action:'payroll-slips',enabled:true},{id:'company-payroll-advances',parentId:'company-accounting',icon:'↳',label:'借資',action:'payroll-advances',enabled:true});
      }
      const hr=c.company.find(x=>String(x.id)==='company-hr');if(hr&&hr.action==='manage-staff')hr.action='hr-records';
      c._payrollMenuAdded=1;writeMenuConfig(c);
    }catch(e){console.error('payroll menu migration error',e);}
  }
  // 一次性升級：現場工作台加入「請假」、公司內勤加入「請假管理」（申請、審核、人事管理）。
  if(!c._leaveMenuAdded){
    try{
      const after=(list,item,pred)=>{if(list.some(x=>String(x.id)===item.id))return;let i=list.findIndex(pred);if(i<0){list.push(item);return;}const pid=String(list[i].id);i++;while(i<list.length&&String(list[i].parentId||'')===pid)i++;list.splice(i,0,item);};
      after(c.staff,{id:'staff-leave',parentId:null,icon:'📝',label:'請假',action:'staff-leave',enabled:true},x=>String(x.id)==='staff-schedule');
      after(c.company,{id:'company-leave',parentId:null,icon:'📝',label:'請假管理',action:'leave',enabled:true},x=>String(x.id)==='company-hr');
      c._leaveMenuAdded=1;writeMenuConfig(c);
    }catch(e){console.error('leave menu migration error',e);}
  }
  // 一次性升級：現場「請假」併入班表 → 請假／代班；「排班規則」改為「我的休假制度」（所有排班人員可看）。
  if(!c._coverMenuV1){
    try{
      const fix=list=>{if(!Array.isArray(list))return list;const out=list.filter(x=>String(x.id)!=='staff-leave');for(const x of out){if(String(x.id)==='staff-schedule-rules'&&['排班規則','排班表'].includes(String(x.label||'').trim()))x.label='我的休假制度';if(String(x.id)==='staff-schedule-leave'&&String(x.label||'').trim()==='請假／代班')x.label='請假／代班';}return out;};
      c.staff=fix(c.staff);
      for(const k of Object.keys(c.tenants||{})){const t=c.tenants[k];if(!t||typeof t!=='object')continue;if(Array.isArray(t.staff))t.staff=fix(t.staff);if(t._base&&Array.isArray(t._base.staff))t._base.staff=fix(t._base.staff);}
      c._coverMenuV1=1;writeMenuConfig(c);
    }catch(e){console.error('cover menu migration error',e);}
  }
  // 一次性升級：總務管理底下加入設備清冊／設備申請紀錄／社區進駐設備；現場加入「設備申請」。
  if(!c._equipMenuV1){
    try{
      const after=(list,item,pred)=>{if(list.some(x=>String(x.id)===item.id))return;let i=list.findIndex(pred);if(i<0){list.push(item);return;}const pid=String(list[i].id);i++;while(i<list.length&&String(list[i].parentId||'')===pid)i++;list.splice(i,0,item);};
      after(c.staff,{id:'staff-equipment',parentId:null,icon:'🧰',label:'設備申請',action:'staff-equipment',enabled:true},x=>String(x.id)==='company-resources');
      const ga=c.company.find(x=>String(x.id)==='company-general-affairs');
      if(ga){let i=c.company.indexOf(ga)+1;while(i<c.company.length&&String(c.company[i].parentId||'')==='company-general-affairs')i++;
        const add=[{id:'company-equip-inventory',parentId:'company-general-affairs',icon:'↳',label:'設備清冊',action:'equip-inventory',enabled:true},{id:'company-equip-requests',parentId:'company-general-affairs',icon:'↳',label:'設備申請紀錄',action:'equip-requests',enabled:true},{id:'company-equip-sites',parentId:'company-general-affairs',icon:'↳',label:'社區進駐設備',action:'equip-sites',enabled:true}].filter(x=>!c.company.some(y=>String(y.id)===x.id));
        c.company.splice(i,0,...add);}
      c._equipMenuV1=1;writeMenuConfig(c);
    }catch(e){console.error('equipment menu migration error',e);}
  }
  // 一次性升級：總務管理加入「社區合約」；會計加入「傳票與帳冊」。
  if(!c._acctMenuV1){
    try{
      const addChild=(list,parentId,item)=>{if(!Array.isArray(list)||list.some(x=>String(x.id)===item.id))return;const p=list.find(x=>String(x.id)===parentId);if(!p)return;let i=list.indexOf(p)+1;while(i<list.length&&String(list[i].parentId||'')===parentId)i++;list.splice(i,0,item);};
      addChild(c.company,'company-general-affairs',{id:'company-contracts',parentId:'company-general-affairs',icon:'↳',label:'社區合約',action:'contracts',enabled:true});
      addChild(c.company,'company-accounting',{id:'company-ledger',parentId:'company-accounting',icon:'↳',label:'傳票與帳冊',action:'acct-ledger',enabled:true});
      c._acctMenuV1=1;writeMenuConfig(c);
    }catch(e){console.error('accounting menu migration error',e);}
  }
  // 平台預設目錄規格（menu-spec.js）：新功能的目錄依版本號套用到平台預設與各公司覆寫，已有同名項目只補功能代碼
  if((c._menuSpecVersion||0)<MENU_SPEC.VERSION){
    try{MENU_SPEC.sync(c);c._menuSpecVersion=MENU_SPEC.VERSION;writeMenuConfig(c);}catch(e){console.error('menu spec sync error',e);}
  }
  // Menu inheritance fix: tenant menus are optional overrides. If a tenant has no
  // explicit array for a scope, resolveMenu() inherits the current platform default.
  // Do not silently create snapshots here: doing so freezes old menus for existing tenants.
  // 班表／出勤目錄標準化只在升級時執行一次。舊版每次讀取都重新套用，
  // 會把總後台對這兩組目錄的改名、停用、刪除、排序全部蓋回內建版本，造成現場目錄與總後台設定不符。
  if(c._menuStructureVersion!==MENU_STRUCTURE_VERSION){
    try{
      for(const key of Object.keys(c.tenants)){
        const tenant=c.tenants[key];
        if(!tenant || typeof tenant!=='object') continue;
        for(const scope of ['staff','company']){
          if(Array.isArray(tenant[scope])) tenant[scope]=normalizeAttendanceMenu(normalizeScheduleMenu(tenant[scope],scope),scope);
        }
      }
      c.staff=normalizeAttendanceMenu(normalizeScheduleMenu(c.staff,'staff'),'staff');
      c.company=normalizeAttendanceMenu(normalizeScheduleMenu(c.company,'company'),'company');
      c._menuStructureVersion=MENU_STRUCTURE_VERSION;
      writeMenuConfig(c);
    }catch(e){ console.error('menu structure migration error',e); }
  }
  return c;
}
function writeMenuConfig(c){fs.writeFileSync(MENU_CONFIG_PATH,JSON.stringify(c,null,2),'utf-8');}
function cleanMenuItems(items){
  if(!Array.isArray(items)) return null;
  const ids=new Set();
  const clean=items.map((x,i)=>({
    id:String(x?.id||`menu_${Date.now()}_${i}`).trim(), parentId:x?.parentId?String(x.parentId):null,
    icon:String(x?.icon||'•').trim().slice(0,8), label:String(x?.label||'未命名功能').trim().slice(0,80),
    action:String(x?.action||'placeholder').trim().slice(0,80), enabled:x?.enabled!==false
  })).filter(x=>x.label);
  for(const x of clean){if(ids.has(x.id)) throw new Error('目錄代碼不能重複');ids.add(x.id);}
  const idSet=new Set(clean.map(x=>x.id));
  for(const x of clean){if(x.parentId===x.id || (x.parentId && !idSet.has(x.parentId))) x.parentId=null;}
  return clean;
}
const STAFF_PERMISSION_DEFAULTS=['todo','work-journal','finance','committee','residents','vendors','handover','company-resources','schedule','attendance'];
const STAFF_PERMISSION_LABELS={
  'todo':'代辦事項','work-journal':'工作日誌','finance':'財務／會計','committee':'管理委員會','residents':'住戶名冊','vendors':'廠商聯繫','handover':'交接清冊','company-resources':'公司資源',
  'manage-staff':'公司人員管理','manage-communities':'社區管理','view-submissions':'交接紀錄','manage-templates':'公司文件／範本','manage-sop':'案場 SOP 管理','sop':'案場 SOP','schedule':'班表','attendance':'出勤與巡邏',
  'company-work-journal':'工作日誌管理','company-accounting':'會計','company-general-affairs':'總務管理','company-personnel':'人員','company-finance':'公司財務','company-hr':'人事管理','hr-records':'人事資料設定','payroll':'薪資設定','company-new-record':'新日錄'
};
const COMPANY_PERMISSION_KEYS=new Set(['hr-records','payroll','finance','company-resources','manage-staff','manage-communities','view-submissions','manage-templates','manage-sop','work-journal','company-work-journal','company-accounting','company-general-affairs','company-personnel','company-finance','company-hr','company-new-record','schedule','attendance']);
const SITE_PERMISSION_KEYS=new Set(['todo','work-journal','finance','committee','residents','vendors','handover','company-resources','sop','schedule','attendance']);
// 人事資料、薪資屬於敏感權限：只有公司管理員可以授予或取消，其他人（即使有人員管理權限）送出的變更一律忽略
const SENSITIVE_PERMISSIONS=['hr-records','payroll'];
function guardSensitivePermissions(actor,next,prev){
  if(actor?.role==='company_admin') return [...new Set(next)];
  return [...new Set([...next.filter(k=>!SENSITIVE_PERMISSIONS.includes(k)),...(prev||[]).filter(k=>SENSITIVE_PERMISSIONS.includes(k))])];
}
function parsePermissions(u){
  try{const p=JSON.parse(u?.permission_json||'[]');return Array.isArray(p)?p.map(String):[];}catch{return []}
}
function suggestedPermissionsForUser(u){
  const jobs=getJobCategories(u); const out=new Set();
  const has=x=>jobs.includes(x);
  if(has('會計')||has('財務')) out.add('finance');
  if(has('總務')) {out.add('company-resources');out.add('manage-templates');}
  if(has('人事')) out.add('manage-staff');
  if(has('勤務')) out.add('manage-staff');
  if(has('社區管理')) {out.add('manage-communities');out.add('view-submissions');}
  if(['internal','hybrid'].includes(u?.work_type||'')) out.add('schedule');
  if((u?.work_type||'site')!=='internal' && (has('社區管理')||has('秘書')||has('保全')||has('機動'))) {['todo','work-journal','committee','residents','vendors','handover'].forEach(x=>out.add(x));out.add('schedule');out.add('attendance');}
  if(!out.size) out.add((u?.work_type||'site')==='internal'?'company-resources':'todo');
  return [...out];
}
function effectivePermissions(u){
  const raw=parsePermissions(u);
  if(!u || u.role==='company_admin') return raw;
  const legacyAll=raw.length>=STAFF_PERMISSION_DEFAULTS.length && STAFF_PERMISSION_DEFAULTS.every(x=>raw.includes(x));
  return (raw.length===0||legacyAll)?suggestedPermissionsForUser(u):raw;
}
function parseJsonArray(v){try{const x=JSON.parse(v||'[]');return Array.isArray(x)?x.map(String):[];}catch{return []}}
function getJobCategories(u){const a=parseJsonArray(u?.job_categories_json); return a.length?a:(u?.job_category?[String(u.job_category)]:[])}
function getSiteAssignments(u){
  if(!u) return [];
  const rows=db.prepare(`SELECT a.*,c.name community_name FROM staff_work_assignments a LEFT JOIN communities c ON c.id=a.community_id WHERE a.staff_id=? AND a.tenant_id=? AND a.scope_type='site' AND c.status='active' ORDER BY c.name`).all(u.id,u.tenant_id);
  if(rows.length) return rows.map(r=>({...r,job_categories:getJobCategories({job_categories_json:r.job_categories_json,job_category:''}),permissions:parseJsonArray(r.permissions_json)}));
  const legacy=db.prepare(`SELECT c.id,c.name FROM communities c JOIN staff_communities sc ON sc.community_id=c.id WHERE sc.staff_id=? AND c.tenant_id=? AND c.status='active' ORDER BY c.name`).all(u.id,u.tenant_id);
  return legacy.map(c=>({community_id:c.id,community_name:c.name,job_categories:getJobCategories(u),job_level:u.job_level||'',permissions:effectivePermissions(u)}));
}
// 人員可以進入的社區：新版駐點設定（staff_work_assignments）＋舊版 staff_communities，兩邊合併
function staffCommunityRows(u){
  if(!u) return [];
  if(u.role==='company_admin') return db.prepare("SELECT * FROM communities WHERE tenant_id=? AND status='active' ORDER BY name").all(u.tenant_id);
  const ids=new Set();try{for(const a of getSiteAssignments(u))if(a.community_id)ids.add(Number(a.community_id));}catch{}
  for(const r of db.prepare("SELECT community_id FROM staff_communities WHERE staff_id=?").all(u.id))ids.add(Number(r.community_id));
  if(!ids.size) return [];
  return db.prepare(`SELECT * FROM communities WHERE tenant_id=? AND status='active' AND id IN (${[...ids].map(()=>'?').join(',')}) ORDER BY name`).all(u.tenant_id,...ids);
}
function getCompanyAssignment(u){
  if(!u) return null;
  const r=db.prepare(`SELECT * FROM staff_work_assignments WHERE staff_id=? AND tenant_id=? AND scope_type='company' ORDER BY id LIMIT 1`).get(u.id,u.tenant_id);
  if(r) return {...r,job_categories:parseJsonArray(r.job_categories_json),permissions:parseJsonArray(r.permissions_json)};
  if(['internal','hybrid'].includes(u.work_type||'')) return {scope_type:'company',job_categories:getJobCategories(u),job_level:u.job_level||'',permissions:effectivePermissions(u)};
  return null;
}
function syncWorkAssignments(staffId, tenantIdValue, workType, communityIds, jobCategories, jobLevel, permissions){
  const ids=[...new Set((communityIds||[]).map(Number).filter(Boolean))];
  const cats=[...new Set((jobCategories||[]).map(String).filter(Boolean))];
  const perms=[...new Set((permissions||[]).map(String).filter(Boolean))];
  const tx=db.transaction(()=>{
    db.prepare('DELETE FROM staff_work_assignments WHERE staff_id=? AND tenant_id=?').run(staffId,tenantIdValue);
    const ins=db.prepare('INSERT INTO staff_work_assignments (staff_id,tenant_id,scope_type,community_id,job_categories_json,job_level,permissions_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)');
    const t=now();
    if(workType==='internal'||workType==='hybrid') ins.run(staffId,tenantIdValue,'company',null,JSON.stringify(cats),jobLevel||'',JSON.stringify(perms),t,t);
    if(workType==='site'||workType==='hybrid') for(const cid of ids) ins.run(staffId,tenantIdValue,'site',cid,JSON.stringify(cats),jobLevel||'',JSON.stringify(perms),t,t);
  }); tx();
  // 班表與人員管理資料同步：職務／案場異動後，班表身分與支援社區立即跟著更新。
  try{ if(typeof scheduleSyncProfileFromStaff==='function') scheduleSyncProfileFromStaff(tenantIdValue,staffId); }catch(e){ console.error('schedule profile sync error:',e); }
}
function menuPermissionKey(item,scope='staff'){
  const raw=`${item?.id||''} ${item?.action||''} ${item?.label||''}`.toLowerCase();
  // SOP 在公司後台與現場工作台是兩種不同權限；不能讓「案場 SOP」被誤判成公司 SOP 管理。
  if(scope==='staff' && (String(item?.action||'')==='sop'||String(item?.action||'')==='sop-admin'||String(item?.action||'')==='sop-duty'||String(item?.action||'')==='sop-company'||String(item?.action||'')==='sop-community')) return 'sop';
  if(scope==='company' && (String(item?.action||'')==='sop'||String(item?.id||'')==='company-sop')) return 'manage-sop';
  if(scope==='company' && String(item?.action||'')==='duty-logs') return 'work-journal';
  if(scope==='company' && (String(item?.action||'')==='contracts'||/社區合約/.test(String(item?.label||'')))) return 'company-general-affairs';
  if(scope==='company' && (/^acct-(ledger|ar|ap|feedback)$/.test(String(item?.action||''))||/傳票|帳冊|公司應收/.test(String(item?.label||'')))) return 'company-accounting';
  if(scope==='company' && String(item?.action||'')==='equip-apply') return null;
  if(scope==='company' && (/^equip-(inventory|requests|sites)$/.test(String(item?.action||''))||/設備清冊|設備申請紀錄|進駐設備/.test(String(item?.label||'')))) return 'company-general-affairs';
  const rules=[
    // 只比對公司後台的人員管理項目；不可用 'staff' 子字串，否則 staff-schedule、staff-attendance 等現場目錄
    // 都會被判成「公司人員管理」而在現場工作台被整組隱藏。
    ['hr-records',['hr-records','人事管理','人事資料']],['payroll',['payroll','薪資','借資','借支']],
    ['manage-staff',['company-staff','manage-staff','人員管理','公司人員']],['attendance',['attendance','出勤與巡邏','打卡','巡邏']],['manage-communities',['communities','社區管理']],['view-submissions',['submissions','交接紀錄']],['manage-templates',['templates','公司文件','範本']],['manage-sop',['manage-sop']],['schedule',['schedule','班表']],
    ['todo',['todo','代辦事項']],['work-journal',['work-journal','工作日誌']],['finance',['finance','財務','會計']],['committee',['committee','管理委員會']],['residents',['residents','住戶名冊']],['vendors',['vendors','廠商聯繫']],['handover',['handover','交接清冊']],['company-resources',['company-resources','公司資源']]
  ];
  for(const [key,terms] of rules) if(terms.some(t=>raw.includes(String(t).toLowerCase()))) return key;
  return null;
}
function effectiveMenuPermissions(staffUser,scope){
  // 工作項目勾選值儲存在 staff_work_assignments；舊版只讀 staff_users.permission_json，
  // 導致人員設定畫面已勾選、工作台卻仍依舊權限過濾。優先讀取該工作空間的指派權限。
  if(!staffUser) return [];
  let assigned=[];
  try{
    if(scope==='company'){
      const a=getCompanyAssignment(staffUser);
      assigned=Array.isArray(a?.permissions)?a.permissions.map(String):[];
    }else{
      assigned=getSiteAssignments(staffUser).flatMap(a=>Array.isArray(a.permissions)?a.permissions.map(String):[]);
    }
  }catch(e){ console.warn('menu assignment permission read error:',e.message); }
  assigned=[...new Set(assigned.filter(Boolean))];
  return assigned.length?assigned:effectivePermissions(staffUser);
}
function normalizeMenuForCompare(items){
  return (Array.isArray(items)?items:[]).map(x=>({
    id:String(x?.id??''),parentId:x?.parentId==null?null:String(x.parentId),
    icon:String(x?.icon??''),label:String(x?.label??''),action:String(x?.action??''),
    enabled:x?.enabled!==false,
    sortOrder:Number(x?.sortOrder??x?.sort_order??0)
  })).sort((a,b)=>a.id.localeCompare(b.id));
}
// 企業覆寫合併規則：
// - 企業覆寫的順序、名稱、停用與刪除都以企業設定為準（現場看到的＝總後台存的）。
// - 只有「企業覆寫存檔之後平台才新增」的項目會自動補上，避免舊覆寫漏掉新功能。
//   存檔時記錄當下平台項目代碼（baseIds）；不在 baseIds 裡的平台項目才算新增。
// - 沒有 baseIds 的舊覆寫沿用舊行為，總後台重新儲存一次該公司目錄即可改用新規則。
// 企業自訂目錄的修復：
// 1) 功能代碼空白或「placeholder」的項目，若名稱（或代碼）和平台目錄相同，就補上平台的功能代碼，
//    避免企業早期存檔的「工作日誌」等項目點了只看到「建置中」。
// 2) 同一層出現同名的重複項目時只保留一個（子目錄併到保留的那一個）。
function repairMenuItems(items,platformItems){
  const list=(Array.isArray(items)?items:[]).map(x=>({...x}));
  const plat=Array.isArray(platformItems)?platformItems:[];
  const platById=new Map(plat.map(x=>[String(x.id),x]));
  const labelOf=(arr,id)=>{const x=arr.find(y=>String(y.id)===String(id));return x?String(x.label||'').trim():'';};
  const platByLabel=new Map();
  for(const x of plat){if(!x.action||x.action==='placeholder')continue;const k=`${labelOf(plat,x.parentId)}::${String(x.label||'').trim()}`;if(!platByLabel.has(k))platByLabel.set(k,x);const k2=`*::${String(x.label||'').trim()}`;if(!platByLabel.has(k2))platByLabel.set(k2,x);}
  for(const x of list){
    const a=String(x.action||'').trim();
    if(a&&a!=='placeholder')continue;
    const byId=platById.get(String(x.id));
    const match=(byId&&byId.action&&byId.action!=='placeholder')?byId:(platByLabel.get(`${labelOf(list,x.parentId)}::${String(x.label||'').trim()}`)||platByLabel.get(`*::${String(x.label||'').trim()}`));
    if(match)x.action=match.action;
  }
  const keep=[];const seen=new Map();const remap=new Map();
  for(const x of list){
    const parent=remap.get(String(x.parentId))??x.parentId??null;
    if(parent!==x.parentId)x.parentId=parent;
    const k=`${String(parent??'')}::${String(x.label||'').trim()}`;
    if(String(x.label||'').trim()&&seen.has(k)){const kept=seen.get(k);const ka=String(kept.action||'');if((!ka||ka==='placeholder')&&x.action&&x.action!=='placeholder')kept.action=x.action;remap.set(String(x.id),kept.id);continue;}
    seen.set(k,x);keep.push(x);
  }
  // 子目錄可能排在母目錄之前，再跑一次父代碼對應
  for(const x of keep){const r=remap.get(String(x.parentId));if(r!==undefined)x.parentId=r;}
  return keep;
}
function mergeTenantMenuWithPlatform(platformItems,overrideItems,baseIds){
  const base=Array.isArray(platformItems)?platformItems:[];
  if(!Array.isArray(overrideItems)) return base;
  if(Array.isArray(baseIds)) return mergeTenantMenuOverride(base,overrideItems,new Set(baseIds.map(String)));
  return mergeTenantMenuLegacy(base,overrideItems);
}
function mergeTenantMenuOverride(base,overrideItems,known){
  const platformById=new Map(base.filter(x=>x&&x.id!=null).map(x=>[String(x.id),x]));
  const merged=overrideItems.filter(x=>x&&x.id!=null).map(x=>{const p=platformById.get(String(x.id));return p?{...p,...x}:x;});
  const present=new Set(merged.map(x=>String(x.id)));
  for(const item of base){
    const id=String(item?.id??'');
    if(!id||present.has(id)||known.has(id)) continue;
    // 新增的平台子項目若母目錄已被企業刪除，就不單獨補上。
    if(item.parentId && !present.has(String(item.parentId))) continue;
    merged.push({...item}); present.add(id);
  }
  return merged;
}
function mergeTenantMenuLegacy(base,overrideItems){
  const overridesById=new Map(overrideItems.filter(x=>x&&x.id!=null).map(x=>[String(x.id),x]));
  const semanticKey=x=>`${String(x?.parentId??'') }::${String(x?.action??'')}`;
  const overridesBySemantic=new Map();
  for(const x of overrideItems){
    // 'placeholder' 是未設定功能的預設值，多個項目會共用，不能拿來配對。
    if(x&&x.id!=null&&x.action&&x.action!=='placeholder') overridesBySemantic.set(semanticKey(x),x);
  }
  const usedOverrideIds=new Set();
  const baseIds=new Set(base.filter(x=>x&&x.id!=null).map(x=>String(x.id)));
  const merged=base.map(item=>{
    let custom=overridesById.get(String(item.id));
    // 舊設定偶爾用底線、平台則用連字號；以相同父目錄＋action 配對，避免重複顯示同一項。
    if(!custom&&item?.action) custom=overridesBySemantic.get(semanticKey(item));
    if(custom&&custom.id!=null) usedOverrideIds.add(String(custom.id));
    return custom?{...item,...custom,id:item.id}:item;
  });
  for(const item of overrideItems){
    if(item&&item.id!=null&&!baseIds.has(String(item.id))&&!usedOverrideIds.has(String(item.id))) merged.push(item);
  }
  return merged;
}
function resolveMenu(scope,tenantIdValue,staffUser=null){
  const c=readMenuConfig();
  const platformItems=Array.isArray(c[scope])?c[scope]:[];
  const tenantCfg=c.tenants && tenantIdValue ? c.tenants[String(tenantIdValue)] : null;
  const override=tenantCfg?.[scope];
  const baseIds=tenantCfg?._base?.[scope];
  // 以企業覆寫為準，只補上覆寫存檔後平台才新增的目錄項目。
  let items=mergeTenantMenuWithPlatform(platformItems,override,baseIds);
  items=repairMenuItems(items,platformItems);
  items=items.filter(x=>x.enabled!==false);
  // 加值功能：沒有開通的公司（公司管理員也一樣）不顯示面試管理
  if(staffUser && scope==='company') items=items.filter(x=>String(x.action||'')!=='interviews'||!!interviewApi?.isReviewer(staffUser));
  // 方案與計費：沒有開通的加值模組不顯示；「方案與費用」只給公司高層（與開通會計模組時的會計）
  if(staffUser && plansApi) items=items.filter(x=>plansApi.menuAllowed(tenantIdValue,x,staffUser,scope));
  if(staffUser && staffUser.role!=='company_admin'){
    const selected=new Set(effectiveMenuPermissions(staffUser,scope));
    const allowedKeys=scope==='company'?COMPANY_PERMISSION_KEYS:SITE_PERMISSION_KEYS;
    items=items.filter(item=>{
      const key=menuPermissionKey(item,scope);
      if(scope==='company' && String(item.action||'')==='interviews') return !!interviewApi?.isReviewer(staffUser);
      // 存證信函以管委會名義寄出，只有經理、秘書能用；其他人（保全等）不顯示，免得點進去才說不能用
      if(scope==='staff' && String(item.action||'')==='legal-letter') return residentCanEdit(staffUser);
      if(!key) return true;
      // 現場班表是案場營運的基本功能。權限必須以實際駐點關係為準，
      // 不可因員工主檔與 staff_work_assignments 的職務欄位不同步而把整個班表目錄藏起來。
      // API 仍會再次驗證公司與案場範圍，這裡只決定是否顯示目錄。
      if(scope==='staff' && key==='schedule' && hasSiteAccess(staffUser)) return true;
      if(!allowedKeys.has(key)) return false;
      // 經理不論內勤或駐點，都可以進入案場 SOP；上傳權限由 SOP API 再次驗證。
      if(scope==='staff' && key==='sop' && isSiteManager(staffUser)) return true;
      if(scope==='staff' && key==='attendance' && hasSiteAccess(staffUser)) return true;
      // 設備清冊等總務功能：只看「總務管理」權限，不沿用母目錄（公司資源）的權限
      if(scope==='company' && (String(item.action||'')==='contracts'||/社區合約/.test(String(item.label||'')))) return selected.has('company-general-affairs')||selected.has('company-accounting')||selected.has('company-finance');
      if(scope==='company' && key==='company-general-affairs') return selected.has(key);
      return selected.has(key) || (item.parentId && selected.has(menuPermissionKey(items.find(x=>String(x.id)===String(item.parentId)),scope)||''));
    });
    // 細項開關（公司內勤在人員設定裡逐項勾選）：
    // nosub:<子目錄id> 隱藏該子項；nomenu:<目錄id> 隱藏沒有對應權限代碼的目錄（例如社區資訊、禮品推放）。
    // 沒有這些設定的舊帳號維持原狀（整組顯示）。
    if(scope==='staff'){
      const hideSub=new Set(),hideMenu=new Set();
      for(const k of selected){if(k.startsWith('nosub:'))hideSub.add(k.slice(6));else if(k.startsWith('nomenu:'))hideMenu.add(k.slice(7));}
      if(hideSub.size||hideMenu.size){
        items=items.filter(x=>!(x.parentId&&hideSub.has(String(x.id)))&&!hideMenu.has(String(x.id))&&!(x.parentId&&hideMenu.has(String(x.parentId))));
      }
    }
    if(scope==='staff'){
      const role=scheduleDefaultRole(staffUser);
      // 請假／代班、加班、我的休假制度：所有排班人員都可以使用（舊版只開放給經理／秘書）
    }
  }
  return items;
}


function readQuestions(){return readFormConfig().questions;}
function cleanData(data){ return (data && typeof data === 'object' && !Array.isArray(data)) ? data : {}; }
function now(){return new Date().toISOString();}
function getUser(req){
  const scopedId=getScopedSessionUserId(req);
  if(scopedId) return db.prepare('SELECT * FROM staff_users WHERE id=?').get(Number(scopedId));
  if(req.session?.employeeId && req.session?.tenantId) return db.prepare('SELECT * FROM staff_users WHERE employee_id=? AND tenant_id=?').get(req.session.employeeId, Number(req.session.tenantId));
  return null;
}
// ---------- 帳號鎖定：密碼連續錯 5 次就上鎖，需由主管解鎖（公司負責人由總後台重發密碼） ----------
{const cols=db.prepare('PRAGMA table_info(staff_users)').all().map(c=>c.name);if(!cols.includes('failed_logins'))db.exec('ALTER TABLE staff_users ADD COLUMN failed_logins INTEGER DEFAULT 0');if(!cols.includes('locked_at'))db.exec("ALTER TABLE staff_users ADD COLUMN locked_at TEXT DEFAULT ''");}
const LOCK_LIMIT=5;
const isOwnerAccount=u=>u&&u.role==='company_admin'&&(u.admin_level||'admin')==='owner';
const lockMessage=u=>isOwnerAccount(u)?`密碼錯誤已達 ${LOCK_LIMIT} 次，帳號已上鎖。公司負責人帳號請聯絡系統服務商（總後台）重新核發密碼，登入後再自行修改。`:`密碼錯誤已達 ${LOCK_LIMIT} 次，帳號已上鎖。請聯絡公司主管解鎖。`;
function recordLoginFail(users){
  const out=[];const t=now();
  for(const u of users){const n=(Number(u.failed_logins)||0)+1;const lock=n>=LOCK_LIMIT;db.prepare('UPDATE staff_users SET failed_logins=?,locked_at=? WHERE id=?').run(n,lock?t:(u.locked_at||''),u.id);out.push({u,n,lock});
    if(lock)try{db.prepare('INSERT INTO audit_logs (tenant_id,employee_id,employee_name,action,module,record_type,record_id,detail,created_at) VALUES (?,?,?,?,?,?,?,?,?)').run(u.tenant_id,u.employee_id,u.name,'account_locked','security','staff_user',String(u.id),`密碼連續錯誤 ${n} 次，帳號已上鎖`,t);}catch(e){}}
  return out;
}
const accountDeps={get db(){return db;},getUser:(...a)=>getUser(...a),tenantId:(...a)=>tenantId(...a),now:(...a)=>now(...a),get requireStaff(){return requireStaff;},get requireCompanyAdmin(){return requireCompanyAdmin;},get requireCompanyPermission(){return requireCompanyPermission;},get requireSuperAdmin(){return requireSuperAdmin;}};
async function authenticateStaff(employeeId, password, tenantCode='', entry='staff', accountId=0) {
  const eid=String(employeeId||'').trim();
  const pass=String(password||'');
  const code=String(tenantCode||'').trim().toLowerCase();
  const loginEntry=entry==='company'?'company':'staff';
  const FAIL='帳號（手機或員編）或密碼錯誤，或帳號已停用';
  if(!eid || !pass) return {error:FAIL};
  const SEL=`SELECT u.*,t.name AS tenant_name,t.status AS tenant_status,t.code AS tenant_code,COALESCE(t.login_mode,'both') AS login_mode FROM staff_users u JOIN tenants t ON t.id=u.tenant_id`;
  // 員編登入：只限仍開放「員編或手機」的公司（新客戶預設只用手機）
  let rows=db.prepare(`${SEL} WHERE u.employee_id=?${code?' AND lower(t.code)=?':''}`).all(...(code?[eid,code]:[eid])).filter(u=>u.login_mode!=='mobile');
  // 手機登入：同一支手機可能在不同公司各有帳號（兼職），密碼各自獨立
  if(LI.isMobile(eid)){
    const ids=LI.staffIdsByMobile(eid);
    if(ids.length){const seen=new Set(rows.map(u=>u.id));for(const u of db.prepare(`${SEL} WHERE u.id IN (${ids.map(()=>'?').join(',')})${code?' AND lower(t.code)=?':''}`).all(...ids,...(code?[code]:[])))if(!seen.has(u.id))rows.push(u);}
  }
  // 密碼比對改為非同步（在背景執行緒計算），多人同時登入時不會卡住其他人的操作
  let cand=rows.filter(u=>u.is_active && u.tenant_status==='active');
  // 已選定公司時只比對那一個帳號，不必逐一計算其他公司的密碼
  if(accountId&&cand.some(u=>u.id===Number(accountId)))cand=cand.filter(u=>u.id===Number(accountId));
  // 已上鎖的帳號不再比對密碼
  const lockedCand=cand.filter(u=>u.locked_at);cand=cand.filter(u=>!u.locked_at);
  const ok=await Promise.all(cand.map(u=>db.verifyPasswordAsync(pass,u.password_salt,u.password_hash)));
  const matches=cand.filter((u,i)=>ok[i]);
  if(matches.length===0){
    if(!cand.length&&lockedCand.length)return {error:lockMessage(lockedCand[0]),locked:true};
    // 只在能確定是哪一個帳號時累計（手機登入、已指定公司、或只有一個符合的帳號），避免別人亂打同一個員編把其他公司的帳號鎖住
    if(cand.length===1||LI.isMobile(eid)||code||accountId){
      const r=recordLoginFail(cand);const lk=r.find(x=>x.lock);if(lk)return {error:lockMessage(lk.u),locked:true};
      const left=Math.min(...r.map(x=>LOCK_LIMIT-x.n));if(r.length&&left<=2)return {error:`${FAIL}。再錯 ${left} 次帳號會上鎖。`};
    }
    return {error:FAIL};
  }
  for(const u of matches)if(u.failed_logins)db.prepare('UPDATE staff_users SET failed_logins=0 WHERE id=?').run(u.id);
  let eligible=matches.filter(u=> loginEntry==='company' ? hasCompanyAccess(u) : (hasSiteAccess(u) || isSiteManager(u)));
  if(eligible.length===0){
    return {error:loginEntry==='company'?'這個帳號沒有公司內勤工作權限，請從一般人員入口登入。':'這個帳號沒有啟用中的駐點案場，請從公司內勤入口登入。'};
  }
  if(accountId){eligible=eligible.filter(u=>u.id===Number(accountId));if(!eligible.length)return {error:FAIL};}
  // 兩家公司剛好設了同一組密碼：讓本人選擇（只列出密碼相符的公司，其他公司不會出現）
  if(eligible.length>1) return {ambiguous:true,error:'這組帳號密碼在多家公司都可以登入，請選擇要登入的公司。',choices:eligible.map(u=>({id:u.id,tenant_name:u.tenant_name}))};
  return {user:eligible[0]};
}

function getAccessibleCommunity(req, id){
  const cid=Number(id);
  if(!cid) return null;
  const u=getUser(req);
  if(!u || u.tenant_id!==tenantId(req)) return null;
  if(u.role==='company_admin') return db.prepare('SELECT * FROM communities WHERE id=? AND tenant_id=? AND status=\'active\'').get(cid,tenantId(req));
  const legacy=db.prepare(`SELECT c.* FROM communities c JOIN staff_communities sc ON sc.community_id=c.id WHERE c.id=? AND c.tenant_id=? AND c.status='active' AND sc.staff_id=?`).get(cid,tenantId(req),u.id);
  if(legacy) return legacy;
  // 新版駐點設定存在 staff_work_assignments（同時服務多個社區的人員要能切換）
  let assigned=false;try{assigned=getSiteAssignments(u).some(a=>Number(a.community_id)===cid);}catch{}
  return assigned?db.prepare('SELECT * FROM communities WHERE id=? AND tenant_id=? AND status=\'active\'').get(cid,tenantId(req)):null;
}
function getTenant(req){return db.prepare('SELECT * FROM tenants WHERE id=?').get(tenantId(req));}

// ===== 公開表單設定（所有公司共用中央表單版本；後續可再擴充公司覆寫） =====
app.get('/api/form-config',(req,res)=>res.json(readFormConfig()));
// V5.3：現場經理共用中央版交接清冊。
// 表單頁面／題目以總後臺的 /data/form-config.json 為準；每位已啟用且有駐點社區權限的人員都可讀取。
app.get('/api/staff/manager-checklist',requireStaffFiller,(req,res)=>{
  try{
    const config=readFormConfig();
    if(!Array.isArray(config.pages)||!config.pages.length||!Array.isArray(config.questions)||!config.questions.length){
      return res.status(500).json({error:'中央交接清冊設定不完整，請到總後臺檢查交接清冊頁面與題目設定。'});
    }
    const communities=staffCommunityRows(getUser(req));
    res.json({
      version:'central-manager',
      formConfig:{title:config.title||'社區交接清冊',subtitle:config.subtitle||'',pages:config.pages,questions:config.questions},
      communities
    });
  }catch(err){
    console.error('manager-checklist config error',err);
    res.status(500).json({error:'無法讀取中央交接清冊設定。',detail:err.message});
  }
});
// ===== 動態工作目錄 =====
app.get('/api/staff/menu-config',requireStaff,(req,res)=>{
  res.set('Cache-Control','no-store, no-cache, must-revalidate, proxy-revalidate');
  res.set('Pragma','no-cache'); res.set('Expires','0');
  const u=getUser(req);
  let items=resolveMenu('staff',tenantId(req),u);
  const role=scheduleGetProfile(tenantId(req),u.id)?.schedule_role||scheduleDefaultRole(u);
  void role;
  res.json({scope:'staff',items});
});
app.get('/api/company/menu-config',requireCompanyAdmin,(req,res)=>{res.set('Cache-Control','no-store, no-cache, must-revalidate, proxy-revalidate');res.set('Pragma','no-cache');res.set('Expires','0');res.json({scope:'company',items:resolveMenu('company',tenantId(req),getUser(req))});});
app.get('/api/company/site-menu-config',requireCompanyAdmin,(req,res)=>{res.set('Cache-Control','no-store, no-cache, must-revalidate, proxy-revalidate');res.set('Pragma','no-cache');res.set('Expires','0');res.json({scope:'staff',items:resolveMenu('staff',tenantId(req),null).map(x=>({...x,perm_key:menuPermissionKey(x,'staff')}))});});
// 現場目錄是否開放某個功能（用於 API 端再次把關，例如住戶名冊的各分類）
function staffMenuAllows(u,action){try{const all=resolveMenu('staff',u.tenant_id,null);if(!all.some(x=>String(x.action||'')===action))return true;return resolveMenu('staff',u.tenant_id,u).some(x=>String(x.action||'')===action);}catch{return true;}}
app.get('/admin', (req,res)=>{res.set('Cache-Control','no-store, no-cache, must-revalidate, proxy-revalidate');res.set('Pragma','no-cache');res.set('Expires','0');res.sendFile(path.join(__dirname,'public','admin.html'));});
app.get('/admin.html', (req,res)=>{res.set('Cache-Control','no-store, no-cache, must-revalidate, proxy-revalidate');res.set('Pragma','no-cache');res.set('Expires','0');res.sendFile(path.join(__dirname,'public','admin.html'));});
app.get('/api/admin/menu-config',requireSuperAdmin,(req,res)=>{
  const c=readMenuConfig();
  const tid=req.query?.tenant_id?Number(req.query.tenant_id):null;
  if(tid){
    const tenant=db.prepare('SELECT id,name FROM tenants WHERE id=?').get(tid);
    if(!tenant)return res.status(404).json({error:'找不到公司'});
    res.json({global:{staff:c.staff,company:c.company},tenant_id:tid,tenant_name:tenant.name,overrides:c.tenants?.[String(tid)]||{}});
  }else res.json(c);
});
app.put('/api/admin/menu-config',requireSuperAdmin,(req,res)=>{
  try{
    const current=readMenuConfig();
    const scope=req.body?.scope;
    if(!['staff','company','admin'].includes(scope)) return res.status(400).json({error:'目錄類型不正確'});
    const items=cleanMenuItems(req.body?.items); if(!items) return res.status(400).json({error:'目錄格式錯誤'});
    const tid=req.body?.tenant_id?Number(req.body.tenant_id):null;
    if(tid){
      if(!db.prepare('SELECT id FROM tenants WHERE id=?').get(tid)) return res.status(404).json({error:'找不到公司'});
      current.tenants=current.tenants||{}; const tcfg=current.tenants[String(tid)]=current.tenants[String(tid)]||{}; tcfg[scope]=items;
      // 記錄存檔當下的平台項目，之後平台新增的項目才會自動補給這家公司，企業刪除的項目不會再被補回。
      if(scope!=='admin'){ tcfg._base=tcfg._base||{}; tcfg._base[scope]=(current[scope]||[]).map(x=>String(x.id)); }
    }else{ current[scope]=items; }
    writeMenuConfig(current); res.json({success:true,config:current});
  }catch(e){res.status(400).json({error:e.message||'目錄設定儲存失敗'});}
});
app.post('/api/admin/menu-config/reset',requireSuperAdmin,(req,res)=>{
  try{
    const scope=req.body?.scope,tid=req.body?.tenant_id?Number(req.body.tenant_id):null;
    if(!['staff','company'].includes(scope)||!tid)return res.status(400).json({error:'請指定公司與目錄類型'});
    const c=readMenuConfig();
    const tenant=db.prepare('SELECT id FROM tenants WHERE id=?').get(tid);
    if(!tenant)return res.status(404).json({error:'找不到公司'});
    c.tenants=c.tenants||{};
    c.tenants[String(tid)]=c.tenants[String(tid)]||{};
    // 恢復平台預設＝移除該公司該 scope 的覆寫，之後直接繼承最新平台預設。
    delete c.tenants[String(tid)][scope];
    if(c.tenants[String(tid)]._base) delete c.tenants[String(tid)]._base[scope];
    writeMenuConfig(c);
    res.json({success:true,items:(c[scope]||[])});
  }catch(e){res.status(400).json({error:e.message||'恢復平台預設失敗'});}
});

app.post('/api/admin/menu-config/reset-all',requireSuperAdmin,(req,res)=>{
  try{
    const tid=req.body?.tenant_id?Number(req.body.tenant_id):null;
    if(!tid)return res.status(400).json({error:'請指定公司'});
    const tenant=db.prepare('SELECT id FROM tenants WHERE id=?').get(tid);
    if(!tenant)return res.status(404).json({error:'找不到公司'});
    const c=readMenuConfig();
    if(c.tenants&&c.tenants[String(tid)]){
      delete c.tenants[String(tid)].company;
      delete c.tenants[String(tid)].staff;
      delete c.tenants[String(tid)]._base;
      if(!Object.keys(c.tenants[String(tid)]).length) delete c.tenants[String(tid)];
      writeMenuConfig(c);
    }
    res.set('Cache-Control','no-store, no-cache, must-revalidate, proxy-revalidate');
    res.json({success:true,tenant_id:tid,reset_scopes:['company','staff'],message:'已移除該公司內勤與駐點目錄覆寫，兩者現在直接繼承平台預設。'});
  }catch(e){res.status(400).json({error:e.message||'清除目錄覆寫失敗'});}
});


// ===== 個人工作台釘選 =====
function getStaffMenuItem(req, menuId){
  const id=String(menuId||'').trim();
  if(!id) return null;
  return resolveMenu('staff',tenantId(req)).find(x=>String(x.id)===id) || null;
}
function getStaffMenuChildren(menuId){
  const items=readMenuConfig().staff||[];
  return items.filter(x=>x.enabled!==false && x.parentId===menuId);
}
app.get('/api/staff/dashboard-pins',requireStaffFiller,(req,res)=>{
  const u=getUser(req);
  const rows=db.prepare('SELECT menu_id,sort_order,created_at,updated_at FROM dashboard_pins WHERE staff_id=? AND tenant_id=? ORDER BY sort_order ASC,id ASC').all(u.id,tenantId(req));
  const menu=resolveMenu('staff',tenantId(req));
  const valid=new Map(menu.map(x=>[String(x.id),x]));
  const pins=rows.filter(r=>valid.has(String(r.menu_id))).map(r=>({menu_id:r.menu_id,sort_order:r.sort_order,created_at:r.created_at,updated_at:r.updated_at,item:valid.get(String(r.menu_id))}));
  res.json({pins});
});
app.post('/api/staff/dashboard-pins',requireStaffFiller,(req,res)=>{
  const u=getUser(req);
  const menuId=String(req.body?.menu_id||'').trim();
  const item=getStaffMenuItem(req,menuId);
  if(!item) return res.status(404).json({error:'找不到這個工作項目，或目前已停用'});
  if(getStaffMenuChildren(menuId).length) return res.status(400).json({error:'請釘選實際工作項目，不需要釘選分類目錄'});
  const exists=db.prepare('SELECT id FROM dashboard_pins WHERE staff_id=? AND menu_id=?').get(u.id,menuId);
  if(exists) return res.json({success:true,pinned:true,menu_id:menuId});
  const max=db.prepare('SELECT COALESCE(MAX(sort_order),-1) AS m FROM dashboard_pins WHERE staff_id=? AND tenant_id=?').get(u.id,tenantId(req)).m;
  const t=now(); db.prepare('INSERT INTO dashboard_pins (staff_id,tenant_id,menu_id,sort_order,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(u.id,tenantId(req),menuId,Number(max)+1,t,t);
  res.json({success:true,pinned:true,menu_id:menuId});
});
app.delete('/api/staff/dashboard-pins/:menuId',requireStaffFiller,(req,res)=>{
  const u=getUser(req); db.prepare('DELETE FROM dashboard_pins WHERE staff_id=? AND tenant_id=? AND menu_id=?').run(u.id,tenantId(req),String(req.params.menuId));
  res.json({success:true,pinned:false,menu_id:String(req.params.menuId)});
});
app.put('/api/staff/dashboard-pins/order',requireStaffFiller,(req,res)=>{
  const u=getUser(req); const ids=Array.isArray(req.body?.menu_ids)?req.body.menu_ids.map(x=>String(x)).filter(Boolean):[];
  const valid=new Set(resolveMenu('staff',tenantId(req)).map(x=>String(x.id)));
  const clean=[...new Set(ids)].filter(id=>valid.has(id));
  const tx=db.transaction(()=>{const stmt=db.prepare('UPDATE dashboard_pins SET sort_order=?,updated_at=? WHERE staff_id=? AND tenant_id=? AND menu_id=?');const t=now();clean.forEach((id,i)=>stmt.run(i,t,u.id,tenantId(req),id));});
  tx(); res.json({success:true});
});


// ===== V5.1 現場人員代辦事項 =====
app.get('/api/staff/todos',requireStaffFiller,(req,res)=>{
  const u=getUser(req);
  const rows=db.prepare(`SELECT * FROM staff_todos WHERE staff_id=? AND tenant_id=? ORDER BY CASE WHEN status='open' THEN 0 ELSE 1 END, created_at DESC`).all(u.id,tenantId(req));
  res.json({todos:rows});
});
app.post('/api/staff/todos',requireStaffFiller,(req,res)=>{
  const u=getUser(req);
  const content=String(req.body?.content||'').trim();
  if(!content) return res.status(400).json({error:'請輸入代辦事項內容'});
  if(content.length>300) return res.status(400).json({error:'代辦事項最多 300 字'});
  const t=now();
  const info=db.prepare(`INSERT INTO staff_todos (staff_id,tenant_id,content,status,created_at,created_by_id,created_by_name) VALUES (?,?,?,?,?,?,?)`).run(u.id,tenantId(req),content,'open',t,u.id,u.name||'');
  res.json({success:true,todo:db.prepare('SELECT * FROM staff_todos WHERE id=?').get(info.lastInsertRowid)});
});
app.put('/api/staff/todos/:id/complete',requireStaffFiller,(req,res)=>{
  const u=getUser(req); const id=Number(req.params.id);
  const row=db.prepare('SELECT * FROM staff_todos WHERE id=? AND staff_id=? AND tenant_id=?').get(id,u.id,tenantId(req));
  if(!row) return res.status(404).json({error:'找不到這筆代辦事項'});
  if(row.status==='done') return res.json({success:true,todo:row});
  const t=now();
  db.prepare(`UPDATE staff_todos SET status='done',completed_at=?,completed_by_id=?,completed_by_name=? WHERE id=? AND staff_id=? AND tenant_id=?`).run(t,u.id,u.name||'',id,u.id,tenantId(req));
  res.json({success:true,todo:db.prepare('SELECT * FROM staff_todos WHERE id=?').get(id)});
});
app.get('/api/staff/todos/archived',requireStaffFiller,(req,res)=>{
  const u=getUser(req);
  const keyword=String(req.query?.keyword||'').trim();
  const date=String(req.query?.date||'').trim();
  let sql=`SELECT * FROM staff_todos WHERE staff_id=? AND tenant_id=? AND status='done'`;
  const params=[u.id,tenantId(req)];
  if(keyword){sql+=` AND (content LIKE ? OR created_by_name LIKE ? OR completed_by_name LIKE ?)`;const k=`%${keyword}%`;params.push(k,k,k);}
  if(/^\d{4}-\d{2}-\d{2}$/.test(date)){sql+=` AND (substr(created_at,1,10)=? OR substr(completed_at,1,10)=?)`;params.push(date,date);}
  sql+=` ORDER BY completed_at DESC, id DESC`;
  const rows=db.prepare(sql).all(...params);
  res.json({todos:rows});
});


// ===== 員編登入 / 登出 =====
app.post('/api/staff/login',(req,res,next)=>{staffLoginHandler(req,res).catch(next);});
async function staffLoginHandler(req,res){
  const {employeeId,password,tenantCode,entry,accountId}=req.body||{};
  const loginEntry=entry==='company'?'company':'staff';
  let auth;try{auth=await authenticateStaff(employeeId,password,tenantCode,loginEntry,accountId);}catch(e){console.error('[login]',e);return res.status(500).json({error:'登入暫時失敗，請稍後再試'});}
  if(auth.error) return res.status(auth.ambiguous?409:401).json({error:auth.error,needsChoice:!!auth.ambiguous,choices:auth.choices||undefined});
  const user=auth.user;
  try{accountDeps.checkWeakOnLogin?.(user,password);user.must_change_password=db.prepare('SELECT must_change_password FROM staff_users WHERE id=?').get(user.id)?.must_change_password||0;}catch(e){}
  if(entry==='staff' && user.role!=='company_admin' && !(hasSiteAccess(user) || isSiteManager(user))) return res.status(403).json({error:'此帳號目前沒有可用的工作身分。'});
  if(entry==='company' && user.role!=='company_admin' && !hasCompanyAccess(user)) return res.status(403).json({error:'此帳號目前沒有公司內勤權限。'});
  if(securityApi&&securityApi.startIfNeeded(req,res,user,loginEntry))return;
  return finishStaffLogin(req,res,user,loginEntry);
}
// 登入完成：寫入登入身分（兩步驟驗證通過後也走這裡）
function finishStaffLogin(req,res,user,entry,extra={}){
  const loginEntry=entry==='company'?'company':'staff';
  const loginScope=loginEntry;
  if(loginScope==='company'){
    req.session.companyUserId=user.id; req.session.companyEmployeeId=user.employee_id; req.session.companyTenantId=user.tenant_id;
  }else{
    req.session.staffUserId=user.id; req.session.staffEmployeeId=user.employee_id; req.session.staffEmployeeName=user.name; req.session.staffTenantId=user.tenant_id;
  }
  // 保留舊欄位給尚未分流的舊 API；新的 /api/company/*、/api/staff/* 會優先使用各自登入身分。
  req.session.userId=user.id; req.session.entry=entry||'staff'; req.session.employeeId=user.employee_id; req.session.employeeName=user.name; req.session.tenantId=user.tenant_id; req.session.role=user.role||'staff';
  db.prepare('UPDATE staff_users SET last_login_at=? WHERE id=?').run(now(),user.id);
  res.json({success:true,...extra,user:{id:user.id,must_change_password:!!user.must_change_password,employee_id:user.employee_id,name:user.name,role:user.role||'staff',admin_level:user.admin_level||'admin',tenant_id:user.tenant_id,tenant_name:user.tenant_name,tenant_code:user.tenant_code,login_mode:user.login_mode||'both',position:user.position||'',work_type:user.work_type||'site',job_category:user.job_category||'',job_level:user.job_level||'',permissions:parsePermissions(user),job_categories:getJobCategories(user),site_assignments:getSiteAssignments(user),company_assignment:getCompanyAssignment(user)}});
}
app.post('/api/staff/logout',(req,res)=>{
  delete req.session.staffUserId; delete req.session.staffEmployeeId; delete req.session.staffEmployeeName; delete req.session.staffTenantId;
  if(req.session.entry==='staff'){req.session.userId=null;req.session.employeeId=null;req.session.employeeName=null;req.session.tenantId=null;req.session.role=null;req.session.entry=req.session.companyUserId?'company':'';}
  req.session.save(()=>res.json({success:true}));
});
app.post('/api/company/logout',(req,res)=>{
  delete req.session.companyUserId; delete req.session.companyEmployeeId; delete req.session.companyTenantId;
  if(req.session.entry==='company'){req.session.userId=null;req.session.employeeId=null;req.session.employeeName=null;req.session.tenantId=null;req.session.role=null;req.session.entry=req.session.staffUserId?'staff':'';}
  req.session.save(()=>res.json({success:true}));
});
app.get('/api/staff/session',(req,res)=>{
  const u=getUser(req); if(!u || !u.is_active || !u.tenant_id) return res.json({loggedIn:false});
  const t=db.prepare('SELECT * FROM tenants WHERE id=?').get(u.tenant_id); if(!t || t.status!=='active') return res.json({loggedIn:false});
  res.json({loggedIn:true,entry:req.session.entry||'staff',user:{id:u.id,must_change_password:!!u.must_change_password,employee_id:u.employee_id,name:u.name,position:u.position||'',job_category:u.job_category||'',job_level:u.job_level||'',work_type:u.work_type||'site',permissions:effectivePermissions(u),job_categories:getJobCategories(u),schedule_role:scheduleDefaultRole(u),schedule_profile:scheduleGetProfile(u.tenant_id,u.id),site_assignments:getSiteAssignments(u),company_assignment:getCompanyAssignment(u),trial_end_date:u.trial_end_date||'',formal_salary:u.formal_salary||'',insurance_level:u.insurance_level||'',health_dependents:Number(u.health_dependents||0),role:u.role||'staff',tenant_id:u.tenant_id,tenant_name:t.name,active_community_id:(()=>{const c=Number(req.session.activeCommunityId||0);return c&&getAccessibleCommunity(req,c)?c:null;})()}});
});

app.post('/api/staff/select-community',requireStaffFiller,(req,res)=>{const cid=Number(req.body?.community_id);const u=getUser(req);if(!cid||!getAccessibleCommunity(req,cid))return res.status(403).json({error:'您沒有這個案場的工作權限'});req.session.activeCommunityId=cid;const c=db.prepare('SELECT id,name FROM communities WHERE id=?').get(cid);res.json({success:true,community:c});});
// ===== 公司/社區資訊給前台 =====
app.get('/api/staff/tenant',requireStaff,(req,res)=>res.json({tenant:getTenant(req)}));
// ===== 內部訊息中心：公司內勤 ↔ 社區駐點人員；總後臺不提供此功能 =====
// ===== 內部訊息：貼圖、圖片設定 =====
const MESSAGE_STICKERS=[
  {id:'received',emoji:'👌',text:'收到！',tone:'green'},{id:'thanks',emoji:'🙏',text:'謝謝',tone:'peach'},
  {id:'hardwork',emoji:'💪',text:'辛苦了',tone:'gold'},{id:'ok',emoji:'👍',text:'好的',tone:'blue'},
  {id:'wait',emoji:'⏳',text:'稍等一下',tone:'lilac'},{id:'onit',emoji:'🏃',text:'馬上處理',tone:'orange'},
  {id:'done',emoji:'✅',text:'處理好了',tone:'green'},{id:'help',emoji:'🆘',text:'請協助',tone:'red'},
  {id:'check',emoji:'👀',text:'請確認',tone:'blue'},{id:'call',emoji:'📞',text:'請回電',tone:'teal'},
  {id:'sorry',emoji:'🙇',text:'抱歉',tone:'peach'},{id:'great',emoji:'🎉',text:'太棒了',tone:'gold'},
  {id:'morning',emoji:'☀️',text:'早安',tone:'orange'},{id:'night',emoji:'🌙',text:'晚安',tone:'lilac'},
  {id:'onsite',emoji:'📍',text:'已到現場',tone:'teal'},{id:'vendor',emoji:'🔧',text:'已通知廠商',tone:'gray'}
];
const MESSAGE_UPLOADS_DIR=path.join(DATA_DIR,'uploads','messages');
fs.mkdirSync(MESSAGE_UPLOADS_DIR,{recursive:true});
const MESSAGE_IMAGE_TYPES={'image/jpeg':'.jpg','image/png':'.png','image/gif':'.gif','image/webp':'.webp'};
const messageImageUpload=multer({
  storage:multer.diskStorage({destination:(req,file,cb)=>cb(null,MESSAGE_UPLOADS_DIR),filename:(req,file,cb)=>cb(null,`${Date.now()}-${crypto.randomBytes(8).toString('hex')}${MESSAGE_IMAGE_TYPES[file.mimetype]||'.img'}`)}),
  limits:{fileSize:10*1024*1024,files:1},
  fileFilter:(req,file,cb)=>MESSAGE_IMAGE_TYPES[file.mimetype]?cb(null,true):cb(new Error('只能傳送 JPG、PNG、GIF 或 WEBP 圖片'))
});
// 以檔頭確認確實是圖片，避免把其他檔案改副檔名上傳。
function messageImageLooksValid(file){
  try{const fd=fs.openSync(file,'r');const b=Buffer.alloc(12);fs.readSync(fd,b,0,12,0);fs.closeSync(fd);
    return (b[0]===0xFF&&b[1]===0xD8&&b[2]===0xFF)||b.slice(0,8).equals(Buffer.from([0x89,0x50,0x4E,0x47,0x0D,0x0A,0x1A,0x0A]))||b.slice(0,4).toString('ascii')==='GIF8'||(b.slice(0,4).toString('ascii')==='RIFF'&&b.slice(8,12).toString('ascii')==='WEBP');
  }catch{return false;}
}
function messagePayload(r){
  const {attachment_json,...rest}=r;let a=null;
  try{a=attachment_json?JSON.parse(attachment_json):null}catch{a=null}
  const type=['image','sticker'].includes(r.message_type)?r.message_type:'text';
  let attachment=null;
  if(type==='image'&&a)attachment={url:`/api/messages/${r.id}/image`,name:a.name||'',size:a.size||0,width:a.width||null,height:a.height||null};
  if(type==='sticker'&&a)attachment=stickerApi.attachmentFor(a.sticker_id,r.body);
  return {...rest,message_type:type,attachment};
}

app.get('/api/messages/unread-count',requireMessageUser,(req,res)=>{
  const u=getUser(req);
  const row=db.prepare('SELECT COUNT(*) AS count FROM messages WHERE tenant_id=? AND recipient_id=? AND read_at IS NULL').get(tenantId(req),u.id);
  res.json({count:Number(row?.count||0)});
});

app.get('/api/messages/recipients',requireMessageUser,(req,res)=>{
  const u=getUser(req);
  const q=String(req.query?.q||'').trim();
  const rows=db.prepare(`SELECT u.id,u.employee_id,u.name,u.role,u.work_type,u.position,u.job_category,u.job_level,
      COALESCE((SELECT GROUP_CONCAT(c.name,'、') FROM staff_communities sc JOIN communities c ON c.id=sc.community_id WHERE sc.staff_id=u.id AND c.tenant_id=u.tenant_id AND c.status='active'),'') AS legacy_communities,
      COALESCE((SELECT GROUP_CONCAT(c.name,'、') FROM staff_work_assignments a JOIN communities c ON c.id=a.community_id WHERE a.staff_id=u.id AND a.tenant_id=u.tenant_id AND a.scope_type='site' AND c.status='active'),'') AS assigned_communities
    FROM staff_users u
    WHERE u.tenant_id=? AND u.id<>? AND u.is_active=1 AND COALESCE(u.person_status,'active')='active' AND u.role<>'super_admin'
    ORDER BY CASE WHEN u.role='company_admin' THEN 0 ELSE 1 END, u.employee_id`).all(tenantId(req),u.id);
  const norm=v=>String(v||'').toLowerCase();
  const list=rows.map(r=>{
    // 公司管理員、純內勤不顯示社區；有新版案場指派時以指派為準，舊資料才退回舊表。
    const isInternal=r.role==='company_admin'||r.work_type==='internal';
    const source=isInternal?'':(String(r.assigned_communities||'').trim()||r.legacy_communities||'');
    const communities=[...new Set(String(source).split('、').map(x=>x.trim()).filter(Boolean))];
    return {id:r.id,employee_id:r.employee_id,name:r.name,role:r.role,work_type:r.work_type||'site',position:r.position||'',job_category:r.job_category||'',job_level:r.job_level||'',communities,scope_label:r.role==='company_admin'?'公司管理員':(r.work_type==='hybrid'?'內勤＋駐點':r.work_type==='internal'?'公司內勤':'社區駐點')};
  }).filter(r=>{
    if(!q)return true; const hay=[r.name,r.employee_id,r.position,r.job_category,r.job_level,r.scope_label,...r.communities].map(norm).join(' '); return hay.includes(norm(q));
  });
  res.json(list);
});

app.get('/api/messages',requireMessageUser,(req,res)=>{
  const u=getUser(req);
  const limit=Math.min(100,Math.max(10,Number(req.query?.limit)||50));
  const rows=db.prepare(`SELECT m.id,m.subject,m.body,m.message_type,m.attachment_json,m.created_at,m.read_at,m.sender_id,m.recipient_id,
      COALESCE(m.sender_employee_id,s.employee_id,'') AS sender_employee_id,COALESCE(m.sender_name,s.name,'已離職／帳號已封存') AS sender_name,s.role AS sender_role,s.work_type AS sender_work_type,
      COALESCE(m.recipient_employee_id,r.employee_id,'') AS recipient_employee_id,COALESCE(m.recipient_name,r.name,'已離職／帳號已封存') AS recipient_name,r.role AS recipient_role,r.work_type AS recipient_work_type
    FROM messages m
    LEFT JOIN staff_users s ON s.id=m.sender_id
    LEFT JOIN staff_users r ON r.id=m.recipient_id
    WHERE m.tenant_id=? AND (m.sender_id=? OR m.recipient_id=?)
    ORDER BY m.created_at DESC LIMIT ?`).all(tenantId(req),u.id,u.id,limit);
  res.json(rows.map(r=>({
    ...messagePayload(r),
    direction:r.recipient_id===u.id?'in':'out',
    unread:r.recipient_id===u.id&&!r.read_at,
    sender:{id:r.sender_id,employee_id:r.sender_employee_id,name:r.sender_name,role:r.sender_role,work_type:r.sender_work_type||'site'},
    recipient:{id:r.recipient_id,employee_id:r.recipient_employee_id,name:r.recipient_name,role:r.recipient_role,work_type:r.recipient_work_type||'site'}
  })));
});

app.post('/api/messages',requireMessageUser,(req,res)=>{
  const u=getUser(req);
  const recipientId=Number(req.body?.recipient_id);
  const subject=String(req.body?.subject||'').trim().slice(0,120);
  const stickerId=String(req.body?.sticker_id||'').trim();
  const found=req.body?.message_type==='sticker'?stickerApi.findForSend(stickerId,u):null;const sticker=found?found.sticker:null;
  if(req.body?.message_type==='sticker'&&!sticker)return res.status(400).json({error:'找不到這張貼圖'});
  const body=sticker?`[貼圖] ${sticker.text}`:String(req.body?.body||'').trim();
  if(!recipientId)return res.status(400).json({error:'請選擇收件人'});
  if(recipientId===u.id)return res.status(400).json({error:'不能傳送訊息給自己'});
  if(!body)return res.status(400).json({error:'訊息內容不可空白'});
  if(body.length>5000)return res.status(400).json({error:'訊息內容最多 5000 字'});
  const recipient=db.prepare(`SELECT id,employee_id,name FROM staff_users WHERE id=? AND tenant_id=? AND is_active=1 AND COALESCE(person_status,'active')='active' AND role<>'super_admin'`).get(recipientId,tenantId(req));
  if(!recipient)return res.status(404).json({error:'找不到可用的公司內部收件人'});
  const t=now();
  const info=db.prepare('INSERT INTO messages (tenant_id,sender_id,recipient_id,sender_employee_id,sender_name,recipient_employee_id,recipient_name,subject,body,message_type,attachment_json,created_at,read_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,NULL)').run(tenantId(req),u.id,recipientId,u.employee_id,u.name,recipient.employee_id,recipient.name,subject||'內部訊息',body,sticker?'sticker':'text',sticker?JSON.stringify({sticker_id:sticker.id}):'',t);
  res.json({success:true,id:info.lastInsertRowid,created_at:t});
});

// ===== 內部訊息：圖片 =====
// 圖片存放於 DATA_DIR/uploads/messages，只能由對話雙方或公司授權的訊息稽核人員讀取。
// 貼圖：內建＋總後台上傳的平台貼圖＋人員自己上傳的「我的貼圖」（sticker-routes.js）
const stickerApi=require('./sticker-routes')(app,{db,fs,path,crypto,multer,DATA_DIR,getUser,tenantId,now,requireMessageUser,requireSuperAdmin,BUILTIN:MESSAGE_STICKERS,imageLooksValid:messageImageLooksValid});
app.post('/api/messages/image',requireMessageUser,(req,res)=>{
  messageImageUpload.single('image')(req,res,err=>{
    if(err){const msg=err.code==='LIMIT_FILE_SIZE'?'圖片太大，單張最多 10MB':(err.message||'圖片上傳失敗');return res.status(400).json({error:msg});}
    const u=getUser(req);
    const cleanup=()=>{try{if(req.file)fs.unlinkSync(req.file.path)}catch{}};
    if(!req.file)return res.status(400).json({error:'請選擇要傳送的圖片'});
    const recipientId=Number(req.body?.recipient_id);
    if(!recipientId||recipientId===u.id){cleanup();return res.status(400).json({error:'請選擇收件人'});}
    const recipient=db.prepare(`SELECT id,employee_id,name FROM staff_users WHERE id=? AND tenant_id=? AND is_active=1 AND COALESCE(person_status,'active')='active' AND role<>'super_admin'`).get(recipientId,tenantId(req));
    if(!recipient){cleanup();return res.status(404).json({error:'找不到可用的公司內部收件人'});}
    if(!messageImageLooksValid(req.file.path)){cleanup();return res.status(400).json({error:'這個檔案不是可辨識的圖片'});}
    const caption=String(req.body?.caption||'').trim().slice(0,500);
    const attachment={file:req.file.filename,name:String(req.file.originalname||'image').slice(0,120),mime:req.file.mimetype,size:req.file.size,width:Number(req.body?.width)||null,height:Number(req.body?.height)||null};
    const t=now();
    const info=db.prepare('INSERT INTO messages (tenant_id,sender_id,recipient_id,sender_employee_id,sender_name,recipient_employee_id,recipient_name,subject,body,message_type,attachment_json,created_at,read_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,NULL)').run(tenantId(req),u.id,recipientId,u.employee_id,u.name,recipient.employee_id,recipient.name,'內部訊息',caption?`[圖片] ${caption}`:'[圖片]','image',JSON.stringify(attachment),t);
    res.json({success:true,id:info.lastInsertRowid,created_at:t});
  });
});
app.get('/api/messages/:id/image',requireMessageUser,(req,res)=>{
  const u=getUser(req),id=Number(req.params.id);
  const m=id?db.prepare("SELECT id,tenant_id,sender_id,recipient_id,attachment_json FROM messages WHERE id=? AND tenant_id=? AND message_type='image'").get(id,tenantId(req)):null;
  if(!m)return res.status(404).json({error:'找不到圖片'});
  if(m.sender_id!==u.id&&m.recipient_id!==u.id&&!canAuditMessages(req))return res.status(403).json({error:'您沒有查看這張圖片的權限'});
  let a={};try{a=JSON.parse(m.attachment_json||'{}')}catch{}
  const file=path.join(MESSAGE_UPLOADS_DIR,path.basename(String(a.file||'')));
  if(!a.file||!fs.existsSync(file))return res.status(404).json({error:'圖片檔案已不存在'});
  res.set('Cache-Control','private, max-age=86400');
  res.set('X-Content-Type-Options','nosniff');
  res.type(MESSAGE_IMAGE_TYPES[a.mime]?a.mime:'application/octet-stream');
  if(req.query?.download==='1')res.attachment(a.name||'image');
  res.sendFile(file);
});

app.put('/api/messages/:id/read',requireMessageUser,(req,res)=>{
  const u=getUser(req);
  const id=Number(req.params.id);
  if(!id)return res.status(400).json({error:'訊息編號不正確'});
  const t=now();
  const result=db.prepare('UPDATE messages SET read_at=? WHERE id=? AND tenant_id=? AND recipient_id=? AND read_at IS NULL').run(t,id,tenantId(req),u.id);
  res.json({success:true,updated:result.changes>0,read_at:t});
});

app.put('/api/messages/read-all',requireMessageUser,(req,res)=>{
  const u=getUser(req);
  const t=now();
  const result=db.prepare('UPDATE messages SET read_at=? WHERE tenant_id=? AND recipient_id=? AND read_at IS NULL').run(t,tenantId(req),u.id);
  res.json({success:true,updated_count:result.changes});
});

app.get('/api/messages/conversation/:partnerId',requireMessageUser,(req,res)=>{
  const u=getUser(req), partnerId=Number(req.params.partnerId), limit=Math.min(300,Math.max(20,Number(req.query?.limit)||200));
  if(!partnerId || partnerId===u.id)return res.status(400).json({error:'對話對象不正確'});
  const partner=db.prepare("SELECT id,employee_id,name,role,work_type,position,job_category,job_level FROM staff_users WHERE id=? AND tenant_id=? AND is_active=1 AND COALESCE(person_status,'active')='active' AND role<>'super_admin'").get(partnerId,tenantId(req));
  if(!partner)return res.status(404).json({error:'找不到可用的對話對象'});
  const rows=db.prepare(`SELECT m.id,m.subject,m.body,m.message_type,m.attachment_json,m.created_at,m.read_at,m.sender_id,m.recipient_id,COALESCE(m.sender_employee_id,s.employee_id,'') AS sender_employee_id,COALESCE(m.sender_name,s.name,'已離職／帳號已封存') AS sender_name,COALESCE(m.recipient_employee_id,r.employee_id,'') AS recipient_employee_id,COALESCE(m.recipient_name,r.name,'已離職／帳號已封存') AS recipient_name FROM messages m LEFT JOIN staff_users s ON s.id=m.sender_id LEFT JOIN staff_users r ON r.id=m.recipient_id WHERE m.tenant_id=? AND ((m.sender_id=? AND m.recipient_id=?) OR (m.sender_id=? AND m.recipient_id=?)) ORDER BY m.created_at DESC LIMIT ?`).all(tenantId(req),u.id,partnerId,partnerId,u.id,limit).reverse();
  const scope=partner.role==='company_admin'?'公司管理員':(partner.work_type==='hybrid'?'內勤＋駐點':partner.work_type==='internal'?'公司內勤':'社區駐點');
  res.json({partner:{...partner,scope_label:scope},messages:rows.map(r=>({...messagePayload(r),direction:r.sender_id===u.id?'out':'in',unread:r.recipient_id===u.id&&!r.read_at}))});
});
app.put('/api/messages/conversation/:partnerId/read',requireMessageUser,(req,res)=>{const u=getUser(req),partnerId=Number(req.params.partnerId);if(!partnerId)return res.status(400).json({error:'對話對象不正確'});const t=now();const result=db.prepare('UPDATE messages SET read_at=? WHERE tenant_id=? AND sender_id=? AND recipient_id=? AND read_at IS NULL').run(t,tenantId(req),partnerId,u.id);res.json({success:true,updated_count:result.changes,read_at:t});});
app.get('/api/messages/typing',requireMessageUser,(req,res)=>{const u=getUser(req),partnerId=Number(req.query?.partner_id);if(!partnerId)return res.status(400).json({error:'對話對象不正確'});const current=now();db.prepare('DELETE FROM message_typing WHERE tenant_id=? AND expires_at<=?').run(tenantId(req),current);const row=db.prepare('SELECT 1 AS typing FROM message_typing WHERE tenant_id=? AND sender_id=? AND recipient_id=? AND expires_at>?').get(tenantId(req),partnerId,u.id,current);res.json({typing:!!row});});
app.post('/api/messages/typing',requireMessageUser,(req,res)=>{const u=getUser(req),partnerId=Number(req.body?.partner_id),typing=!!req.body?.typing;if(!partnerId||partnerId===u.id)return res.status(400).json({error:'對話對象不正確'});const recipient=db.prepare("SELECT id FROM staff_users WHERE id=? AND tenant_id=? AND is_active=1 AND COALESCE(person_status,'active')='active' AND role<>'super_admin'").get(partnerId,tenantId(req));if(!recipient)return res.status(404).json({error:'找不到可用的對話對象'});if(typing){const t=now(),exp=new Date(Date.now()+4000).toISOString();db.prepare(`INSERT INTO message_typing(tenant_id,sender_id,recipient_id,updated_at,expires_at) VALUES(?,?,?,?,?) ON CONFLICT(tenant_id,sender_id,recipient_id) DO UPDATE SET updated_at=excluded.updated_at,expires_at=excluded.expires_at`).run(tenantId(req),u.id,partnerId,t,exp);}else db.prepare('DELETE FROM message_typing WHERE tenant_id=? AND sender_id=? AND recipient_id=?').run(tenantId(req),u.id,partnerId);res.json({success:true});});
// ===== 企業訊息稽核：預設關閉；由總後臺啟用並指定稽核人員。總後臺本身不直接查看內容。 =====
app.get('/api/admin/message-audit-settings',requireSuperAdmin,(req,res)=>{
  const tid=Number(req.query?.tenant_id); if(!tid)return res.status(400).json({error:'請指定公司'});
  const tenant=db.prepare('SELECT id,name FROM tenants WHERE id=?').get(tid); if(!tenant)return res.status(404).json({error:'找不到公司'});
  const cfg=getMessageAuditSettings(tid);
  const staff=db.prepare(`SELECT id,employee_id,name,role,position,job_category,admin_level FROM staff_users WHERE tenant_id=? AND is_active=1 AND COALESCE(person_status,'active')='active' ORDER BY CASE WHEN role='company_admin' THEN 0 ELSE 1 END, employee_id`).all(tid);
  res.json({tenant,cfg,staff});
});
app.put('/api/admin/message-audit-settings',requireSuperAdmin,(req,res)=>{
  const tid=Number(req.body?.tenant_id); if(!tid)return res.status(400).json({error:'請指定公司'});
  if(!db.prepare('SELECT id FROM tenants WHERE id=?').get(tid))return res.status(404).json({error:'找不到公司'});
  const enabled=!!req.body?.enabled; const ids=Array.isArray(req.body?.auditor_ids)?[...new Set(req.body.auditor_ids.map(Number).filter(Boolean))]:[];
  const valid=new Set(db.prepare("SELECT id FROM staff_users WHERE tenant_id=? AND is_active=1 AND COALESCE(person_status,'active')='active'").all(tid).map(x=>Number(x.id)));
  const clean=ids.filter(id=>valid.has(id)); const t=now();
  db.prepare(`INSERT INTO message_audit_settings (tenant_id,enabled,auditor_ids_json,updated_at) VALUES (?,?,?,?) ON CONFLICT(tenant_id) DO UPDATE SET enabled=excluded.enabled,auditor_ids_json=excluded.auditor_ids_json,updated_at=excluded.updated_at`).run(tid,enabled?1:0,JSON.stringify(clean),t);
  res.json({success:true,cfg:getMessageAuditSettings(tid)});
});
app.get('/api/company/message-audit/access',requireCompanyAdmin,(req,res)=>{
  const u=getUser(req),cfg=getMessageAuditSettings(tenantId(req));
  res.json({enabled:cfg.enabled,authorized:canAuditMessages(req),user_id:u?.id||null});
});
app.get('/api/company/message-audit/search',requireCompanyAdmin,requireMessageAuditor,(req,res)=>{
  const q=String(req.query?.q||'').trim(); const from=String(req.query?.from||'').trim(); const to=String(req.query?.to||'').trim();
  let sql=`SELECT m.id,m.sender_id,m.recipient_id,m.sender_employee_id,m.sender_name,m.recipient_employee_id,m.recipient_name,m.body,m.message_type,m.attachment_json,m.created_at,m.read_at FROM messages m WHERE m.tenant_id=?`; const params=[tenantId(req)];
  if(q){sql+=` AND (m.body LIKE ? OR m.sender_name LIKE ? OR m.recipient_name LIKE ? OR m.sender_employee_id LIKE ? OR m.recipient_employee_id LIKE ?)`;const k=`%${q}%`;params.push(k,k,k,k,k);}
  if(/^\d{4}-\d{2}-\d{2}$/.test(from)){sql+=` AND substr(m.created_at,1,10)>=?`;params.push(from);}
  if(/^\d{4}-\d{2}-\d{2}$/.test(to)){sql+=` AND substr(m.created_at,1,10)<=?`;params.push(to);}
  sql+=' ORDER BY m.created_at DESC LIMIT 500';
  const rows=db.prepare(sql).all(...params);
  db.prepare(`INSERT INTO audit_logs (tenant_id,employee_id,employee_name,action,module,record_type,record_id,detail,created_at) VALUES (?,?,?,?,?,?,?,?,?)`).run(tenantId(req),getUser(req).employee_id,getUser(req).name,'view-message-audit','message_audit','search','',JSON.stringify({q,from,to,count:rows.length}),now());
  res.json({rows:rows.map(messagePayload)});
});
app.get('/api/company/message-audit/conversation/:partnerId',requireCompanyAdmin,requireMessageAuditor,(req,res)=>{
  const u=getUser(req),partnerId=Number(req.params.partnerId); if(!partnerId)return res.status(400).json({error:'對話對象不正確'});
  const partner=db.prepare("SELECT id,employee_id,name,role,work_type,position,job_category,job_level FROM staff_users WHERE id=? AND tenant_id=?").get(partnerId,tenantId(req)); if(!partner)return res.status(404).json({error:'找不到人員'});
  const rows=db.prepare(`SELECT id,sender_id,recipient_id,sender_employee_id,sender_name,recipient_employee_id,recipient_name,body,message_type,attachment_json,created_at,read_at FROM messages WHERE tenant_id=? AND ((sender_id=? AND recipient_id=?) OR (sender_id=? AND recipient_id=?)) ORDER BY created_at ASC LIMIT 500`).all(tenantId(req),u.id,partnerId,partnerId,u.id);
  db.prepare(`INSERT INTO audit_logs (tenant_id,employee_id,employee_name,action,module,record_type,record_id,detail,created_at) VALUES (?,?,?,?,?,?,?,?,?)`).run(tenantId(req),u.employee_id,u.name,'view-message-conversation','message_audit','conversation',String(partnerId),JSON.stringify({partner_employee_id:partner.employee_id,partner_name:partner.name,count:rows.length}),now());
  res.json({partner,messages:rows.map(messagePayload)});
});

app.get('/api/staff/profile',requireStaff,(req,res)=>{
  const u=getUser(req);
  if(!u)return res.status(401).json({error:'尚未登入'});
  const t=db.prepare('SELECT id,name FROM tenants WHERE id=?').get(u.tenant_id);
  const communities=u.role==='company_admin'
    ? db.prepare("SELECT id,name,status FROM communities WHERE tenant_id=? AND status='active' ORDER BY name").all(tenantId(req))
    // 服務案場以「人員設定 → 案場派駐」為準（與班表、工作日誌一致），沒有派駐資料時才用舊表
    : getSiteAssignments(u).map(a=>({id:Number(a.community_id),name:a.community_name,status:'active'})).filter(c=>c.id);
  res.json({
    employee_id:u.employee_id,
    name:u.name,
    position:u.position||'',
    job_category:u.job_category||'',
    job_level:u.job_level||'',
    work_type:u.work_type||'site',
    permissions:effectivePermissions(u),
    job_categories:getJobCategories(u),
    site_assignments:getSiteAssignments(u),
    company_assignment:getCompanyAssignment(u),
    tenant_name:t?.name||'',
    communities,
    // 薪資相關、本月薪資單、借資：來自人事管理與薪資模組（payroll-routes.js）
    ...payroll.profileExtras(u)
  });
});

app.get('/api/staff/communities',requireStaff,(req,res)=>{
  res.json(staffCommunityRows(getUser(req)));
});

// ===== 員工草稿 =====
app.get('/api/staff/drafts',requireStaffFiller,(req,res)=>{
  const type=req.query.form_type?handover.cleanFormType(req.query.form_type):null;
  const rows=type
    ?db.prepare("SELECT id,created_at,updated_at,current_page,data,community_id,COALESCE(form_type,'manager') form_type FROM drafts WHERE employee_id=? AND tenant_id=? AND COALESCE(form_type,'manager')=? ORDER BY updated_at DESC").all(req.session.employeeId,tenantId(req),type)
    :db.prepare("SELECT id,created_at,updated_at,current_page,data,community_id,COALESCE(form_type,'manager') form_type FROM drafts WHERE employee_id=? AND tenant_id=? ORDER BY updated_at DESC").all(req.session.employeeId,tenantId(req));
  res.json(rows.map(r=>({id:r.id,created_at:r.created_at,updated_at:r.updated_at,current_page:r.current_page,community_id:r.community_id,form_type:r.form_type,data:JSON.parse(r.data)})));
});
app.post('/api/staff/drafts',requireStaffFiller,(req,res)=>{
  const data=cleanData(req.body?.data); const page=Math.max(0,Number(req.body?.current_page)||0); const communityId=req.body?.community_id?Number(req.body.community_id):null;
  const community=communityId?getAccessibleCommunity(req,communityId):null;
  if(communityId && !community) return res.status(403).json({error:'您沒有這個社區的填寫權限'});
  const formType=handover.cleanFormType(req.body?.form_type);
  // 智慧帶入：社區名稱、今天日期、填寫人、上次同社區同類型交接清冊的答案
  if(req.body?.prefill){const form=handover.readForm(formType);const last=handover.lastSubmissionFor(db,tenantId(req),communityId,formType);Object.assign(data,{...handover.initialAnswers(form,{community,user:getUser(req),last:last?.data}),...data});}
  const t=now(); const info=db.prepare('INSERT INTO drafts (employee_id,tenant_id,community_id,created_at,updated_at,current_page,data,form_type) VALUES (?,?,?,?,?,?,?,?)').run(req.session.employeeId,tenantId(req),communityId,t,t,page,JSON.stringify(data),formType);
  res.json({success:true,id:info.lastInsertRowid,updated_at:t,form_type:formType,data});
});
app.put('/api/staff/drafts/:id',requireStaffFiller,(req,res)=>{
  const id=Number(req.params.id); const draft=db.prepare('SELECT * FROM drafts WHERE id=? AND employee_id=? AND tenant_id=?').get(id,req.session.employeeId,tenantId(req));
  if(!draft) return res.status(404).json({error:'找不到這份草稿'});
  const data=cleanData(req.body?.data); const page=Math.max(0,Number(req.body?.current_page)||0); const communityId=req.body?.community_id===undefined?draft.community_id:(req.body.community_id?Number(req.body.community_id):null);
  if(communityId && !getAccessibleCommunity(req,communityId)) return res.status(403).json({error:'您沒有這個社區的填寫權限'});
  const t=now(); db.prepare('UPDATE drafts SET updated_at=?,current_page=?,data=?,community_id=? WHERE id=? AND employee_id=? AND tenant_id=?').run(t,page,JSON.stringify(data),communityId,id,req.session.employeeId,tenantId(req));
  res.json({success:true,updated_at:t});
});
app.get('/api/staff/drafts/:id',requireStaffFiller,(req,res)=>{
  const r=db.prepare('SELECT * FROM drafts WHERE id=? AND employee_id=? AND tenant_id=?').get(Number(req.params.id),req.session.employeeId,tenantId(req));
  if(!r) return res.status(404).json({error:'找不到這份草稿'});
  res.json({id:r.id,created_at:r.created_at,updated_at:r.updated_at,current_page:r.current_page,community_id:r.community_id,form_type:r.form_type||'manager',data:JSON.parse(r.data)});
});
app.delete('/api/staff/drafts/:id',requireStaffFiller,(req,res)=>{db.prepare('DELETE FROM drafts WHERE id=? AND employee_id=? AND tenant_id=?').run(Number(req.params.id),req.session.employeeId,tenantId(req));res.json({success:true});});
app.post('/api/staff/drafts/:id/submit',requireStaffFiller,(req,res)=>{
  const draft=db.prepare('SELECT * FROM drafts WHERE id=? AND employee_id=? AND tenant_id=?').get(Number(req.params.id),req.session.employeeId,tenantId(req));
  if(!draft) return res.status(404).json({error:'找不到這份草稿'});
  const formType=handover.cleanFormType(draft.form_type); const form=handover.readForm(formType);
  const raw=JSON.parse(draft.data); const missing=handover.missingRequired(form,raw);
  if(missing.length) return res.status(400).json({error:'有必填欄位未填寫',missing:missing.map(q=>q.label)});
  const answers=handover.cleanAnswersForSubmit(form,raw);
  const t=now(); const info=db.prepare('INSERT INTO submissions (created_at,updated_at,employee_id,employee_name,tenant_id,community_id,data,form_type) VALUES (?,?,?,?,?,?,?,?)').run(t,t,req.session.employeeId,req.session.employeeName,tenantId(req),draft.community_id,JSON.stringify(answers),formType);
  db.prepare('DELETE FROM drafts WHERE id=? AND employee_id=? AND tenant_id=?').run(draft.id,req.session.employeeId,tenantId(req));
  res.json({success:true,id:info.lastInsertRowid});
});
app.post('/api/submissions',requireStaffFiller,(req,res)=>{
  const answers=cleanData(req.body); const missing=readQuestions().filter(q=>q.required&&!String(answers[q.id]??'').trim());
  if(missing.length)return res.status(400).json({error:'有必填欄位未填寫',missing:missing.map(q=>q.label)});
  const t=now(); const info=db.prepare('INSERT INTO submissions (created_at,updated_at,employee_id,employee_name,tenant_id,data) VALUES (?,?,?,?,?,?)').run(t,t,req.session.employeeId,req.session.employeeName,tenantId(req),JSON.stringify(answers));
  res.json({success:true,id:info.lastInsertRowid});
});

// ===== 總後臺 =====
// 效能監看（總後台）：各 API 的次數、平均、P95、最大耗時與記憶體
app.get('/api/admin/perf',requireSuperAdmin,(req,res)=>res.json(perf.report()));
app.post('/api/admin/login',(req,res)=>{const {username,password}=req.body||{};if(security.safeEqual(username,ADMIN_USER)&&security.safeEqual(password,ADMIN_PASS)){const weak=security.adminPasswordProblem(ADMIN_PASS);if(weak)return res.status(403).json({error:weak});if(securityApi&&securityApi.adminStart(req,res))return;req.session.isAdmin=true;req.session.employeeId=null;req.session.tenantId=null;req.session.role='super_admin';return res.json({success:true});}res.status(401).json({error:'帳號或密碼錯誤'});});
app.post('/api/admin/logout',(req,res)=>{req.session.destroy(()=>res.json({success:true}));});
app.get('/api/admin/session',(req,res)=>res.json({isAdmin:!!req.session?.isAdmin}));

// ===== 公司系統白標／美編 =====
app.get('/api/admin/tenants/:id/branding',requireSuperAdmin,(req,res)=>{const row=db.prepare('SELECT * FROM tenants WHERE id=?').get(Number(req.params.id));if(!row)return res.status(404).json({error:'找不到公司'});res.json(sanitizeBranding(row));});
app.put('/api/admin/tenants/:id/branding',requireSuperAdmin,(req,res)=>{const id=Number(req.params.id);const row=db.prepare('SELECT * FROM tenants WHERE id=?').get(id);if(!row)return res.status(404).json({error:'找不到公司'});const b=req.body||{};const v={title:String(b.title||'').trim(),subtitle:String(b.subtitle||'').trim(),loginTitle:String(b.loginTitle||'').trim(),loginHint:String(b.loginHint||'').trim(),intro:String(b.intro||'').trim(),logoText:String(b.logoText||'').trim(),accent:validHex(b.accent,'#2F6F5E'),accentDark:validHex(b.accentDark,'#204F42'),bg:validHex(b.bg,'#F7F7F4'),panel:validHex(b.panel,'#FFFFFF')};if(!v.title)return res.status(400).json({error:'系統名稱不可空白'});db.prepare('UPDATE tenants SET brand_title=?,brand_subtitle=?,brand_login_title=?,brand_login_hint=?,brand_intro=?,brand_logo_text=?,brand_accent=?,brand_accent_dark=?,brand_bg=?,brand_panel=?,updated_at=? WHERE id=?').run(v.title,v.subtitle,v.loginTitle,v.loginHint,v.intro,v.logoText,v.accent,v.accentDark,v.bg,v.panel,now(),id);res.json({success:true,branding:{tenant_id:id,...v}});});
app.get('/api/admin/ui-copy',requireSuperAdmin,(req,res)=>res.json({scope:'platform',copy:readPlatformUiCopy()}));
app.put('/api/admin/ui-copy',requireSuperAdmin,(req,res)=>{const copy=sanitizePlatformUiCopy(req.body||{});const saved=writePlatformUiCopy(copy);res.json({success:true,scope:'platform',copy:saved});});
app.get('/api/admin/tenants/:id/ui-copy',requireSuperAdmin,(req,res)=>{const id=Number(req.params.id);if(!db.prepare('SELECT id FROM tenants WHERE id=?').get(id))return res.status(404).json({error:'找不到公司'});res.json({tenant_id:id,copy:readStaffUiCopy(id)});});
app.put('/api/admin/tenants/:id/ui-copy',requireSuperAdmin,(req,res)=>{const id=Number(req.params.id);if(!db.prepare('SELECT id FROM tenants WHERE id=?').get(id))return res.status(404).json({error:'找不到公司'});const copy=sanitizeStaffUiCopy(req.body||{},id);writeStaffUiCopy(id,copy);res.json({success:true,tenant_id:id,copy});});

// ===== 禮品推放 =====
// 總後台登記禮品（LOGO、禮品網頁、官方 LINE）；公司內勤與現場人員可在「禮品推放」目錄瀏覽。
const GIFT_UPLOADS_DIR=path.join(DATA_DIR,'uploads','gifts');
fs.mkdirSync(GIFT_UPLOADS_DIR,{recursive:true});
const GIFT_LOGO_TYPES={'image/jpeg':'.jpg','image/png':'.png','image/gif':'.gif','image/webp':'.webp'};
const giftLogoUpload=multer({
  storage:multer.diskStorage({destination:(req,file,cb)=>cb(null,GIFT_UPLOADS_DIR),filename:(req,file,cb)=>cb(null,`${Date.now()}-${crypto.randomBytes(6).toString('hex')}${GIFT_LOGO_TYPES[file.mimetype]||'.img'}`)}),
  limits:{fileSize:3*1024*1024,files:1},
  fileFilter:(req,file,cb)=>GIFT_LOGO_TYPES[file.mimetype]?cb(null,true):cb(new Error('LOGO 只能上傳 JPG、PNG、GIF 或 WEBP 圖片'))
});
function giftImageLooksValid(file){
  try{const fd=fs.openSync(file,'r');const b=Buffer.alloc(12);fs.readSync(fd,b,0,12,0);fs.closeSync(fd);
    return (b[0]===0xFF&&b[1]===0xD8&&b[2]===0xFF)||b.slice(0,8).equals(Buffer.from([0x89,0x50,0x4E,0x47,0x0D,0x0A,0x1A,0x0A]))||b.slice(0,4).toString('ascii')==='GIF8'||(b.slice(0,4).toString('ascii')==='RIFF'&&b.slice(8,12).toString('ascii')==='WEBP');
  }catch{return false;}
}
// 只接受 http(s) 連結，避免 javascript: 等危險網址。
function cleanGiftUrl(v,label){
  const s=String(v||'').trim();if(!s)return '';
  let u;try{u=new URL(/^[a-z][a-z0-9+.-]*:/i.test(s)?s:`https://${s}`);}catch{throw new Error(`${label}格式不正確`);}
  if(!['http:','https:'].includes(u.protocol))throw new Error(`${label}只能是 http 或 https 網址`);
  return u.toString().slice(0,1000);
}
function giftPayload(g,admin=false){
  const out={id:g.id,name:g.name,description:g.description||'',website_url:g.website_url||'',line_url:g.line_url||'',logo_url:g.logo_file?`/api/gifts/${g.id}/logo?v=${encodeURIComponent(g.updated_at||'')}`:''};
  if(admin)Object.assign(out,{sort_order:g.sort_order,is_active:!!g.is_active,created_at:g.created_at,updated_at:g.updated_at});
  return out;
}
function removeGiftLogo(file){if(!file)return;try{const p=path.join(GIFT_UPLOADS_DIR,path.basename(file));if(fs.existsSync(p))fs.unlinkSync(p);}catch(e){console.warn('gift logo cleanup:',e.message);}}
function requireWorkspaceUser(req,res,next){
  const u=getUser(req);const t=u?.tenant_id?db.prepare('SELECT status FROM tenants WHERE id=?').get(u.tenant_id):null;
  if(u&&u.is_active&&u.tenant_id&&t?.status==='active')return next();
  if(req.session?.isAdmin)return next();
  return res.status(401).json({error:'請先登入'});
}
// 讀取（內勤／現場／總後台）
app.get('/api/gifts',requireWorkspaceUser,(req,res)=>{
  res.set('Cache-Control','no-store');
  res.json({gifts:db.prepare('SELECT * FROM gifts WHERE is_active=1 ORDER BY sort_order ASC,id ASC').all().map(g=>giftPayload(g))});
});
app.get('/api/gifts/:id/logo',requireWorkspaceUser,(req,res)=>{
  const g=db.prepare('SELECT logo_file FROM gifts WHERE id=?').get(Number(req.params.id));
  const file=g?.logo_file?path.join(GIFT_UPLOADS_DIR,path.basename(g.logo_file)):'';
  if(!file||!fs.existsSync(file))return res.status(404).json({error:'找不到 LOGO'});
  const ext=path.extname(file).toLowerCase();
  res.set('Cache-Control','private, max-age=604800');res.set('X-Content-Type-Options','nosniff');
  res.type({'.jpg':'image/jpeg','.png':'image/png','.gif':'image/gif','.webp':'image/webp'}[ext]||'application/octet-stream');
  res.sendFile(file);
});
// 管理（總後台）
app.get('/api/admin/gifts',requireSuperAdmin,(req,res)=>{
  res.set('Cache-Control','no-store');
  res.json({gifts:db.prepare('SELECT * FROM gifts ORDER BY sort_order ASC,id ASC').all().map(g=>giftPayload(g,true))});
});
function saveGift(req,res,id){
  giftLogoUpload.single('logo')(req,res,err=>{
    const cleanup=()=>{if(req.file)removeGiftLogo(req.file.filename);};
    try{
      if(err)throw new Error(err.code==='LIMIT_FILE_SIZE'?'LOGO 圖片最多 3MB':(err.message||'LOGO 上傳失敗'));
      const existing=id?db.prepare('SELECT * FROM gifts WHERE id=?').get(id):null;
      if(id&&!existing)throw Object.assign(new Error('找不到這個禮品'),{status:404});
      const name=String(req.body?.name||'').trim().slice(0,80);
      if(!name)throw new Error('請輸入禮品名稱');
      const description=String(req.body?.description||'').trim().slice(0,300);
      const website=cleanGiftUrl(req.body?.website_url,'禮品網頁連結');
      const line=cleanGiftUrl(req.body?.line_url,'官方 LINE 連結');
      if(req.file&&!giftImageLooksValid(req.file.path))throw new Error('LOGO 檔案不是可辨識的圖片');
      if(!id&&!req.file)throw new Error('請上傳禮品 LOGO');
      const active=req.body?.is_active===undefined?(existing?existing.is_active:1):(String(req.body.is_active)==='false'||String(req.body.is_active)==='0'?0:1);
      const t=now();
      if(existing){
        const logo=req.file?req.file.filename:existing.logo_file;
        db.prepare('UPDATE gifts SET name=?,description=?,website_url=?,line_url=?,logo_file=?,is_active=?,updated_at=? WHERE id=?').run(name,description,website,line,logo,active,t,id);
        if(req.file&&existing.logo_file)removeGiftLogo(existing.logo_file);
        return res.json({success:true,gift:giftPayload(db.prepare('SELECT * FROM gifts WHERE id=?').get(id),true)});
      }
      const max=db.prepare('SELECT COALESCE(MAX(sort_order),0) m FROM gifts').get().m;
      const info=db.prepare('INSERT INTO gifts (name,description,logo_file,website_url,line_url,sort_order,is_active,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)').run(name,description,req.file.filename,website,line,Number(max)+1,active,t,t);
      res.json({success:true,gift:giftPayload(db.prepare('SELECT * FROM gifts WHERE id=?').get(info.lastInsertRowid),true)});
    }catch(e){cleanup();res.status(e.status||400).json({error:e.message||'儲存失敗'});}
  });
}
app.post('/api/admin/gifts',requireSuperAdmin,(req,res)=>saveGift(req,res,null));
app.put('/api/admin/gifts/:id',requireSuperAdmin,(req,res)=>saveGift(req,res,Number(req.params.id)));
app.put('/api/admin/gifts-order',requireSuperAdmin,(req,res)=>{
  const ids=Array.isArray(req.body?.ids)?req.body.ids.map(Number).filter(Boolean):[];
  const t=now();const stmt=db.prepare('UPDATE gifts SET sort_order=?,updated_at=updated_at WHERE id=?');
  db.transaction(()=>ids.forEach((id,i)=>stmt.run(i+1,id)))();
  res.json({success:true});
});
app.delete('/api/admin/gifts/:id',requireSuperAdmin,(req,res)=>{
  const g=db.prepare('SELECT * FROM gifts WHERE id=?').get(Number(req.params.id));
  if(!g)return res.status(404).json({error:'找不到這個禮品'});
  db.prepare('DELETE FROM gifts WHERE id=?').run(g.id);removeGiftLogo(g.logo_file);
  res.json({success:true});
});

// ===== 總後台：模組預覽用的實際目錄（唯讀） =====
// 依指定公司的目錄設定（含企業覆寫）回傳現場／內勤會看到的目錄；不套用個人權限過濾。
app.get('/api/admin/menu-preview',requireSuperAdmin,(req,res)=>{
  res.set('Cache-Control','no-store');
  const scope=['staff','company'].includes(String(req.query?.scope))?String(req.query.scope):'staff';
  const tid=req.query?.tenant_id?Number(req.query.tenant_id):null;
  const tenant=tid?db.prepare('SELECT id,name,status FROM tenants WHERE id=?').get(tid):null;
  if(tid&&!tenant)return res.status(404).json({error:'找不到公司'});
  const cfg=readMenuConfig();
  const hasOverride=!!(tid&&Array.isArray(cfg.tenants?.[String(tid)]?.[scope]));
  res.json({scope,tenant,items:resolveMenu(scope,tid,null),has_override:hasOverride});
});

// ===== 總後台：儀表板統計（唯讀） =====
app.get('/api/admin/dashboard',requireSuperAdmin,(req,res)=>{
  res.set('Cache-Control','no-store');
  const safe=(fn,fallback)=>{try{return fn();}catch(e){console.warn('dashboard stat error:',e.message);return fallback;}};
  const nowMs=Date.now(), day=86400000;
  const since=d=>new Date(nowMs-d*day).toISOString();
  const tenants=safe(()=>db.prepare('SELECT id,name,code,status,created_at FROM tenants ORDER BY id').all(),[]);
  const cfg=safe(()=>readMenuConfig(),{tenants:{}});
  const rows=tenants.map(t=>{
    const q=(sql,...a)=>safe(()=>db.prepare(sql).get(t.id,...a)?.c||0,0);
    const staff=q("SELECT COUNT(*) c FROM staff_users WHERE tenant_id=? AND role='staff' AND is_active=1");
    const admins=q("SELECT COUNT(*) c FROM staff_users WHERE tenant_id=? AND role='company_admin' AND is_active=1");
    const communities=q("SELECT COUNT(*) c FROM communities WHERE tenant_id=? AND status='active'");
    const active7=q("SELECT COUNT(*) c FROM staff_users WHERE tenant_id=? AND is_active=1 AND last_login_at>=?",since(7));
    const submissions30=q("SELECT COUNT(*) c FROM submissions WHERE tenant_id=? AND created_at>=?",since(30));
    const attendance7=q("SELECT COUNT(*) c FROM attendance_records WHERE tenant_id=? AND recorded_at>=?",since(7));
    const lastLogin=safe(()=>db.prepare("SELECT MAX(last_login_at) m FROM staff_users WHERE tenant_id=? AND last_login_at<>''").get(t.id)?.m||'','');
    const owner=safe(()=>db.prepare("SELECT name,employee_id,is_active,last_login_at FROM staff_users WHERE tenant_id=? AND role='company_admin' AND admin_level='owner' ORDER BY id LIMIT 1").get(t.id)||null,null);
    const placeholderCommunity=q("SELECT COUNT(*) c FROM communities WHERE tenant_id=? AND name='請建立第一個社區'");
    const unassignedStaff=q("SELECT COUNT(*) c FROM staff_users u WHERE u.tenant_id=? AND u.role='staff' AND u.is_active=1 AND COALESCE(u.work_type,'site')<>'internal' AND NOT EXISTS (SELECT 1 FROM staff_work_assignments a WHERE a.staff_id=u.id AND a.scope_type='site') AND NOT EXISTS (SELECT 1 FROM staff_communities sc WHERE sc.staff_id=u.id)");
    const ov=cfg.tenants?.[String(t.id)]||{};
    const overrides=['staff','company'].filter(k=>Array.isArray(ov[k]));
    const alerts=[];
    if(t.status!=='active') alerts.push({level:'muted',text:'公司已停用'});
    else{
      if(!owner) alerts.push({level:'warn',text:'沒有公司負責人帳號'});
      else if(!owner.is_active) alerts.push({level:'warn',text:'公司負責人帳號已停用'});
      if(!communities||placeholderCommunity) alerts.push({level:'warn',text:placeholderCommunity?'尚未建立正式社區（仍是預設社區）':'沒有啟用中的社區'});
      if(unassignedStaff) alerts.push({level:'warn',text:`${unassignedStaff} 位駐點人員未指派案場，登入後看不到工作目錄`});
      if(!lastLogin||new Date(lastLogin).getTime()<nowMs-30*day) alerts.push({level:'info',text:lastLogin?'超過 30 天無人登入':'尚無任何登入紀錄'});
      if(overrides.length&&!Array.isArray(ov._base?.staff)&&!Array.isArray(ov._base?.company)) alerts.push({level:'info',text:'有舊版目錄覆寫，建議到企業客製化重新儲存一次'});
    }
    return {id:t.id,name:t.name,code:t.code,status:t.status,created_at:t.created_at,staff,admins,communities,active7,submissions30,attendance7,last_login_at:lastLogin,owner,overrides,alerts};
  });
  const active=rows.filter(r=>r.status==='active');
  const sum=k=>active.reduce((a,r)=>a+Number(r[k]||0),0);
  res.json({generated_at:new Date().toISOString(),totals:{tenants:active.length,inactive_tenants:rows.length-active.length,staff:sum('staff'),admins:sum('admins'),communities:sum('communities'),active7:sum('active7'),submissions30:sum('submissions30'),attendance7:sum('attendance7'),alerts:active.reduce((a,r)=>a+r.alerts.filter(x=>x.level==='warn').length,0)},tenants:rows});
});

app.get('/api/admin/tenants',requireSuperAdmin,(req,res)=>{
  const rows=db.prepare(`SELECT t.*, (SELECT COUNT(*) FROM staff_users u WHERE u.tenant_id=t.id AND u.role='staff') staff_count, (SELECT COUNT(*) FROM staff_users u WHERE u.tenant_id=t.id AND u.role='company_admin') admin_count, (SELECT COUNT(*) FROM communities c WHERE c.tenant_id=t.id) community_count, (SELECT u.employee_id FROM staff_users u WHERE u.tenant_id=t.id AND u.role='company_admin' AND u.admin_level='owner' ORDER BY u.id LIMIT 1) admin_employee_id, (SELECT u.name FROM staff_users u WHERE u.tenant_id=t.id AND u.role='company_admin' AND u.admin_level='owner' ORDER BY u.id LIMIT 1) admin_name, (SELECT u.last_login_at FROM staff_users u WHERE u.tenant_id=t.id AND u.role='company_admin' AND u.admin_level='owner' ORDER BY u.id LIMIT 1) admin_last_login_at, (SELECT u.is_active FROM staff_users u WHERE u.tenant_id=t.id AND u.role='company_admin' AND u.admin_level='owner' ORDER BY u.id LIMIT 1) admin_is_active, (SELECT u.id FROM staff_users u WHERE u.tenant_id=t.id AND u.role='company_admin' AND u.admin_level='owner' ORDER BY u.id LIMIT 1) admin_id FROM tenants t ORDER BY CASE WHEN t.status='active' THEN 0 ELSE 1 END,t.id DESC`).all();
  for(const r of rows){r.login_mode=r.login_mode||'both';r.admin_mobile=r.admin_id?LI.mobileOf(r.admin_id):'';r.admin_locked=r.admin_id?!!db.prepare('SELECT locked_at FROM staff_users WHERE id=?').get(r.admin_id)?.locked_at:false;}
  res.json(rows);
});
app.post('/api/admin/tenants',requireSuperAdmin,(req,res)=>{
  const name=String(req.body?.name||'').trim(); const code=String(req.body?.code||'').trim().toLowerCase().replace(/[^a-z0-9_-]/g,'-');
  // 登入方式：新客戶預設只用手機登入（前端預設選 mobile）；沒帶這個欄位的舊呼叫維持員編或手機
  const loginMode=LI.MODES.includes(req.body?.login_mode)?req.body.login_mode:'both';
  const adminMobile=LI.normMobile(req.body?.admin_mobile);
  let adminEmployeeId=String(req.body?.admin_employee_id||'').trim(); const adminName=String(req.body?.admin_name||'').trim(); const adminPassword=String(req.body?.admin_password||'');
  if(adminMobile&&!LI.isMobile(adminMobile))return res.status(400).json({error:'負責人手機號碼格式不正確（例如 0912345678）'});
  if(loginMode==='mobile'){if(!adminMobile)return res.status(400).json({error:'手機登入的公司，請填寫負責人手機號碼'});if(!adminEmployeeId)adminEmployeeId='U0001';}
  if(!name||!adminEmployeeId||!adminName||adminPassword.length<4)return res.status(400).json({error:'請完整填寫公司名稱、公司管理員員編、姓名與至少 4 碼密碼'});
  if(code && db.prepare('SELECT id FROM tenants WHERE code=?').get(code))return res.status(400).json({error:'公司代碼已存在'});
  if(db.prepare('SELECT id FROM tenants WHERE name=?').get(name))return res.status(400).json({error:'已有同名公司。請直接使用既有公司，不要重新建立相同公司。'});
  const finalCode=code||`company-${Date.now()}`; const t=now(); const tx=db.transaction(()=>{
    const info=db.prepare('INSERT INTO tenants (name,code,status,created_at,updated_at,login_mode) VALUES (?,?,?,?,?,?)').run(name,finalCode,'active',t,t,loginMode);
    const tid=info.lastInsertRowid;
    // 新公司不建立目錄快照，直接繼承平台預設；需要企業客製時再由總後台另存覆寫。
    const p=db.makePassword(adminPassword); const u=db.prepare('INSERT INTO staff_users (employee_id,name,password_hash,password_salt,is_active,created_at,updated_at,role,tenant_id,admin_level) VALUES (?,?,?,?,1,?,?,?,?,?)').run(adminEmployeeId,adminName,p.hash,p.salt,t,t,'company_admin',tid,'owner');
    db.prepare('INSERT INTO communities (tenant_id,name,status,created_at,updated_at) VALUES (?,?,?,?,?)').run(tid,'請建立第一個社區','active',t,t);
    if(adminMobile)LI.saveMobile(tid,Number(u.lastInsertRowid),adminMobile);
    return {tenantId:tid,userId:u.lastInsertRowid,admin_employee_id:adminEmployeeId,login_mode:loginMode};
  });
  try{res.json({success:true,...tx()});}catch(e){res.status(500).json({error:'建立公司失敗，請確認資料是否重複'});}
});
app.put('/api/admin/tenants/:id',requireSuperAdmin,(req,res)=>{const id=Number(req.params.id);const t=db.prepare('SELECT * FROM tenants WHERE id=?').get(id);if(!t)return res.status(404).json({error:'找不到公司'});const name=String(req.body?.name||t.name).trim();const status=req.body?.status===undefined?t.status:(req.body.status?'active':'inactive');if(!name)return res.status(400).json({error:'公司名稱不可空白'});const mode=LI.MODES.includes(req.body?.login_mode)?req.body.login_mode:LI.loginMode(id);const ddl=req.body?.self_select_deadline===undefined?Number(t.self_select_deadline||0):Math.max(0,Math.min(28,Math.floor(Number(req.body.self_select_deadline)||0)));db.prepare('UPDATE tenants SET name=?,status=?,login_mode=?,self_select_deadline=?,updated_at=? WHERE id=?').run(name,status,mode,ddl,now(),id);let missing=0;if(mode==='mobile'){missing=db.prepare('SELECT id FROM staff_users WHERE tenant_id=? AND is_active=1').all(id).filter(u=>!LI.isMobile(LI.mobileOf(u.id))).length;}res.json({success:true,login_mode:mode,missing_mobile:missing});});
app.get('/api/admin/tenants/:id/admin',requireSuperAdmin,(req,res)=>{const id=Number(req.params.id);const u=db.prepare("SELECT id,employee_id,name,is_active,last_login_at,created_at,admin_level FROM staff_users WHERE tenant_id=? AND role='company_admin' AND admin_level='owner' ORDER BY id LIMIT 1").get(id);if(!u)return res.status(404).json({error:'找不到公司負責人'});res.json({admin:u,password_viewable:false});});
app.get('/api/admin/tenants/:id/admins',requireSuperAdmin,(req,res)=>{const id=Number(req.params.id);const rows=db.prepare("SELECT id,employee_id,name,is_active,last_login_at,created_at,updated_at,admin_level FROM staff_users WHERE tenant_id=? AND role='company_admin' ORDER BY admin_level='owner' DESC,id").all(id);res.json(rows);});
app.post('/api/admin/tenants/:id/admins',requireSuperAdmin,(req,res)=>{const tenantIdValue=Number(req.params.id);const tenant=db.prepare('SELECT id,status FROM tenants WHERE id=?').get(tenantIdValue);if(!tenant)return res.status(404).json({error:'找不到公司'});let employeeId=String(req.body?.employee_id||'').trim();if(!employeeId&&LI.loginMode(tenantIdValue)==='mobile')employeeId=LI.autoEmployeeId(tenantIdValue);const name=String(req.body?.name||'').trim();const password=String(req.body?.password||'');if(!employeeId||!name||password.length<4)return res.status(400).json({error:'請填寫員編、姓名，且密碼至少 4 碼'});const mchk=LI.checkForAccount(tenantIdValue,req.body?.mobile,req.body,{requireForMode:true});if(mchk)return res.status(mchk.status).json(mchk.body);if(db.prepare('SELECT id FROM staff_users WHERE tenant_id=? AND employee_id=?').get(tenantIdValue,employeeId))return res.status(400).json({error:'這家公司已經有相同員編'});const p=db.makePassword(password);const t=now();const info=db.prepare('INSERT INTO staff_users (employee_id,name,password_hash,password_salt,is_active,created_at,updated_at,role,tenant_id,admin_level) VALUES (?,?,?,?,1,?,?,?,?,?)').run(employeeId,name,p.hash,p.salt,t,t,'company_admin',tenantIdValue,'admin');LI.saveMobile(tenantIdValue,Number(info.lastInsertRowid),req.body?.mobile);res.json({success:true,id:info.lastInsertRowid,employee_id:employeeId});});
app.put('/api/admin/company-admins/:id',requireSuperAdmin,(req,res)=>{const id=Number(req.params.id);const u=db.prepare("SELECT * FROM staff_users WHERE id=? AND role='company_admin'").get(id);if(!u)return res.status(404).json({error:'找不到公司管理員'});const name=String(req.body?.name||u.name).trim();const active=req.body?.is_active===undefined?!!u.is_active:!!req.body.is_active;const password=String(req.body?.password||'');if(!name)return res.status(400).json({error:'姓名不可空白'});if(u.admin_level==='owner'&&!active)return res.status(400).json({error:'公司負責人不能由這裡停用，請先指定新的負責人'});const t=now();if(password){if(password.length<4)return res.status(400).json({error:'新密碼至少 4 碼'});const p=db.makePassword(password);db.prepare('UPDATE staff_users SET name=?,is_active=?,password_hash=?,password_salt=?,updated_at=? WHERE id=?').run(name,active?1:0,p.hash,p.salt,t,id);}else db.prepare('UPDATE staff_users SET name=?,is_active=?,updated_at=? WHERE id=?').run(name,active?1:0,t,id);res.json({success:true});});
app.post('/api/admin/tenants/:id/admin/reset-password',requireSuperAdmin,(req,res)=>{const id=Number(req.params.id);let password=String(req.body?.password||'');if(!password){const A='ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';password=Array.from(crypto.randomBytes(10),b=>A[b%A.length]).join('');}else if(password.length<8)return res.status(400).json({error:'新密碼至少 8 碼'});const u=db.prepare("SELECT id FROM staff_users WHERE tenant_id=? AND role='company_admin' AND admin_level='owner' ORDER BY id LIMIT 1").get(id);if(!u)return res.status(404).json({error:'找不到公司負責人'});const p=db.makePassword(password);db.prepare("UPDATE staff_users SET password_hash=?,password_salt=?,must_change_password=1,failed_logins=0,locked_at='',updated_at=? WHERE id=?").run(p.hash,p.salt,now(),u.id);try{db.prepare('DELETE FROM trusted_devices WHERE user_key=?').run(`s${u.id}`);}catch(e){}res.json({success:true,temp_password:password});});

app.get('/api/admin/platform-rules',requireSuperAdmin,(req,res)=>{
  res.json({scope:'platform',rules:readPlatformRules()});
});
app.put('/api/admin/platform-rules',requireSuperAdmin,(req,res)=>{
  try{
    const body=req.body&&typeof req.body==='object'?req.body:{};
    const s=body.schedule&&typeof body.schedule==='object'?body.schedule:{};
    const max=Math.max(1,Math.min(31,Number(s.max_consecutive||6)));
    const overflow=['auto_reschedule','warn_only','block_generation'].includes(String(s.overflow_action))?String(s.overflow_action):'auto_reschedule';
    const a=body.attendance&&typeof body.attendance==='object'?body.attendance:{};
    const next={schedule:{
      max_consecutive:max,
      cross_month_check:body.schedule?.cross_month_check!==false,
      overflow_action:overflow,
      holiday_source:'taiwan_government_calendar',
      security:{rest_days:Math.max(0,Math.min(31,Number(s.security?.rest_days??6))),self_select_days:Math.max(0,Math.min(31,Number(s.security?.self_select_days??2))),max_consecutive:Math.max(1,Math.min(31,Number(s.security?.max_consecutive??max))),shift:['day','night'].includes(String(s.security?.shift))?String(s.security.shift):'day'},
      mobile:{rest_days:Math.max(0,Math.min(31,Number(s.mobile?.rest_days??6))),self_select_days:Math.max(0,Math.min(31,Number(s.mobile?.self_select_days??2))),max_consecutive:Math.max(1,Math.min(31,Number(s.mobile?.max_consecutive??max)))},
      admin:{manager:{mode:['red_holiday','rotation','fixed_monthly'].includes(String(s.admin?.manager?.mode))?String(s.admin.manager.mode):'red_holiday',rest_days:Math.max(0,Math.min(31,Number(s.admin?.manager?.rest_days??8)))},secretary:{mode:['red_holiday','rotation','fixed_monthly'].includes(String(s.admin?.secretary?.mode))?String(s.admin.secretary.mode):'rotation',rest_days:Math.max(0,Math.min(31,Number(s.admin?.secretary?.rest_days??8)))}}
    },attendance:{
      enabled:a.enabled!==false, gps_checkin_enabled:a.gps_checkin_enabled!==false,
      default_checkin_radius_m:Math.max(20,Math.min(1000,Number(a.default_checkin_radius_m??100))),
      max_gps_accuracy_m:Math.max(10,Math.min(500,Number(a.max_gps_accuracy_m??150))),
      patrol_enabled:a.patrol_enabled!==false, patrol_qr_enabled:a.patrol_qr_enabled!==false,
      patrol_qr_radius_m:Math.max(5,Math.min(200,Number(a.patrol_qr_radius_m??30))),
      gps_log_enabled:a.gps_log_enabled!==false, offline_queue_enabled:a.offline_queue_enabled!==false, offline_sync_enabled:a.offline_sync_enabled!==false
    }};
    const saved=writePlatformRules(next,`super_admin:${ADMIN_USER}`);
    res.json({success:true,rules:saved});
  }catch(e){res.status(400).json({error:e.message||'平台規則儲存失敗'});}
});
app.get('/api/admin/platform-rules/history',requireSuperAdmin,(req,res)=>{
  let history=[];try{if(fs.existsSync(PLATFORM_RULES_HISTORY_PATH)) history=JSON.parse(fs.readFileSync(PLATFORM_RULES_HISTORY_PATH,'utf-8'));}catch{}
  res.json({history:Array.isArray(history)?history:[]});
});

app.get('/api/admin/submissions',requireSuperAdmin,(req,res)=>{
  const rows=db.prepare(`SELECT s.id,s.created_at,s.updated_at,s.employee_id,s.employee_name,s.tenant_id,s.community_id,s.data,COALESCE(s.form_type,'manager') form_type,t.name tenant_name,c.name community_name FROM submissions s LEFT JOIN tenants t ON t.id=s.tenant_id LEFT JOIN communities c ON c.id=s.community_id ORDER BY s.id DESC`).all();
  res.json({submissions:rows.map(r=>({...r,data:JSON.parse(r.data)})),questions:readQuestions(),forms:{manager:handover.readForm('manager'),secretary:handover.readForm('secretary')}});
});
app.delete('/api/admin/submissions/:id',requireSuperAdmin,(req,res)=>{db.prepare('DELETE FROM submissions WHERE id=?').run(req.params.id);res.json({success:true});});
app.get('/api/admin/questions',requireSuperAdmin,(req,res)=>res.json(readQuestions()));
app.put('/api/admin/questions',requireSuperAdmin,(req,res)=>{const list=req.body;if(!Array.isArray(list))return res.status(400).json({error:'格式錯誤'});const config=readFormConfig();config.questions=list;writeFormConfig(config);res.json({success:true});});
app.get('/api/admin/form-config',requireSuperAdmin,(req,res)=>res.json(readFormConfig()));
app.put('/api/admin/form-config',requireSuperAdmin,(req,res)=>{try{handover.writeForm('manager',req.body);res.json({success:true});}catch(err){res.status(err.status||500).json({error:err.status?err.message:'儲存失敗'});}});

// 總後臺可查看全部帳號，但一般公司管理操作應在公司後台進行
app.get('/api/admin/staff',requireSuperAdmin,(req,res)=>{const rows=db.prepare(`SELECT u.id,u.employee_id,u.name,u.is_active,u.role,u.tenant_id,u.created_at,u.updated_at,t.name tenant_name FROM staff_users u LEFT JOIN tenants t ON t.id=u.tenant_id ORDER BY u.tenant_id,u.role DESC,u.employee_id`).all();res.json(rows);});
app.put('/api/admin/staff/:id',requireSuperAdmin,(req,res)=>{const id=Number(req.params.id);const user=db.prepare('SELECT * FROM staff_users WHERE id=?').get(id);if(!user)return res.status(404).json({error:'找不到人員'});const name=String(req.body?.name||user.name).trim();const active=req.body?.is_active===undefined?!!user.is_active:!!req.body.is_active;const role=req.body?.role||user.role||'staff';const tenantIdValue=req.body?.tenant_id===null?null:(req.body?.tenant_id===undefined?user.tenant_id:Number(req.body.tenant_id));const password=String(req.body?.password||'');if(!name)return res.status(400).json({error:'姓名不可空白'});if(!['staff','company_admin'].includes(role))return res.status(400).json({error:'角色不正確'});if(role==='company_admin'&&!tenantIdValue)return res.status(400).json({error:'公司管理員必須隸屬一家公司'});const t=now();if(password){if(password.length<4)return res.status(400).json({error:'新密碼至少 4 碼'});const p=db.makePassword(password);db.prepare('UPDATE staff_users SET name=?,is_active=?,role=?,tenant_id=?,password_hash=?,password_salt=?,updated_at=? WHERE id=?').run(name,active?1:0,role,tenantIdValue,p.hash,p.salt,t,id);}else db.prepare('UPDATE staff_users SET name=?,is_active=?,role=?,tenant_id=?,updated_at=? WHERE id=?').run(name,active?1:0,role,tenantIdValue,t,id);res.json({success:true});});
app.delete('/api/admin/staff/:id',requireSuperAdmin,(req,res)=>{const id=Number(req.params.id);const u=db.prepare('SELECT * FROM staff_users WHERE id=?').get(id);if(!u)return res.status(404).json({error:'找不到人員'});db.prepare('DELETE FROM staff_users WHERE id=?').run(id);db.prepare('DELETE FROM drafts WHERE employee_id=? AND tenant_id=?').run(u.employee_id,u.tenant_id);res.json({success:true});});

// ===== 公司管理後台 =====
app.get('/api/company/branding',requireCompanyAdmin,(req,res)=>{const row=getTenant(req);if(!row)return res.status(404).json({error:'找不到公司'});res.json(sanitizeBranding(row));});
app.get('/api/staff/branding',requireStaffFiller,(req,res)=>{const row=getTenant(req);if(!row)return res.status(404).json({error:'找不到公司'});res.json(sanitizeBranding(row));});
app.get('/api/staff/ui-copy',requireStaff,(req,res)=>{const row=getTenant(req);if(!row)return res.status(404).json({error:'找不到公司'});res.json({copy:readStaffUiCopy(row.id)});});
app.get('/api/company/session',requireCompanyAdmin,(req,res)=>{const u=getUser(req);res.json({loggedIn:true,entry:req.session.entry||'company',user:{must_change_password:!!u.must_change_password,employee_id:u.employee_id,name:u.name,admin_level:u.admin_level||'staff',role:u.role,work_type:u.work_type||'internal',permissions:effectivePermissions(u),job_categories:getJobCategories(u)},tenant:getTenant(req)});});
app.get('/api/company/admins',requireCompanyAdmin,requireCompanyPermission('manage-staff'),(req,res)=>{const rows=db.prepare("SELECT id,employee_id,name,is_active,admin_level,last_login_at,created_at,updated_at FROM staff_users WHERE tenant_id=? AND role='company_admin' ORDER BY admin_level='owner' DESC,id").all(tenantId(req));res.json({admins:rows,current_user_id:getUser(req).id,current_admin_level:getUser(req).admin_level||'admin'});});
app.post('/api/company/admins',requireCompanyAdmin,requireCompanyPermission('manage-staff'),(req,res)=>{const me=getUser(req);if((me.admin_level||'admin')!=='owner')return res.status(403).json({error:'只有公司負責人可以新增公司管理員。一般公司管理員仍可開通總務、會計等一般人員帳號。'});let employeeId=String(req.body?.employee_id||'').trim();if(!employeeId&&LI.loginMode(tenantId(req))==='mobile')employeeId=LI.autoEmployeeId(tenantId(req));const name=String(req.body?.name||'').trim();const password=String(req.body?.password||'');if(!employeeId||!name||password.length<4)return res.status(400).json({error:'請填寫員編、姓名，且密碼至少 4 碼'});const mchk=LI.checkForAccount(tenantId(req),req.body?.mobile,req.body,{requireForMode:true});if(mchk)return res.status(mchk.status).json(mchk.body);if(db.prepare('SELECT id FROM staff_users WHERE tenant_id=? AND employee_id=?').get(tenantId(req),employeeId))return res.status(400).json({error:'這家公司已經有相同員編'});const p=db.makePassword(password);const t=now();const info=db.prepare('INSERT INTO staff_users (employee_id,name,password_hash,password_salt,is_active,created_at,updated_at,role,tenant_id,admin_level) VALUES (?,?,?,?,1,?,?,?,?,?)').run(employeeId,name,p.hash,p.salt,t,t,'company_admin',tenantId(req),'admin');LI.saveMobile(tenantId(req),Number(info.lastInsertRowid),req.body?.mobile);res.json({success:true,id:info.lastInsertRowid,employee_id:employeeId});});
app.put('/api/company/admins/:id',requireCompanyAdmin,requireCompanyPermission('manage-staff'),(req,res)=>{const me=getUser(req);if((me.admin_level||'admin')!=='owner')return res.status(403).json({error:'只有公司負責人可以管理其他公司管理員'});const id=Number(req.params.id);const u=db.prepare("SELECT * FROM staff_users WHERE id=? AND tenant_id=? AND role='company_admin'").get(id,tenantId(req));if(!u)return res.status(404).json({error:'找不到公司管理員'});const name=String(req.body?.name||u.name).trim();const active=req.body?.is_active===undefined?!!u.is_active:!!req.body.is_active;const password=String(req.body?.password||'');if(!name)return res.status(400).json({error:'姓名不可空白'});if(u.admin_level==='owner'&&!active)return res.status(400).json({error:'不能停用公司負責人'});const t=now();if(password){if(password.length<4)return res.status(400).json({error:'新密碼至少 4 碼'});const p=db.makePassword(password);db.prepare('UPDATE staff_users SET name=?,is_active=?,password_hash=?,password_salt=?,updated_at=? WHERE id=? AND tenant_id=?').run(name,active?1:0,p.hash,p.salt,t,id,tenantId(req));}else db.prepare('UPDATE staff_users SET name=?,is_active=?,updated_at=? WHERE id=? AND tenant_id=?').run(name,active?1:0,t,id,tenantId(req));res.json({success:true});});
app.get('/api/company/staff',requireCompanyAdmin,requireCompanyPermission('manage-staff'),(req,res)=>{const rows=db.prepare(`SELECT id,employee_id,name,is_active,role,admin_level,position,job_category,job_level,work_type,job_categories_json,permission_json,person_uid,person_status,locked_at,failed_logins,created_at,updated_at FROM staff_users WHERE tenant_id=? ORDER BY role DESC,admin_level='owner' DESC,is_active DESC,employee_id`).all(tenantId(req));res.json(rows.map(r=>({...r,permissions:effectivePermissions(r),job_categories:getJobCategories(r)})));});
app.post('/api/company/staff',requireCompanyAdmin,requireCompanyPermission('manage-staff'),(req,res)=>{let employeeId=String(req.body?.employee_id||'').trim();if(!employeeId&&LI.loginMode(tenantId(req))==='mobile')employeeId=LI.autoEmployeeId(tenantId(req));const mchk=LI.checkForAccount(tenantId(req),req.body?.mobile,req.body,{requireForMode:true});if(mchk)return res.status(mchk.status).json(mchk.body);const name=String(req.body?.name||'').trim();const password=String(req.body?.password||'');const workType=['site','internal','hybrid'].includes(req.body?.work_type)?req.body.work_type:'site';const jobCategories=Array.isArray(req.body?.job_categories)?req.body.job_categories.map(String).filter(Boolean):String(req.body?.job_category||'').trim()?[String(req.body.job_category).trim()]:[];const jobLevel=String(req.body?.job_level||'').trim();const permissions=guardSensitivePermissions(getUser(req),Array.isArray(req.body?.permissions)?req.body.permissions.map(String).filter(Boolean):STAFF_PERMISSION_DEFAULTS.slice(),[]);const communityIds=Array.isArray(req.body?.community_ids)?req.body.community_ids.map(Number).filter(Boolean):[];if(!employeeId)return res.status(400).json({error:'請填寫員編。'});if(!name)return res.status(400).json({error:'請填寫姓名。姓名不限制字數。'});if(password.length<4)return res.status(400).json({error:`初始密碼至少 4 碼，目前收到 ${password.length} 碼。`});if(!jobCategories.length)return res.status(400).json({error:'至少選擇一個職務類別'});if(!jobLevel)return res.status(400).json({error:'請選擇職務位階'});if(workType!=='internal'&&!communityIds.length)return res.status(400).json({error:'駐點／兼任駐點人員至少要勾選一個案場'});if(db.prepare('SELECT id FROM staff_users WHERE tenant_id=? AND employee_id=?').get(tenantId(req),employeeId))return res.status(400).json({error:'這家公司目前已有相同員編的啟用帳號'});const valid=new Set(db.prepare("SELECT id FROM communities WHERE tenant_id=? AND status='active'").all(tenantId(req)).map(x=>x.id));if(communityIds.some(x=>!valid.has(x)))return res.status(400).json({error:'包含不屬於本公司的啟用案場'});const p=db.makePassword(password);const t=now();const position=`${jobLevel}${jobCategories.length?'｜'+jobCategories.join('、'):''}`;const info=db.prepare('INSERT INTO staff_users (employee_id,name,password_hash,password_salt,is_active,created_at,updated_at,role,tenant_id,position,work_type,job_category,job_level,job_categories_json,permission_json,person_uid,person_status) VALUES (?,?,?,?,1,?,?,?,?,?,?,?,?,?,?,?,?)').run(employeeId,name,p.hash,p.salt,t,t,'staff',tenantId(req),position,workType,jobCategories[0],jobLevel,JSON.stringify(jobCategories),JSON.stringify(permissions),'P'+String(Date.now()),'active');syncWorkAssignments(info.lastInsertRowid,tenantId(req),workType,communityIds,jobCategories,jobLevel,permissions);LI.saveMobile(tenantId(req),Number(info.lastInsertRowid),req.body?.mobile);try{db.prepare('UPDATE staff_users SET must_change_password=1 WHERE id=?').run(info.lastInsertRowid);}catch{}res.json({success:true,id:info.lastInsertRowid,employee_id:employeeId});});
app.put('/api/company/staff/:id',requireCompanyAdmin,requireCompanyPermission('manage-staff'),(req,res)=>{const id=Number(req.params.id);const u=db.prepare('SELECT * FROM staff_users WHERE id=? AND tenant_id=?').get(id,tenantId(req));if(!u)return res.status(404).json({error:'找不到人員'});if(u.role==='company_admin'&&u.id!==getUser(req).id)return res.status(400).json({error:'公司管理員請由公司負責人管理'});const name=String(req.body?.name||u.name).trim();const active=req.body?.is_active===undefined?!!u.is_active:!!req.body.is_active;const password=String(req.body?.password||'');const workType=['site','internal','hybrid'].includes(req.body?.work_type)?req.body.work_type:(u.work_type||'site');const jobCategories=Array.isArray(req.body?.job_categories)?req.body.job_categories.map(String).filter(Boolean):String(req.body?.job_category||u.job_category||'').trim()?[String(req.body?.job_category||u.job_category).trim()]:getJobCategories(u);const jobLevel=String(req.body?.job_level===undefined?(u.job_level||''):req.body.job_level).trim();const permissions=guardSensitivePermissions(getUser(req),Array.isArray(req.body?.permissions)?req.body.permissions.map(String).filter(Boolean):parsePermissions(u),parsePermissions(u));const communityIds=Array.isArray(req.body?.community_ids)?req.body.community_ids.map(Number).filter(Boolean):getSiteAssignments(u).map(x=>Number(x.community_id)).filter(Boolean);if(!name)return res.status(400).json({error:'姓名不可空白'});if(!jobCategories.length)return res.status(400).json({error:'至少選擇一個職務類別'});if(!jobLevel)return res.status(400).json({error:'請選擇職務位階'});if(workType!=='internal'&&!communityIds.length)return res.status(400).json({error:'駐點／兼任駐點人員至少要勾選一個案場'});const valid=new Set(db.prepare("SELECT id FROM communities WHERE tenant_id=? AND status='active'").all(tenantId(req)).map(x=>x.id));if(communityIds.some(x=>!valid.has(x)))return res.status(400).json({error:'包含不屬於本公司的啟用案場'});const position=`${jobLevel}｜${jobCategories.join('、')}`;const t=now();if(password){if(password.length<4)return res.status(400).json({error:'新密碼至少 4 碼'});const p=db.makePassword(password);db.prepare("UPDATE staff_users SET name=?,is_active=?,password_hash=?,password_salt=?,position=?,work_type=?,job_category=?,job_level=?,job_categories_json=?,permission_json=?,person_status='active',updated_at=? WHERE id=? AND tenant_id=?").run(name,active?1:0,p.hash,p.salt,position,workType,jobCategories[0],jobLevel,JSON.stringify(jobCategories),JSON.stringify(permissions),t,id,tenantId(req));}else db.prepare("UPDATE staff_users SET name=?,is_active=?,position=?,work_type=?,job_category=?,job_level=?,job_categories_json=?,permission_json=?,person_status='active',updated_at=? WHERE id=? AND tenant_id=?").run(name,active?1:0,position,workType,jobCategories[0],jobLevel,JSON.stringify(jobCategories),JSON.stringify(permissions),t,id,tenantId(req));syncWorkAssignments(id,tenantId(req),workType,communityIds,jobCategories,jobLevel,permissions);res.json({success:true});});
app.post('/api/company/staff/:id/status',requireCompanyAdmin,requireCompanyPermission('manage-staff'),(req,res)=>{const id=Number(req.params.id);const u=db.prepare('SELECT * FROM staff_users WHERE id=? AND tenant_id=?').get(id,tenantId(req));if(!u||u.role==='company_admin'&&u.admin_level==='owner')return res.status(404).json({error:'找不到可異動的人員'});if(u.role==='company_admin'&&(getUser(req).admin_level||'admin')!=='owner')return res.status(403).json({error:'只有公司負責人可以處理其他公司管理員的離職、停用或黑名單。'});const status=String(req.body?.status||'').trim();if(!['active','disabled','left','blacklist'].includes(status))return res.status(400).json({error:'人員狀態不正確'});if(status==='disabled'){db.prepare("UPDATE staff_users SET is_active=0,person_status='disabled',updated_at=? WHERE id=? AND tenant_id=?").run(now(),id,tenantId(req));return res.json({success:true,action:'disabled'});}if(status==='active'){db.prepare("UPDATE staff_users SET is_active=1,person_status='active',updated_at=? WHERE id=? AND tenant_id=?").run(now(),id,tenantId(req));return res.json({success:true,action:'active'});}const snapshot={employee_id:u.employee_id,name:u.name,work_type:u.work_type,job_categories:getJobCategories(u),job_level:u.job_level,permissions:parsePermissions(u),communities:getSiteAssignments(u).map(x=>({id:x.community_id,name:x.community_name})),archived_from_account_id:u.id};db.prepare('INSERT INTO staff_person_archive (person_uid,tenant_id,employee_id,name,person_status,archived_at,archived_by_staff_id,snapshot_json) VALUES (?,?,?,?,?,?,?,?)').run(u.person_uid||('P'+String(u.id).padStart(8,'0')),tenantId(req),u.employee_id,u.name,status,now(),getUser(req).id,JSON.stringify(snapshot));db.prepare('DELETE FROM staff_users WHERE id=? AND tenant_id=?').run(id,tenantId(req));return res.json({success:true,action:'archived_deleted_account'});});
app.get('/api/company/personnel-archive',requireCompanyAdmin,requireCompanyPermission('manage-staff'),(req,res)=>{const status=String(req.query?.status||'').trim();const rows=status?db.prepare('SELECT * FROM staff_person_archive WHERE tenant_id=? AND person_status=? ORDER BY archived_at DESC').all(tenantId(req),status):db.prepare('SELECT * FROM staff_person_archive WHERE tenant_id=? ORDER BY archived_at DESC').all(tenantId(req));res.json(rows.map(r=>({...r,snapshot:JSON.parse(r.snapshot_json||'{}')})));});
app.delete('/api/company/staff/:id',requireCompanyAdmin,(req,res)=>res.status(400).json({error:'請使用「停用」、「離職」或「黑名單」處理人員狀態；離職與黑名單會封存人事資料並刪除登入帳號。'}));

app.get('/api/company/communities',requireCompanyAdmin,requireCompanyPermission('manage-communities'),(req,res)=>res.json(db.prepare('SELECT * FROM communities WHERE tenant_id=? ORDER BY status DESC,name').all(tenantId(req))));
app.post('/api/company/communities',requireCompanyAdmin,requireCompanyPermission('manage-communities'),(req,res)=>{const name=String(req.body?.name||'').trim();if(!name)return res.status(400).json({error:'社區名稱不可空白'});const t=now();const tx=db.transaction(()=>{const info=db.prepare('INSERT INTO communities (tenant_id,name,status,created_at,updated_at) VALUES (?,?,?,?,?)').run(tenantId(req),name,'active',t,t);const cid=Number(info.lastInsertRowid);db.prepare('UPDATE communities SET main_address=? WHERE id=?').run(String(req.body?.main_address||'').trim().slice(0,120),cid);const pr=schedulePlatformRules();
  const defaults={admin:{manager:{mode:pr.admin.manager.mode,rest_days:pr.admin.manager.rest_days,red_dates:[]},secretary:{mode:pr.admin.secretary.mode,rest_days:pr.admin.secretary.rest_days,red_dates:[]}},security:{...pr.security},mobile:{...pr.mobile}};for(const [category,config] of Object.entries(defaults))db.prepare('INSERT INTO schedule_rules (tenant_id,community_id,category,config_json,created_at,updated_at) VALUES (?,?,?,?,?,?) ON CONFLICT(tenant_id,community_id,category) DO UPDATE SET config_json=excluded.config_json,updated_at=excluded.updated_at').run(tenantId(req),cid,category,JSON.stringify(config),t,t);return cid;});try{const id=tx();retirePlaceholderCommunity(tenantId(req));res.json({success:true,id});}catch(e){res.status(500).json({error:'新增社區失敗，請稍後再試。'});}});
// 建立公司時系統先放一個「請建立第一個社區」；公司建好真正的社區後，就把它收掉，不再出現在各處的社區選單。
// 只有完全沒有資料掛在上面才刪除；若已經有人用過（排班、交接等），就保留不動。
function retirePlaceholderCommunity(tid){
  try{
    const ph=db.prepare("SELECT * FROM communities WHERE tenant_id=? AND name='請建立第一個社區' AND status='active'").all(tid);
    if(!ph.length)return;
    if(!db.prepare("SELECT 1 FROM communities WHERE tenant_id=? AND status='active' AND name<>'請建立第一個社區'").get(tid))return;
    const tables=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT IN ('communities','schedule_rules')").all().map(r=>r.name).filter(n=>{try{return db.prepare(`PRAGMA table_info("${n}")`).all().some(c=>c.name==='community_id');}catch{return false;}});
    for(const c of ph){
      const used=tables.some(n=>{try{return !!db.prepare(`SELECT 1 FROM "${n}" WHERE community_id=? LIMIT 1`).get(c.id);}catch{return false;}});
      if(used)continue; // 已經有人把它當成正式社區在用：不動
      db.transaction(()=>{db.prepare('DELETE FROM schedule_rules WHERE community_id=?').run(c.id);db.prepare('DELETE FROM communities WHERE id=?').run(c.id);})();
    }
  }catch(e){console.warn('[placeholder community]',e.message);}
}
try{for(const t of db.prepare('SELECT id FROM tenants').all())retirePlaceholderCommunity(t.id);}catch(e){}
app.put('/api/company/communities/:id',requireCompanyAdmin,requireCompanyPermission('manage-communities'),(req,res)=>{const id=Number(req.params.id);const c=db.prepare('SELECT * FROM communities WHERE id=? AND tenant_id=?').get(id,tenantId(req));if(!c)return res.status(404).json({error:'找不到社區'});const name=String(req.body?.name||c.name).trim();const status=req.body?.status===undefined?c.status:(req.body.status?'active':'inactive');if(!name)return res.status(400).json({error:'社區名稱不可空白'});db.prepare('UPDATE communities SET name=?,status=?,updated_at=? WHERE id=? AND tenant_id=?').run(name,status,now(),id,tenantId(req));if(req.body?.main_address!==undefined)db.prepare('UPDATE communities SET main_address=? WHERE id=?').run(String(req.body.main_address||'').trim().slice(0,120),id);res.json({success:true});});
app.get('/api/company/staff/:id/communities',requireCompanyAdmin,requireCompanyPermission('manage-staff'),(req,res)=>{const id=Number(req.params.id);const u=db.prepare('SELECT id FROM staff_users WHERE id=? AND tenant_id=?').get(id,tenantId(req));if(!u)return res.status(404).json({error:'找不到人員'});const rows=db.prepare('SELECT c.id,c.name,c.status,CASE WHEN sc.staff_id IS NULL THEN 0 ELSE 1 END assigned FROM communities c LEFT JOIN staff_communities sc ON sc.community_id=c.id AND sc.staff_id=? WHERE c.tenant_id=? ORDER BY c.name').all(id,tenantId(req));res.json(rows);});
app.put('/api/company/staff/:id/communities',requireCompanyAdmin,requireCompanyPermission('manage-staff'),(req,res)=>{const id=Number(req.params.id);const u=db.prepare("SELECT * FROM staff_users WHERE id=? AND tenant_id=?").get(id,tenantId(req));if(!u)return res.status(404).json({error:'找不到人員'});if(u.role==='company_admin')return res.status(400).json({error:'公司管理員不需要設定社區權限'});const ids=Array.isArray(req.body?.community_ids)?req.body.community_ids.map(Number).filter(Boolean):[];const valid=new Set(db.prepare('SELECT id FROM communities WHERE tenant_id=?').all(tenantId(req)).map(x=>x.id));if(ids.some(x=>!valid.has(x)))return res.status(400).json({error:'包含不屬於本公司的社區'});const cats=getJobCategories(u),perms=parsePermissions(u);const tx=db.transaction(()=>{db.prepare('DELETE FROM staff_communities WHERE staff_id=?').run(id);const ins=db.prepare('INSERT INTO staff_communities (staff_id,community_id) VALUES (?,?)');for(const cid of ids)ins.run(id,cid);});tx();syncWorkAssignments(id,tenantId(req),u.work_type==='internal'?'internal':(u.work_type==='hybrid'?'hybrid':'site'),ids,cats,u.job_level||'',perms);res.json({success:true});});
// 公司端可看的社區範圍：區域督導只看自己負責區域的社區；老闆、總經理、部門主管（例如物業主管）、公司管理員看全部
function companyCommunityScope(u){
  if(!u||u.role==='company_admin')return null;
  let m=null;try{m=orgApi?.memberInfo(u);}catch{}
  if(m?.kind!=='region')return null;
  const regs=(m.regions||[]).map(Number).filter(Boolean);if(!regs.length)return new Set();
  return new Set(db.prepare(`SELECT id FROM communities WHERE tenant_id=? AND region_id IN (${regs.map(()=>'?').join(',')})`).all(u.tenant_id,...regs).map(r=>r.id));
}
app.get('/api/company/submissions',requireCompanyAdmin,requireCompanyPermission('view-submissions'),(req,res)=>{const rows=db.prepare(`SELECT s.id,s.created_at,s.updated_at,s.employee_id,s.employee_name,s.community_id,s.data,COALESCE(s.form_type,'manager') form_type,c.name community_name FROM submissions s LEFT JOIN communities c ON c.id=s.community_id WHERE s.tenant_id=? ORDER BY s.id DESC`).all(tenantId(req)).filter(r=>{const sc=companyCommunityScope(getUser(req));return !sc||sc.has(Number(r.community_id));});res.json({submissions:rows.map(r=>({...r,data:JSON.parse(r.data)})),questions:readQuestions(),forms:{manager:handover.readForm('manager'),secretary:handover.readForm('secretary')}});});
// ===== 案場 SOP／智慧分流 =====
function cleanSopCategory(v){const s=String(v||'').trim();return ['行政','勤務','應變','案場注意事項'].includes(s)?s:'行政';}
function cleanSopScope(v){return String(v||'')==='community'?'community':'company_basic';}
function parseSopCommunityIds(v){return Array.isArray(v)?[...new Set(v.map(Number).filter(Boolean))]:[];}
function parseSopTargetJobs(v){return Array.isArray(v)?[...new Set(v.map(x=>String(x||'').trim()).filter(Boolean))]:[];}
function parseSopTargetJobsJson(v){try{return parseSopTargetJobs(JSON.parse(v||'[]'));}catch{return [];}}
function getSopCommunityIds(sopId){return db.prepare('SELECT community_id FROM sop_communities WHERE sop_id=? ORDER BY community_id').all(sopId).map(x=>Number(x.community_id));}
function getSopTargetJobs(sop){return parseSopTargetJobsJson(sop?.target_jobs_json);}
function getUserSiteCommunityIds(u){return getSiteAssignments(u).map(x=>Number(x.community_id)).filter(Boolean);}
function isSiteManager(u){
  if(!u||u.role==='company_admin')return false;
  // 已設定組織職位：依職位類型判斷（職位名稱可能是「總幹事」等自訂名稱）
  try{const o=orgApi?.memberInfo(u);if(o)return ['site_manager','region'].includes(o.kind);}catch{}
  const hasManagerText=(v)=>String(v||'').trim().includes('經理');
  const jobs=getJobCategories(u);
  const level=String(u.job_level||'').trim();
  const position=String(u.position||'').trim();
  const category=String(u.job_category||'').trim();
  // 只要人員身分是「經理」即可使用案場 SOP 上傳；身分可能存在人員本身或派駐案場的職務資料。
  if(hasManagerText(level)||jobs.some(hasManagerText)||hasManagerText(position)||hasManagerText(category)) return true;
  try{
    return getSiteAssignments(u).some(a=>hasManagerText(a?.job_level)||(Array.isArray(a?.job_categories)&&a.job_categories.some(hasManagerText)));
  }catch{return false;}
}
function canManagerUploadSop(u){
  // 經理身分本身就是上傳權限，不再額外要求 SOP menu permission；SOP 頁面能開啟即可看到上傳入口。
  return isSiteManager(u);
}
function sopTargetMatchesUser(sop,u){
  const targets=getSopTargetJobs(sop); if(!targets.length||targets.includes('全部'))return true;
  const jobs=getJobCategories(u); const level=String(u.job_level||'');
  return targets.some(t=>t===level||jobs.includes(t));
}
function sopRowsForTenant(tid,category=''){
  const params=[tid]; let sql=`SELECT s.*,COUNT(sc.community_id) AS community_count FROM sops s LEFT JOIN sop_communities sc ON sc.sop_id=s.id WHERE s.tenant_id=?`;
  if(['行政','勤務','應變','案場注意事項'].includes(category)){sql+=' AND s.category=?';params.push(category);}
  return db.prepare(sql+` GROUP BY s.id ORDER BY CASE s.scope_type WHEN 'company_basic' THEN 0 ELSE 1 END,CASE s.category WHEN '應變' THEN 0 WHEN '行政' THEN 1 WHEN '勤務' THEN 2 ELSE 3 END,s.is_active DESC,s.updated_at DESC,s.id DESC`).all(...params).map(r=>({...r,community_ids:getSopCommunityIds(r.id),target_jobs:getSopTargetJobs(r)}));
}
function canStaffAccessSop(req,sop){
  const u=getUser(req); if(!u||u.tenant_id!==sop.tenant_id||u.role==='company_admin')return false;
  if(String(sop.scope_type||'company_basic')==='company_basic') return sopTargetMatchesUser(sop,u);
  const communities=getUserSiteCommunityIds(u); if(!communities.length)return false;
  const assigned=getSopCommunityIds(sop.id);
  if(!assigned.length || !assigned.some(cid=>communities.includes(cid))) return false;
  // 案場經理可查看自己派駐案場的案場注意事項；秘書／保全則依經理指定的職務分流。
  if(isSiteManager(u)) return true;
  return sopTargetMatchesUser(sop,u);
}
function sopDownloadName(sop){return String(sop.original_filename||sop.title||'SOP').replace(/[\r\n]/g,'_');}
function cleanupUploadedFile(file){if(file?.filename)try{fs.unlinkSync(path.join(SOPS_DIR,file.filename))}catch{}}
function validateSopCommunityIds(ids,tid){
  const valid=new Set(db.prepare("SELECT id FROM communities WHERE tenant_id=? AND status='active'").all(tid).map(x=>Number(x.id)));
  return ids.every(id=>valid.has(id));
}
function auditSop(u,action,id,detail){db.prepare('INSERT INTO audit_logs (tenant_id,employee_id,employee_name,action,module,record_type,record_id,detail,created_at) VALUES (?,?,?,?,?,?,?,?,?)').run(u.tenant_id,u.employee_id,u.name,action,'sop','sop',String(id),JSON.stringify(detail||{}),now());}

app.get('/api/company/sops/upload-context',requireCompanyAdmin,requireCompanyPermission('manage-sop'),(req,res)=>{
  const tid=tenantId(req);
  const communities=db.prepare("SELECT id,name,status FROM communities WHERE tenant_id=? AND status='active' ORDER BY name").all(tid);
  const staff=db.prepare("SELECT id,employee_id,name,job_level,job_category,job_categories_json,work_type,is_active FROM staff_users WHERE tenant_id=? AND is_active=1 ORDER BY name,employee_id").all(tid);
  const managers=staff.filter(u=>{let cats=[];try{cats=JSON.parse(u.job_categories_json||'[]')}catch{};const vals=[u.job_level,u.job_category,...cats].map(x=>String(x||''));return vals.some(v=>v.includes('經理'));}).map(u=>({id:u.id,employee_id:u.employee_id,name:u.name,job_level:u.job_level,job_category:u.job_category,work_type:u.work_type}));
  res.json({communities,managers,current_uploader_id:getUser(req).id,current_uploader_name:getUser(req).name||''});
});
app.get('/api/company/sops',requireCompanyAdmin,requireCompanyPermission('manage-sop'),(req,res)=>res.json({sops:sopRowsForTenant(tenantId(req))}));
app.post('/api/company/sops',requireCompanyAdmin,requireCompanyPermission('manage-sop'),sopUpload.single('file'),(req,res)=>{
  if(!req.file)return res.status(400).json({error:'請選擇 SOP 檔案'});
  const title=String(req.body?.title||'').trim(); const version=String(req.body?.version||'1.0').trim()||'1.0'; const category=cleanSopCategory(req.body?.category); const scopeType=cleanSopScope(req.body?.scope_type); const description=String(req.body?.description||'').trim(); let ids=[]; let targets=[];
  try{ids=req.body?.community_ids?parseSopCommunityIds(JSON.parse(req.body.community_ids)):[]}catch{ids=[]}
  try{targets=req.body?.target_jobs?parseSopTargetJobs(JSON.parse(req.body.target_jobs)):[]}catch{targets=[]}
  if(!title){cleanupUploadedFile(req.file);return res.status(400).json({error:'SOP 名稱不可空白'});}
  if(scopeType==='community'&&!ids.length){cleanupUploadedFile(req.file);return res.status(400).json({error:'案場 SOP 至少要指定一個派駐案場'});}
  if(!validateSopCommunityIds(ids,tenantId(req))){cleanupUploadedFile(req.file);return res.status(400).json({error:'包含不屬於本公司的啟用案場'});}
  const t=now(),u=getUser(req);let sourceManagerId=Number(req.body?.source_manager_staff_id||0)||null;let sourceManagerName=String(req.body?.source_manager_name||'').trim();if(sourceManagerId){const sm=db.prepare("SELECT id,name,job_level,job_category,job_categories_json FROM staff_users WHERE id=? AND tenant_id=? AND is_active=1").get(sourceManagerId,tenantId(req));if(!sm){cleanupUploadedFile(req.file);return res.status(400).json({error:'來源駐點經理不存在或已停用'});}let cats=[];try{cats=JSON.parse(sm.job_categories_json||'[]')}catch{};if(![sm.job_level,sm.job_category,...cats].some(v=>String(v||'').includes('經理'))){cleanupUploadedFile(req.file);return res.status(400).json({error:'來源負責人必須是經理身分'});}sourceManagerName=sm.name||sourceManagerName;}const info=db.prepare('INSERT INTO sops (tenant_id,title,category,description,version,filename,original_filename,is_active,created_at,updated_at,updated_by,scope_type,target_jobs_json,source_type,uploader_staff_id,uploader_name,review_status,source_manager_staff_id,source_manager_name) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(tenantId(req),title,category,description,version,req.file.filename,req.file.originalname,1,t,t,u.name||u.employee_id||'',scopeType,JSON.stringify(targets),sourceManagerId?'manager-assisted':'company',u.id,u.name||'', 'published',sourceManagerId,sourceManagerName||null);
  const ins=db.prepare('INSERT INTO sop_communities (sop_id,community_id) VALUES (?,?)');for(const id of ids)ins.run(info.lastInsertRowid,id);auditSop(u,'create',info.lastInsertRowid,{title,category,scope_type:scopeType,version,community_ids:ids,target_jobs:targets,source_type:sourceManagerId?'manager-assisted':'company',source_manager_staff_id:sourceManagerId,source_manager_name:sourceManagerName});res.json({success:true,id:Number(info.lastInsertRowid)});
});

// 案場經理上傳「派駐社區注意事項」：資料直接回到同一家公司 SOP 中，內勤不必代為整理上傳。
app.post('/api/staff/sops/community-upload',requireStaffSopUser,sopUpload.single('file'),(req,res)=>{
  const u=getUser(req); if(!canManagerUploadSop(u)){cleanupUploadedFile(req.file);return res.status(403).json({error:'只有已開通「案場 SOP」模組的案場經理可以上傳派駐社區 SOP'});}
  if(!req.file)return res.status(400).json({error:'請選擇 SOP 檔案'});
  const title=String(req.body?.title||'').trim(); const version=String(req.body?.version||'1.0').trim()||'1.0'; const description=String(req.body?.description||'').trim(); let cid=Number(req.body?.community_id||0); let targets=[];
  try{targets=req.body?.target_jobs?parseSopTargetJobs(JSON.parse(req.body.target_jobs)):[]}catch{targets=[]}
  const assigned=getUserSiteCommunityIds(u);
  // 內勤經理沒有派駐案場，因此可選擇同公司所有啟用中的社區；駐點經理則只可選自己的派駐社區。
  const uploadCommunities=assigned.length?assigned:db.prepare("SELECT id FROM communities WHERE tenant_id=? AND status='active' ORDER BY name").all(tenantId(req)).map(x=>Number(x.id));
  if(!cid&&uploadCommunities.length===1)cid=uploadCommunities[0];
  if(!title){cleanupUploadedFile(req.file);return res.status(400).json({error:'SOP 名稱不可空白'});}
  if(!cid||!uploadCommunities.includes(cid)||!validateSopCommunityIds([cid],tenantId(req))){cleanupUploadedFile(req.file);return res.status(400).json({error:assigned.length?'請選擇您目前派駐的有效案場':'請選擇本公司有效的案場'});}
  if(!targets.length)targets=['秘書','保全'];
  const t=now();const info=db.prepare('INSERT INTO sops (tenant_id,title,category,description,version,filename,original_filename,is_active,created_at,updated_at,updated_by,scope_type,target_jobs_json,source_type,uploader_staff_id,uploader_name,review_status,source_manager_staff_id,source_manager_name) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(tenantId(req),title,'案場注意事項',description,version,req.file.filename,req.file.originalname,1,t,t,u.name||u.employee_id||'','community',JSON.stringify(targets),'manager',u.id,u.name||'','published',u.id,u.name||'');
  db.prepare('INSERT INTO sop_communities (sop_id,community_id) VALUES (?,?)').run(info.lastInsertRowid,cid);auditSop(u,'manager-upload',info.lastInsertRowid,{title,version,community_id:cid,target_jobs:targets,source_type:'manager'});res.json({success:true,id:Number(info.lastInsertRowid),message:'已上傳，這份 SOP 已回傳公司並可由公司內勤統一管理。'});
});

app.put('/api/company/sops/:id',requireCompanyAdmin,requireCompanyPermission('manage-sop'),(req,res)=>{
  const id=Number(req.params.id),sop=db.prepare('SELECT * FROM sops WHERE id=? AND tenant_id=?').get(id,tenantId(req));if(!sop)return res.status(404).json({error:'找不到 SOP'});
  const title=String(req.body?.title??sop.title).trim(),version=String(req.body?.version??sop.version).trim()||'1.0',category=cleanSopCategory(req.body?.category??sop.category),scopeType=cleanSopScope(req.body?.scope_type??sop.scope_type),description=String(req.body?.description ?? sop.description ?? '').trim();if(!title)return res.status(400).json({error:'SOP 名稱不可空白'});
  let ids=getSopCommunityIds(id);if(Array.isArray(req.body?.community_ids))ids=parseSopCommunityIds(req.body.community_ids);let targets=getSopTargetJobs(sop);if(Array.isArray(req.body?.target_jobs))targets=parseSopTargetJobs(req.body.target_jobs);if(scopeType==='community'&&!ids.length)return res.status(400).json({error:'案場 SOP 至少要指定一個派駐案場'});if(!validateSopCommunityIds(ids,tenantId(req)))return res.status(400).json({error:'包含不屬於本公司的啟用案場'});
  const active=req.body?.is_active===undefined?!!sop.is_active:!!req.body.is_active,t=now(),u=getUser(req);const tx=db.transaction(()=>{db.prepare('UPDATE sops SET title=?,category=?,description=?,version=?,is_active=?,scope_type=?,target_jobs_json=?,updated_at=?,updated_by=? WHERE id=? AND tenant_id=?').run(title,category,description,version,active?1:0,scopeType,JSON.stringify(targets),t,u.name||u.employee_id||'',id,tenantId(req));if(Array.isArray(req.body?.community_ids)){db.prepare('DELETE FROM sop_communities WHERE sop_id=?').run(id);const ins=db.prepare('INSERT INTO sop_communities (sop_id,community_id) VALUES (?,?)');for(const cid of ids)ins.run(id,cid);}});tx();auditSop(u,'update',id,{title,category,scope_type:scopeType,version,community_ids:ids,target_jobs:targets});res.json({success:true});
});
app.post('/api/company/sops/:id/file',requireCompanyAdmin,requireCompanyPermission('manage-sop'),sopUpload.single('file'),(req,res)=>{const id=Number(req.params.id),sop=db.prepare('SELECT * FROM sops WHERE id=? AND tenant_id=?').get(id,tenantId(req));if(!sop)return res.status(404).json({error:'找不到 SOP'});if(!req.file)return res.status(400).json({error:'請選擇新的 SOP 檔案'});const old=path.join(SOPS_DIR,sop.filename);if(fs.existsSync(old))try{fs.unlinkSync(old)}catch{};const u=getUser(req);db.prepare('UPDATE sops SET filename=?,original_filename=?,updated_at=?,updated_by=?,uploader_staff_id=?,uploader_name=?,source_type=? WHERE id=? AND tenant_id=?').run(req.file.filename,req.file.originalname,now(),u.name||u.employee_id||'',u.id,u.name||'','company',id,tenantId(req));auditSop(u,'replace-file',id,{original_filename:req.file.originalname});res.json({success:true});});
app.post('/api/company/sops/:id/toggle',requireCompanyAdmin,requireCompanyPermission('manage-sop'),(req,res)=>{const id=Number(req.params.id),sop=db.prepare('SELECT * FROM sops WHERE id=? AND tenant_id=?').get(id,tenantId(req));if(!sop)return res.status(404).json({error:'找不到 SOP'});const u=getUser(req);db.prepare('UPDATE sops SET is_active=?,updated_at=?,updated_by=? WHERE id=? AND tenant_id=?').run(req.body?.is_active?1:0,now(),u.name||u.employee_id||'',id,tenantId(req));auditSop(u,'toggle',id,{is_active:!!req.body?.is_active});res.json({success:true});});
app.delete('/api/company/sops/:id',requireCompanyAdmin,requireCompanyPermission('manage-sop'),(req,res)=>{const id=Number(req.params.id),sop=db.prepare('SELECT * FROM sops WHERE id=? AND tenant_id=?').get(id,tenantId(req));if(!sop)return res.status(404).json({error:'找不到 SOP'});const p=path.join(SOPS_DIR,sop.filename);if(fs.existsSync(p))try{fs.unlinkSync(p)}catch{};const u=getUser(req);db.prepare('DELETE FROM sops WHERE id=? AND tenant_id=?').run(id,tenantId(req));auditSop(u,'delete',id,{title:sop.title});res.json({success:true});});
app.get('/api/company/sops/:id/download',requireCompanyAdmin,requireCompanyPermission('manage-sop'),(req,res)=>{const sop=db.prepare('SELECT * FROM sops WHERE id=? AND tenant_id=?').get(Number(req.params.id),tenantId(req));if(!sop)return res.status(404).json({error:'找不到 SOP'});const p=path.join(SOPS_DIR,sop.filename);if(!fs.existsSync(p))return res.status(404).json({error:'SOP 檔案不存在，請重新上傳'});res.download(p,sopDownloadName(sop));});
app.get('/api/staff/sops',requireStaffSopUser,(req,res)=>{const u=getUser(req);const category=['行政','勤務','應變','案場注意事項'].includes(String(req.query?.category||''))?String(req.query.category):'';const scope=String(req.query?.scope||'').trim();const rows=sopRowsForTenant(tenantId(req),category).filter(x=>x.is_active&&x.review_status!=='draft'&&(!scope||String(x.scope_type||'company_basic')===scope)&&canStaffAccessSop(req,x));const manager=isSiteManager(u);const canUpload=canManagerUploadSop(u);const assigned=getUserSiteCommunityIds(u);const uploadCommunities=assigned.length ? db.prepare("SELECT id,name FROM communities WHERE id IN ("+assigned.map(()=>'?').join(',')+") AND tenant_id=? AND status='active' ORDER BY name").all(...assigned,tenantId(req)) : db.prepare("SELECT id,name FROM communities WHERE tenant_id=? AND status='active' ORDER BY name").all(tenantId(req));res.json({sops:rows,viewer:{job_level:u.job_level||'',position:u.position||'',job_category:u.job_category||'',job_categories:getJobCategories(u),manager,can_upload:canUpload,upload_communities:canUpload?uploadCommunities:[],upload_scope:assigned.length?'assigned':'company',upload_reason:manager&&!canUpload?'目前公司尚未開通「案場 SOP」模組':''}});});
app.get('/api/staff/sops/:id/download',requireStaffSopUser,(req,res)=>{const sop=db.prepare('SELECT * FROM sops WHERE id=? AND tenant_id=? AND is_active=1').get(Number(req.params.id),tenantId(req));if(!sop||sop.review_status==='draft'||!canStaffAccessSop(req,sop))return res.status(404).json({error:'找不到您目前可以閱讀的 SOP'});const p=path.join(SOPS_DIR,sop.filename);if(!fs.existsSync(p))return res.status(404).json({error:'SOP 檔案不存在，請通知公司重新上傳'});res.download(p,sopDownloadName(sop));});

// 平台公版文件：與交接 Word 範本分離，支援一般文書檔案。
const PLATFORM_RESOURCE_EXTS = new Set(['.pdf','.doc','.docx','.xls','.xlsx','.xlsm','.ppt','.pptx','.txt','.csv']);
const platformResourceUpload = multer({
  storage: multer.diskStorage({
    destination:(req,file,cb)=>cb(null,PLATFORM_RESOURCES_DIR),
    filename:(req,file,cb)=>cb(null,Date.now()+'-'+crypto.randomBytes(5).toString('hex')+'-'+file.originalname.replace(/[^\\w.\\-\\u4e00-\\u9fa5]/g,'_'))
  }),
  fileFilter:(req,file,cb)=>PLATFORM_RESOURCE_EXTS.has(path.extname(file.originalname).toLowerCase())?cb(null,true):cb(new Error('平台公版僅允許 PDF、Word、Excel、PowerPoint、TXT 或 CSV 檔案'))
});
app.get('/api/admin/platform-resources',requireSuperAdmin,(req,res)=>res.json(db.prepare('SELECT id,name,original_name,filename,mime_type,extension,category,description,is_active,created_at FROM platform_resources ORDER BY id DESC').all()));
app.post('/api/admin/platform-resources',requireSuperAdmin,platformResourceUpload.single('file'),(req,res)=>{
  if(!req.file)return res.status(400).json({error:'未收到檔案'});
  const ext=path.extname(req.file.originalname).toLowerCase();
  const name=String(req.body?.name||req.file.originalname).trim();
  const category=String(req.body?.category||'一般平台公版').trim()||'一般平台公版';
  const description=String(req.body?.description||'').trim();
  db.prepare('INSERT INTO platform_resources (name,original_name,filename,mime_type,extension,category,description,is_active,created_at) VALUES (?,?,?,?,?,?,?,?,?)').run(name,req.file.originalname,req.file.filename,req.file.mimetype||'',ext,category,description,1,now());
  res.json({success:true});
});
app.get('/api/admin/platform-resources/:id/download',requireSuperAdmin,(req,res)=>{
  const r=db.prepare('SELECT * FROM platform_resources WHERE id=? AND is_active=1').get(Number(req.params.id));
  if(!r)return res.status(404).json({error:'找不到平台公版文件'});
  const p=path.join(PLATFORM_RESOURCES_DIR,r.filename); if(!fs.existsSync(p))return res.status(404).json({error:'檔案不存在'});
  res.download(p,r.original_name);
});
app.delete('/api/admin/platform-resources/:id',requireSuperAdmin,(req,res)=>{
  const r=db.prepare('SELECT * FROM platform_resources WHERE id=?').get(Number(req.params.id));
  if(r){const p=path.join(PLATFORM_RESOURCES_DIR,r.filename);if(fs.existsSync(p))fs.unlinkSync(p);db.prepare('DELETE FROM platform_resources WHERE id=?').run(r.id);}
  res.json({success:true});
});

// 住戶名冊公版：現場人員可直接取得總後台提供的最新住戶名冊範本。
app.get('/api/staff/platform-resources', requireStaffFiller, (req,res)=>{
  const category=String(req.query?.category||'').trim();
  const rows=db.prepare(
    "SELECT id,name,original_name,extension,category,description,created_at FROM platform_resources WHERE is_active=1 AND (?='' OR category=? OR category LIKE ?) ORDER BY id DESC"
  ).all(category,category,category+'／%');
  res.json({platformResources:rows});
});
app.get('/api/staff/platform-resources/:id/download', requireStaffFiller, (req,res)=>{
  const r=db.prepare('SELECT * FROM platform_resources WHERE id=? AND is_active=1').get(Number(req.params.id));
  if(!r)return res.status(404).json({error:'找不到平台公版文件'});
  const p=path.join(PLATFORM_RESOURCES_DIR,r.filename);
  if(!fs.existsSync(p))return res.status(404).json({error:'檔案不存在'});
  res.download(p,r.original_name);
});

app.get('/api/company/platform-resources',requireCompanyAdmin,requireCompanyPermission('manage-templates'),(req,res)=>res.json({platformResources:db.prepare('SELECT id,name,original_name,extension,category,description,created_at FROM platform_resources WHERE is_active=1 ORDER BY category,name,id DESC').all(),companyResources:db.prepare('SELECT id,platform_resource_id,name,original_name,extension,category,description,COALESCE(share_staff,0) share_staff,uploaded_by,created_at,updated_at FROM company_resources WHERE tenant_id=? AND is_active=1 ORDER BY category,name,id DESC').all(tenantId(req))}));
app.get('/api/company/platform-resources/:id/download',requireCompanyAdmin,requireCompanyPermission('manage-templates'),(req,res)=>{
  const r=db.prepare('SELECT * FROM platform_resources WHERE id=? AND is_active=1').get(Number(req.params.id));
  if(!r)return res.status(404).json({error:'找不到平台公版文件'});
  const p=path.join(PLATFORM_RESOURCES_DIR,r.filename); if(!fs.existsSync(p))return res.status(404).json({error:'檔案不存在'});
  res.download(p,r.original_name);
});
app.post('/api/company/platform-resources/:id/adopt',requireCompanyAdmin,requireCompanyPermission('manage-templates'),(req,res)=>{
  const source=db.prepare('SELECT * FROM platform_resources WHERE id=? AND is_active=1').get(Number(req.params.id));
  if(!source)return res.status(404).json({error:'找不到平台公版文件'});
  const safe=source.original_name.replace(/[^\\w.\\-\\u4e00-\\u9fa5]/g,'_');
  const filename=`${Date.now()}-${tenantId(req)}-${crypto.randomBytes(4).toString('hex')}-${safe}`;
  fs.copyFileSync(path.join(PLATFORM_RESOURCES_DIR,source.filename),path.join(PLATFORM_RESOURCES_DIR,filename));
  db.prepare('INSERT INTO company_resources (tenant_id,platform_resource_id,name,original_name,filename,mime_type,extension,category,description,is_active,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(tenantId(req),source.id,source.name,source.original_name,filename,source.mime_type,source.extension,source.category,source.description,1,now());
  res.json({success:true});
});
app.get('/api/company/resources/:id/download',requireCompanyAdmin,requireCompanyPermission('manage-templates'),(req,res)=>{
  const r=db.prepare('SELECT * FROM company_resources WHERE id=? AND tenant_id=? AND is_active=1').get(Number(req.params.id),tenantId(req));
  if(!r)return res.status(404).json({error:'找不到公司公版文件'});
  const p=path.join(PLATFORM_RESOURCES_DIR,r.filename); if(!fs.existsSync(p))return res.status(404).json({error:'檔案不存在'});
  res.download(p,r.original_name);
});
app.delete('/api/company/resources/:id',requireCompanyAdmin,requireCompanyPermission('manage-templates'),(req,res)=>{
  const r=db.prepare('SELECT * FROM company_resources WHERE id=? AND tenant_id=?').get(Number(req.params.id),tenantId(req));
  if(r){const p=path.join(PLATFORM_RESOURCES_DIR,r.filename);if(fs.existsSync(p))fs.unlinkSync(p);db.prepare('DELETE FROM company_resources WHERE id=? AND tenant_id=?').run(r.id,tenantId(req));}
  res.json({success:true});
});
// ===== 本公司文件：公司自己上傳的各種文件（PDF、Word、Excel、PowerPoint、圖片…），可選擇開放給現場人員下載 =====
try{db.exec('ALTER TABLE company_resources ADD COLUMN share_staff INTEGER DEFAULT 0');}catch{}
try{db.exec("ALTER TABLE company_resources ADD COLUMN uploaded_by TEXT DEFAULT ''");}catch{}
try{db.exec('ALTER TABLE company_resources ADD COLUMN updated_at TEXT');}catch{}
const COMPANY_DOC_EXTS=new Set([...PLATFORM_RESOURCE_EXTS,'.jpg','.jpeg','.png','.odt','.ods','.rtf']);
const companyDocUpload=multer({
  storage:multer.diskStorage({destination:(req,file,cb)=>cb(null,PLATFORM_RESOURCES_DIR),filename:(req,file,cb)=>cb(null,`${Date.now()}-${crypto.randomBytes(5).toString('hex')}${path.extname(file.originalname).toLowerCase()}`)}),
  limits:{fileSize:20*1024*1024},
  fileFilter:(req,file,cb)=>COMPANY_DOC_EXTS.has(path.extname(file.originalname).toLowerCase())?cb(null,true):cb(new Error('可以上傳 PDF、Word、Excel、PowerPoint、TXT、CSV 或 JPG／PNG 圖片'))
});
const docUploadMw=field=>(req,res,next)=>companyDocUpload.single(field)(req,res,e=>{if(e)return res.status(400).json({error:e.code==='LIMIT_FILE_SIZE'?'檔案太大了（最多 20MB）':(e.message||'上傳失敗')});next();});
const docCategory=v=>String(v||'').trim().slice(0,20)||'其他';
app.post('/api/company/resources',requireCompanyAdmin,requireCompanyPermission('manage-templates'),docUploadMw('file'),(req,res)=>{
  if(!req.file)return res.status(400).json({error:'請選擇要上傳的檔案'});
  const name=String(req.body?.name||'').trim().slice(0,80)||path.basename(req.file.originalname,path.extname(req.file.originalname));
  const u=getUser(req);
  const info=db.prepare('INSERT INTO company_resources (tenant_id,platform_resource_id,name,original_name,filename,mime_type,extension,category,description,is_active,created_at,share_staff,uploaded_by,updated_at) VALUES (?,NULL,?,?,?,?,?,?,?,1,?,?,?,?)')
    .run(tenantId(req),name,req.file.originalname,req.file.filename,req.file.mimetype||'',path.extname(req.file.originalname).toLowerCase(),docCategory(req.body?.category),String(req.body?.description||'').trim().slice(0,300),now(),req.body?.share_staff==='1'||req.body?.share_staff==='true'?1:0,u?.name||'',now());
  res.json({success:true,id:Number(info.lastInsertRowid)});
});
app.put('/api/company/resources/:id',requireCompanyAdmin,requireCompanyPermission('manage-templates'),(req,res)=>{
  const r=db.prepare('SELECT * FROM company_resources WHERE id=? AND tenant_id=? AND is_active=1').get(Number(req.params.id),tenantId(req));if(!r)return res.status(404).json({error:'找不到這份文件'});
  const b=req.body||{};const name=b.name!==undefined?String(b.name).trim().slice(0,80):r.name;if(!name)return res.status(400).json({error:'名稱不可空白'});
  db.prepare('UPDATE company_resources SET name=?,category=?,description=?,share_staff=?,updated_at=? WHERE id=?').run(name,b.category!==undefined?docCategory(b.category):r.category,b.description!==undefined?String(b.description).trim().slice(0,300):r.description,b.share_staff!==undefined?(b.share_staff?1:0):(r.share_staff||0),now(),r.id);
  res.json({success:true});
});
app.post('/api/company/resources/:id/file',requireCompanyAdmin,requireCompanyPermission('manage-templates'),docUploadMw('file'),(req,res)=>{
  const r=db.prepare('SELECT * FROM company_resources WHERE id=? AND tenant_id=? AND is_active=1').get(Number(req.params.id),tenantId(req));if(!r)return res.status(404).json({error:'找不到這份文件'});
  if(!req.file)return res.status(400).json({error:'請選擇新的檔案'});
  try{fs.unlinkSync(path.join(PLATFORM_RESOURCES_DIR,path.basename(r.filename)));}catch{}
  db.prepare('UPDATE company_resources SET original_name=?,filename=?,mime_type=?,extension=?,uploaded_by=?,updated_at=? WHERE id=?').run(req.file.originalname,req.file.filename,req.file.mimetype||'',path.extname(req.file.originalname).toLowerCase(),getUser(req)?.name||'',now(),r.id);
  res.json({success:true});
});
// 現場「公司資源」：公司開放給現場的文件
app.get('/api/staff/company-resources',requireStaffFiller,(req,res)=>{
  const u=getUser(req);res.set('Cache-Control','no-store');
  res.json({resources:db.prepare('SELECT id,name,original_name,extension,category,description,COALESCE(updated_at,created_at) updated_at FROM company_resources WHERE tenant_id=? AND is_active=1 AND share_staff=1 ORDER BY category,name').all(u.tenant_id)});
});
app.get('/api/staff/company-resources/:id/download',requireStaffFiller,(req,res)=>{
  const u=getUser(req);const r=db.prepare('SELECT * FROM company_resources WHERE id=? AND tenant_id=? AND is_active=1 AND share_staff=1').get(Number(req.params.id),u.tenant_id);
  if(!r)return res.status(404).json({error:'找不到這份文件'});const p=path.join(PLATFORM_RESOURCES_DIR,path.basename(r.filename));if(!fs.existsSync(p))return res.status(404).json({error:'檔案不存在'});
  res.download(p,r.original_name);
});
// ===== 智慧住戶名冊 =====
const RESIDENT_CATEGORIES=new Set(['residents-contact','residents-owners','residents-tenants']);
const RESIDENT_HEADER_ALIASES={
  building:['棟','棟別','棟號','大樓','大樓別','building','building_no','block'],
  unit:['戶號','戶別','戶號碼','門牌號','房號','unit','unit_no','house_no'],
  floor:['樓層','樓','層','floor','floor_no'],
  name:['姓名','住戶姓名','所有權人','承租人','戶長','name','owner','tenant'],
  phone:['電話','聯絡電話','手機','手機號碼','聯絡手機','phone','mobile','tel'],
  address:['地址','門牌','門牌地址','住址','完整地址','address'],
  mail_address:['戶籍／通訊地址','戶籍/通訊地址','戶籍地址','通訊地址','戶籍地','通訊處','mail_address'],
  relation:['身分','身份','關係','住戶身分','relation','role'],
  lease_start:['租約起日','租約起始日','租約開始','租約開始日','起租日','租期起','租期開始','租賃起日','lease_start','start_date'],
  lease_end:['租約迄日','租約到期','租約到期日','到期日','租約結束','租約結束日','租期迄','租期結束','租賃迄日','退租日','lease_end','end_date'],
  lease_range:['租期','租約期間','租賃期間','租約起訖','lease_period'],
  emergency_name:['緊急聯絡人','緊急聯絡人姓名','緊急連絡人','緊急聯絡人及電話','緊急聯絡人電話姓名'],
  emergency_phone:['緊急聯絡電話','緊急聯絡人電話','緊急電話','緊急連絡電話']
};
// 同一份檔案可能同時有「所有權人」與「承租人」欄，依名冊類型決定「姓名」優先用哪一欄
const RESIDENT_NAME_PRIORITY={'residents-owners':['所有權人','區分所有權人','屋主','業主','姓名','住戶姓名'],'residents-tenants':['承租人','租客','房客','承租人姓名','姓名','住戶姓名']};
function residentCleanHeader(v){return String(v??'').trim().toLowerCase().replace(/[\s_\-（）()]/g,'');}
function residentHeaderMap(headers,category=''){
  const out={};
  const normalized=headers.map(h=>({raw:String(h??'').trim(),key:residentCleanHeader(h)}));
  const pri=RESIDENT_NAME_PRIORITY[category];
  if(pri){for(const a of pri){const hit=normalized.find(x=>x.key===residentCleanHeader(a));if(hit){out.name=hit.raw;break;}}}
  for(const [field,aliases] of Object.entries(RESIDENT_HEADER_ALIASES)){
    if(out[field])continue;
    const hit=normalized.find(x=>aliases.some(a=>residentCleanHeader(a)===x.key)&&!Object.values(out).includes(x.raw));
    if(hit)out[field]=hit.raw;
  }
  return out;
}
function residentCell(row,key){const v=row[key];return v===undefined||v===null?'':String(v).trim();}
function residentNormalizeRow(row,map){
  let building=residentCell(row,map.building),unit=residentCell(row,map.unit),floor=residentCell(row,map.floor),name=residentCell(row,map.name),phone=residentCell(row,map.phone),address=residentCell(row,map.address),relation=residentCell(row,map.relation);
  if(!unit&&address){const m=address.match(/([A-Za-z一二三四五六七八九十百千\u4e00-\u9fff]?[\-]?[0-9]{1,5}號?)/);if(m)unit=m[1];}
  if(!floor){const m=String(unit||address).match(/(?:[BbFf]|地下|地上)?\s*(\d{1,3})\s*(?:樓|F|f)/);if(m)floor=m[1];}
  if(!building){const m=String(unit||address).match(/^([A-Za-zＡ-Ｚａ-ｚ一二三四五六七八九十百千]+)[\s\-]*/);if(m)building=m[1];}
  const known=new Set(Object.values(map));const extra=Object.entries(row).filter(([k,v])=>v!==undefined&&v!==null&&String(v).trim()!==''&&!known.has(k)).map(([k,v])=>`${k}：${String(v).trim()}`).join('；');
  let lease_start=residentLease.normalizeDate(residentCell(row,map.lease_start)),lease_end=residentLease.normalizeDate(residentCell(row,map.lease_end));
  if((!lease_start||!lease_end)&&map.lease_range){const [a,b]=residentLease.splitLeaseRange(residentCell(row,map.lease_range));lease_start=lease_start||a;lease_end=lease_end||b;}
  return {building,unit,floor,name,phone,address,extra,relation,lease_start,lease_end,emergency_name:residentCell(row,map.emergency_name),emergency_phone:residentCell(row,map.emergency_phone),mail_address:residentCell(row,map.mail_address),raw:row};
}
const residentLease=require('./resident-routes');let residentApi=null;
function residentLooksLikeMatrixUnit(v){
  return /^\s*\d+-\d+-\d{4}(?:\([^)]*\))?\s*$/.test(String(v??''));
}
function residentMatrixSheet(ws){
  const vals=XLSX.utils.sheet_to_json(ws,{header:1,defval:'',raw:false});
  const unitRows=[];
  for(let ri=0;ri<vals.length;ri++){
    const hits=[];
    for(let ci=0;ci<(vals[ri]||[]).length;ci++) if(residentLooksLikeMatrixUnit(vals[ri][ci])) hits.push([ci,String(vals[ri][ci]).trim()]);
    if(hits.length) unitRows.push({ri,hits});
  }
  if(unitRows.length<2)return null;
  const title=String(vals[0]?.[0]||ws.name||'').trim();
  const rows=[];
  for(let i=0;i<unitRows.length;i++){
    const {ri,hits}=unitRows[i];
    const nextRi=i+1<unitRows.length?unitRows[i+1].ri:vals.length;
    const floorFromRow=String(vals[ri]?.[0]??'').trim();
    for(const [ci,unitRaw] of hits){
      const unit=String(unitRaw).replace(/\s+/g,'');
      let floor=floorFromRow;
      if(!floor){const m=unit.match(/-(\d{4})(?:\(|$)/);if(m)floor=String(parseInt(m[1].slice(0,2),10));}
      const nameRow=vals[ri+1]||[], phoneRow=vals[ri+2]||[];
      const name1=String(nameRow[ci]??'').trim();
      const name2=String(nameRow[ci+1]??'').trim();
      const phone1=String(phoneRow[ci]??'').trim();
      const phone2=String(phoneRow[ci+1]??'').trim();
      const extras=[];
      for(let rr=ri+3;rr<Math.min(nextRi,ri+8);rr++){
        for(const cc of [ci,ci+1]){const v=String(vals[rr]?.[cc]??'').trim();if(v)extras.push(v);}
      }
      const extraParts=[];
      if(name2)extraParts.push(`其他聯絡人：${name2}`);
      const phones=[phone1,phone2].filter(Boolean);
      if(extras.length)extraParts.push(...extras);
      if(!name1&&!name2&&!phones.length&&!extraParts.length)continue;
      rows.push({building:title,unit,floor,name:name1||name2,phone:phones.join('；'),address:'',extra:extraParts.join('；'),relation:unit.includes('(租')?'承租相關標記':'',raw:{sheet:ws.name,unit_col:ci+1,secondary_name:name2}});
    }
  }
  return rows.length?{rows,detected:['棟別','戶號','樓層','主要聯絡人','其他聯絡人','電話','原始備註'],mode:'matrix',sheet:ws.name}:null;
}
function residentParseFile(filePath,category=''){
  const wb=XLSX.readFile(filePath,{cellDates:false,raw:false});
  if(!wb.SheetNames.length)throw new Error('檔案沒有可讀取的工作表');
  // 先辨識「住戶聯繫表」常見的橫向矩陣格式：一戶佔兩欄，樓層/戶號/姓名/電話/車位逐列排列。
  const matrix=[];
  for(const sheetName of wb.SheetNames){
    const hit=residentMatrixSheet(wb.Sheets[sheetName]);
    if(hit)matrix.push(hit);
  }
  if(matrix.length){
    const rows=matrix.flatMap(x=>x.rows);
    return {rows,detected:[...new Set(matrix.flatMap(x=>x.detected))],headers:[],mode:'matrix',sheets:matrix.map(x=>x.sheet)};
  }
  // 一般直向 Excel/CSV 則沿用欄名智慧辨識。
  const sheetName=wb.SheetNames[0];
  const rows=XLSX.utils.sheet_to_json(wb.Sheets[sheetName],{defval:'',raw:false});
  if(!rows.length)throw new Error('檔案沒有資料列');
  const headers=Object.keys(rows[0]);
  const map=residentHeaderMap(headers,category);
  const parsed=rows.map(r=>residentNormalizeRow(r,map)).filter(r=>Object.values(r).some(v=>String(v||'').trim()!==''));
  if(!parsed.length)throw new Error('檔案沒有可匯入的住戶資料');
  return {rows:parsed,detected:Object.keys(map),headers,mode:'table',sheets:[sheetName]};
}
// 住戶名冊資料表自動補齊：讓只更新 server.js 的部署也能正常啟動。
try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS resident_imports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id INTEGER NOT NULL,
      community_id INTEGER NOT NULL,
      category TEXT NOT NULL,
      original_filename TEXT,
      imported_at TEXT,
      imported_by INTEGER,
      imported_by_name TEXT,
      row_count INTEGER DEFAULT 0,
      detected_fields_json TEXT,
      is_active INTEGER DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS idx_resident_imports_current ON resident_imports(tenant_id,community_id,category,is_active,imported_at);
    CREATE TABLE IF NOT EXISTS resident_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      import_id INTEGER NOT NULL,
      tenant_id INTEGER NOT NULL,
      community_id INTEGER NOT NULL,
      category TEXT NOT NULL,
      building TEXT,
      unit TEXT,
      floor TEXT,
      name TEXT,
      phone TEXT,
      address TEXT,
      extra TEXT,
      raw_json TEXT,
      FOREIGN KEY (import_id) REFERENCES resident_imports(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_resident_records_current ON resident_records(tenant_id,community_id,category,import_id);
    CREATE TABLE IF NOT EXISTS resident_sort_preferences (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      staff_id INTEGER NOT NULL,
      tenant_id INTEGER NOT NULL,
      community_id INTEGER NOT NULL,
      category TEXT NOT NULL,
      sort_key TEXT NOT NULL DEFAULT 'building',
      updated_at TEXT,
      UNIQUE(staff_id,community_id,category)
    );
  `);
} catch (e) {
  console.error('[resident-roster] schema init failed:', e);
}
function residentCategory(req){const c=String(req.query?.category||req.body?.category||'');if(!RESIDENT_CATEGORIES.has(c))throw new Error('住戶名冊分類無效');return c;}
function residentAccessibleCommunity(req,cid){return !!cid&&!!getAccessibleCommunity(req,Number(cid));}
function residentCanUpload(u){if(!u||u.role==='company_admin')return false;const vals=[u.job_level,u.job_category,u.position,...getJobCategories(u)];return vals.some(v=>String(v||'').includes('經理'))||vals.some(v=>String(v||'').includes('社區管理'));}
function residentActiveCommunity(req){const cid=Number(req.session?.activeCommunityId||0);if(cid&&residentAccessibleCommunity(req,cid))return db.prepare('SELECT id,name FROM communities WHERE id=? AND tenant_id=? AND status=\'active\'').get(cid,tenantId(req));const ids=getUserSiteCommunityIds(getUser(req));if(ids.length===1)return db.prepare('SELECT id,name FROM communities WHERE id=? AND tenant_id=? AND status=\'active\'').get(ids[0],tenantId(req));return null;}
app.put('/api/staff/residents/preference',requireStaffFiller,(req,res)=>{try{const category=residentCategory(req),u=getUser(req),c=residentActiveCommunity(req),sort=['building','unit','floor'].includes(String(req.body?.sort||''))?String(req.body.sort):'building';if(!c)return res.status(400).json({error:'請先選擇案場'});db.prepare(`INSERT INTO resident_sort_preferences(staff_id,tenant_id,community_id,category,sort_key,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(staff_id,community_id,category) DO UPDATE SET sort_key=excluded.sort_key,updated_at=excluded.updated_at`).run(u.id,tenantId(req),c.id,category,sort,now());res.json({success:true,sort});}catch(e){res.status(400).json({error:e.message||'排序設定失敗'});}});
// 住戶名冊讀取／上傳／逐筆編輯／聯繫表自動更新：resident-routes.js
function residentCanEdit(u){if(!u||u.role==='company_admin')return false;if(residentCanUpload(u))return true;const vals=[u.job_level,u.job_category,u.position,...getJobCategories(u)];return vals.some(v=>String(v||'').includes('秘書'));}
const layoutApi=require('./community-layout')({db,now});
residentApi=require('./resident-routes')(app,{db,staffMenuAllows,getUser,tenantId,now,requireStaffFiller,residentCategory,residentActiveCommunity,residentCanEdit,residentParseFile,residentUpload,RESIDENT_IMPORTS_DIR,path,XLSX,layoutApi,fs});



// ===== 出勤／巡邏 V2：出勤 GPS、巡邏 QR、離線同步 =====
function attendancePlatformRules(){ return readPlatformRules().attendance || DEFAULT_PLATFORM_RULES.attendance; }
function attendanceCommunityForCompany(req, communityId){
  const cid=Number(communityId||0); if(!cid) return null;
  return db.prepare("SELECT * FROM communities WHERE id=? AND tenant_id=? AND status='active'").get(cid,tenantId(req));
}
function attendanceCommunityForStaff(req, communityId){
  const cid=Number(communityId||0); if(!cid) return null;
  const u=getUser(req); if(!u) return null;
  return getAccessibleCommunity(req,cid);
}
// 打卡時間一律存 UTC（ISO）；查「某一天」要換成台灣時間（+8），不然半夜 0～8 點的巡邏會算到前一天
const ATT_LOCAL="datetime(r.recorded_at,'+8 hours')";
function taipeiToday(){return new Date(Date.now()+8*3600e3).toISOString().slice(0,10);}
function attendanceCleanType(v){ return ['attendance','patrol'].includes(String(v||''))?String(v):'attendance'; }
function attendanceRecordType(v){ return ['checkin','checkout','patrol'].includes(String(v||''))?String(v):''; }
function attendanceDistanceMeters(lat1,lng1,lat2,lng2){
  const a=Number(lat1),b=Number(lng1),c=Number(lat2),d=Number(lng2);
  if(![a,b,c,d].every(Number.isFinite)) return null;
  const R=6371000, p1=a*Math.PI/180,p2=c*Math.PI/180,dp=(c-a)*Math.PI/180,dl=(d-b)*Math.PI/180;
  const x=Math.sin(dp/2)**2+Math.cos(p1)*Math.cos(p2)*Math.sin(dl/2)**2;
  return 2*R*Math.asin(Math.min(1,Math.sqrt(x)));
}
function attendanceLocationPayload(r){return {id:r.id,community_id:r.community_id,location_type:r.location_type,name:r.name,address:r.address||'',place_id:r.place_id||'',lat:r.lat,lng:r.lng,radius_m:r.radius_m,qr_token:r.qr_token,is_active:!!r.is_active,created_at:r.created_at,updated_at:r.updated_at};}
function patrolRoutePayload(r, points=[]){return {id:r.id,community_id:r.community_id,name:r.name,time_label:r.time_label||'',note:r.note||'',is_active:!!r.is_active,created_at:r.created_at,updated_at:r.updated_at,points:points.map(x=>({id:x.location_id,sequence_no:x.sequence_no,name:x.name,address:x.address||'',qr_token:x.qr_token,is_active:!!x.is_active}))};}

app.get('/api/company/attendance/maps-config',requireCompanyAdmin,requireCompanyPermission('attendance'),(req,res)=>{
  const key=String(process.env.GOOGLE_MAPS_API_KEY||'').trim();
  // Maps JavaScript API 的瀏覽器金鑰本來就會出現在前端請求中；安全性靠 Google Cloud 的「網站限制」與「API 限制」保護。
  res.json({configured:!!key,key:key||''});
});

function patrolStaffIds(tenantIdValue, communityId){
  return db.prepare('SELECT staff_id FROM patrol_staff_assignments WHERE tenant_id=? AND community_id=? AND is_active=1 ORDER BY staff_id').all(tenantIdValue,Number(communityId)||0).map(x=>Number(x.staff_id));
}
function isPatrolStaff(req, communityId){
  const u=getUser(req); const cid=Number(communityId||0); if(!u||!cid)return false;
  if(u.role==='company_admin')return true;
  if(isSiteManager(u) && getUserSiteCommunityIds(u).includes(cid))return true;
  return !!db.prepare('SELECT 1 FROM patrol_staff_assignments WHERE tenant_id=? AND community_id=? AND staff_id=? AND is_active=1').get(tenantId(req),cid,u.id);
}
function patrolCommunityForStaff(req, communityId){
  const cid=Number(communityId||0); if(!cid)return null;
  const c=attendanceCommunityForStaff(req,cid); if(!c)return null;
  return isPatrolStaff(req,cid)?c:null;
}
function patrolStaffCandidates(tenantIdValue, communityId){
  const cid=Number(communityId||0);
  const rows=db.prepare(`SELECT DISTINCT u.id,u.name,u.employee_id,u.position,u.job_category,u.job_level,u.work_type,u.is_active
    FROM staff_users u
    LEFT JOIN staff_work_assignments a ON a.staff_id=u.id AND a.tenant_id=u.tenant_id AND a.scope_type='site' AND a.community_id=?
    LEFT JOIN staff_communities sc ON sc.staff_id=u.id AND sc.community_id=?
    WHERE u.tenant_id=? AND u.is_active=1 AND (a.id IS NOT NULL OR sc.staff_id IS NOT NULL)
    ORDER BY u.name,u.employee_id`).all(cid,cid,tenantIdValue);
  const active=new Set(patrolStaffIds(tenantIdValue,cid));
  return rows.map(r=>({...r,enabled:active.has(Number(r.id))}));
}

app.get('/api/company/attendance/patrol-staff',requireCompanyAdmin,requireCompanyPermission('attendance'),(req,res)=>{
  const c=attendanceCommunityForCompany(req,req.query?.community_id); if(!c)return res.status(400).json({error:'請選擇本公司的啟用社區'});
  res.json({community:c,staff:patrolStaffCandidates(tenantId(req),c.id)});
});
app.put('/api/company/attendance/patrol-staff',requireCompanyAdmin,requireCompanyPermission('attendance'),(req,res)=>{
  const c=attendanceCommunityForCompany(req,req.body?.community_id); if(!c)return res.status(400).json({error:'請選擇本公司的啟用社區'});
  const ids=[...new Set((Array.isArray(req.body?.staff_ids)?req.body.staff_ids:[]).map(Number).filter(Boolean))];
  const candidates=new Set(patrolStaffCandidates(tenantId(req),c.id).map(x=>Number(x.id)));
  if(ids.some(id=>!candidates.has(id)))return res.status(400).json({error:'部分人員不是目前社區的有效駐點人員，無法開通巡邏'});
  const t=now(),tid=tenantId(req);
  const tx=db.transaction(()=>{
    db.prepare('UPDATE patrol_staff_assignments SET is_active=0,updated_at=? WHERE tenant_id=? AND community_id=?').run(t,tid,c.id);
    const up=db.prepare(`INSERT INTO patrol_staff_assignments(tenant_id,community_id,staff_id,is_active,created_at,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(tenant_id,community_id,staff_id) DO UPDATE SET is_active=excluded.is_active,updated_at=excluded.updated_at`);
    ids.forEach(id=>up.run(tid,c.id,id,1,t,t));
  }); tx();
  res.json({success:true,staff:patrolStaffCandidates(tid,c.id)});
});

app.get('/api/company/attendance/bootstrap',requireCompanyAdmin,(req,res)=>{
  const tid=tenantId(req), communities=db.prepare("SELECT id,name,status FROM communities WHERE tenant_id=? ORDER BY name").all(tid);
  const locations=db.prepare('SELECT * FROM attendance_locations WHERE tenant_id=? ORDER BY community_id,location_type,name').all(tid).map(attendanceLocationPayload);
  const routes=db.prepare('SELECT * FROM patrol_routes WHERE tenant_id=? ORDER BY community_id,name,id').all(tid).map(r=>{
    const points=db.prepare(`SELECT rp.location_id,rp.sequence_no,l.name,l.address,l.qr_token,l.is_active FROM patrol_route_points rp JOIN attendance_locations l ON l.id=rp.location_id AND l.tenant_id=? WHERE rp.route_id=? ORDER BY rp.sequence_no`).all(tid,r.id);
    return patrolRoutePayload(r,points);
  });
  res.json({rules:attendancePlatformRules(),communities,locations,routes});
});
app.post('/api/company/attendance/locations',requireCompanyAdmin,requireCompanyPermission('attendance'),(req,res)=>{
  const c=attendanceCommunityForCompany(req,req.body?.community_id); if(!c)return res.status(400).json({error:'請選擇本公司的啟用社區'});
  const type=attendanceCleanType(req.body?.location_type), name=String(req.body?.name||'').trim(); if(!name)return res.status(400).json({error:'請輸入地點名稱'});
  const rules=attendancePlatformRules(); const radiusDefault=type==='attendance'?rules.default_checkin_radius_m:rules.patrol_qr_radius_m; const radiusIn=Number(req.body?.radius_m||radiusDefault); const radius=Math.max(5,Math.min(1000,Number.isFinite(radiusIn)?radiusIn:radiusDefault));
  let lat=req.body?.lat===''||req.body?.lat==null?null:Number(req.body.lat), lng=req.body?.lng===''||req.body?.lng==null?null:Number(req.body.lng);
  if(!Number.isFinite(lat))lat=null; if(!Number.isFinite(lng))lng=null;
  const token=`P-${crypto.randomBytes(12).toString('hex').toUpperCase()}`; const t=now();
  const address=String(req.body?.address||'').trim().slice(0,500), placeId=String(req.body?.place_id||'').trim().slice(0,200); const info=db.prepare('INSERT INTO attendance_locations (tenant_id,community_id,location_type,name,lat,lng,radius_m,qr_token,is_active,created_at,updated_at,address,place_id) VALUES (?,?,?,?,?,?,?,?,1,?,?,?,?)').run(tenantId(req),c.id,type,name,lat,lng,radius,token,t,t,address,placeId);
  res.json({success:true,location:attendanceLocationPayload(db.prepare('SELECT * FROM attendance_locations WHERE id=?').get(info.lastInsertRowid))});
});
app.put('/api/company/attendance/locations/:id',requireCompanyAdmin,requireCompanyPermission('attendance'),(req,res)=>{
  const id=Number(req.params.id), row=db.prepare('SELECT * FROM attendance_locations WHERE id=? AND tenant_id=?').get(id,tenantId(req)); if(!row)return res.status(404).json({error:'找不到地點'});
  const c=attendanceCommunityForCompany(req,req.body?.community_id??row.community_id); if(!c)return res.status(400).json({error:'請選擇本公司的啟用社區'});
  const type=attendanceCleanType(req.body?.location_type||row.location_type), name=String(req.body?.name??row.name).trim(); if(!name)return res.status(400).json({error:'地點名稱不可空白'});
  const radiusIn=Number(req.body?.radius_m??row.radius_m); const radius=Math.max(5,Math.min(1000,Number.isFinite(radiusIn)?radiusIn:Number(row.radius_m)||30)); let lat=req.body?.lat===''||req.body?.lat==null?null:Number(req.body.lat),lng=req.body?.lng===''||req.body?.lng==null?null:Number(req.body.lng); if(!Number.isFinite(lat))lat=null;if(!Number.isFinite(lng))lng=null;
  const active=req.body?.is_active===undefined?!!row.is_active:!!req.body.is_active; const address=String(req.body?.address??row.address??'').trim().slice(0,500), placeId=String(req.body?.place_id??row.place_id??'').trim().slice(0,200); db.prepare('UPDATE attendance_locations SET community_id=?,location_type=?,name=?,lat=?,lng=?,radius_m=?,is_active=?,updated_at=?,address=?,place_id=? WHERE id=? AND tenant_id=?').run(c.id,type,name,lat,lng,radius,active?1:0,now(),address,placeId,id,tenantId(req));
  res.json({success:true,location:attendanceLocationPayload(db.prepare('SELECT * FROM attendance_locations WHERE id=?').get(id))});
});
app.get('/api/company/attendance/routes',requireCompanyAdmin,requireCompanyPermission('attendance'),(req,res)=>{
  const tid=tenantId(req), cid=Number(req.query?.community_id||0);
  let rows=db.prepare(`SELECT * FROM patrol_routes WHERE tenant_id=? ${cid?'AND community_id=?':''} ORDER BY community_id,name,id`).all(...(cid?[tid,cid]:[tid]));
  rows=rows.map(r=>{const points=db.prepare(`SELECT rp.location_id,rp.sequence_no,l.name,l.address,l.qr_token,l.is_active FROM patrol_route_points rp JOIN attendance_locations l ON l.id=rp.location_id AND l.tenant_id=? WHERE rp.route_id=? ORDER BY rp.sequence_no`).all(tid,r.id);return patrolRoutePayload(r,points)});
  res.json({routes:rows});
});
app.post('/api/company/attendance/routes',requireCompanyAdmin,requireCompanyPermission('attendance'),(req,res)=>{
  const c=attendanceCommunityForCompany(req,req.body?.community_id); if(!c)return res.status(400).json({error:'請選擇本公司的啟用社區'});
  const name=String(req.body?.name||'').trim(); if(!name)return res.status(400).json({error:'請輸入巡邏動線名稱'});
  const ids=Array.isArray(req.body?.point_ids)?req.body.point_ids.map(Number).filter(Number.isFinite):[];
  const uniq=[...new Set(ids)];
  if(!uniq.length)return res.status(400).json({error:'請至少選擇一個巡邏點'});
  const placeholders=uniq.map(()=>'?').join(',');
  const points=db.prepare(`SELECT id FROM attendance_locations WHERE tenant_id=? AND community_id=? AND location_type='patrol' AND is_active=1 AND id IN (${placeholders})`).all(tenantId(req),c.id,...uniq).map(x=>Number(x.id));
  if(points.length!==uniq.length)return res.status(400).json({error:'部分巡邏點不存在、停用或不屬於目前社區'});
  const t=now(), info=db.prepare('INSERT INTO patrol_routes (tenant_id,community_id,name,time_label,note,is_active,created_at,updated_at) VALUES (?,?,?,?,?,1,?,?)').run(tenantId(req),c.id,name,String(req.body?.time_label||'').trim().slice(0,80),String(req.body?.note||'').trim().slice(0,500),t,t);
  const tx=db.transaction(()=>{points.forEach((locationId,i)=>db.prepare('INSERT INTO patrol_route_points (route_id,location_id,sequence_no) VALUES (?,?,?)').run(info.lastInsertRowid,locationId,i+1));}); tx();
  const r=db.prepare('SELECT * FROM patrol_routes WHERE id=?').get(info.lastInsertRowid);
  const routePoints=db.prepare(`SELECT rp.location_id,rp.sequence_no,l.name,l.address,l.qr_token,l.is_active FROM patrol_route_points rp JOIN attendance_locations l ON l.id=rp.location_id AND l.tenant_id=? WHERE rp.route_id=? ORDER BY rp.sequence_no`).all(tenantId(req),r.id);
  res.json({success:true,route:patrolRoutePayload(r,routePoints)});
});
app.put('/api/company/attendance/routes/:id',requireCompanyAdmin,requireCompanyPermission('attendance'),(req,res)=>{
  const tid=tenantId(req), id=Number(req.params.id), row=db.prepare('SELECT * FROM patrol_routes WHERE id=? AND tenant_id=?').get(id,tid); if(!row)return res.status(404).json({error:'找不到巡邏動線'});
  const c=attendanceCommunityForCompany(req,req.body?.community_id??row.community_id); if(!c)return res.status(400).json({error:'請選擇本公司的啟用社區'});
  const name=String(req.body?.name??row.name).trim(); if(!name)return res.status(400).json({error:'巡邏動線名稱不可空白'});
  const ids=Array.isArray(req.body?.point_ids)?req.body.point_ids.map(Number).filter(Number.isFinite):[]; const uniq=[...new Set(ids)]; if(!uniq.length)return res.status(400).json({error:'請至少選擇一個巡邏點'});
  const placeholders=uniq.map(()=>'?').join(','); const points=db.prepare(`SELECT id FROM attendance_locations WHERE tenant_id=? AND community_id=? AND location_type='patrol' AND is_active=1 AND id IN (${placeholders})`).all(tid,c.id,...uniq).map(x=>Number(x.id)); if(points.length!==uniq.length)return res.status(400).json({error:'部分巡邏點不存在、停用或不屬於目前社區'});
  const t=now(); const tx=db.transaction(()=>{db.prepare('UPDATE patrol_routes SET community_id=?,name=?,time_label=?,note=?,updated_at=? WHERE id=? AND tenant_id=?').run(c.id,name,String((req.body?.time_label ?? row.time_label) || '').trim().slice(0,80),String((req.body?.note ?? row.note) || '').trim().slice(0,500),t,id,tid);db.prepare('DELETE FROM patrol_route_points WHERE route_id=?').run(id);points.forEach((locationId,i)=>db.prepare('INSERT INTO patrol_route_points (route_id,location_id,sequence_no) VALUES (?,?,?)').run(id,locationId,i+1));}); tx();
  const r=db.prepare('SELECT * FROM patrol_routes WHERE id=?').get(id); const routePoints=db.prepare(`SELECT rp.location_id,rp.sequence_no,l.name,l.address,l.qr_token,l.is_active FROM patrol_route_points rp JOIN attendance_locations l ON l.id=rp.location_id AND l.tenant_id=? WHERE rp.route_id=? ORDER BY rp.sequence_no`).all(tid,id);
  res.json({success:true,route:patrolRoutePayload(r,routePoints)});
});
app.delete('/api/company/attendance/routes/:id',requireCompanyAdmin,requireCompanyPermission('attendance'),(req,res)=>{
  const tid=tenantId(req), id=Number(req.params.id), row=db.prepare('SELECT * FROM patrol_routes WHERE id=? AND tenant_id=?').get(id,tid); if(!row)return res.status(404).json({error:'找不到巡邏動線'});
  const n=db.prepare('SELECT COUNT(*) n FROM attendance_records WHERE tenant_id=? AND patrol_route_id=?').get(tid,id)?.n||0;
  if(Number(n)>0){db.prepare('UPDATE patrol_routes SET is_active=0,updated_at=? WHERE id=? AND tenant_id=?').run(now(),id,tid);return res.json({success:true,action:'deactivated',message:'此動線已有歷史巡邏紀錄，因此改為停用，歷史紀錄會保留。'});}
  db.prepare('DELETE FROM patrol_routes WHERE id=? AND tenant_id=?').run(id,tid); res.json({success:true,action:'deleted',message:'巡邏動線已刪除。'});
});

app.delete('/api/company/attendance/locations/:id',requireCompanyAdmin,requireCompanyPermission('attendance'),(req,res)=>{
  const id=Number(req.params.id), tid=tenantId(req);
  const row=db.prepare('SELECT * FROM attendance_locations WHERE id=? AND tenant_id=?').get(id,tid);
  if(!row)return res.status(404).json({error:'找不到地點'});
  const records=db.prepare('SELECT COUNT(*) AS n FROM attendance_records WHERE tenant_id=? AND location_id=?').get(tid,id);
  if(Number(records?.n||0)>0){
    db.prepare('UPDATE attendance_locations SET is_active=0,updated_at=? WHERE id=? AND tenant_id=?').run(now(),id,tid);
    return res.json({success:true,action:'deactivated',message:'此地點已有歷史紀錄，因此改為停用，歷史巡邏／出勤紀錄會保留。'});
  }
  db.prepare('DELETE FROM attendance_locations WHERE id=? AND tenant_id=?').run(id,tid);
  res.json({success:true,action:'deleted',message:'地點已刪除。'});
});

app.post('/api/company/attendance/locations/:id/regenerate-qr',requireCompanyAdmin,requireCompanyPermission('attendance'),(req,res)=>{
  const id=Number(req.params.id), row=db.prepare('SELECT * FROM attendance_locations WHERE id=? AND tenant_id=?').get(id,tenantId(req)); if(!row)return res.status(404).json({error:'找不到地點'});
  const token=`P-${crypto.randomBytes(12).toString('hex').toUpperCase()}`; db.prepare('UPDATE attendance_locations SET qr_token=?,updated_at=? WHERE id=? AND tenant_id=?').run(token,now(),id,tenantId(req)); res.json({success:true,location:attendanceLocationPayload(db.prepare('SELECT * FROM attendance_locations WHERE id=?').get(id))});
});
app.get('/api/company/attendance/records',requireCompanyAdmin,requireCompanyPermission('attendance'),(req,res)=>{
  const tid=tenantId(req),cid=Number(req.query?.community_id||0),type=attendanceRecordType(req.query?.record_type||''),from=String(req.query?.from||'').trim(),to=String(req.query?.to||'').trim(),shift=String(req.query?.shift||'').trim(); let sql=`SELECT r.*,u.name staff_name,u.employee_id,c.name community_name,l.name location_name,pr.name patrol_route_name,pr.time_label patrol_route_time,se.shift_code FROM attendance_records r JOIN staff_users u ON u.id=r.staff_id AND u.tenant_id=r.tenant_id JOIN communities c ON c.id=r.community_id AND c.tenant_id=r.tenant_id LEFT JOIN attendance_locations l ON l.id=r.location_id AND l.tenant_id=r.tenant_id LEFT JOIN patrol_routes pr ON pr.id=r.patrol_route_id AND pr.tenant_id=r.tenant_id LEFT JOIN schedule_entries se ON se.tenant_id=r.tenant_id AND se.staff_id=r.staff_id AND se.community_id=r.community_id AND se.work_date=substr(${ATT_LOCAL},1,10) WHERE r.tenant_id=?`; const args=[tid]; if(cid){sql+=' AND r.community_id=?';args.push(cid);} if(type){sql+=' AND r.record_type=?';args.push(type);} if(shift){sql+=' AND se.shift_code=?';args.push(shift);} if(/^\d{4}-\d{2}-\d{2}$/.test(from)){sql+=` AND substr(${ATT_LOCAL},1,10)>=?`;args.push(from);} if(/^\d{4}-\d{2}-\d{2}$/.test(to)){sql+=` AND substr(${ATT_LOCAL},1,10)<=?`;args.push(to);} const rows=db.prepare(sql+' ORDER BY r.recorded_at DESC LIMIT 2000').all(...args); res.json({rows});
});

function requirePatrolSiteManager(req,res,next){
  const u=getUser(req);
  if(!u || !isSiteManager(u))return res.status(403).json({error:'只有駐點經理可以管理巡邏點。'});
  const cid=Number(req.body?.community_id||req.query?.community_id||req.params?.community_id||req.session?.activeCommunityId||0);
  if(!cid || !getUserSiteCommunityIds(u).includes(cid))return res.status(403).json({error:'您沒有這個社區的現場管理權限。'});
  req.patrolManagerCommunityId=cid; next();
}
app.get('/api/staff/attendance/patrol-status',requireStaff,requirePatrolSiteManager,(req,res)=>{
  const tid=tenantId(req),cid=req.patrolManagerCommunityId,date=/^\d{4}-\d{2}-\d{2}$/.test(String(req.query?.date||''))?String(req.query.date):taipeiToday();
  const records=db.prepare(`SELECT r.*,u.name staff_name,u.employee_id,l.name location_name,pr.name patrol_route_name FROM attendance_records r JOIN staff_users u ON u.id=r.staff_id AND u.tenant_id=r.tenant_id LEFT JOIN attendance_locations l ON l.id=r.location_id AND l.tenant_id=r.tenant_id LEFT JOIN patrol_routes pr ON pr.id=r.patrol_route_id AND pr.tenant_id=r.tenant_id WHERE r.tenant_id=? AND r.community_id=? AND r.record_type='patrol' AND substr(${ATT_LOCAL},1,10)=? ORDER BY r.recorded_at`).all(tid,cid,date);
  const locations=db.prepare("SELECT * FROM attendance_locations WHERE tenant_id=? AND community_id=? AND location_type='patrol' AND is_active=1 ORDER BY name").all(tid,cid).map(attendanceLocationPayload);
  res.json({date,locations,records,summary:{scans:records.length,points:locations.length,people:[...new Set(records.map(r=>r.staff_id))].length}});
});
app.get('/api/staff/attendance/patrol-management',requireStaff,requirePatrolSiteManager,(req,res)=>{
  const tid=tenantId(req),cid=req.patrolManagerCommunityId;
  const locations=db.prepare("SELECT * FROM attendance_locations WHERE tenant_id=? AND community_id=? AND location_type='patrol' ORDER BY is_active DESC,name").all(tid,cid).map(attendanceLocationPayload);
  const routes=db.prepare('SELECT * FROM patrol_routes WHERE tenant_id=? AND community_id=? ORDER BY is_active DESC,name,id').all(tid,cid).map(r=>{const pts=db.prepare(`SELECT rp.location_id,rp.sequence_no,l.name,l.address,l.qr_token,l.is_active FROM patrol_route_points rp JOIN attendance_locations l ON l.id=rp.location_id AND l.tenant_id=? WHERE rp.route_id=? ORDER BY rp.sequence_no`).all(tid,r.id);return patrolRoutePayload(r,pts);});
  res.json({community:db.prepare("SELECT id,name FROM communities WHERE id=? AND tenant_id=?").get(cid,tid),locations,routes});
});
app.post('/api/staff/attendance/patrol-management/locations',requireStaff,requirePatrolSiteManager,(req,res)=>{
  const tid=tenantId(req),cid=req.patrolManagerCommunityId,name=String(req.body?.name||'').trim(); if(!name)return res.status(400).json({error:'請輸入巡邏點名稱'});
  const lat=req.body?.lat===''||req.body?.lat==null?null:Number(req.body.lat),lng=req.body?.lng===''||req.body?.lng==null?null:Number(req.body.lng); const token=`P-${crypto.randomBytes(12).toString('hex').toUpperCase()}`;const t=now();
  const info=db.prepare('INSERT INTO attendance_locations (tenant_id,community_id,location_type,name,lat,lng,radius_m,qr_token,is_active,created_at,updated_at,address,place_id) VALUES (?,?,?,?,?,?,?,?,1,?,?,?,?)').run(tid,cid,'patrol',name,Number.isFinite(lat)?lat:null,Number.isFinite(lng)?lng:null,Number(attendancePlatformRules().patrol_qr_radius_m||50),token,t,t,String(req.body?.address||'').trim().slice(0,500),'');
  res.json({success:true,location:attendanceLocationPayload(db.prepare('SELECT * FROM attendance_locations WHERE id=?').get(info.lastInsertRowid))});
});
app.delete('/api/staff/attendance/patrol-management/locations/:id',requireStaff,requirePatrolSiteManager,(req,res)=>{
  const tid=tenantId(req),id=Number(req.params.id),row=db.prepare("SELECT * FROM attendance_locations WHERE id=? AND tenant_id=? AND community_id=? AND location_type='patrol'").get(id,tid,req.patrolManagerCommunityId);if(!row)return res.status(404).json({error:'找不到巡邏點'});
  const n=db.prepare('SELECT COUNT(*) n FROM attendance_records WHERE tenant_id=? AND location_id=?').get(tid,id)?.n||0;
  if(Number(n)>0){db.prepare('UPDATE attendance_locations SET is_active=0,updated_at=? WHERE id=? AND tenant_id=?').run(now(),id,tid);return res.json({success:true,action:'deactivated',message:'此巡邏點已有歷史紀錄，因此改為停用，歷史資料會保留。'});}
  db.prepare('DELETE FROM patrol_route_points WHERE location_id=?').run(id);db.prepare('DELETE FROM attendance_locations WHERE id=? AND tenant_id=?').run(id,tid);res.json({success:true,action:'deleted',message:'巡邏點已刪除。'});
});

app.get('/api/staff/attendance/bootstrap',requireStaffFiller,(req,res)=>{
  const u=getUser(req),ids=getSiteAssignments(u).map(x=>Number(x.community_id)).filter(Boolean), rules=attendancePlatformRules();
  if(rules.enabled===false)return res.json({rules,locations:[],communities:[]});
  const placeholders=ids.map(()=>'?').join(',')||'0'; const communities=ids.length?db.prepare(`SELECT id,name,status FROM communities WHERE tenant_id=? AND id IN (${placeholders}) AND status='active' ORDER BY name`).all(tenantId(req),...ids):[];
  const locations=ids.length?db.prepare(`SELECT * FROM attendance_locations WHERE tenant_id=? AND community_id IN (${placeholders}) AND is_active=1 ORDER BY community_id,location_type,name`).all(tenantId(req),...ids):[];
  const patrolIds=new Set(ids.filter(cid=>isPatrolStaff(req,cid)));
  const routes=patrolIds.size?db.prepare(`SELECT * FROM patrol_routes WHERE tenant_id=? AND community_id IN (${[...patrolIds].map(()=>'?').join(',')}) AND is_active=1 ORDER BY community_id,name,id`).all(tenantId(req),...[...patrolIds]):[];
  const routePayloads=routes.map(r=>{const points=db.prepare(`SELECT rp.location_id,rp.sequence_no,l.name,l.address,l.qr_token,l.is_active FROM patrol_route_points rp JOIN attendance_locations l ON l.id=rp.location_id AND l.tenant_id=? WHERE rp.route_id=? AND l.is_active=1 ORDER BY rp.sequence_no`).all(tenantId(req),r.id);return patrolRoutePayload(r,points)});
  res.json({rules,communities,locations:locations.map(attendanceLocationPayload),routes:routePayloads,active_community_id:Number(req.session?.activeCommunityId||0)||null,patrol_access:Object.fromEntries(ids.map(cid=>[cid,isPatrolStaff(req,cid)])),can_manage_patrol:!!isSiteManager(getUser(req))});
});
function attendanceValidateStaffCommunity(req,communityId){return attendanceCommunityForStaff(req,communityId);}
// 社區可能有好幾個出勤打卡點（例如前門、後門）：在任何一個的範圍內都算，選最近的那一個
function attendancePickPoint(tid,cid,preferId,lat,lng,accuracy,rules){
  const pts=db.prepare("SELECT * FROM attendance_locations WHERE tenant_id=? AND community_id=? AND location_type='attendance' AND is_active=1 ORDER BY id").all(tid,cid);
  if(!pts.length)return {error:'找不到有效的出勤打卡點'};
  if(!rules.gps_checkin_enabled)return {location:pts.find(p=>p.id===preferId)||pts[0]};
  if(!Number.isFinite(lat)||!Number.isFinite(lng))return {error:'出勤打卡需要開啟手機定位'};
  const withGps=pts.filter(p=>p.lat!=null&&p.lng!=null);
  if(!withGps.length)return {error:'此打卡點尚未設定 GPS 座標，請聯絡公司管理員'};
  const ranked=withGps.map(p=>({p,d:attendanceDistanceMeters(lat,lng,p.lat,p.lng)})).filter(x=>x.d!=null).sort((a,b)=>a.d-b.d);
  const inside=ranked.find(x=>x.d<=Number(x.p.radius_m||rules.default_checkin_radius_m));
  if(!inside){const n=ranked[0];return {error:`目前距離最近的打卡點「${n.p.name}」約 ${Math.round(n.d)} 公尺，超出允許範圍 ${n.p.radius_m} 公尺`};}
  if(Number.isFinite(accuracy)&&accuracy>Number(rules.max_gps_accuracy_m||150))return {error:`目前 GPS 誤差約 ${Math.round(accuracy)} 公尺，超過系統允許的 ${rules.max_gps_accuracy_m} 公尺，請到戶外或窗邊再試一次`};
  return {location:inside.p};
}
// 離線補傳的時間：不能比現在晚（手機時間被調快），也不收 7 天前的
function attendanceClientTime(v){const t=Date.parse(String(v||''));const n=Date.now();if(!Number.isFinite(t)||t>n+5*60e3)return now();if(t<n-7*86400e3)throw new Error('離線紀錄超過 7 天，無法補傳，請洽主管');return new Date(t).toISOString();}
app.post('/api/staff/attendance/records',requireStaffFiller,(req,res)=>{
  try{
    const u=getUser(req),rules=attendancePlatformRules(); if(rules.enabled===false)return res.status(403).json({error:'平台目前尚未啟用出勤／巡邏功能'});
    const cid=Number(req.body?.community_id||0), c=attendanceValidateStaffCommunity(req,cid); if(!c)return res.status(403).json({error:'您目前沒有這個案場的工作權限'});
    const rt=attendanceRecordType(req.body?.record_type); if(!rt)return res.status(400).json({error:'打卡類型不正確'});
    const clientId=String(req.body?.client_record_id||'').trim()||`C-${Date.now()}-${crypto.randomBytes(5).toString('hex')}`;
    const exists=db.prepare('SELECT * FROM attendance_records WHERE tenant_id=? AND staff_id=? AND client_record_id=?').get(tenantId(req),u.id,clientId); if(exists)return res.json({success:true,duplicate:true,record:exists});
    const lat=req.body?.lat==null||req.body?.lat===''?null:Number(req.body.lat),lng=req.body?.lng==null||req.body?.lng===''?null:Number(req.body.lng),accuracy=req.body?.accuracy_m==null||req.body?.accuracy_m===''?null:Number(req.body.accuracy_m);
    let location=null;
    let patrolRouteId=null;
    if(rt==='patrol'){
      if(!isPatrolStaff(req,cid))return res.status(403).json({error:'目前尚未開通此案場的巡邏工作權限'});
      const token=String(req.body?.qr_token||'').trim(); if(!rules.patrol_qr_enabled||!token)return res.status(400).json({error:'巡邏打卡需要掃描有效 QR Code'});
      location=db.prepare("SELECT * FROM attendance_locations WHERE tenant_id=? AND community_id=? AND location_type='patrol' AND qr_token=? AND is_active=1").get(tenantId(req),cid,token); if(!location)return res.status(400).json({error:'這張 QR Code 不屬於目前案場，或巡邏點已停用'});
      patrolRouteId=Number(req.body?.patrol_route_id||0)||null;
      if(patrolRouteId){const route=db.prepare('SELECT id FROM patrol_routes WHERE id=? AND tenant_id=? AND community_id=? AND is_active=1').get(patrolRouteId,tenantId(req),cid);if(!route)return res.status(400).json({error:'選取的巡邏動線已不存在或已停用'});const inRoute=db.prepare('SELECT 1 FROM patrol_route_points WHERE route_id=? AND location_id=?').get(patrolRouteId,location.id);if(!inRoute)return res.status(400).json({error:'此巡邏點不在目前選取的巡邏動線內'});}
    } else {
      const r=attendancePickPoint(tenantId(req),cid,Number(req.body?.location_id||0),lat,lng,accuracy,rules);
      if(r.error)return res.status(400).json({error:r.error});
      location=r.location;
    }
    // 即時打卡用伺服器時間，避免手機時間被調整；只有離線補傳才用手機記下的時間
    const source=String(req.body?.source||'online')==='offline'?'offline':'online';
    const recordedAt=source==='online'?now():attendanceClientTime(req.body?.recorded_at);
    const info=db.prepare('INSERT INTO attendance_records (tenant_id,staff_id,community_id,location_id,record_type,qr_token,lat,lng,accuracy_m,recorded_at,received_at,source,client_record_id,metadata_json,patrol_route_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(tenantId(req),u.id,cid,location?.id||null,rt,rt==='patrol'?String(req.body.qr_token||''):'',Number.isFinite(lat)?lat:null,Number.isFinite(lng)?lng:null,Number.isFinite(accuracy)?accuracy:null,recordedAt,now(),source,clientId,JSON.stringify({user_agent:String(req.headers['user-agent']||'').slice(0,300)}),patrolRouteId);
    res.json({success:true,id:info.lastInsertRowid,record:db.prepare('SELECT * FROM attendance_records WHERE id=?').get(info.lastInsertRowid)});
  }catch(e){res.status(400).json({error:e.message||'打卡紀錄寫入失敗'});}
});
app.post('/api/staff/attendance/sync',requireStaffFiller,(req,res)=>{
  const rows=Array.isArray(req.body?.records)?req.body.records.slice(0,100):[]; const results=[]; for(const row of rows){
    try{ const fake={body:{...row,source:'offline'},session:req.session,headers:req.headers,path:'/api/staff/attendance/records'}; let done=false; const rr={status(n){this.code=n;return this},json(x){this.payload=x;done=true;return this}}; /* 以相同驗證邏輯重跑：直接呼叫內部函式不依賴 Express chain */
      const u=getUser(req),c=attendanceValidateStaffCommunity(req,Number(row.community_id)); if(!c)throw new Error('案場權限已失效');
      const cid=Number(row.community_id),rt=attendanceRecordType(row.record_type),clientId=String(row.client_record_id||'').trim(); if(!rt)throw new Error('打卡類型不正確'); if(rt==='patrol'&&!isPatrolStaff(req,cid))throw new Error('目前尚未開通此案場的巡邏工作權限'); if(!clientId)throw new Error('離線紀錄缺少識別碼');
      if(db.prepare('SELECT id FROM attendance_records WHERE tenant_id=? AND staff_id=? AND client_record_id=?').get(tenantId(req),u.id,clientId)){results.push({client_record_id:clientId,success:true,duplicate:true});continue;}
      const rules=attendancePlatformRules(); let location=null;
      const lat=Number.isFinite(Number(row.lat))?Number(row.lat):null,lng=Number.isFinite(Number(row.lng))?Number(row.lng):null,accuracy=Number.isFinite(Number(row.accuracy_m))?Number(row.accuracy_m):null;
      let patrolRouteId=null;
      if(rt==='patrol'){const token=String(row.qr_token||'').trim();location=db.prepare("SELECT * FROM attendance_locations WHERE tenant_id=? AND community_id=? AND location_type='patrol' AND qr_token=? AND is_active=1").get(tenantId(req),cid,token);if(!location)throw new Error('巡邏 QR 已失效或不屬於此案場');patrolRouteId=Number(row.patrol_route_id||0)||null;if(patrolRouteId){const route=db.prepare('SELECT id FROM patrol_routes WHERE id=? AND tenant_id=? AND community_id=? AND is_active=1').get(patrolRouteId,tenantId(req),cid);if(!route)throw new Error('巡邏動線已停用');if(!db.prepare('SELECT 1 FROM patrol_route_points WHERE route_id=? AND location_id=?').get(patrolRouteId,location.id))throw new Error('此巡邏點不在選取的動線內');}}
      else {const pick=attendancePickPoint(tenantId(req),cid,Number(row.location_id||0),lat,lng,accuracy,rules);if(pick.error)throw new Error(pick.error);location=pick.location;}
      const info=db.prepare('INSERT INTO attendance_records (tenant_id,staff_id,community_id,location_id,record_type,qr_token,lat,lng,accuracy_m,recorded_at,received_at,source,client_record_id,metadata_json,patrol_route_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(tenantId(req),u.id,cid,location?.id||null,rt,rt==='patrol'?String(row.qr_token||''):'',lat,lng,accuracy,attendanceClientTime(row.recorded_at),now(),'offline',clientId,JSON.stringify({synced:true,user_agent:String(req.headers['user-agent']||'').slice(0,300)}),patrolRouteId);results.push({client_record_id:clientId,success:true,id:info.lastInsertRowid});
    }catch(e){results.push({client_record_id:String(row.client_record_id||''),success:false,error:e.message||'同步失敗'});}
  } res.json({success:true,results});
});
app.get('/api/staff/attendance/records',requireStaffFiller,(req,res)=>{const u=getUser(req),cid=Number(req.query?.community_id||0),rows=db.prepare(`SELECT r.*,c.name community_name,l.name location_name,pr.name patrol_route_name,pr.time_label patrol_route_time FROM attendance_records r JOIN communities c ON c.id=r.community_id AND c.tenant_id=r.tenant_id LEFT JOIN attendance_locations l ON l.id=r.location_id AND l.tenant_id=r.tenant_id LEFT JOIN patrol_routes pr ON pr.id=r.patrol_route_id AND pr.tenant_id=r.tenant_id WHERE r.tenant_id=? AND r.staff_id=? ${cid?'AND r.community_id=?':''} ORDER BY r.recorded_at DESC LIMIT 100`).all(...([tenantId(req),u.id].concat(cid?[cid]:[])));res.json({rows});});

app.get('/api/company/templates',requireCompanyAdmin,requireCompanyPermission('manage-templates'),(req,res)=>res.json({globalTemplates:db.prepare('SELECT id,name,filename,is_active,created_at FROM templates WHERE tenant_id IS NULL ORDER BY is_active DESC,id DESC').all(),companyTemplates:db.prepare('SELECT id,name,filename,is_active,created_at FROM templates WHERE tenant_id=? ORDER BY is_active DESC,id DESC').all(tenantId(req))}));
const upload=multer({storage:multer.diskStorage({destination:(req,file,cb)=>cb(null,TEMPLATES_DIR),filename:(req,file,cb)=>cb(null,Date.now()+'-'+file.originalname.replace(/[^\\w.\\-\\u4e00-\\u9fa5]/g,'_'))}),fileFilter:(req,file,cb)=>file.originalname.toLowerCase().endsWith('.docx')?cb(null,true):cb(new Error('只允許上傳 .docx 檔案'))});

const analyzerUpload=multer({storage:multer.diskStorage({destination:(req,file,cb)=>cb(null,TEMPLATES_DIR),filename:(req,file,cb)=>cb(null,'__analysis__'+Date.now()+'-'+file.originalname.replace(/[^\w.\-\u4e00-\u9fa5]/g,'_'))}),fileFilter:(req,file,cb)=>['.docx','.xlsx','.xlsm'].includes(path.extname(file.originalname).toLowerCase())?cb(null,true):cb(new Error('只允許上傳 .docx、.xlsx、.xlsm 檔案'))});
app.post('/api/admin/template-analyze',requireSuperAdmin,analyzerUpload.single('template'),(req,res)=>{if(!req.file)return res.status(400).json({error:'未收到檔案'});const filePath=path.join(TEMPLATES_DIR,req.file.filename);try{const result=analyzeTemplate(filePath);res.json({success:true,analysis:result});}catch(err){console.error(err);res.status(400).json({error:'模板分析失敗',detail:err.message});}finally{try{fs.unlinkSync(filePath)}catch(e){}}});
app.post('/api/company/templates',requireCompanyAdmin,requireCompanyPermission('manage-templates'),upload.single('template'),(req,res)=>{if(!req.file)return res.status(400).json({error:'未收到檔案'});db.prepare('INSERT INTO templates (name,filename,is_active,created_at,tenant_id) VALUES (?,?,0,?,?)').run(req.body.name||req.file.originalname,req.file.filename,now(),tenantId(req));res.json({success:true});});
app.post('/api/company/templates/:id/adopt',requireCompanyAdmin,requireCompanyPermission('manage-templates'),(req,res)=>{const source=db.prepare('SELECT * FROM templates WHERE id=? AND tenant_id IS NULL').get(req.params.id);if(!source)return res.status(404).json({error:'找不到平台制式範本'});const safe=source.filename.replace(/[^\w.\-\u4e00-\u9fa5]/g,'_');const filename=`${Date.now()}-${tenantId(req)}-${safe}`;fs.copyFileSync(path.join(TEMPLATES_DIR,source.filename),path.join(TEMPLATES_DIR,filename));db.prepare('INSERT INTO templates (name,filename,is_active,created_at,tenant_id) VALUES (?,?,0,?,?)').run(source.name,filename,now(),tenantId(req));res.json({success:true});});
app.put('/api/company/templates/:id',requireCompanyAdmin,requireCompanyPermission('manage-templates'),(req,res)=>{const id=Number(req.params.id);const tpl=db.prepare('SELECT * FROM templates WHERE id=? AND tenant_id=?').get(id,tenantId(req));if(!tpl)return res.status(404).json({error:'找不到公司範本'});const name=String(req.body?.name||'').trim();if(!name)return res.status(400).json({error:'範本名稱不可空白'});db.prepare('UPDATE templates SET name=? WHERE id=? AND tenant_id=?').run(name,id,tenantId(req));res.json({success:true});});
app.post('/api/company/templates/:id/replace',requireCompanyAdmin,requireCompanyPermission('manage-templates'),upload.single('template'),(req,res)=>{const id=Number(req.params.id);const tpl=db.prepare('SELECT * FROM templates WHERE id=? AND tenant_id=?').get(id,tenantId(req));if(!tpl)return res.status(404).json({error:'找不到公司範本'});if(!req.file)return res.status(400).json({error:'未收到檔案'});const oldPath=path.join(TEMPLATES_DIR,tpl.filename);if(fs.existsSync(oldPath))fs.unlinkSync(oldPath);db.prepare('UPDATE templates SET filename=? WHERE id=? AND tenant_id=?').run(req.file.filename,id,tenantId(req));res.json({success:true});});
app.post('/api/company/templates/:id/activate',requireCompanyAdmin,requireCompanyPermission('manage-templates'),(req,res)=>{const id=Number(req.params.id);const tpl=db.prepare('SELECT id FROM templates WHERE id=? AND tenant_id=?').get(id,tenantId(req));if(!tpl)return res.status(404).json({error:'找不到公司範本'});db.prepare('UPDATE templates SET is_active=0 WHERE tenant_id=?').run(tenantId(req));db.prepare('UPDATE templates SET is_active=1 WHERE id=? AND tenant_id=?').run(id,tenantId(req));res.json({success:true});});
app.delete('/api/company/templates/:id',requireCompanyAdmin,requireCompanyPermission('manage-templates'),(req,res)=>{const tpl=db.prepare('SELECT * FROM templates WHERE id=? AND tenant_id=?').get(req.params.id,tenantId(req));if(tpl){const p=path.join(TEMPLATES_DIR,tpl.filename);if(fs.existsSync(p))fs.unlinkSync(p);db.prepare('DELETE FROM templates WHERE id=? AND tenant_id=?').run(req.params.id,tenantId(req));}res.json({success:true});});

function generateForSubmission(req,res,id,templateId){
  const submission=db.prepare('SELECT * FROM submissions WHERE id=? AND tenant_id=?').get(id,tenantId(req));
  if(!submission)return res.status(404).json({error:'找不到該筆紀錄'});
  const template=templateId?db.prepare('SELECT * FROM templates WHERE id=? AND (tenant_id=? OR tenant_id IS NULL)').get(templateId,tenantId(req)):(db.prepare('SELECT * FROM templates WHERE tenant_id=? AND is_active=1').get(tenantId(req))||db.prepare('SELECT * FROM templates WHERE tenant_id IS NULL AND is_active=1').get());
  if(!template)return res.status(400).json({error:'尚未設定公司 Word 範本，請先到「Word 範本」上傳並啟用一份範本'});
  try{const d=JSON.parse(submission.data);const buffer=generateDocx(path.join(TEMPLATES_DIR,template.filename),handover.flattenForDocx(d));const fileName=`${handover.FORM_TYPES[handover.cleanFormType(submission.form_type)].label}_${d.community_name||submission.id}_${submission.id}.docx`;res.setHeader('Content-Disposition',`attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`);res.setHeader('Content-Type','application/vnd.openxmlformats-officedocument.wordprocessingml.document');res.send(buffer);}catch(err){console.error(err);res.status(500).json({error:'產生 Word 檔失敗，請確認範本內的 {{欄位代碼}} 是否正確',detail:err.message});}
}
app.get('/api/company/generate/:submissionId',requireCompanyAdmin,requireCompanyPermission('view-submissions'),(req,res)=>generateForSubmission(req,res,Number(req.params.submissionId),req.query.templateId?Number(req.query.templateId):null));
app.delete('/api/company/submissions/:id',requireCompanyAdmin,requireCompanyPermission('view-submissions'),(req,res)=>{db.prepare('DELETE FROM submissions WHERE id=? AND tenant_id=?').run(req.params.id,tenantId(req));res.json({success:true});});

// Super admin template management: templates without tenant are global; company templates are visible here too.
app.get('/api/admin/templates',requireSuperAdmin,(req,res)=>res.json(db.prepare(`SELECT tp.*,t.name tenant_name FROM templates tp LEFT JOIN tenants t ON t.id=tp.tenant_id ORDER BY tp.id DESC`).all()));
app.post('/api/admin/templates',requireSuperAdmin,upload.single('template'),(req,res)=>{if(!req.file)return res.status(400).json({error:'未收到檔案'});const tid=req.body.tenant_id?Number(req.body.tenant_id):null;db.prepare('INSERT INTO templates (name,filename,is_active,created_at,tenant_id) VALUES (?,?,0,?,?)').run(req.body.name||req.file.originalname,req.file.filename,now(),tid);res.json({success:true});});
app.post('/api/admin/templates/:id/activate',requireSuperAdmin,(req,res)=>{const tpl=db.prepare('SELECT * FROM templates WHERE id=?').get(req.params.id);if(!tpl)return res.status(404).json({error:'找不到範本'});if(tpl.tenant_id===null) db.prepare('UPDATE templates SET is_active=0 WHERE tenant_id IS NULL').run(); else db.prepare('UPDATE templates SET is_active=0 WHERE tenant_id=?').run(tpl.tenant_id);db.prepare('UPDATE templates SET is_active=1 WHERE id=?').run(req.params.id);res.json({success:true});});
app.delete('/api/admin/templates/:id',requireSuperAdmin,(req,res)=>{const tpl=db.prepare('SELECT * FROM templates WHERE id=?').get(req.params.id);if(tpl){const p=path.join(TEMPLATES_DIR,tpl.filename);if(fs.existsSync(p))fs.unlinkSync(p);db.prepare('DELETE FROM templates WHERE id=?').run(req.params.id);}res.json({success:true});});
app.get('/api/admin/generate/:submissionId',requireSuperAdmin,(req,res)=>{const submission=db.prepare('SELECT * FROM submissions WHERE id=?').get(req.params.submissionId);if(!submission)return res.status(404).json({error:'找不到該筆紀錄'});const template=req.query.templateId?db.prepare('SELECT * FROM templates WHERE id=?').get(req.query.templateId):(db.prepare('SELECT * FROM templates WHERE tenant_id=? AND is_active=1').get(submission.tenant_id)||db.prepare('SELECT * FROM templates WHERE tenant_id IS NULL AND is_active=1').get());if(!template)return res.status(400).json({error:'尚未設定該公司的 Word 範本'});try{const d=JSON.parse(submission.data);const buffer=generateDocx(path.join(TEMPLATES_DIR,template.filename),handover.flattenForDocx(d));const fileName=`${handover.FORM_TYPES[handover.cleanFormType(submission.form_type)].label}_${d.community_name||submission.id}_${submission.id}.docx`;res.setHeader('Content-Disposition',`attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`);res.setHeader('Content-Type','application/vnd.openxmlformats-officedocument.wordprocessingml.document');res.send(buffer);}catch(err){console.error(err);res.status(500).json({error:'產生 Word 檔失敗',detail:err.message});}});

// ===== 智慧班表模組 V1 =====
// 三套排班規則完全分離：行政／保全／機動。
// 班表資料一律以 tenant_id 隔離，不讀取其他公司的排班資料。

const SCHEDULE_MENU_ITEMS = PLATFORM_COMPANY_SCHEDULE_MENU;

function schedulePlatformRules(){ return readPlatformRules().schedule; }
function scheduleEffectiveRule(tenantIdValue, communityId, category){
  const platform=schedulePlatformRules();
  const base=category==='admin'?platform.admin:(platform[category]||{});
  const local=scheduleGetRule(tenantIdValue,communityId,category).config||{};
  if(category==='admin') return {manager:{...platform.admin.manager,...(local.manager||{})},secretary:{...platform.admin.secretary,...(local.secretary||{})}};
  return {...base,...local};
}
function scheduleEnsureSchema(){
  db.exec(`
    CREATE TABLE IF NOT EXISTS schedule_profiles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id INTEGER NOT NULL,
      staff_id INTEGER NOT NULL,
      schedule_role TEXT NOT NULL DEFAULT '',
      default_shift TEXT NOT NULL DEFAULT '',
      rest_days INTEGER NOT NULL DEFAULT 6,
      self_select_days INTEGER NOT NULL DEFAULT 2,
      community_ids_json TEXT NOT NULL DEFAULT '[]',
      notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(tenant_id,staff_id),
      FOREIGN KEY(staff_id) REFERENCES staff_users(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS schedule_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id INTEGER NOT NULL,
      community_id INTEGER,
      category TEXT NOT NULL,
      config_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(tenant_id,community_id,category)
    );
    CREATE TABLE IF NOT EXISTS schedule_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id INTEGER NOT NULL,
      month TEXT NOT NULL,
      work_date TEXT NOT NULL,
      staff_id INTEGER NOT NULL,
      community_id INTEGER,
      category TEXT NOT NULL,
      shift_code TEXT NOT NULL DEFAULT 'work',
      status TEXT NOT NULL DEFAULT 'planned',
      source TEXT NOT NULL DEFAULT 'manual',
      note TEXT NOT NULL DEFAULT '',
      created_by INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(tenant_id,work_date,staff_id,community_id),
      FOREIGN KEY(staff_id) REFERENCES staff_users(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_schedule_entries_tenant_month ON schedule_entries(tenant_id,month,category);
    CREATE TABLE IF NOT EXISTS schedule_swaps (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id INTEGER NOT NULL,
      work_date TEXT NOT NULL,
      community_id INTEGER,
      from_staff_id INTEGER NOT NULL,
      to_staff_id INTEGER NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'approved',
      created_by INTEGER,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS schedule_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id INTEGER NOT NULL,
      staff_id INTEGER NOT NULL,
      community_id INTEGER,
      work_date TEXT NOT NULL,
      request_type TEXT NOT NULL,
      target_staff_id INTEGER,
      reason TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      created_by INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS schedule_overtime (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id INTEGER NOT NULL,
      staff_id INTEGER NOT NULL,
      community_id INTEGER,
      work_date TEXT NOT NULL,
      hours REAL NOT NULL DEFAULT 0,
      category TEXT NOT NULL DEFAULT '',
      shift_code TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      created_by INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
}
scheduleEnsureSchema();

function scheduleJson(v, fallback={}){try{const x=JSON.parse(v||'');return x&&typeof x==='object'?x:fallback;}catch{return fallback;}}
function scheduleArray(v){try{const x=JSON.parse(v||'[]');return Array.isArray(x)?x:[];}catch{return [];}}
function scheduleMonth(value){const s=String(value||'').trim();return /^\d{4}-\d{2}$/.test(s)?s:(new Date().toISOString().slice(0,7));}
function scheduleDaysInMonth(month){const [y,m]=scheduleMonth(month).split('-').map(Number);return new Date(Date.UTC(y,m,0)).getUTCDate();}
function scheduleDate(month,day){return `${scheduleMonth(month)}-${String(day).padStart(2,'0')}`;}
function scheduleWorkdays(month){return Array.from({length:scheduleDaysInMonth(month)},(_,i)=>scheduleDate(month,i+1));}
function scheduleDefaultRole(u){
  if(!u) return '';
  // 已設定組織職位：排班方式由職位決定（內勤見紅休，不排班）
  try{const o=orgApi?.memberInfo(u);if(o)return o.schedule==='office'?'':o.schedule;}catch{}
  // 舊資料有些把職務存於 staff_users，有些存於每個駐點的工作指派；兩邊都讀，
  // 避免「經理（社區管理）」在畫面上是經理，班表模組卻被判定成沒有排班身分。
  const assignments=getSiteAssignments(u);
  const jobs=[...new Set([...getJobCategories(u),...assignments.flatMap(a=>Array.isArray(a.job_categories)?a.job_categories:[])].map(x=>String(x||'').trim()).filter(Boolean))];
  const levels=[u.job_level,...assignments.map(a=>a.job_level)].map(x=>String(x||'').trim());
  if(jobs.some(x=>x==='機動'||x.includes('機動'))) return 'mobile';
  if(jobs.some(x=>x==='保全'||x.includes('保全'))) return 'security';
  if(jobs.some(x=>x==='秘書'||x.includes('秘書')||x==='社區管理'||x.includes('社區管理'))||levels.some(x=>x==='經理'||x.includes('經理'))) return 'admin';
  return '';
}
function scheduleSyncProfileFromStaff(tenantIdValue,staffId){
  const u=db.prepare('SELECT * FROM staff_users WHERE id=? AND tenant_id=?').get(Number(staffId),tenantIdValue);
  if(!u) return null;
  const role=scheduleDefaultRole(u);
  const existing=db.prepare('SELECT * FROM schedule_profiles WHERE tenant_id=? AND staff_id=?').get(tenantIdValue,Number(staffId));
  if(!role){
    if(existing) db.prepare("UPDATE schedule_profiles SET schedule_role='',community_ids_json='[]',updated_at=? WHERE tenant_id=? AND staff_id=?").run(now(),tenantIdValue,Number(staffId));
    return null;
  }
  const assigned=getSiteAssignments(u).map(x=>Number(x.community_id)).filter(Boolean);
  const pr=schedulePlatformRules();
  const defaultShift=existing?.default_shift || (role==='security'?(pr.security.shift||'day'):'');
  const restDays=existing?.rest_days!=null?Number(existing.rest_days):(role==='security'?Number(pr.security.rest_days||6):role==='mobile'?Number(pr.mobile.rest_days||6):Number(pr.admin.manager.rest_days||8));
  const selfDays=existing?.self_select_days!=null?Number(existing.self_select_days):Math.min(role==='security'?Number(pr.security.self_select_days||2):role==='mobile'?Number(pr.mobile.self_select_days||2):0,restDays);
  const notes=existing?.notes||'';
  db.prepare(`INSERT INTO schedule_profiles (tenant_id,staff_id,schedule_role,default_shift,rest_days,self_select_days,community_ids_json,notes,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(tenant_id,staff_id) DO UPDATE SET schedule_role=excluded.schedule_role,default_shift=excluded.default_shift,community_ids_json=excluded.community_ids_json,updated_at=excluded.updated_at`).run(tenantIdValue,Number(staffId),role,defaultShift,Math.max(0,Math.min(31,restDays)),Math.max(0,Math.min(restDays,selfDays)),JSON.stringify(assigned),notes,now(),now());
  return scheduleGetProfile(tenantIdValue,Number(staffId));
}

function scheduleGetProfile(tenantIdValue,staffId){
  let p=db.prepare('SELECT * FROM schedule_profiles WHERE tenant_id=? AND staff_id=?').get(tenantIdValue,staffId);
  if(p){
    if(!p.schedule_role){
      const legacyUser=db.prepare('SELECT * FROM staff_users WHERE id=? AND tenant_id=? AND is_active=1').get(staffId,tenantIdValue);
      const inferred=scheduleDefaultRole(legacyUser);
      if(inferred){
        const assigned=getSiteAssignments(legacyUser).map(x=>Number(x.community_id)).filter(Boolean);
        db.prepare('UPDATE schedule_profiles SET schedule_role=?,community_ids_json=?,updated_at=? WHERE tenant_id=? AND staff_id=?').run(inferred,JSON.stringify(assigned),now(),tenantIdValue,staffId);
        p=db.prepare('SELECT * FROM schedule_profiles WHERE tenant_id=? AND staff_id=?').get(tenantIdValue,staffId);
      }
    }
    return {...p,community_ids:scheduleArray(p.community_ids_json)};
  }
  const u=db.prepare('SELECT * FROM staff_users WHERE id=? AND tenant_id=? AND is_active=1').get(staffId,tenantIdValue);
  if(!u) return null;
  const role=scheduleDefaultRole(u);
  const pr=schedulePlatformRules();
  const defaultShift=role==='security'?(pr.security.shift||'day'):'';
  const restDays=role==='security'?Number(pr.security.rest_days||6):role==='mobile'?Number(pr.mobile.rest_days||6):Number(pr.admin.manager.rest_days||8);
  const selfDays=role==='security'?Number(pr.security.self_select_days||2):role==='mobile'?Number(pr.mobile.self_select_days||2):0;
  return {tenant_id:tenantIdValue,staff_id:staffId,schedule_role:role,default_shift:defaultShift,rest_days:restDays,self_select_days:selfDays,community_ids:getSiteAssignments(u).map(x=>Number(x.community_id)).filter(Boolean),notes:''};
}
function scheduleUpsertProfile(tenantIdValue,staffId,payload){
  const u=db.prepare('SELECT id,is_active FROM staff_users WHERE id=? AND tenant_id=?').get(staffId,tenantIdValue); if(!u)return null;
  const role=['admin','security','mobile'].includes(payload.schedule_role)?payload.schedule_role:'';
  const shift=['day','night',''].includes(payload.default_shift)?payload.default_shift:'';
  const rest=Math.max(0,Math.min(31,Number(payload.rest_days??6)));
  const self=Math.max(0,Math.min(rest,Number(payload.self_select_days??2)));
  const cids=[...new Set((Array.isArray(payload.community_ids)?payload.community_ids:[]).map(Number).filter(Boolean))];
  const valid=new Set(db.prepare("SELECT id FROM communities WHERE tenant_id=? AND status='active'").all(tenantIdValue).map(x=>Number(x.id)));
  if(cids.some(x=>!valid.has(x))) throw new Error('班表人員包含不屬於本公司的社區');
  const t=now();
  db.prepare(`INSERT INTO schedule_profiles (tenant_id,staff_id,schedule_role,default_shift,rest_days,self_select_days,community_ids_json,notes,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(tenant_id,staff_id) DO UPDATE SET schedule_role=excluded.schedule_role,default_shift=excluded.default_shift,rest_days=excluded.rest_days,self_select_days=excluded.self_select_days,community_ids_json=excluded.community_ids_json,notes=excluded.notes,updated_at=excluded.updated_at`)
    .run(tenantIdValue,staffId,role,shift,rest,self,JSON.stringify(cids),String(payload.notes||'').slice(0,500),t,t);
  return scheduleGetProfile(tenantIdValue,staffId);
}
function scheduleLegacyDefault(category){
  if(category==='security') return {rest_days:6,self_select_days:2,max_consecutive:6,shift:'day'};
  if(category==='mobile') return {rest_days:6,self_select_days:2,max_consecutive:6};
  return {manager:{mode:'red_holiday',rest_days:8,red_dates:[]},secretary:{mode:'rotation',rest_days:8,red_dates:[]}};
}
function scheduleRuleUsesPlatform(category,config){
  if(!config || config.use_platform_defaults!==undefined) return config?.use_platform_defaults!==false;
  const legacy=scheduleLegacyDefault(category);
  return JSON.stringify(config)===JSON.stringify(legacy);
}
function scheduleGetRule(tenantIdValue,communityId,category){
  const platform=schedulePlatformRules();
  const r=db.prepare('SELECT * FROM schedule_rules WHERE tenant_id=? AND community_id IS ? AND category=?').get(tenantIdValue,communityId??null,category);
  if(!r){
    const config=category==='security'?{...platform.security,use_platform_defaults:true}:category==='mobile'?{...platform.mobile,use_platform_defaults:true}:{manager:{...platform.admin.manager,red_dates:[]},secretary:{...platform.admin.secretary,red_dates:[]},use_platform_defaults:true};
    return {tenant_id:tenantIdValue,community_id:communityId??null,category,config};
  }
  let local=scheduleJson(r.config_json,{});
  let uses=scheduleRuleUsesPlatform(category,local);
  if(local.use_platform_defaults===undefined){
    local={...local,use_platform_defaults:uses};
    try{db.prepare('UPDATE schedule_rules SET config_json=?,updated_at=? WHERE id=?').run(JSON.stringify(local),now(),r.id);}catch{}
  }
  if(!uses) return {...r,config:local};
  if(category==='admin') return {...r,config:{manager:{...platform.admin.manager,...(local.manager||{}),red_dates:(local.manager?.red_dates||[])},secretary:{...platform.admin.secretary,...(local.secretary||{}),red_dates:(local.secretary?.red_dates||[])},use_platform_defaults:true}};
  return {...r,config:{...platform[category],...local,use_platform_defaults:true}};
}
function scheduleSetRule(tenantIdValue,communityId,category,config){
  if(!['admin','security','mobile'].includes(category))throw new Error('班表類別不正確');
  if(communityId!==null && communityId!==undefined){const c=db.prepare('SELECT id FROM communities WHERE id=? AND tenant_id=? AND status=\'active\'').get(Number(communityId),tenantIdValue);if(!c)throw new Error('找不到本公司的啟用社區');}
  const t=now();db.prepare(`INSERT INTO schedule_rules (tenant_id,community_id,category,config_json,created_at,updated_at) VALUES (?,?,?,?,?,?) ON CONFLICT(tenant_id,community_id,category) DO UPDATE SET config_json=excluded.config_json,updated_at=excluded.updated_at`).run(tenantIdValue,communityId??null,category,JSON.stringify(config||{}),t,t);
  return scheduleGetRule(tenantIdValue,communityId??null,category);
}
function scheduleListStaff(tenantIdValue){
  const rows=db.prepare("SELECT id,tenant_id,employee_id,name,is_active,work_type,job_category,job_level,job_categories_json,position,role,admin_level FROM staff_users WHERE tenant_id=? AND role='staff' AND is_active=1 ORDER BY employee_id").all(tenantIdValue);
  const cfg=(()=>{try{return orgApi?.configFor(tenantIdValue)||null;}catch{return null;}})();const month=new Date(Date.now()+8*3600e3).toISOString().slice(0,7);
  return rows.map(u=>{const p=scheduleGetProfile(tenantIdValue,u.id);let org=null,rule=null;try{const m=orgApi?.memberInfo(u);if(m)org={position:m.position.name,kind:m.kind,dept:m.dept,dept_name:cfg?.departments.find(x=>x.id===m.dept)?.name||'',shift:m.shift};}catch{}try{rule=coverApi?coverApi.myRule(u,month):null;}catch{}return {...u,job_categories:getJobCategories(u),schedule_profile:p,site_assignments:getSiteAssignments(u),org,rule};});
}
function scheduleValidateEntries(tenantIdValue,month){
  const m=scheduleMonth(month); const rows=db.prepare('SELECT * FROM schedule_entries WHERE tenant_id=? AND month=? ORDER BY work_date,staff_id').all(tenantIdValue,m);
  const byStaff={}; for(const r of rows)(byStaff[r.staff_id]??=[]).push(r);
  const problems=[]; const pr=schedulePlatformRules();
  for(const [sid,list] of Object.entries(byStaff)){
    const first=list[0]; const communityId=first?.community_id??null; const category=first?.category||'security';
    const rule=category==='admin'?pr:{...pr[category]};
    const max=Math.max(1,Number(rule.max_consecutive||pr.max_consecutive||6));
    const work=new Set(list.filter(x=>x.shift_code!=='off'&&x.shift_code!=='leave').map(x=>x.work_date));
    let streak=0;
    if(pr.cross_month_check){
      const prev=new Date(`${m}-01T00:00:00Z`); prev.setUTCDate(prev.getUTCDate()-1); const prevMonth=prev.toISOString().slice(0,7);
      const prior=db.prepare("SELECT work_date,shift_code FROM schedule_entries WHERE tenant_id=? AND staff_id=? AND month=? AND work_date>=? ORDER BY work_date DESC").all(tenantIdValue,Number(sid),prevMonth,`${prevMonth}-${String(Math.max(1,31-max)).padStart(2,'0')}`);
      for(const r of prior){if(r.shift_code==='off'||r.shift_code==='leave')break; streak++; if(streak>=max) break;}
    }
    for(const d of scheduleWorkdays(m)){
      if(work.has(d)){streak++;if(streak>max)problems.push({type:'max-consecutive',staff_id:Number(sid),date:d,community_id:communityId,category,message:`連續工作超過 ${max} 天`});}
      else streak=0;
    }
  }
  return problems;
}
function scheduleUpsertEntry(tenantIdValue,body,createdBy){
  const staffId=Number(body.staff_id),communityId=body.community_id?Number(body.community_id):null,date=String(body.work_date||'');
  if(!/^\d{4}-\d{2}-\d{2}$/.test(date))throw new Error('日期格式不正確');
  const u=db.prepare('SELECT id FROM staff_users WHERE id=? AND tenant_id=? AND is_active=1').get(staffId,tenantIdValue);if(!u)throw new Error('找不到本公司在職人員');
  if(communityId){const c=db.prepare('SELECT id FROM communities WHERE id=? AND tenant_id=? AND status=\'active\'').get(communityId,tenantIdValue);if(!c)throw new Error('社區不屬於本公司');}
  const category=['admin','security','mobile'].includes(body.category)?body.category:'security';
  const shift=String(body.shift_code||'work');
  if(!['work','off','leave','day','night','training'].includes(shift))throw new Error('班別不正確');
  const month=date.slice(0,7),t=now();
  db.prepare(`INSERT INTO schedule_entries (tenant_id,month,work_date,staff_id,community_id,category,shift_code,status,source,note,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(tenant_id,work_date,staff_id,community_id) DO UPDATE SET month=excluded.month,category=excluded.category,shift_code=excluded.shift_code,status=excluded.status,source=excluded.source,note=excluded.note,created_by=excluded.created_by,updated_at=excluded.updated_at`).run(tenantIdValue,month,date,staffId,communityId,category,shift,body.status||'planned',body.source||'manual',String(body.note||'').slice(0,500),createdBy,t,t);
  return db.prepare('SELECT * FROM schedule_entries WHERE tenant_id=? AND work_date=? AND staff_id=? AND community_id IS ?').get(tenantIdValue,date,staffId,communityId);
}
const SCHEDULE_HOLIDAY_API='https://data.ntpc.gov.tw/api/datasets/308dcd75-6434-45bc-a95f-584da4fed251/json?page=0&size=2000';
const SCHEDULE_HOLIDAY_CACHE=new Map();
const SCHEDULE_HOLIDAY_FALLBACK={
  2026:['2026-01-01','2026-02-16','2026-02-17','2026-02-18','2026-02-19','2026-02-20','2026-02-27','2026-02-28','2026-04-03','2026-04-04','2026-04-05','2026-04-06','2026-05-01','2026-06-19','2026-09-25','2026-09-28','2026-10-09','2026-10-10','2026-10-25','2026-10-26','2026-12-25'],
  2027:['2027-01-01','2027-02-04','2027-02-05','2027-02-06','2027-02-07','2027-02-08','2027-02-09','2027-02-10','2027-02-28','2027-03-01','2027-04-04','2027-04-05','2027-04-06','2027-04-30','2027-05-01','2027-06-09','2027-09-15','2027-09-28','2027-10-10','2027-10-11','2027-10-25','2027-12-24','2027-12-25','2027-12-31']
};
function scheduleFallbackRedDates(year){
  const y=Number(year);
  const dates=new Set(SCHEDULE_HOLIDAY_FALLBACK[y]||[]);
  // Government calendar red days include weekends as well as statutory and make-up holidays.
  const d=new Date(Date.UTC(y,0,1));
  while(d.getUTCFullYear()===y){
    if(d.getUTCDay()===0||d.getUTCDay()===6) dates.add(d.toISOString().slice(0,10));
    d.setUTCDate(d.getUTCDate()+1);
  }
  return [...dates].sort();
}
async function scheduleTaiwanHolidayDates(year){
  const y=Number(year); if(SCHEDULE_HOLIDAY_CACHE.has(y)) return SCHEDULE_HOLIDAY_CACHE.get(y);
  try{
    const r=await fetch(SCHEDULE_HOLIDAY_API,{headers:{'Accept':'application/json'},signal:AbortSignal.timeout(5000)});
    if(!r.ok) throw new Error(`holiday API HTTP ${r.status}`);
    const data=await r.json();
    const records=Array.isArray(data)?data:(Array.isArray(data?.result?.records)?data.result.records:[]);
    // Do not exclude weekends: "見紅休" follows every red day on Taiwan's calendar,
    // including Saturdays/Sundays, statutory holidays and substitute holidays.
    const dates=[...new Set(records.filter(x=>Number(x?.year||String(x?.date||'').slice(0,4))===y && ['是','true','1'].includes(String(x?.isholiday??x?.isHoliday??'').trim().toLowerCase())).map(x=>String(x?.date||'').slice(0,10)).filter(x=>/^\d{4}-\d{2}-\d{2}$/.test(x)))].sort();
    if(dates.length){SCHEDULE_HOLIDAY_CACHE.set(y,dates);return dates;}
    throw new Error('holiday API returned no holiday records');
  }catch(e){const fallback=scheduleFallbackRedDates(y);SCHEDULE_HOLIDAY_CACHE.set(y,fallback);return fallback;}
}
function schedulePickRestDays(days,totalRest,preferredDates=new Set(),maxConsecutive=6){
  const off=new Set([...preferredDates].filter(d=>days.includes(d)));
  while(off.size<totalRest){
    let picked=null;
    for(const d of days){if(off.has(d))continue;const idx=days.indexOf(d);const recent=days.slice(Math.max(0,idx-maxConsecutive),idx).filter(x=>!off.has(x));if(recent.length>=maxConsecutive){picked=d;break;}}
    if(!picked){const candidates=days.filter(d=>!off.has(d));if(!candidates.length)break;const step=Math.max(1,Math.floor(days.length/Math.max(1,totalRest)));picked=candidates[Math.min(candidates.length-1,Math.floor(off.size*step))];}
    off.add(picked);
  }
  return off;
}
async function scheduleGenerate(tenantIdValue,month,category,communityId,createdBy){
  const profiles=scheduleListStaff(tenantIdValue).filter(x=>x.schedule_profile?.schedule_role===category);
  const days=scheduleWorkdays(month);let created=0;
  const holidayDates=(await scheduleTaiwanHolidayDates(Number(month.slice(0,4)))).filter(d=>d.startsWith(month));
  const rotationAssignments=new Map();
  if(category==='admin'&&holidayDates.length){
    const groups=new Map();
    for(const person of profiles){for(const cid of (person.schedule_profile?.community_ids||[])){if(communityId&&Number(cid)!==Number(communityId))continue;if(!groups.has(Number(cid))) groups.set(Number(cid),[]); groups.get(Number(cid)).push(person);}}
    for(const [cid,people] of groups){people.sort((a,b)=>Number(a.id)-Number(b.id));const pool=[...new Map(people.map(p=>[p.id,p])).values()];if(pool.length>1)holidayDates.forEach((d,i)=>{const person=pool[i%pool.length];if(!rotationAssignments.has(person.id))rotationAssignments.set(person.id,new Set());rotationAssignments.get(person.id).add(d);});}
  }
  for(const person of profiles){
    const p=person.schedule_profile,jobs=person.job_categories||[],cids=(p.community_ids||[]).filter(Boolean);
    if(category==='mobile'&&!cids.length)continue;
    const targetCommunity=category==='mobile'?null:(communityId||cids[0]||null);const rule=scheduleEffectiveRule(tenantIdValue,targetCommunity,category);
    let totalRest=Number(p.rest_days||rule.rest_days||6),selfDays=Math.min(Number(p.self_select_days||rule.self_select_days||2),totalRest),mode='rotation';
    if(category==='admin'){const isManager=jobs.includes('社區管理')||person.job_level==='經理';const sub=isManager?(rule.manager||{}):(rule.secretary||{});mode=sub.mode||'rotation';totalRest=Number(sub.rest_days||p.rest_days||8);selfDays=0;}
    const existingSelf=db.prepare("SELECT work_date FROM schedule_entries WHERE tenant_id=? AND month=? AND staff_id=? AND shift_code='off' AND source='self-select'").all(tenantIdValue,month,person.id).map(x=>x.work_date);
    const preferred=new Set(existingSelf.slice(0,selfDays));
    if(category==='admin'){if(mode==='red_holiday')holidayDates.forEach(d=>preferred.add(d));else if(mode==='rotation')for(const d of (rotationAssignments.get(person.id)||[]))preferred.add(d);}
    const off=schedulePickRestDays(days,totalRest,preferred,Number(rule.max_consecutive||schedulePlatformRules().max_consecutive||6));
    let ci=0;
    for(const d of days){const isOff=off.has(d);let cid=targetCommunity;if(category==='mobile'&&!isOff){cid=cids[ci%cids.length];ci++;}if(category==='mobile'&&isOff)cid=cids.length?cids[Math.max(0,(ci-1)%cids.length)]:null;const shift=category==='security'?(p.default_shift||rule.shift||'day'):'work';scheduleUpsertEntry(tenantIdValue,{staff_id:person.id,community_id:cid,work_date:d,category,shift_code:isOff?'off':shift,source:'auto'},createdBy);created++;}
  }
  return {created,problems:scheduleValidateEntries(tenantIdValue,month),holiday_dates:holidayDates,holiday_source:'台灣政府辦公日曆紅字日期（含週末、國定假日及補假）；資料服務不可用時使用年度備援',platform_rules:schedulePlatformRules()};
}

const _scheduleOriginalCompanyMenuConfig = app._scheduleOriginalCompanyMenuConfig;
app.get('/api/company/schedule/menu-state',requireCompanyAdmin,(req,res)=>res.json({enabled:true,items:SCHEDULE_MENU_ITEMS}));

app.get('/api/company/schedule/staff',requireCompanyAdmin,requireCompanyPermission('schedule'),(req,res)=>res.json({staff:scheduleListStaff(tenantId(req)),communities:db.prepare("SELECT id,name,status FROM communities WHERE tenant_id=? ORDER BY status DESC,name").all(tenantId(req)),departments:(()=>{try{return orgApi?.configFor(tenantId(req)).departments||[];}catch{return [];}})()}));
app.put('/api/company/schedule/staff/:id',requireCompanyAdmin,requireCompanyPermission('schedule'),(req,res)=>{try{const p=scheduleUpsertProfile(tenantId(req),Number(req.params.id),req.body||{});if(!p)return res.status(404).json({error:'找不到人員'});res.json({success:true,profile:p});}catch(e){res.status(400).json({error:e.message||'班表人員設定失敗'});}});
app.get('/api/company/schedule/rules',requireCompanyAdmin,requireCompanyPermission('schedule'),(req,res)=>{const cid=req.query?.community_id?Number(req.query.community_id):null;const category=String(req.query?.category||'security');res.json(scheduleGetRule(tenantId(req),cid,category));});
app.put('/api/company/schedule/rules',requireCompanyAdmin,requireCompanyPermission('schedule'),(req,res)=>{try{const cid=req.body?.community_id?Number(req.body.community_id):null;const category=String(req.body?.category||'');res.json({success:true,rule:scheduleSetRule(tenantId(req),cid,category,req.body?.config||{})});}catch(e){res.status(400).json({error:e.message||'班表規則儲存失敗'});}});
app.get('/api/company/schedule/month',requireCompanyAdmin,requireCompanyPermission('schedule'),(req,res)=>{const month=scheduleMonth(req.query?.month);const category=['admin','security','mobile'].includes(String(req.query?.category))?String(req.query.category):'security';const cid=req.query?.community_id?Number(req.query.community_id):null;const rows=db.prepare(`SELECT e.*,u.name staff_name,u.employee_id,c.name community_name FROM schedule_entries e JOIN staff_users u ON u.id=e.staff_id LEFT JOIN communities c ON c.id=e.community_id WHERE e.tenant_id=? AND e.month=? AND e.category=? ${cid?'AND e.community_id=?':''} ORDER BY e.work_date,u.employee_id`).all(...(cid?[tenantId(req),month,category,cid]:[tenantId(req),month,category]));res.json({month,category,community_id:cid,entries:rows,problems:scheduleValidateEntries(tenantId(req),month)});});
app.post('/api/company/schedule/generate',requireCompanyAdmin,requireCompanyPermission('schedule'),async(req,res)=>{try{const month=scheduleMonth(req.body?.month);const category=String(req.body?.category||'security');const cid=req.body?.community_id?Number(req.body.community_id):null;const r=await scheduleGenerate(tenantId(req),month,category,cid,getUser(req).id);res.json({success:true,...r});}catch(e){res.status(400).json({error:e.message||'智慧排班失敗'});}});
app.post('/api/company/schedule/entry',requireCompanyAdmin,requireCompanyPermission('schedule'),(req,res)=>{try{res.json({success:true,entry:scheduleUpsertEntry(tenantId(req),req.body||{},getUser(req).id)});}catch(e){res.status(400).json({error:e.message||'班表儲存失敗'});}});
app.delete('/api/company/schedule/entry/:id',requireCompanyAdmin,requireCompanyPermission('schedule'),(req,res)=>{db.prepare('DELETE FROM schedule_entries WHERE id=? AND tenant_id=?').run(Number(req.params.id),tenantId(req));res.json({success:true});});
app.get('/api/company/schedule/swaps',requireCompanyAdmin,requireCompanyPermission('schedule'),(req,res)=>{const rows=db.prepare(`SELECT s.*,a.name from_name,b.name to_name,c.name community_name FROM schedule_swaps s JOIN staff_users a ON a.id=s.from_staff_id JOIN staff_users b ON b.id=s.to_staff_id LEFT JOIN communities c ON c.id=s.community_id WHERE s.tenant_id=? ORDER BY s.created_at DESC`).all(tenantId(req));res.json({rows});});
app.post('/api/company/schedule/swaps',requireCompanyAdmin,requireCompanyPermission('schedule'),(req,res)=>{try{const t=now();const cid=req.body?.community_id?Number(req.body.community_id):null;const from=Number(req.body?.from_staff_id),to=Number(req.body?.to_staff_id);if(!from||!to||from===to)throw new Error('請選擇不同的換班人員');db.prepare('INSERT INTO schedule_swaps (tenant_id,work_date,community_id,from_staff_id,to_staff_id,reason,status,created_by,created_at) VALUES (?,?,?,?,?,?,?,?,?)').run(tenantId(req),String(req.body.work_date||''),cid,from,to,String(req.body.reason||''),String(req.body.status||'approved'),getUser(req).id,t);res.json({success:true});}catch(e){res.status(400).json({error:e.message||'換班紀錄建立失敗'});}});
app.get('/api/company/schedule/requests',requireCompanyAdmin,requireCompanyPermission('schedule'),(req,res)=>{const rows=db.prepare(`SELECT r.*,u.name staff_name,t.name target_staff_name,c.name community_name FROM schedule_requests r JOIN staff_users u ON u.id=r.staff_id LEFT JOIN staff_users t ON t.id=r.target_staff_id LEFT JOIN communities c ON c.id=r.community_id WHERE r.tenant_id=? ORDER BY r.created_at DESC`).all(tenantId(req));res.json({rows});});
app.post('/api/company/schedule/requests',requireCompanyAdmin,requireCompanyPermission('schedule'),(req,res)=>{try{const t=now();const sid=Number(req.body?.staff_id),cid=req.body?.community_id?Number(req.body.community_id):null;if(!sid)throw new Error('請選擇人員');db.prepare('INSERT INTO schedule_requests (tenant_id,staff_id,community_id,work_date,request_type,target_staff_id,reason,status,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(tenantId(req),sid,cid,String(req.body.work_date||''),String(req.body.request_type||'leave'),req.body.target_staff_id?Number(req.body.target_staff_id):null,String(req.body.reason||''),'approved',getUser(req).id,t,t);res.json({success:true});}catch(e){res.status(400).json({error:e.message||'請假／代班紀錄建立失敗'});}});
app.get('/api/company/schedule/overtime',requireCompanyAdmin,requireCompanyPermission('schedule'),(req,res)=>{const rows=db.prepare(`SELECT o.*,u.name staff_name,u.employee_id,c.name community_name FROM schedule_overtime o JOIN staff_users u ON u.id=o.staff_id LEFT JOIN communities c ON c.id=o.community_id WHERE o.tenant_id=? ORDER BY o.work_date DESC,o.id DESC`).all(tenantId(req));res.json({rows});});
app.post('/api/company/schedule/overtime',requireCompanyAdmin,requireCompanyPermission('schedule'),(req,res)=>{try{const sid=Number(req.body?.staff_id),cid=req.body?.community_id?Number(req.body.community_id):null,h=Number(req.body?.hours||0);if(!sid||!(h>0))throw new Error('請填寫人員與加班時數');const t=now();db.prepare('INSERT INTO schedule_overtime (tenant_id,staff_id,community_id,work_date,hours,category,shift_code,reason,status,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(tenantId(req),sid,cid,String(req.body.work_date||''),h,String(req.body.category||''),String(req.body.shift_code||''),String(req.body.reason||''),'pending',getUser(req).id,t,t);res.json({success:true});}catch(e){res.status(400).json({error:e.message||'加班紀錄建立失敗'});}});

// 現場行政：經理／秘書只能查看公司鎖定的社區排班規則，不能修改規則；班表則查看該社區現場完整結果。
function staffAdminCommunityIds(u){
  return [...new Set(getSiteAssignments(u).map(x=>Number(x.community_id)).filter(Boolean))];
}
function requireStaffScheduleAdmin(req,res,next){
  const u=getUser(req); const p=scheduleGetProfile(tenantId(req),u.id);
  if(!p || p.schedule_role!=='admin') return res.status(403).json({error:'此功能僅提供社區經理／秘書使用。'});
  next();
}
app.get('/api/staff/schedule/community',requireStaff,requireStaffScheduleAdmin,(req,res)=>{
  const u=getUser(req), ids=staffAdminCommunityIds(u), month=scheduleMonth(req.query?.month);
  if(!ids.length) return res.json({month,communities:[],entries:[],rules:[]});
  const ph=ids.map(()=>'?').join(',');
  const communities=db.prepare(`SELECT id,name,status FROM communities WHERE tenant_id=? AND status='active' AND id IN (${ph}) ORDER BY name`).all(tenantId(req),...ids);
  const entries=db.prepare(`SELECT e.*,u.name staff_name,u.employee_id,c.name community_name FROM schedule_entries e JOIN staff_users u ON u.id=e.staff_id LEFT JOIN communities c ON c.id=e.community_id WHERE e.tenant_id=? AND e.month=? AND e.community_id IN (${ph}) ORDER BY e.work_date,u.employee_id`).all(tenantId(req),month,...ids);
  const rules=communities.map(c=>({community_id:c.id,name:c.name,admin:scheduleGetRule(tenantId(req),c.id,'admin').config}));
  res.json({month,communities,entries,rules});
});
app.get('/api/staff/schedule/rules',requireStaff,requireStaffScheduleAdmin,(req,res)=>{
  const u=getUser(req), ids=staffAdminCommunityIds(u), ph=ids.map(()=>'?').join(',');
  if(!ids.length) return res.json({rules:[]});
  const communities=db.prepare(`SELECT id,name FROM communities WHERE tenant_id=? AND status='active' AND id IN (${ph}) ORDER BY name`).all(tenantId(req),...ids);
  const rules=communities.map(c=>({community_id:c.id,name:c.name,config:scheduleGetRule(tenantId(req),c.id,'admin').config}));
  res.json({rules});
});
app.get('/api/staff/schedule/requests',requireStaff,requireStaffScheduleAdmin,(req,res)=>{
  const u=getUser(req), ids=staffAdminCommunityIds(u), ph=ids.map(()=>'?').join(',');
  if(!ids.length) return res.json({rows:[]});
  const rows=db.prepare(`SELECT r.*,u.name staff_name,t.name target_staff_name,c.name community_name FROM schedule_requests r JOIN staff_users u ON u.id=r.staff_id LEFT JOIN staff_users t ON t.id=r.target_staff_id LEFT JOIN communities c ON c.id=r.community_id WHERE r.tenant_id=? AND r.community_id IN (${ph}) ORDER BY r.work_date DESC,r.created_at DESC`).all(tenantId(req),...ids);
  res.json({rows});
});
app.get('/api/staff/schedule/overtime',requireStaff,requireStaffScheduleAdmin,(req,res)=>{
  const u=getUser(req), ids=staffAdminCommunityIds(u), ph=ids.map(()=>'?').join(',');
  if(!ids.length) return res.json({rows:[]});
  const rows=db.prepare(`SELECT o.*,u.name staff_name,u.employee_id,c.name community_name FROM schedule_overtime o JOIN staff_users u ON u.id=o.staff_id LEFT JOIN communities c ON c.id=o.community_id WHERE o.tenant_id=? AND o.community_id IN (${ph}) ORDER BY o.work_date DESC,o.id DESC`).all(tenantId(req),...ids);
  res.json({rows});
});

// 現場人員：依本人實際派駐案場查看全班班表，絕不跨公司或跨未授權案場。
app.get('/api/staff/schedule/community-view',requireStaffFiller,(req,res)=>{
  const u=getUser(req), month=scheduleMonth(req.query?.month);
  const assigned=getSiteAssignments(u).map(x=>Number(x.community_id)).filter(Boolean);
  if(!assigned.length)return res.json({month,communities:[],selected_community_id:null,staff:[],entries:[],profile:scheduleGetProfile(tenantId(req),u.id)});
  const ph=assigned.map(()=>'?').join(',');
  const communities=db.prepare(`SELECT id,name,status FROM communities WHERE tenant_id=? AND status='active' AND id IN (${ph}) ORDER BY name`).all(tenantId(req),...assigned);
  const requested=Number(req.query?.community_id||0);
  const selected=communities.some(c=>Number(c.id)===requested)?requested:Number(communities[0]?.id||0);
  if(!selected)return res.json({month,communities,selected_community_id:null,staff:[],entries:[],profile:scheduleGetProfile(tenantId(req),u.id)});
  const staff=scheduleSortStaff(tenantId(req),db.prepare(`SELECT DISTINCT u.id,u.name,u.employee_id,u.position,u.job_level FROM staff_users u WHERE u.tenant_id=? AND u.is_active=1 AND (EXISTS (SELECT 1 FROM staff_work_assignments a WHERE a.staff_id=u.id AND a.tenant_id=u.tenant_id AND a.scope_type='site' AND a.community_id=?) OR EXISTS (SELECT 1 FROM staff_communities sc WHERE sc.staff_id=u.id AND sc.community_id=?)) ORDER BY u.name`).all(tenantId(req),selected,selected));
  const entries=db.prepare(`SELECT e.*,u.name staff_name,u.employee_id,c.name community_name FROM schedule_entries e JOIN staff_users u ON u.id=e.staff_id AND u.tenant_id=e.tenant_id LEFT JOIN communities c ON c.id=e.community_id AND c.tenant_id=e.tenant_id WHERE e.tenant_id=? AND e.month=? AND e.community_id=? ORDER BY e.work_date,u.name`).all(tenantId(req),month,selected);
  const profile=scheduleGetProfile(tenantId(req),u.id);
  const selfOffDates=db.prepare("SELECT work_date FROM schedule_entries WHERE tenant_id=? AND month=? AND staff_id=? AND shift_code='off' AND source='self-select'").all(tenantId(req),month,u.id).map(x=>x.work_date);
  const conflicts=db.prepare("SELECT work_date,COUNT(DISTINCT staff_id) count,GROUP_CONCAT(DISTINCT staff_id) staff_ids FROM schedule_entries WHERE tenant_id=? AND month=? AND community_id=? AND shift_code='off' AND staff_id<>? GROUP BY work_date").all(tenantId(req),month,selected,u.id);
  const rule=(()=>{try{return coverApi?coverApi.myRule(getUser(req),month):null;}catch{return null;}})();
  const draft=(()=>{try{return !!smartApi?.isDraft(tenantId(req),month);}catch{return false;}})();
  // 來代班但不是本案場編制的人員（例如機動）也列進來，排在最後
  // 不排班的人（會計、人事等內勤）不列入案場班表；來代班的只列機動或代班紀錄
  for(let i=staff.length-1;i>=0;i--) if(!['admin','security','mobile'].includes(staff[i].schedule_role)) staff.splice(i,1);
  { const have=new Set(staff.map(x=>x.id)); const extra=[...new Set(entries.filter(e=>!have.has(e.staff_id)).map(e=>e.staff_id))]; if(extra.length){ const more=db.prepare(`SELECT id,name,employee_id,position,job_level FROM staff_users WHERE tenant_id=? AND is_active=1 AND id IN (${extra.map(()=>'?').join(',')})`).all(tenantId(req),...extra); staff.push(...scheduleSortStaff(tenantId(req),more).filter(x=>x.schedule_role==='mobile'||entries.some(e=>e.staff_id===x.id&&e.source==='cover')).map(x=>({...x,visiting:true}))); } }
  { const keep=new Set(staff.map(x=>x.id)); for(let i=entries.length-1;i>=0;i--) if(!keep.has(entries[i].staff_id)) entries.splice(i,1); }
  const selfAllowed=scheduleSelfAllowed(getUser(req),profile,rule);
  const blocked={}; if(selfAllowed&&profile){ for(const day of scheduleWorkdays(month)){ const why=scheduleSelfBlock(tenantId(req),selected,day,u.id,profile.schedule_role); if(why)blocked[day]=why; } }
  res.json({month,communities,selected_community_id:selected,staff,entries:draft?entries.filter(e=>e.source==='self-select'):entries,draft,profile,self_off_dates:selfOffDates,off_conflicts:conflicts,rule,self_allowed:selfAllowed,self_blocked:blocked,self_deadline:scheduleSelfDeadline(tenantId(req),month)});
});

// 現場人員：機動／保全的自選休假與自己的班表資料，後端先備妥；前台介面可獨立接上，不會看到行政資料。
app.get('/api/staff/schedule/month',requireStaffFiller,(req,res)=>{const month=scheduleMonth(req.query?.month);const u=getUser(req);const p=scheduleGetProfile(tenantId(req),u.id);if(!p)return res.status(404).json({error:'尚未設定班表身分'});const category=p.schedule_role;const rows=db.prepare('SELECT e.*,c.name community_name FROM schedule_entries e LEFT JOIN communities c ON c.id=e.community_id WHERE e.tenant_id=? AND e.month=? AND e.staff_id=? ORDER BY e.work_date').all(tenantId(req),month,u.id);res.json({month,category,profile:p,entries:rows,problems:scheduleValidateEntries(tenantId(req),month).filter(x=>x.staff_id===u.id)});});
// 班表人員排序：行政（經理在前、秘書其次）→ 保全 → 機動
function scheduleRankOf(tid,x){
  const role=(scheduleGetProfile(tid,x.id)||{}).schedule_role||'';const pos=`${x.position||''} ${x.job_level||''}`;
  if(role==='admin'||/經理|副理|主任|總幹事|秘書/.test(pos)&&role!=='security'&&role!=='mobile'){ if(/經理|副理|主任|總幹事|主管/.test(pos))return [0,role||'admin']; if(/秘書/.test(pos))return [1,role||'admin']; return [2,role||'admin']; }
  if(role==='security')return [3,role]; if(role==='mobile')return [4,role]; return [5,role];
}
function scheduleSortStaff(tid,list){return list.map(x=>{const [rank,role]=scheduleRankOf(tid,x);return {...x,schedule_role:role,rank};}).sort((a,b)=>a.rank-b.rank||String(a.name).localeCompare(String(b.name),'zh-Hant'));}
// 自選休假會不會撞假：
// - 行政（經理、秘書）彼此不會撞假，可以同一天休
// - 保全：同一天同案場已排休的保全人數，不能超過可代班的機動人數（至少 1）
// - 機動：同一天同案場已有其他機動排休就不行
function scheduleSelfBlock(tid,cid,date,selfId,role){
  if(role==='admin')return '';
  const offs=db.prepare("SELECT DISTINCT e.staff_id,u.name FROM schedule_entries e JOIN staff_users u ON u.id=e.staff_id AND u.tenant_id=e.tenant_id WHERE e.tenant_id=? AND e.work_date=? AND e.community_id=? AND e.shift_code='off' AND e.staff_id<>?").all(tid,date,cid,selfId);
  const same=offs.filter(o=>((scheduleGetProfile(tid,o.staff_id)||{}).schedule_role||'')===role);
  if(!same.length)return '';
  let cap=1;
  if(role==='security'){const mob=db.prepare("SELECT DISTINCT a.staff_id FROM staff_work_assignments a JOIN staff_users u ON u.id=a.staff_id WHERE a.tenant_id=? AND a.scope_type='site' AND a.community_id=? AND u.is_active=1").all(tid,cid).filter(r=>((scheduleGetProfile(tid,r.staff_id)||{}).schedule_role||'')==='mobile');cap=Math.max(1,mob.length);}
  if(same.length<cap)return '';
  return `這一天 ${same.map(x=>x.name).join('、')} 已排休，沒有足夠的${role==='security'?'機動人員可以代班':'機動人力'}，請選擇其他日期。`;
}
// 自選休假回報期限（總後台依公司設定）：每月 N 號前要選好「下個月」的自選休假；0＝不限
function scheduleSelfDeadline(tid,month){
  let day=0;try{day=Number(db.prepare('SELECT self_select_deadline FROM tenants WHERE id=?').get(tid)?.self_select_deadline||0);}catch{}
  if(!day)return {day:0,until:'',closed:false};
  const [y,m]=month.split('-').map(Number);const py=m===1?y-1:y,pm=m===1?12:m-1;const last=new Date(py,pm,0).getDate();
  const until=`${py}-${String(pm).padStart(2,'0')}-${String(Math.min(day,last)).padStart(2,'0')}`;
  const today=new Date(Date.now()+8*3600e3).toISOString().slice(0,10);
  return {day,until,closed:today>until};
}
// 自選休假：保全、機動，以及「固定月休」的行政人員（社區主管、秘書）
function scheduleSelfAllowed(u,p,rule){if(!p)return false;if(['security','mobile'].includes(p.schedule_role))return true;return p.schedule_role==='admin'&&rule?.mode==='fixed_monthly'&&Number(rule.self_select_days||0)>0;}
app.post('/api/staff/schedule/self-select',requireStaffFiller,(req,res)=>{try{
  const u=getUser(req),p=scheduleGetProfile(tenantId(req),u.id);
  if(!scheduleSelfAllowed(u,p,(()=>{try{return coverApi?coverApi.myRule(u,scheduleMonth(req.body?.month)):null;}catch{return null;}})()))return res.status(403).json({error:'您的休假制度不需要自選休假（見紅休或輪排休由行事曆與主管安排）'});
  const month=scheduleMonth(req.body?.month),date=String(req.body?.work_date||'');
  if(!scheduleWorkdays(month).includes(date))throw new Error('日期不在所選月份');
  const ids=getSiteAssignments(u).map(x=>Number(x.community_id)).filter(Boolean);
  const requestedCommunity=Number(req.body?.community_id||ids[0]||0);
  if(!ids.includes(requestedCommunity))throw new Error('您沒有這個案場的排班權限');
  const used=db.prepare("SELECT COUNT(DISTINCT work_date) c FROM schedule_entries WHERE tenant_id=? AND month=? AND staff_id=? AND shift_code='off' AND source='self-select'").get(tenantId(req),month,u.id).c;
  const existingSelf=db.prepare("SELECT 1 FROM schedule_entries WHERE tenant_id=? AND work_date=? AND staff_id=? AND shift_code='off' AND source='self-select' LIMIT 1").get(tenantId(req),date,u.id);
  if(existingSelf)throw new Error('您已選擇這一天休假。');
  if(used>=Number(p.self_select_days||2))throw new Error(`本月最多可自選 ${p.self_select_days||2} 天`);
  const dl=scheduleSelfDeadline(tenantId(req),month);
  if(dl.closed)throw new Error(`${month.slice(5)} 月的自選休假已在 ${dl.until} 截止，未選的休假由公司協助安排。`);
  const collision=scheduleSelfBlock(tenantId(req),requestedCommunity,date,u.id,p.schedule_role);
  if(collision)throw new Error(collision);
  scheduleUpsertEntry(tenantId(req),{staff_id:u.id,community_id:requestedCommunity,work_date:date,category:p.schedule_role,shift_code:'off',source:'self-select',note:'人員自選休假'},u.id);
  res.json({success:true});
}catch(e){res.status(400).json({error:e.message||'自選休假失敗'});}});


// 一次性修復：舊版上傳時已存成亂碼的檔名（住戶名冊匯入紀錄、平台公版、公司資源、SOP、範本）。
// 只會改「能完整還原成 UTF-8」的值，正常的中英文檔名不會被變動；可重複執行。
(function repairStoredFilenames(){
  const targets=[['resident_imports',['original_filename']],['platform_resources',['name','original_name']],['company_resources',['name','original_name']],['sops',['original_filename']],['templates',['name']]];
  for(const [table,cols] of targets){
    try{
      const existing=new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(c=>c.name));
      for(const col of cols){
        if(!existing.has(col)) continue;
        const rows=db.prepare(`SELECT id,${col} AS v FROM ${table} WHERE ${col} IS NOT NULL`).all();
        const upd=db.prepare(`UPDATE ${table} SET ${col}=? WHERE id=?`);
        let fixed=0;
        db.transaction(()=>{for(const r of rows){const v=fixFilenameEncoding(r.v);if(v!==r.v){upd.run(v,r.id);fixed++;}}})();
        if(fixed) console.log(`[檔名編碼修復] ${table}.${col}：已修復 ${fixed} 筆`);
      }
    }catch(e){ console.warn(`[檔名編碼修復] ${table} 略過：${e.message}`); }
  }
})();

// ===== 工作日誌（每日／每週）：路由在 journal-routes.js =====
// ===== 人事管理、借資、人員薪資統計表、人員薪資單、投保級距表 =====
const payroll=require('./payroll-routes')(app,{getWorkHours:()=>workHoursApi,org:orgApi,LI,db,fs,path,DATA_DIR,XLSX,getUser,tenantId,now,effectivePermissions,requireStaff,requireCompanyAdmin,requireSuperAdmin,getSiteAssignments});
// ===== 組織架構（職位、區域、上下級）與帳號密碼 =====
orgApi=require('./org-routes')(app,{db,LI,getUser,tenantId,now,requireCompanyAdmin,requireCompanyPermission,requireSuperAdmin,getSiteAssignments,syncWorkAssignments,guardSensitivePermissions,parsePermissions,PERMISSION_LABELS:STAFF_PERMISSION_LABELS,COMPANY_KEYS:COMPANY_PERMISSION_KEYS,SITE_KEYS:SITE_PERMISSION_KEYS});
require('./account-routes')(app,accountDeps);
// ===== 請假（多層審核、證明補交、連動班表／特休／薪資）=====
const leaveApi=require('./leave-routes')(app,{db,fs,path,crypto,multer,DATA_DIR,getUser,tenantId,now,requireStaff,requireCompanyAdmin,requireSuperAdmin,getSiteAssignments,payroll,org:orgApi,redDates:y=>{const c=SCHEDULE_HOLIDAY_CACHE.get(Number(y));if(!c)scheduleTaiwanHolidayDates(Number(y)).catch(()=>{});return c||scheduleFallbackRedDates(y);}});
const punchFixApi=require('./punch-fix-routes')(app,{db,getUser,tenantId,now,requireStaff,requireCompanyAdmin,getSiteAssignments,org:orgApi,effectivePermissions});
// ===== 交接清冊（經理版／秘書版）設定與智慧帶入 =====
handover.register(app,{db,getUser,tenantId,requireStaffFiller,requireSuperAdmin,getAccessibleCommunity,staffCommunityRows});
require('./journal-routes')(app,{companyCommunityScope:u=>companyCommunityScope(u),db,getUser,tenantId,getSiteAssignments,isSiteManager,effectivePermissions,now,requireStaff,requireCompanyAdmin,requireSuperAdmin,fs,path,DATA_DIR});
require('./duty-routes')(app,{companyCommunityScope:u=>companyCommunityScope(u),db,getUser,tenantId,now,requireStaff,requireCompanyAdmin,isSiteManager,effectivePermissions,staffCommunityRows,org:orgApi});

// ===== 代班／調假／加班（依組織架構調度，連動班表與薪資）=====
// 出勤工時：每日工時計算、出勤工時報表、核定加班、補休期限
const workHoursApi=require('./work-hours')(app,{db,getUser,tenantId,now,requireCompanyAdmin,requireCompanyPermission,requireStaff,getOrg:()=>orgApi,getLeave:()=>leaveApi,redDates:y=>SCHEDULE_HOLIDAY_CACHE.get(Number(y))||scheduleFallbackRedDates(y),scopeOf:companyCommunityScope,hasPermission:(u,k)=>effectivePermissions(u).includes(k)});
leaveApi.setHooks({compAvailableOn:workHoursApi.compAvailableOn,attendanceIssues:workHoursApi.payrollIssues});
{const y=new Date().getFullYear();for(const yy of [y-1,y,y+1])scheduleTaiwanHolidayDates(yy).catch(()=>{});}
coverApi=require('./cover-routes')(app,{db,getUser,tenantId,now,requireStaff,requireCompanyAdmin,getSiteAssignments,org:orgApi,leave:leaveApi,sched:{redDates:y=>{const c=SCHEDULE_HOLIDAY_CACHE.get(Number(y));return c||scheduleFallbackRedDates(y);},platformRules:schedulePlatformRules,effectiveRule:scheduleEffectiveRule,getProfile:scheduleGetProfile,defaultRole:scheduleDefaultRole}});
// ===== 智慧月班表 =====
smartApi=require('./smart-schedule')(app,{db,getUser,tenantId,now,requireCompanyAdmin,requireCompanyPermission,getSiteAssignments,org:orgApi,S:{getProfile:scheduleGetProfile,effectiveRule:scheduleEffectiveRule,platformRules:schedulePlatformRules,holidays:y=>scheduleTaiwanHolidayDates(y),redDatesSync:y=>SCHEDULE_HOLIDAY_CACHE.get(Number(y))||scheduleFallbackRedDates(y),leavePolicy:tid=>leaveApi.policyFor(tid)}});
// ===== 公司內勤首頁儀表板（依職位與權限組合卡片）=====
plansApi=require('./plans')(app,{db,now,requireSuperAdmin,requireCompanyAdmin,getUser,tenantId,getAcct:()=>acctApi});
// Excel 批次匯入：人事（開通帳號＋人事資料）、薪資
require('./staff-import')(app,{db,XLSX,multer,LI,getUser,tenantId,now,requireCompanyAdmin,getOrg:()=>orgApi,getPayroll:()=>payroll,getPlans:()=>plansApi,hasPermission:(u,k)=>effectivePermissions(u).includes(k),getSiteAssignments});
acctApi=require('./accounting-routes')(app,{db,getUser,tenantId,now,requireCompanyAdmin,requireSuperAdmin,effectivePermissions,org:orgApi,XLSX});
contractApi=require('./contract-routes')(app,{db,fs,path,crypto,multer,DATA_DIR,getUser,tenantId,now,requireCompanyAdmin,getSiteAssignments,org:orgApi,acct:acctApi,addons:()=>plansApi});
arApi=require('./ar-routes')(app,{db,getUser,tenantId,now,requireCompanyAdmin,acct:acctApi,contracts:contractApi});
apApi=require('./ap-routes')(app,{db,fs,path,crypto,multer,DATA_DIR,getUser,tenantId,now,requireCompanyAdmin,getSiteAssignments,org:orgApi,acct:acctApi,contracts:contractApi,plans:plansApi});
const advanceReqApi=require('./advance-request-routes')(app,{db,getUser,tenantId,now,requireStaff,requireCompanyAdmin,getSiteAssignments,org:orgApi,effectivePermissions,payroll,ap:apApi});
interviewApi=require('./interview-routes')(app,{db,crypto,getUser,tenantId,now,requireCompanyAdmin,requireSuperAdmin,org:orgApi,acct:acctApi,addons:plansApi});
equipApi=require('./equipment-routes')(app,{db,fs,path,crypto,multer,DATA_DIR,getUser,tenantId,now,requireStaff,requireCompanyAdmin,requireSuperAdmin,getSiteAssignments,effectivePermissions,org:orgApi,plans:plansApi});
require('./bylaws-routes')(app,{db,fs,path,crypto,multer,DATA_DIR,getUser,tenantId,now,requireStaffFiller,residentActiveCommunity,residentCanEdit,staffMenuAllows});
require('./legal-letter-routes')(app,{db,getUser,tenantId,now,requireStaffFiller,requireCompanyAdmin,residentActiveCommunity,residentCanEdit,effectivePermissions,residents:residentApi});
require('./dashboard-routes')(app,{db,getUser,tenantId,effectivePermissions,requireCompanyAdmin,getSiteAssignments,org:orgApi,payroll,equip:equipApi,contracts:contractApi,acct:acctApi,ar:arApi,ap:apApi,interview:interviewApi,plans:plansApi});

// 主機健康檢查（Render Health Check Path 填 /healthz）
app.get('/healthz',(req,res)=>{try{db.prepare('SELECT 1').get();res.json({ok:true,database:db.isPg?'postgres':'sqlite',persistent_storage:!!db.isPg||!DATA_EPHEMERAL});}catch(e){res.status(500).json({ok:false});}});
const backupApi=require('./backup')({db,DATA_DIR});backupApi.schedule();
const twofa=require('./twofactor')({db,DATA_DIR,now,fieldCrypto:db.fieldCrypto,security});
securityApi=require('./security-routes')(app,{db,getUser,tenantId,now,requireCompanyAdmin,requireSuperAdmin,twofa,security,fieldCrypto:db.fieldCrypto,effectivePermissions,getOrg:()=>orgApi,finishStaffLogin,recordLoginFail,lockMessage,isOwnerAccount,backup:backupApi,uploadScan});
accountDeps.needsStrongPassword=u=>securityApi?securityApi.needsStrongPassword(u):true;
app.post('/api/admin/backup/run',requireSuperAdmin,async(req,res)=>{try{const st=await backupApi.run('manual');res.json({success:!st.last_error||/尚未設定異地/.test(st.last_error),status:backupApi.status()});}catch(e){res.status(500).json({error:e.message});}});
try{db.fieldCrypto.activate();}catch(e){console.error("[資安] 個資加密啟用失敗：",e.message);}
app.listen(PORT,()=>console.log(`V4 伺服器已啟動：http://localhost:${PORT}`));
