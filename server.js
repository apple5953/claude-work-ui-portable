// AI 聊天介面：本機伺服器（可切換公司 / 個人帳號）—— 綠色免安裝版
// 只在本機 (127.0.0.1) 提供服務，背後呼叫官方 Claude Code CLI。
// 綠色版：設定、登入資料、工作資料夾、對話紀錄、暫存、紀錄檔都放在本資料夾的 data\ 底下，
// config.json 的相對路徑以本資料夾為基準；優先使用 runtime\ 裡的可攜版 Node / Claude Code。
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

const IS_WIN = process.platform === 'win32';
const APP_DIR = __dirname;
const DATA_DIR = path.join(APP_DIR, 'data');
const PUBLIC_DIR = path.join(APP_DIR, 'public');
const CONV_FILE = path.join(DATA_DIR, 'conversations.json');
const TOKEN_FILE = path.join(DATA_DIR, 'token.txt');
const PID_FILE = path.join(DATA_DIR, 'server.pid');
const LOG_DIR = path.join(DATA_DIR, 'logs');
const TMP_DIR = path.join(DATA_DIR, 'tmp');
const RUNTIME_DIR = path.join(APP_DIR, 'runtime');
const PORTABLE_CLAUDE = path.join(RUNTIME_DIR, 'claude', IS_WIN ? 'claude.exe' : 'claude');
const PORTABLE_GIT_BASH = path.join(RUNTIME_DIR, 'git', 'bin', 'bash.exe');

// ---------- 設定 ----------
function expandEnv(p) {
  return String(p)
    .replace(/%([^%]+)%/g, (m, name) => process.env[name] ?? m)
    .replace(/^~(?=$|[\\/])/, process.env.USERPROFILE || process.env.HOME || '~');
}
function earlyFail(msg) {
  // 背景執行看不到視窗：啟動前的錯誤也寫進紀錄檔
  try { fs.mkdirSync(path.join(DATA_DIR, 'logs'), { recursive: true }); fs.appendFileSync(path.join(DATA_DIR, 'logs', 'server.log'), new Date().toISOString() + ' ' + msg + '\n'); } catch {}
  console.error(msg); process.exit(1);
}
let rawConfig;
try { rawConfig = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'config.json'), 'utf8').replace(/^\uFEFF/, '')); }
catch (e) { earlyFail('config.json 格式錯誤（常見原因：少了逗號、多了逗號、路徑的 \\ 沒寫成兩個）：' + e.message); }
// 帳號清單；configDir 留空代表使用預設（個人）設定，不設定 CLAUDE_CONFIG_DIR
let rawAccounts = rawConfig.accounts;
if (!Array.isArray(rawAccounts) || !rawAccounts.length) {
  // 相容舊版設定檔（只有 workDir / configDir）
  rawAccounts = [{ id: 'work', name: '公司', workDir: rawConfig.workDir, configDir: rawConfig.configDir }];
}
const ACCOUNTS = rawAccounts.map((a, i) => ({
  id: String(a.id || 'acc' + i).replace(/[^\w-]/g, ''),
  name: String(a.name || a.id || '帳號' + (i + 1)),
  // 相對路徑一律以本資料夾為基準（綠色版：資料跟著資料夾走，不寫 C 槽）
  workDir: path.resolve(APP_DIR, expandEnv(a.workDir || path.join('data', 'workspace', String(a.id || i)))),
  configDir: a.configDir ? path.resolve(APP_DIR, expandEnv(a.configDir)) : '',
  // restricted：不能跑指令、不能上網抓頁、檔案只限工作資料夾、不能用完全權限（例：公司帳號只准透過 MCP 碰別的系統）
  restricted: a.restricted === true,
  webSearch: a.webSearch === true,
  // mcpConfig：這個帳號只載入這個檔案裡的 MCP 連接（其他地方設定的一律不載入）
  mcpConfig: a.mcpConfig ? path.resolve(APP_DIR, expandEnv(a.mcpConfig)) : '',
  // guardedMcp：{ file, disallowedTools }，有禁用清單才會載入的 MCP 連接；清單是空的就整個不載入
  guardedMcp: a.guardedMcp && a.guardedMcp.file && Array.isArray(a.guardedMcp.disallowedTools) && a.guardedMcp.disallowedTools.length
    && a.guardedMcp.disallowedTools.every((n) => /^mcp__[\w-]+$/.test(n))
    ? { file: path.resolve(APP_DIR, expandEnv(a.guardedMcp.file)), disallowedTools: a.guardedMcp.disallowedTools } : null,
  // readOnlyDirs：工作資料夾以外，可以讀但不能改的資料夾；denyDirs：一律不能讀也不能改的資料夾
  readOnlyDirs: (Array.isArray(a.readOnlyDirs) ? a.readOnlyDirs : []).map((d) => path.resolve(APP_DIR, expandEnv(d))),
  denyDirs: (Array.isArray(a.denyDirs) ? a.denyDirs : []).map((d) => path.resolve(APP_DIR, expandEnv(d))),
}));
const CONFIG = {
  port: Number(rawConfig.port) || 8765,
  claudeCommand: rawConfig.claudeCommand || (fs.existsSync(PORTABLE_CLAUDE) ? PORTABLE_CLAUDE : 'claude'),
};
const USE_PORTABLE_CLAUDE = path.resolve(APP_DIR, CONFIG.claudeCommand) === PORTABLE_CLAUDE;
const getAccount = (id) => ACCOUNTS.find((a) => a.id === id) || ACCOUNTS[0];
for (const d of [DATA_DIR, LOG_DIR, TMP_DIR]) fs.mkdirSync(d, { recursive: true });

// ---------- 紀錄檔（背景執行沒有視窗，訊息寫到 data\logs\server.log） ----------
const logStream = fs.createWriteStream(path.join(LOG_DIR, 'server.log'), { flags: 'a' });
for (const lvl of ['log', 'error']) {
  const orig = console[lvl].bind(console);
  console[lvl] = (...a) => {
    const line = new Date().toISOString() + ' ' + a.map((x) => (x instanceof Error ? x.stack : String(x))).join(' ');
    try { logStream.write(line + '\n'); } catch {}
    orig(...a);
  };
}
process.on('uncaughtException', (e) => { console.error('uncaught', e); });

// 給 Claude Code 的環境：登入資料、暫存都導到本資料夾
function claudeEnv(acc) {
  const env = { ...process.env };
  if (acc.configDir) env.CLAUDE_CONFIG_DIR = acc.configDir;
  else delete env.CLAUDE_CONFIG_DIR; // configDir 留空＝使用電腦原本的預設設定（會在 C 槽）
  env.TEMP = TMP_DIR; env.TMP = TMP_DIR; env.TMPDIR = TMP_DIR;
  if (USE_PORTABLE_CLAUDE) env.DISABLE_AUTOUPDATER = '1'; // 可攜版由啟動器更新，避免自動更新裝到 C 槽
  if (fs.existsSync(PORTABLE_GIT_BASH)) env.CLAUDE_CODE_GIT_BASH_PATH = PORTABLE_GIT_BASH;
  const extra = [path.join(RUNTIME_DIR, 'claude'), path.join(RUNTIME_DIR, 'node')].filter((d) => fs.existsSync(d));
  const key = Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'PATH';
  env[key] = extra.concat(env[key] ? [env[key]] : []).join(path.delimiter);
  return env;
}
for (const a of ACCOUNTS) {
  fs.mkdirSync(a.workDir, { recursive: true });
  if (a.configDir) fs.mkdirSync(a.configDir, { recursive: true });
}

// 每次啟動產生一組隨機 token，避免其他網頁偷偷呼叫本機 API
// 介面自我更新後重啟時沿用同一組 token，瀏覽器不用重開
const TOKEN = /^[0-9a-f]{48}$/.test(process.env.CWU_TOKEN || '') ? process.env.CWU_TOKEN : crypto.randomBytes(24).toString('hex');
delete process.env.CWU_TOKEN;
fs.writeFileSync(TOKEN_FILE, TOKEN);

// ---------- 對話儲存 ----------
let conversations = [];
try { conversations = JSON.parse(fs.readFileSync(CONV_FILE, 'utf8')); } catch { conversations = []; }
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = CONV_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(conversations, null, 1));
    fs.renameSync(tmp, CONV_FILE);
  }, 200);
}
const findConv = (id) => conversations.find((c) => c.id === id);
const summary = (c) => ({ id: c.id, title: c.title, updated: c.updated, account: c.account, projectId: c.projectId || null, pinned: !!c.pinned, order: typeof c.order === 'number' ? c.order : null });

// ---------- 專案（每個專案＝一個工作資料夾＋底下的對話） ----------
const PROJ_FILE = path.join(DATA_DIR, 'projects.json');
let projects = [];
try { projects = JSON.parse(fs.readFileSync(PROJ_FILE, 'utf8')); } catch { projects = []; }
function saveProjects() { const tmp = PROJ_FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(projects, null, 1)); fs.renameSync(tmp, PROJ_FILE); }
const findProject = (id) => projects.find((x) => x.id === id);
const safeName = (n) => String(n || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim().slice(0, 60) || '專案';
function projectDir(acc, name, workDir) {
  const w = String(workDir || '').trim();
  if (w) {
    const full = path.resolve(APP_DIR, expandEnv(w));
    if (!path.isAbsolute(w) && !w.startsWith('%') && !w.startsWith('~')) return path.join(acc.workDir, safeName(w));
    return full;
  }
  return path.join(acc.workDir, safeName(name));
}
// 對話實際工作的資料夾：有專案用專案資料夾，否則用帳號工作資料夾
// ---------- 收件匣：只能從 from 帳號流向 to 帳號（例：公司 AI 的產出 → 個人 AI 讀） ----------
const EXCHANGE = (() => {
  const x = rawConfig.exchange || {};
  const from = ACCOUNTS.find((a) => a.id === (x.from || 'work'));
  const to = ACCOUNTS.find((a) => a.id === (x.to || 'personal'));
  if (!from || !to || from === to || x.enabled === false) return null;
  return { from: from.id, to: to.id, dir: path.join(from.workDir, String(x.folder || '收件匣').replace(/[\\/:*?"<>|]/g, '_')) };
})();
const INBOX_EXT = /\.(md|txt|csv|json|html)$/i;
function inboxFile(name) {
  const n = path.basename(String(name || ''));
  if (!n || n !== String(name) || !INBOX_EXT.test(n)) return null;
  return path.join(EXCHANGE.dir, n);
}

// ---------- 自動分派：由 to 帳號（個人）判斷，只有公開資訊類工作才交給 from 帳號（公司） ----------
// 兩道關：1 本機黑名單（命中就留個人，AI 判斷錯也送不出去） 2 小模型判斷＋改寫成不帶背景的題目，改寫後再過一次黑名單。
// 拿不準、判斷失敗、題目太長，一律留在個人。
const ROUTER = (() => {
  const r = rawConfig.router || {};
  if (!EXCHANGE || r.enabled === false) return null;
  const file = r.blocklistFile ? path.resolve(APP_DIR, expandEnv(r.blocklistFile)) : path.join(DATA_DIR, 'router-blocklist.txt');
  if (!fs.existsSync(file)) {
    try { fs.writeFileSync(file, '# 自動分派黑名單：一行一個詞，訊息裡出現任何一個就一律留在個人帳號，不會送去公司。\n# 不分大小寫。# 開頭是說明。\n'); } catch {}
  }
  return { file, model: String(r.model || 'haiku').replace(/[^\w.\-\[\]]/g, ''), maxTask: Number(r.maxTaskChars) || 600 };
})();
function routerWords() {
  try {
    return fs.readFileSync(ROUTER.file, 'utf8').replace(/^﻿/, '').split(/\r?\n/).map((x) => x.trim()).filter((x) => x && !x.startsWith('#'));
  } catch { return null; } // 讀不到黑名單＝不分派
}
function blockHit(text) {
  const words = routerWords();
  if (!words) return '（黑名單讀不到）';
  const t = String(text).toLowerCase();
  // 帳號的工作資料夾路徑、任何磁碟路徑也一律視為私人內容
  const paths = ACCOUNTS.filter((a) => a.id !== EXCHANGE.from).map((a) => a.workDir.toLowerCase());
  if (paths.some((x) => x && t.includes(x))) return '工作資料夾路徑';
  if (/[a-z]:\\|\\\\[\w.-]+\\/i.test(text)) return '檔案路徑';
  return words.find((w) => t.includes(w.toLowerCase())) || null;
}
const ROUTER_PROMPT = `你是分派員，只輸出一行 JSON，不要其他文字。
判斷使用者這則訊息能不能交給「外部助理」做。外部助理屬於別人，凡是交出去的內容都視為公開。
只有同時符合以下全部條件才回 work：
1. 工作本身是公開資訊類：上網查資料、查法規或標準、翻譯、一般常識解釋、與使用者自己系統無關的通用程式問題。
2. 不需要任何使用者的私人背景、檔案、資料、做法、規則、專案細節就能完成。
3. 改寫成題目後，題目裡完全不會透露使用者在做什麼系統、用什麼方法、有什麼資料。
其他一律回 personal。拿不準也回 personal。
格式：{"route":"work 或 personal","task":"route 是 work 時，改寫成給外部助理的獨立題目，只留公開問題本身","reason":"十個字以內"}`;
function classify(text) {
  return new Promise((resolve) => {
    const acc = getAccount(EXCHANGE.to);
    const args = ['-p', '--output-format', 'json', '--model', ROUTER.model, '--tools', '', '--strict-mcp-config',
      '--no-session-persistence', '--setting-sources', '', '--system-prompt', ROUTER_PROMPT];
    let out = '';
    let child;
    try {
      child = spawn(CONFIG.claudeCommand, args, { cwd: TMP_DIR, env: claudeEnv(acc), shell: IS_WIN && !/\.exe$/i.test(CONFIG.claudeCommand), windowsHide: true });
    } catch { return resolve(null); }
    const timer = setTimeout(() => killTree(child), 60000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', () => { clearTimeout(timer); resolve(null); });
    child.on('close', () => {
      clearTimeout(timer);
      try {
        const r = JSON.parse(out).result || '';
        const j = JSON.parse(r.slice(r.indexOf('{'), r.lastIndexOf('}') + 1));
        resolve({ route: j.route === 'work' ? 'work' : 'personal', task: String(j.task || '').trim(), reason: String(j.reason || '').slice(0, 40) });
      } catch { resolve(null); }
    });
    child.stdin.end('訊息：\n' + text);
  });
}
async function decideRoute(text) {
  const hit = blockHit(text);
  if (hit) return { route: 'personal', why: '含有黑名單字詞「' + hit + '」' };
  const c = await classify(text);
  if (!c) return { route: 'personal', why: '判斷失敗，保險起見留在個人' };
  if (c.route !== 'work') return { route: 'personal', why: c.reason || '需要個人背景' };
  if (!c.task || c.task.length > ROUTER.maxTask) return { route: 'personal', why: '題目改寫不完整' };
  const hit2 = blockHit(c.task);
  if (hit2) return { route: 'personal', why: '改寫後仍含「' + hit2 + '」' };
  return { route: 'work', task: c.task, why: c.reason };
}
function saveInbox(title, text) {
  fs.mkdirSync(EXCHANGE.dir, { recursive: true });
  const d = new Date(); const pad = (x) => String(x).padStart(2, '0');
  const t = String(title || '整理').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 30);
  const name = d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds()) + '_' + t + '.md';
  fs.writeFileSync(path.join(EXCHANGE.dir, name), String(text).trim() + '\n');
  return name;
}

// ---------- 「調整這個介面」：AI 只改開發複本 ui-dev，人按「套用」才換到正式版 ----------
const UI_PROJECT = '__ui__';
const UI_DEV_DIR = path.join(APP_DIR, 'ui-dev');
const UI_BACKUP_DIR = path.join(DATA_DIR, 'ui-backup');
const UI_FILES = ['public/index.html', 'server.js'];
const UI_RULES = `# 規則（給 AI）
你正在修改「AI 助理」聊天介面本身。這個資料夾是開發複本，改完由使用者按「套用」才會生效。
- 只改 public/index.html（畫面）和 server.js（本機伺服器）。不要新增其他要執行的檔案。
- 不可載入任何外部網址的 JS／CSS／字型，不可把資料傳到外部。
- server.js 只能綁 127.0.0.1；不可拿掉 Host 檢查、X-Token 檢查；不可讀取或回傳登入憑證以外的用途。
- 不可寫 C 槽、不可寫死路徑；新資料放 DATA_DIR（data\\）底下。
- 畫面文字用繁體中文；改完用一兩句話說明改了什麼，提醒使用者按「套用」。
`;
// .base.json 記錄複本建立時正式版的內容雜湊：分得出「AI 改了什麼」和「正式版被更新過」
const sha = (f) => { try { return crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex'); } catch { return ''; } };
const BASE_FILE = path.join(UI_DEV_DIR, '.base.json');
const readBase = () => { try { return JSON.parse(fs.readFileSync(BASE_FILE, 'utf8')); } catch { return null; } };
function syncUiDev(force) {
  fs.mkdirSync(path.join(UI_DEV_DIR, 'public'), { recursive: true });
  let base = readBase();
  const devEdited = base && UI_FILES.some((f) => sha(path.join(UI_DEV_DIR, f)) !== base[f]);
  const liveMoved = base && UI_FILES.some((f) => sha(path.join(APP_DIR, f)) !== base[f]);
  // 正式版被更新過、而複本沒被 AI 改過 → 自動換成最新的正式版
  if (force || !base || (liveMoved && !devEdited)) {
    base = {};
    for (const f of UI_FILES) { fs.copyFileSync(path.join(APP_DIR, f), path.join(UI_DEV_DIR, f)); base[f] = sha(path.join(APP_DIR, f)); }
    fs.writeFileSync(BASE_FILE, JSON.stringify(base));
  }
  fs.writeFileSync(path.join(UI_DEV_DIR, 'CLAUDE.md'), UI_RULES);
}
function uiChanged() {
  const base = readBase() || {};
  return UI_FILES.filter((f) => sha(path.join(UI_DEV_DIR, f)) !== base[f]);
}
const uiConflict = () => { const base = readBase() || {}; return UI_FILES.some((f) => sha(path.join(APP_DIR, f)) !== base[f]); };
function checkUiFiles() {
  const vm = require('vm');
  const html = fs.readFileSync(path.join(UI_DEV_DIR, 'public/index.html'), 'utf8');
  const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)];
  if (/<script[^>]+src\s*=\s*["']?\s*(https?:)?\/\//i.test(html) || /<link[^>]+href\s*=\s*["']?\s*(https?:)?\/\//i.test(html)) throw new Error('畫面載入了外部網址的程式或樣式，不允許');
  for (const m of scripts) new vm.Script(m[1], { filename: 'index.html' });
  const src = fs.readFileSync(path.join(UI_DEV_DIR, 'server.js'), 'utf8');
  new vm.Script('(function(){' + src.replace(/^#!.*\n/, '') + '\n})', { filename: 'server.js' });
  if (!/ALLOWED_HOSTS/.test(src) || !/x-token/i.test(src) || !/'127\.0\.0\.1'/.test(src)) throw new Error('server.js 拿掉了本機限制或 token 檢查，不允許');
}
function restartSelf() {
  // 先關掉監聽，再用同樣方式在背景重新啟動自己（隱藏視窗、沿用 token）
  server.close();
  const child = spawn(process.execPath, [path.join(APP_DIR, 'server.js')], {
    cwd: APP_DIR, detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, CWU_TOKEN: TOKEN },
  });
  child.unref();
  setTimeout(shutdown, 300);
}

// 帳號層級的限制與 MCP 設定（聊天與終端機共用）
function mcpServerNames(file) {
  try { return Object.keys(JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')).mcpServers || {}).filter((n) => /^[\w-]+$/.test(n)); } catch { return []; }
}
// 資料夾權限：--restricted 會忽略帳號自己的 settings.json，所以寫成一個檔用 --settings 帶入
function folderArgs(acc) {
  if (!acc.readOnlyDirs.length && !acc.denyDirs.length) return [];
  // D:\\資料夾 → //d/資料夾/**（Claude Code 權限規則的絕對路徑寫法）
  const rule = (d) => '//' + d.replace(/^([A-Za-z]):/, (m, c) => c.toLowerCase()).replace(/\\/g, '/').replace(/\/+$/, '') + '/**';
  const deny = acc.readOnlyDirs.map((d) => 'Edit(' + rule(d) + ')');
  for (const d of acc.denyDirs) deny.push('Read(' + rule(d) + ')', 'Edit(' + rule(d) + ')');
  const file = path.join(DATA_DIR, 'folder-rules-' + acc.id + '.json');
  fs.writeFileSync(file, JSON.stringify({ permissions: { deny } }, null, 2)); // 寫不進去就丟出錯誤，不會少了規則還照跑
  const dirs = acc.readOnlyDirs.filter((d) => fs.existsSync(d));
  return ['--settings', file, ...(dirs.length ? ['--add-dir', ...dirs] : [])];
}
function accountArgs(acc) {
  const a = folderArgs(acc);
  const allow = [];
  if (acc.restricted) a.push('--restricted');
  if (acc.mcpConfig && fs.existsSync(acc.mcpConfig)) {
    const guarded = acc.guardedMcp && fs.existsSync(acc.guardedMcp.file) ? acc.guardedMcp : null;
    a.push('--mcp-config', acc.mcpConfig, ...(guarded ? [guarded.file] : []), '--strict-mcp-config');
    if (guarded) {
      a.push('--disallowedTools', guarded.disallowedTools.join(','));
      allow.push(...mcpServerNames(guarded.file).map((n) => 'mcp__' + n));
    }
    // 聊天模式沒辦法跳出「允許嗎？」，所以設定檔裡列的 MCP 連接直接允許
    const names = mcpServerNames(acc.mcpConfig);
    allow.push(...names.map((n) => 'mcp__' + n));
  } else if (acc.restricted) a.push('--strict-mcp-config');
  // 聊天模式沒辦法跳出「允許嗎？」，網路搜尋要事先允許；只開搜尋，不開讀網頁（WebFetch）
  if (acc.webSearch) allow.push('WebSearch');
  if (allow.length) a.push('--allowedTools', allow.join(','));
  return a;
}

function convWorkDir(conv) {
  if (conv.projectId === UI_PROJECT) { syncUiDev(false); return UI_DEV_DIR; }
  const pr = conv.projectId && findProject(conv.projectId);
  return pr ? pr.workDir : getAccount(conv.account).workDir;
}
// ---------- 附件（照片／檔案）與允許資料夾 ----------
const IMG_EXT = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp' };
const MAX_FILES = 10, MAX_FILE_BYTES = 15e6, MAX_SEND_BYTES = 40e6;
// 附件存在對話的工作資料夾裡（受限帳號只讀得到工作資料夾）；「調整這個介面」的複本不能放，改放 data\uploads
function attachDir(conv) {
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  if (conv.projectId === UI_PROJECT) return path.join(DATA_DIR, 'uploads', day);
  return path.join(convWorkDir(conv), '附件', day);
}
function saveAttachments(conv, files) {
  if (!Array.isArray(files) || !files.length) return [];
  if (files.length > MAX_FILES) throw new Error('一次最多附 ' + MAX_FILES + ' 個檔案');
  const dir = attachDir(conv); fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toTimeString().slice(0, 8).replace(/:/g, '');
  return files.map((f, i) => {
    const buf = Buffer.from(String(f.data || ''), 'base64');
    if (!buf.length) throw new Error('附件「' + (f.name || '') + '」是空的');
    if (buf.length > MAX_FILE_BYTES) throw new Error('附件「' + (f.name || '') + '」超過 15 MB');
    let name = safeName(path.basename(String(f.name || 'file'))).replace(/^\.+/, '') || 'file';
    if (!path.extname(name) && /^image\/(png|jpeg|gif|webp)$/.test(f.type || '')) name += '.' + f.type.split('/')[1].replace('jpeg', 'jpg');
    const full = path.join(dir, stamp + '_' + i + '_' + name);
    fs.writeFileSync(full, buf);
    return { name, path: full, image: !!IMG_EXT[path.extname(name).toLowerCase()] };
  });
}
const under = (child, parent) => { const r = path.relative(parent.toLowerCase(), child.toLowerCase()); return r === '' || (!!r && !r.startsWith('..') && !path.isAbsolute(r)); };
// 允許資料夾：對話額外可以讀寫的本機資料夾（--add-dir）。受限帳號一律不行，只能用 config.json 的 readOnlyDirs
function cleanDirs(acc, dirs) {
  if (!Array.isArray(dirs)) return [];
  if (dirs.length && acc.restricted) throw new Error('「' + acc.name + '」是受限帳號，不能在聊天裡加資料夾（要給它看的資料夾請寫在 config.json 的 readOnlyDirs）');
  const out = [];
  for (const d0 of dirs.slice(0, 10)) {
    const d = String(d0 || '').trim(); if (!d) continue;
    if (!path.isAbsolute(d)) throw new Error('資料夾要寫完整路徑（例如 D:\\資料\\某案）：' + d);
    const full = path.resolve(d);
    let st; try { st = fs.statSync(full); } catch { throw new Error('找不到這個資料夾：' + full); }
    if (!st.isDirectory()) throw new Error('這不是資料夾：' + full);
    if (path.parse(full).root === full) throw new Error('不能允許整個磁碟（' + full + '），請選裡面的資料夾');
    if (under(full, DATA_DIR) || under(DATA_DIR, full)) throw new Error('不能允許含有登入資料的資料夾：' + full);
    if (acc.denyDirs.some((x) => under(full, x))) throw new Error('這個帳號被設定為不能碰：' + full);
    if (!out.some((x) => x.toLowerCase() === full.toLowerCase())) out.push(full);
  }
  return out;
}
// 用 Windows 的「選擇資料夾」視窗挑路徑（只在本機、使用者按了按鈕才開）
function pickFolder() {
  return new Promise((resolve) => {
    if (!IS_WIN) return resolve({ error: '只有 Windows 能用瀏覽視窗，請直接貼上路徑' });
    const ps = "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; " +
      "$o=New-Object System.Windows.Forms.Form -Property @{TopMost=$true;ShowInTaskbar=$false}; " +
      "$d=New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description='選擇要讓 AI 使用的資料夾'; $d.ShowNewFolderButton=$false; " +
      "if($d.ShowDialog($o) -eq 'OK'){[Console]::Out.Write($d.SelectedPath)}; $o.Dispose()";
    execFile('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-Command', ps], { windowsHide: true, timeout: 10 * 60e3, encoding: 'utf8' },
      (err, out) => resolve(err && !out ? { error: '開不了選擇視窗：' + err.message } : { path: String(out || '').trim() }));
  });
}

// 舊資料沒有帳號欄位，視為第一個帳號
for (const c of conversations) if (!c.account) c.account = ACCOUNTS[0].id;

// ---------- 執行中的工作 ----------
const running = new Map(); // convId -> child process

function killTree(child) {
  if (!child || child.exitCode !== null) return;
  if (IS_WIN) execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], () => {});
  else child.kill('SIGTERM');
}

// 各帳號最近一次收到的方案用量狀態（Claude Code 回覆時附帶的 rate_limit_event）
const LIMITS_FILE = path.join(DATA_DIR, 'limits.json');
let limits = {};
try { limits = JSON.parse(fs.readFileSync(LIMITS_FILE, 'utf8')); } catch { limits = {}; }
function recordLimit(accId, info) {
  if (!info || typeof info !== 'object') return null;
  const type = String(info.rateLimitType || info.rate_limit_type || 'unknown').replace(/[^\w-]/g, '');
  const pctRaw = info.utilization ?? info.usedPercentage ?? info.used_percentage;
  let pct = typeof pctRaw === 'number' ? (pctRaw <= 1 ? pctRaw * 100 : pctRaw) : null;
  const resets = Number(info.resetsAt ?? info.resets_at) || null;
  const item = { type, status: String(info.status || ''), pct: pct === null ? null : Math.round(pct), resetsAt: resets ? (resets < 1e12 ? resets * 1000 : resets) : null, at: Date.now() };
  (limits[accId] = limits[accId] || {})[type] = item;
  try { fs.writeFileSync(LIMITS_FILE, JSON.stringify(limits)); } catch {}
  return item;
}
// 向官方查完整用量（5 小時＋每週），和 Claude Code 的 /usage 同一個來源。
// 只讀該帳號的登入權杖、只送到 api.anthropic.com；權杖過期時不自行更新，等下次 AI 回覆時 Claude Code 會自己更新。
const usageCache = {};
function readAccessToken(acc) {
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const file = path.join(acc.configDir || path.join(home, '.claude'), '.credentials.json');
  try {
    const o = JSON.parse(fs.readFileSync(file, 'utf8')).claudeAiOauth || {};
    if (!o.accessToken) return null;
    if (o.expiresAt && Number(o.expiresAt) < Date.now()) return null;
    return o.accessToken;
  } catch { return null; }
}
async function fetchUsage(acc) {
  const c = usageCache[acc.id];
  if (c && Date.now() - c.at < 60000) return true;
  const token = readAccessToken(acc);
  if (!token) return false;
  try {
    const r = await fetch('https://api.anthropic.com/api/oauth/usage', {
      headers: { Authorization: 'Bearer ' + token, 'anthropic-beta': 'oauth-2025-04-20', 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) { console.log('用量查詢失敗 ' + acc.id + '：HTTP ' + r.status); return false; }
    const d = await r.json();
    for (const [k, v] of Object.entries(d || {})) {
      if (!v || typeof v !== 'object' || typeof v.utilization !== 'number' || !/^(five_hour|seven_day)/.test(k)) continue;
      const prev = (limits[acc.id] || {})[k] || {};
      (limits[acc.id] = limits[acc.id] || {})[k] = {
        type: k, status: prev.status || 'allowed', pct: Math.round(v.utilization), // 官方回的是百分比 0～100
        resetsAt: v.resets_at ? Date.parse(v.resets_at) || null : null, at: Date.now(), live: true,
      };
    }
    try { fs.writeFileSync(LIMITS_FILE, JSON.stringify(limits)); } catch {}
    usageCache[acc.id] = { at: Date.now() };
    return true;
  } catch (e) { console.log('用量查詢失敗 ' + acc.id + '：' + e.message); return false; }
}
// ---------- MCP 連線狀態：用該帳號的設定跑 `claude mcp list`，結果記在 data\mcp.json ----------
const MCP_FILE = path.join(DATA_DIR, 'mcp.json');
let mcpCache = {};
try { mcpCache = JSON.parse(fs.readFileSync(MCP_FILE, 'utf8')) || {}; } catch { mcpCache = {}; }
const mcpChecking = {};
function parseMcpList(out) {
  const servers = [];
  for (const raw of String(out).split(/\r?\n/)) {
    const line = raw.trim();
    const dash = line.lastIndexOf(' - '); const colon = line.indexOf(': ');
    if (dash < 0 || colon < 0 || colon > dash) continue;
    const name = line.slice(0, colon).trim();
    const target = line.slice(colon + 2, dash).trim();
    const statusText = line.slice(dash + 3).replace(/^[✔✓✗✘!⚠×]\s*/u, '').trim();
    let state = 'other';
    if (/fail|error|timeout|✗|✘/i.test(line.slice(dash))) state = 'fail';
    else if (/needs? auth|authenticat/i.test(statusText)) state = 'auth';
    else if (/connected/i.test(statusText)) state = 'ok';
    servers.push({ name, target: target.slice(0, 300), state, statusText: statusText.slice(0, 120), cloud: /^claude\.ai /i.test(name) });
  }
  return servers;
}
function checkMcp(acc) {
  if (mcpChecking[acc.id]) return mcpChecking[acc.id];
  mcpChecking[acc.id] = new Promise((resolve) => {
    let out = '', err = '', done = false;
    const child = spawn(CONFIG.claudeCommand, ['mcp', 'list'], {
      cwd: acc.workDir, env: claudeEnv(acc), windowsHide: true,
      shell: IS_WIN && !/\.exe$/i.test(CONFIG.claudeCommand),
    });
    const finish = (error) => {
      if (done) return; done = true; clearTimeout(timer);
      const servers = parseMcpList(out);
      const r = { at: Date.now(), servers, error: servers.length ? null : (error || (/no mcp servers/i.test(out) ? null : friendlyError((err || out).trim().slice(0, 500) || '沒有取得結果', acc))) };
      mcpCache[acc.id] = r;
      try { fs.writeFileSync(MCP_FILE, JSON.stringify(mcpCache)); } catch {}
      delete mcpChecking[acc.id]; resolve(r);
    };
    const timer = setTimeout(() => { killTree(child); finish('檢查逾時（超過 2 分鐘）'); }, 120000);
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { if (out.length < 2e5) out += d; });
    child.stderr.on('data', (d) => { if (err.length < 2e4) err += d; });
    child.on('error', (e) => finish(e.code === 'ENOENT' ? '找不到 claude 指令' : '無法執行：' + e.message));
    child.on('close', () => finish(null));
  });
  return mcpChecking[acc.id];
}

const SESSION_RE = /^[0-9a-f-]{36}$/i;
// auto＝和終端機的自動模式一樣（安全的動作直接做、危險的擋下）；bypassPermissions＝完全不詢問
const MODES = new Set(['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions']);

function runClaude(conv, prompt, mode, send, done) {
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages'];
  const acc0 = getAccount(conv.account);
  if (acc0.restricted && mode === 'bypassPermissions') mode = 'acceptEdits'; // 受限帳號不給完全權限
  if (MODES.has(mode) && mode !== 'default') args.push('--permission-mode', mode);
  args.push(...accountArgs(acc0));
  if (conv.sessionId && SESSION_RE.test(conv.sessionId)) args.push('--resume', conv.sessionId);
  // 這個對話額外允許的資料夾（送出前已檢查過；資料夾被刪掉就略過）
  if (!acc0.restricted && Array.isArray(conv.dirs)) {
    const ok = conv.dirs.filter((d) => { try { return fs.statSync(d).isDirectory(); } catch { return false; } });
    if (ok.length) args.push('--add-dir', ...ok);
  }

  // 使用者訊息只透過 stdin 傳入，不放進命令列，避免引號或特殊字元出問題
  const acc = getAccount(conv.account);
  const env = claudeEnv(acc);
  const cwd = convWorkDir(conv);
  try { fs.mkdirSync(cwd, { recursive: true }); } catch {}
  const child = spawn(CONFIG.claudeCommand, args, {
    cwd,
    env,
    // 可攜版是 claude.exe，直接執行；用系統安裝的 claude 時可能是 claude.cmd，才需要透過 cmd
    shell: IS_WIN && !/\.exe$/i.test(CONFIG.claudeCommand),
    windowsHide: true,
  });
  running.set(conv.id, child);
  child.stdin.end(prompt);

  let buf = '';
  let stderr = '';
  let assistantText = '';
  let finished = false;

  const finish = (err) => {
    if (finished) return;
    finished = true;
    running.delete(conv.id);
    done(err, assistantText);
  };

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      handleEvent(ev);
    }
  });

  function handleEvent(ev) {
    if (ev.session_id && SESSION_RE.test(ev.session_id)) conv.sessionId = ev.session_id;

    if (ev.type === 'rate_limit_event') {
      const item = recordLimit(acc.id, ev.rate_limit_info || ev);
      if (item) send('limit', { account: acc.id, limits: limits[acc.id] });
      return;
    }
    if (ev.type === 'stream_event') {
      const e = ev.event || {};
      if (e.type === 'content_block_delta' && e.delta && e.delta.type === 'text_delta') {
        send('delta', { text: e.delta.text });
      } else if (e.type === 'message_start') {
        send('turn', {});
      }
    } else if (ev.type === 'assistant' && ev.message && Array.isArray(ev.message.content)) {
      const texts = [];
      const tools = [];
      for (const block of ev.message.content) {
        if (block.type === 'text') texts.push(block.text);
        else if (block.type === 'tool_use') tools.push({ name: block.name, input: describeTool(block) });
      }
      // 先送文字再送工具：畫面才不會把同一段文字重複顯示
      if (texts.length) {
        const t = texts.join('');
        assistantText += (assistantText ? '\n\n' : '') + t;
        send('text', { text: t }); // 完整段落，用來校正串流內容
      }
      for (const t of tools) send('tool', t);
    } else if (ev.type === 'result') {
      if (ev.is_error || (ev.subtype && ev.subtype !== 'success')) {
        send('error', { message: friendlyError(ev.result || ev.subtype || '', acc) });
      }
      if (Array.isArray(ev.permission_denials) && ev.permission_denials.length) {
        send('notice', { message: '有 ' + ev.permission_denials.length + ' 個動作因權限被擋下（例如修改檔案或執行指令）。需要的話，把上方的模式切到「可編輯檔案」再試一次。' });
      }
    }
  }

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { stderr += d; });
  child.on('error', (err) => {
    send('error', { message: err.code === 'ENOENT'
      ? '找不到 claude 指令。請先安裝 Claude Code，並確認在終端機能執行 claude。'
      : '無法啟動 Claude Code：' + err.message });
    finish(err);
  });
  child.on('close', (code) => {
    if (code && !assistantText) {
      const msg = stderr.trim();
      send('error', { message: friendlyError(msg || ('Claude Code 結束代碼 ' + code), acc) });
    }
    finish(null);
  });
  return child;
}

function describeTool(block) {
  const i = block.input || {};
  const v = i.file_path || i.path || i.command || i.pattern || i.url || i.query || i.description || '';
  return String(v).slice(0, 200);
}

function friendlyError(msg, acc) {
  const s = String(msg);
  if (/log ?in|auth|credential|api key|401|unauthorized/i.test(s)) {
    const n = acc ? acc.name : '';
    return n + '帳號尚未登入或登入已過期。請在啟動器開啟「' + n + '」的 Claude Code 終端機，輸入 /login 完成登入後再試。\n\n（原始訊息：' + s.slice(0, 300) + '）';
  }
  return s.slice(0, 1000);
}

// ---------- HTTP ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };

function json(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > (limit || 2e6)) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

let ALLOWED_HOSTS = new Set(); // 實際使用的連接埠確定後才填入

const server = http.createServer(async (req, res) => {
  // 防止 DNS rebinding：只接受本機的 Host
  if (!ALLOWED_HOSTS.has(String(req.headers.host || '').toLowerCase())) { res.writeHead(403); return res.end('forbidden'); }
  const url = new URL(req.url, 'http://127.0.0.1');
  const p = url.pathname;

  if (p === '/health') return json(res, 200, { ok: true });

  if (!p.startsWith('/api/')) {
    const file = p === '/' ? 'index.html' : p.slice(1);
    const full = path.join(PUBLIC_DIR, path.normalize(file));
    if (!full.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(404); return res.end(); }
    return fs.readFile(full, (err, data) => {
      if (err) { res.writeHead(404); return res.end('not found'); }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
      res.end(data);
    });
  }

  if (req.headers['x-token'] !== TOKEN) return json(res, 401, { error: '連線已過期，請從啟動器重新開啟聊天介面。' });

  try {
    if (p === '/api/info' && req.method === 'GET') {
      return json(res, 200, { accounts: ACCOUNTS.map((a) => ({ id: a.id, name: a.name, workDir: a.workDir, restricted: a.restricted, mcp: a.mcpConfig ? mcpServerNames(a.mcpConfig) : [] })), router: ROUTER ? { to: EXCHANGE.to } : null });
    }
    if (p === '/api/conversations' && req.method === 'GET') {
      const acc = url.searchParams.get('account');
      return json(res, 200, conversations.filter((c) => !acc || c.account === acc).sort((a, b) => b.updated - a.updated).map(summary));
    }
    if (p === '/api/conversations' && req.method === 'POST') {
      const body = await readBody(req);
      const accId = getAccount(body.account).id;
      const pr = body.projectId && findProject(body.projectId);
      const c = { id: crypto.randomUUID(), account: accId, projectId: body.projectId === UI_PROJECT ? UI_PROJECT : (pr && pr.account === accId ? pr.id : null), pinned: false, title: '新對話', sessionId: null, messages: [], updated: Date.now() };
      conversations.push(c); save();
      return json(res, 200, summary(c));
    }
    if (p === '/api/conversations/order' && req.method === 'POST') {
      // 拖移排序：依傳來的 id 順序記下同一群組裡每個對話的位置
      const body = await readBody(req);
      const ids = Array.isArray(body.ids) ? body.ids.map(String).slice(0, 5000) : [];
      ids.forEach((id, i) => { const c = findConv(id); if (c && (!body.account || c.account === body.account)) c.order = i; });
      save(); return json(res, 200, { ok: true });
    }
    if (p === '/api/ui/status' && req.method === 'GET') {
      syncUiDev(false);
      let backups = [];
      try { backups = fs.readdirSync(UI_BACKUP_DIR).sort(); } catch {}
      return json(res, 200, { changed: uiChanged(), canRevert: backups.length > 0 });
    }
    if (p === '/api/ui/apply' && req.method === 'POST') {
      if (running.size) return json(res, 409, { error: '還有對話在回覆中，等它結束再套用' });
      const changed = uiChanged();
      if (!changed.length) return json(res, 200, { changed: [] });
      if (uiConflict()) return json(res, 409, { error: '這段期間程式已經更新過，這次的修改可能會蓋掉新版。請按「放棄變更」後再請 AI 重做一次。' });
      try { checkUiFiles(); } catch (e) { return json(res, 400, { error: '檢查沒通過，沒有套用：' + e.message }); }
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const bdir = path.join(UI_BACKUP_DIR, stamp);
      for (const f of UI_FILES) { fs.mkdirSync(path.dirname(path.join(bdir, f)), { recursive: true }); fs.copyFileSync(path.join(APP_DIR, f), path.join(bdir, f)); }
      for (const f of changed) fs.copyFileSync(path.join(UI_DEV_DIR, f), path.join(APP_DIR, f));
      syncUiDev(true); // 套用後複本＝新的正式版
      console.log('介面已套用 AI 修改：' + changed.join('、') + '（備份 ' + stamp + '）');
      const restart = changed.includes('server.js');
      json(res, 200, { changed, restart });
      if (restart) setTimeout(restartSelf, 200);
      return;
    }
    if (p === '/api/ui/discard' && req.method === 'POST') {
      syncUiDev(true); return json(res, 200, { ok: true });
    }
    if (p === '/api/ui/revert' && req.method === 'POST') {
      if (running.size) return json(res, 409, { error: '還有對話在回覆中' });
      let backups = [];
      try { backups = fs.readdirSync(UI_BACKUP_DIR).sort(); } catch {}
      const last = backups.pop();
      if (!last) return json(res, 400, { error: '沒有可以還原的上一版' });
      const bdir = path.join(UI_BACKUP_DIR, last);
      const restart = !fs.readFileSync(path.join(bdir, 'server.js')).equals(fs.readFileSync(path.join(APP_DIR, 'server.js')));
      for (const f of UI_FILES) fs.copyFileSync(path.join(bdir, f), path.join(APP_DIR, f));
      fs.rmSync(bdir, { recursive: true, force: true });
      syncUiDev(true);
      console.log('介面已還原到 ' + last);
      json(res, 200, { ok: true, restart });
      if (restart) setTimeout(restartSelf, 200);
      return;
    }
    if (p.startsWith('/api/inbox')) {
      if (!EXCHANGE) return json(res, 404, { error: '沒有設定收件匣' });
      const acc = url.searchParams.get('account');
      const role = acc === EXCHANGE.to ? 'to' : acc === EXCHANGE.from ? 'from' : null;
      if (!role) return json(res, 403, { error: '這個帳號沒有收件匣' });
      fs.mkdirSync(EXCHANGE.dir, { recursive: true });
      if (p === '/api/inbox' && req.method === 'GET') {
        const items = fs.readdirSync(EXCHANGE.dir).filter((n) => INBOX_EXT.test(n)).map((n) => {
          const st = fs.statSync(path.join(EXCHANGE.dir, n)); return { name: n, size: st.size, mtime: st.mtimeMs };
        }).sort((a, b) => b.mtime - a.mtime);
        return json(res, 200, { role, items, fromName: getAccount(EXCHANGE.from).name });
      }
      if (p === '/api/inbox/file') {
        const f = inboxFile(url.searchParams.get('name'));
        if (!f || !fs.existsSync(f)) return json(res, 404, { error: '找不到檔案' });
        if (req.method === 'GET') return json(res, 200, { name: path.basename(f), text: fs.readFileSync(f, 'utf8').slice(0, 60000) });
        if (req.method === 'DELETE') { fs.unlinkSync(f); return json(res, 200, { ok: true }); }
      }
      // 只有 from 帳號（公司）可以把回覆存進收件匣；to 帳號（個人）只能讀，不能寫，避免資料反向流出
      if (p === '/api/inbox/save' && req.method === 'POST') {
        if (role !== 'from') return json(res, 403, { error: '只有「' + getAccount(EXCHANGE.from).name + '」帳號可以存入收件匣' });
        const body = await readBody(req);
        const text = String(body.text || '').trim(); if (!text) return json(res, 400, { error: '內容是空的' });
        const name = saveInbox(body.title, text);
        return json(res, 200, { name });
      }
      return json(res, 404, { error: 'not found' });
    }
    if (p === '/api/limits' && req.method === 'GET') {
      const acc = getAccount(url.searchParams.get('account'));
      const live = await fetchUsage(acc);
      return json(res, 200, { live, limits: limits[acc.id] || {} });
    }
    if (p === '/api/mcp' && req.method === 'GET') {
      // 不帶 refresh＝回上次的結果；refresh=1＝重新檢查（所有帳號同時跑）
      const refresh = url.searchParams.get('refresh') === '1';
      const out = {};
      await Promise.all(ACCOUNTS.map(async (a) => {
        out[a.id] = refresh ? await checkMcp(a) : (mcpCache[a.id] || null);
        if (out[a.id]) out[a.id] = { ...out[a.id], checking: !!mcpChecking[a.id] };
      }));
      return json(res, 200, { accounts: ACCOUNTS.map((a) => ({ id: a.id, name: a.name, workDir: a.workDir })), results: out });
    }
    if (p === '/api/projects' && req.method === 'GET') {
      const acc = url.searchParams.get('account');
      return json(res, 200, projects.filter((x) => !acc || x.account === acc));
    }
    if (p === '/api/projects' && req.method === 'POST') {
      const body = await readBody(req);
      const acc = getAccount(body.account);
      const name = String(body.name || '').trim().slice(0, 60);
      if (!name) return json(res, 400, { error: '專案名稱是空的' });
      const workDir = projectDir(acc, name, body.workDir);
      try { fs.mkdirSync(workDir, { recursive: true }); } catch (e) { return json(res, 400, { error: '資料夾建立失敗：' + e.message }); }
      const pr = { id: crypto.randomUUID(), account: acc.id, name, workDir, pinned: false, created: Date.now() };
      projects.push(pr); saveProjects();
      return json(res, 200, pr);
    }
    if (p === '/api/projects/order' && req.method === 'POST') {
      // 拖移排序：依傳來的 id 順序記下每個專案的位置
      const body = await readBody(req);
      const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
      ids.forEach((id, i) => { const pr = findProject(id); if (pr && (!body.account || pr.account === body.account)) pr.order = i; });
      saveProjects(); return json(res, 200, { ok: true });
    }
    const pm = p.match(/^\/api\/projects\/([0-9a-f-]{36})$/i);
    if (pm) {
      const pr = findProject(pm[1]);
      if (!pr) return json(res, 404, { error: '找不到這個專案' });
      if (req.method === 'POST') {
        const body = await readBody(req);
        if (typeof body.name === 'string' && body.name.trim()) pr.name = body.name.trim().slice(0, 60);
        if (typeof body.pinned === 'boolean') pr.pinned = body.pinned;
        saveProjects(); return json(res, 200, pr);
      }
      if (req.method === 'DELETE') {
        // 只移除清單，不刪資料夾裡的檔案；對話移到「未分類」
        projects = projects.filter((x) => x !== pr); saveProjects();
        for (const c of conversations) if (c.projectId === pr.id) c.projectId = null;
        save(); return json(res, 200, { ok: true });
      }
    }
    if (p === '/api/pick-folder' && req.method === 'POST') return json(res, 200, await pickFolder());
    if (p === '/api/check-dirs' && req.method === 'POST') {
      const body = await readBody(req);
      try { return json(res, 200, { dirs: cleanDirs(getAccount(body.account), body.dirs) }); }
      catch (e) { return json(res, 400, { error: e.message }); }
    }
    const m = p.match(/^\/api\/conversations\/([0-9a-f-]{36})(\/send|\/stop|\/rename|\/update|\/dirs|\/file)?$/i);
    if (m) {
      const conv = findConv(m[1]);
      if (!conv) return json(res, 404, { error: '找不到這個對話' });
      const action = m[2];
      if (!action && req.method === 'GET') return json(res, 200, conv);
      if (action === '/dirs' && req.method === 'POST') {
        const body = await readBody(req);
        try { conv.dirs = cleanDirs(getAccount(conv.account), body.dirs); } catch (e) { return json(res, 400, { error: e.message }); }
        save(); return json(res, 200, { dirs: conv.dirs });
      }
      // 對話裡附過的圖片（給畫面顯示縮圖）：只給這個對話自己記錄的檔案
      if (action === '/file' && req.method === 'GET') {
        const mi = Number(url.searchParams.get('m')), fi = Number(url.searchParams.get('f'));
        const f = conv.messages[mi] && Array.isArray(conv.messages[mi].files) && conv.messages[mi].files[fi];
        const type = f && IMG_EXT[path.extname(f.path).toLowerCase()];
        if (!type) return json(res, 404, { error: 'not found' });
        return fs.readFile(f.path, (err, data) => {
          if (err) return json(res, 404, { error: '檔案已不在原位置' });
          res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff' });
          res.end(data);
        });
      }
      if (!action && req.method === 'DELETE') {
        killTree(running.get(conv.id));
        conversations = conversations.filter((c) => c !== conv); save();
        return json(res, 200, { ok: true });
      }
      if (action === '/rename' && req.method === 'POST') {
        const body = await readBody(req);
        conv.title = String(body.title || '').trim().slice(0, 80) || conv.title; save();
        return json(res, 200, summary(conv));
      }
      if (action === '/update' && req.method === 'POST') {
        const body = await readBody(req);
        if (typeof body.pinned === 'boolean') conv.pinned = body.pinned;
        if ('projectId' in body) {
          if (running.has(conv.id)) return json(res, 409, { error: '回覆中不能移動' });
          const pr = body.projectId && findProject(body.projectId);
          const np = body.projectId === UI_PROJECT ? UI_PROJECT : (pr && pr.account === conv.account ? pr.id : null);
          // 換資料夾後舊的 Claude 工作階段接不上，下一則訊息開新階段
          if (np !== (conv.projectId || null)) { conv.projectId = np; conv.sessionId = null; delete conv.order; }
        }
        save(); return json(res, 200, summary(conv));
      }
      if (action === '/stop' && req.method === 'POST') {
        killTree(running.get(conv.id));
        return json(res, 200, { ok: true });
      }
      if (action === '/send' && req.method === 'POST') {
        const body = await readBody(req, MAX_SEND_BYTES * 1.4);
        let text = String(body.text || '').trim();
        const hasFiles = Array.isArray(body.files) && body.files.length;
        if (!text && !hasFiles) return json(res, 400, { error: '訊息是空的' });
        if (running.has(conv.id)) return json(res, 409, { error: '這個對話還在回覆中' });
        let files = [];
        try {
          if (Array.isArray(body.dirs)) conv.dirs = cleanDirs(getAccount(conv.account), body.dirs);
          files = saveAttachments(conv, body.files);
        } catch (e) { return json(res, 400, { error: e.message }); }
        if (!text) text = '請看附件。';

        conv.messages.push(Object.assign({ role: 'user', text, at: Date.now() }, files.length ? { files } : {}));
        if (conv.title === '新對話') conv.title = (text === '請看附件。' && files.length ? files[0].name : text).replace(/\s+/g, ' ').slice(0, 30);
        conv.updated = Date.now(); save();

        // 以 Server-Sent Events 串流回傳
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
        const send = (event, data) => { if (!res.writableEnded) res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n'); };
        const tools = [];
        const sendWrap = (event, data) => { if (event === 'tool') tools.push(data); send(event, data); };
        const finishMsg = (answer, extra) => {
          conv.messages.push(Object.assign({ role: 'assistant', text: answer, tools, at: Date.now() }, extra || {}));
          conv.updated = Date.now(); save();
          send('done', { title: conv.title });
          res.end();
        };
        // 公司 AI 回來的答案，個人 AI 的工作階段並不知道：下一次由個人回答時，把它們一併帶進去
        // 附件：存成檔案後告訴 AI 路徑，由 AI 用讀檔工具看（圖片也看得到）
        const attachNote = files.length ? '（使用者附上了以下檔案，請先用 Read 工具讀取它們再回答）\n' + files.map((f) => '- ' + f.path).join('\n') + '\n\n' : '';
        const runHere = () => {
          let prompt = attachNote + text;
          const carry = Array.isArray(conv.carry) ? conv.carry : [];
          if (carry.length) {
            prompt = '（背景：以下是先前交給另一個助理處理的公開題目與它的回覆，供你參考）\n' +
              carry.map((c) => '## 題目：' + c.task + '\n' + c.answer).join('\n\n').slice(-12000) + '\n\n（以下是使用者這次的訊息）\n' + attachNote + text;
          }
          runClaude(conv, prompt, body.mode, sendWrap, (err, answer) => {
            delete usageCache[conv.account]; // 回覆完重新查用量
            if (answer && carry.length) conv.carry = [];
            finishMsg(answer);
          });
        };
        // 自動分派只在 to 帳號（個人）發出、且不是「調整介面」專案時才做
        // 有附件一律留在原帳號：附件可能含內部資料，不交給別的帳號
        if (!(body.autoRoute && ROUTER && conv.account === EXCHANGE.to && conv.projectId !== UI_PROJECT) || files.length) { runHere(); return; }
        running.set(conv.id, null); // 判斷期間先佔住，避免重複送出
        send('notice', { message: '自動分派判斷中…' });
        const dec = await decideRoute(text);
        running.delete(conv.id);
        if (res.writableEnded) return;
        if (dec.route !== 'work') { send('notice', { message: '這題由個人 AI 處理（' + dec.why + '）' }); runHere(); return; }
        console.log('自動分派給公司 AI（' + dec.why + '）');
        send('notice', { message: '這題交給公司 AI 處理，送出的題目：' + dec.task });
        const job = { id: conv.id, account: EXCHANGE.from, projectId: null, sessionId: null, messages: [] };
        // 公司 AI 沒被要求時常憑記憶回答：開了網路搜尋就固定附上查證要求（不含使用者內容）
        const jobPrompt = dec.task + (getAccount(EXCHANGE.from).webSearch ? '\n\n（如果涉及法規、標準、版本、數據等事實，請先用網路搜尋查證再回答，並在最後列出來源網址；查不到的部分請直接說明，不要只憑記憶作答。翻譯或不需查證的題目直接回答即可。）' : '');
        runClaude(job, jobPrompt, 'default', sendWrap, (err, answer) => {
          delete usageCache[EXCHANGE.from];
          let file = null;
          if (answer) { try { file = saveInbox('自動分派_' + dec.task.slice(0, 20), '# 題目\n' + dec.task + '\n\n# 公司 AI 的回覆\n' + answer); } catch {} }
          if (answer) { conv.carry = (Array.isArray(conv.carry) ? conv.carry : []).concat({ task: dec.task, answer: answer.slice(0, 6000) }).slice(-3); }
          finishMsg(answer, { routedTo: EXCHANGE.from, routedTask: dec.task, inboxFile: file });
        });
        return;
      }
    }
    json(res, 404, { error: 'not found' });
  } catch (e) {
    json(res, 500, { error: String(e.message || e) });
  }
});

// 公司電腦常把某些連接埠保留給 Hyper-V/WSL（會出現 EACCES），或已被別的程式占用：
// 依序換下一個連接埠試，實際用的寫進 data\port.txt 給啟動器讀。
const PORT_FILE = path.join(DATA_DIR, 'port.txt');
try { fs.unlinkSync(PORT_FILE); } catch {}
const PORT_CANDIDATES = [CONFIG.port];
for (let k = 1; k <= 10; k++) PORT_CANDIDATES.push(CONFIG.port + k);
PORT_CANDIDATES.push(28765, 38765, 18765, 47765, 25765);
let portIdx = 0;
server.on('error', (e) => {
  if ((e.code === 'EACCES' || e.code === 'EADDRINUSE') && portIdx < PORT_CANDIDATES.length - 1) {
    console.log('連接埠 ' + PORT_CANDIDATES[portIdx] + ' 不能用（' + e.code + '），改試下一個');
    portIdx++; return server.listen(PORT_CANDIDATES[portIdx], '127.0.0.1');
  }
  console.error('找不到可用的連接埠：', e);
  process.exit(1);
});
server.on('listening', () => {
  const port = server.address().port;
  CONFIG.port = port;
  ALLOWED_HOSTS = new Set(['127.0.0.1:' + port, 'localhost:' + port]);
  fs.writeFileSync(PORT_FILE, String(port));
  fs.writeFileSync(PID_FILE, String(process.pid));
  console.log('Claude Code：' + CONFIG.claudeCommand + (USE_PORTABLE_CLAUDE ? '（可攜版）' : '（系統安裝）'));
  console.log('AI 聊天介面已啟動：http://127.0.0.1:' + CONFIG.port + '/（連線金鑰在 data\\token.txt，不寫進紀錄檔）');
  for (const a of ACCOUNTS) console.log('［' + a.name + '］工作資料夾：' + a.workDir + '　設定：' + (a.configDir || '預設（不更動）') + (a.restricted ? '　受限模式' : '') + (a.mcpConfig ? '　MCP：' + (mcpServerNames(a.mcpConfig).join('、') || '（設定檔不存在或沒有連接）') : ''));
  console.log('要停止請在啟動器按「停止聊天介面」。');
});
server.listen(PORT_CANDIDATES[0], '127.0.0.1');

function shutdown() {
  for (const c of running.values()) killTree(c);
  if (saveTimer) { clearTimeout(saveTimer); try { fs.writeFileSync(CONV_FILE, JSON.stringify(conversations, null, 1)); } catch {} }
  try { if (fs.readFileSync(PID_FILE, 'utf8').trim() === String(process.pid)) { fs.unlinkSync(PID_FILE); fs.unlinkSync(PORT_FILE); } } catch {}
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
