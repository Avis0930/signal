#!/usr/bin/env node
// 每天早上推一則摘要到自己的 LINE：新筆記重點 + 近 30 天趨勢 + 觀察清單。
// 由 Windows 工作排程執行 run_digest.bat；不呼叫 Claude API。
//
//   npm run digest:dry   只印出內容，不推播
//   npm run digest       真的推播
//
// 設定（環境變數，或專案根目錄的 .env）：
//   LINE_CHANNEL_ACCESS_TOKEN  LINE 官方帳號的 channel access token
//   LINE_USER_ID               收件人（U 開頭共 33 碼）；只推給這個人，不廣播
//   STOCKS_DIR                 選股清單匯出檔所在資料夾，預設「下載」
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { ROOT, PATHS, readStore, byNewest } from './lib/store.mjs';

const require = createRequire(import.meta.url);
const { MT_WINDOW_DAYS, buildTkIndex, buildWatchData, mentionStats, calc } = require('../core.js');

const RAW_BASE   = 'https://raw.githubusercontent.com/Avis0930/signal/main/';
const STATE_FILE = path.join(ROOT, '.digest-state.json');
const DAY        = 86400000;
const MAX_STOCKS = 15;
const MAX_TREND  = 6;
const MAX_NOTES  = 3;

// ── 小工具 ───────────────────────────────────────────────────────────────────
const dayTW   = t => new Date(t).toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' });
const md      = d => String(d || '').slice(5).replace('-', '/');
const daysAgo = (d, now) => Math.round((Date.parse(dayTW(now)) - Date.parse(d)) / DAY);

function loadEnv() {
  const file = path.join(ROOT, '.env');
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^(["'])(.*)\1$/, '$2');
  }
}

// ── 資料來源 ─────────────────────────────────────────────────────────────────
/** 先抓 GitHub 上的最新版；抓不到才用本機檔案，並在訊息註明 */
async function loadNotes() {
  const files = Object.values(PATHS);
  try {
    const parts = await Promise.all(files.map(async f => {
      const rel = path.relative(ROOT, f).replaceAll('\\', '/');
      const res = await fetch(RAW_BASE + rel, { cache: 'no-store', signal: AbortSignal.timeout(30000) });
      if (!res.ok) throw new Error(`${rel} HTTP ${res.status}`);
      const { records } = await res.json();
      if (!Array.isArray(records)) throw new Error(`${rel} 格式不符`);
      return records;
    }));
    return { recs: parts.flat().sort(byNewest), offline: false };
  } catch (err) {
    console.error(`⚠ 抓不到線上資料，改用本機檔案：${err.message}`);
    return { recs: files.flatMap(readStore).sort(byNewest), offline: true };
  }
}

/** 讀取最新一份「選股分析_*.json」。沒有就回傳 null */
function loadStocks() {
  const dir = process.env.STOCKS_DIR || path.join(os.homedir(), 'Downloads');
  if (!fs.existsSync(dir)) return null;
  const newest = fs.readdirSync(dir)
    .filter(f => /^選股分析_.*\.json$/.test(f.normalize('NFC')))
    .map(f => ({ file: path.join(dir, f), mtime: fs.statSync(path.join(dir, f)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime)[0];
  if (!newest) return null;
  try {
    const data = JSON.parse(fs.readFileSync(newest.file, 'utf8'));
    if (!Array.isArray(data.analyses)) throw new Error('缺少 analyses');
    return { analyses: data.analyses, exportedAt: data.exportedAt || newest.mtime };
  } catch (err) {
    console.error(`⚠ 選股匯出檔讀取失敗：${err.message}`);
    return { error: true };
  }
}

// ── 組訊息 ───────────────────────────────────────────────────────────────────
function notesSection(recs, since, now) {
  const fresh = recs.filter(r => Date.parse(r.updated_at || r.created_at) > since);
  if (!fresh.length) {
    const last = recs[0];
    if (!last) return ['【新筆記】', '還沒有任何筆記'];
    const date = last.analysis?.date || dayTW(last.created_at);
    return ['【新筆記】', `沒有新筆記。最新一篇是 ${last.title}（${md(date)}，${daysAgo(date, now)} 天前）`];
  }
  const word = { bullish: '偏多', bearish: '偏空', neutral: '中立' };
  const out = [`【新筆記】${fresh.length} 篇`];
  for (const r of fresh.slice(0, MAX_NOTES)) {
    out.push(`▍${r.title}（${word[r.analysis?.sentiment] || '中立'}）`);
    (r.analysis?.summary || []).slice(0, 3).forEach(s => out.push(`・${s}`));
  }
  if (fresh.length > MAX_NOTES) out.push(`另有 ${fresh.length - MAX_NOTES} 篇，請看網頁`);
  return out;
}

function trendSection(recs, idx, now) {
  const { mt } = buildWatchData(recs, idx);
  const n = recs.filter(r => Date.parse(r.analysis?.date || r.created_at) >= now - MT_WINDOW_DAYS * DAY).length;
  const out = [`【近 ${MT_WINDOW_DAYS} 天趨勢】依據 ${n} 篇筆記`];
  const row = (label, list, fmt) => {
    if (!list.length) return;
    const more = list.length > MAX_TREND ? ` 等 ${list.length} 檔` : '';
    out.push(`${label}：${list.slice(0, MAX_TREND).map(fmt).join('、')}${more}`);
  };
  row('📈 持續看好', mt.bull, t => `${t.name}(${t.bullN}/${t.total})`);
  row('📉 持續壓制', mt.bear, t => `${t.name}(${t.bearN}/${t.total})`);
  row('🔄 開始轉向', mt.turn, t => `${t.name}(${t.bullN}多${t.bearN}空)`);
  if (out.length === 1) out.push('資料不足，沒有達到門檻的個股');
  return out;
}

function stocksSection(stocks, recs, idx, now) {
  if (!stocks) return ['【觀察清單】', '還沒有匯出檔。到 Signal「選股 → 觀察清單」按匯出即可'];
  if (stocks.error) return ['【觀察清單】', '匯出檔讀取失敗，請重新匯出'];

  // 同一檔可能分析過很多次，只看最新一筆
  const latest = new Map();
  const stamp = s => `${s.date || ''}|${s.createdAt || ''}`;
  for (const s of stocks.analyses) {
    const key = String(s.code || s.name).toUpperCase();
    if (!latest.has(key) || stamp(s) > stamp(latest.get(key))) latest.set(key, s);
  }

  const rows = [...latest.values()]
    .filter(s => !['已出場', '放棄'].includes(s.status))
    .map(s => {
      const r   = calc(s);
      const buy = s.status === '已進場' ? s.entryPrice : s.status === '已持有' ? s.holdPrice : 0;
      return { s, r, stop: buy > 0 && s.price < buy * 0.85, m: mentionStats(s.name, s.code, recs, idx) };
    })
    .sort((a, b) => (b.stop - a.stop)
      || (!!b.s.starred - !!a.s.starred)
      || ((b.r.rec === '建議進場') - (a.r.rec === '建議進場')));

  const exported = dayTW(stocks.exportedAt);
  const out = [`【觀察清單】${rows.length} 檔，${md(exported)} 匯出`];
  if (!rows.length) return [...out, '沒有觀察中或持有的個股'];

  // 刻意不放買入價、張數、損益：訊息會留在 LINE 上
  for (const { s, r, stop, m } of rows.slice(0, MAX_STOCKS)) {
    const note = m.total ? `｜筆記 ${m.bull}多${m.bear}空` : '';
    out.push(`${s.starred ? '⭐' : '・'}${s.name} ${s.code}｜${s.status}｜${r.rec}${note}｜${md(s.date)} 價格`);
    if (stop) out.push('　🔴 已跌破停損價');
    r.alerts.forEach(a => out.push(`　⚠️ ${a.text}`));
  }
  if (rows.length > MAX_STOCKS) out.push(`另有 ${rows.length - MAX_STOCKS} 檔`);
  if (daysAgo(exported, now) > 7) out.push('⏰ 清單超過一週沒更新，記得更新價格後重新匯出');
  return out;
}

export function buildDigest({ recs, offline = false, stocks, since, now = Date.now() }) {
  const idx  = buildTkIndex(recs);
  const text = [
    [`📊 Signal 早報 ${dayTW(now)}`],
    notesSection(recs, since, now),
    trendSection(recs, idx, now),
    stocksSection(stocks, recs, idx, now),
    [offline ? '⚠ 今天連不上 GitHub，筆記用的是本機舊資料' : '', '（個人筆記整理，非投資建議）'].filter(Boolean),
  ].map(s => s.join('\n')).join('\n\n');
  return text.length > 4900 ? text.slice(0, 4880) + '…（內容過長已截斷）' : text; // LINE 單則上限 5000 字
}

// ── LINE ─────────────────────────────────────────────────────────────────────
export async function pushLine(text, { token, to, fetchFn = fetch, wait = 5000 }) {
  const retryKey = randomUUID(); // 重試用同一把 key，LINE 會擋掉重複訊息
  for (let i = 1; ; i++) {
    let problem;
    try {
      const res = await fetchFn('https://api.line.me/v2/bot/message/push', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-Line-Retry-Key': retryKey },
        body: JSON.stringify({ to, messages: [{ type: 'text', text }] }),
        signal: AbortSignal.timeout(30000),
      });
      if (res.ok || (res.status === 409 && i > 1)) return; // 409 = 前一次其實已送達
      problem = new Error(`LINE HTTP ${res.status}：${(await res.text()).slice(0, 300)}`);
      if (res.status < 500) problem.fatal = true;
    } catch (err) {
      problem = err;
    }
    if (problem.fatal || i === 3) throw problem;
    await new Promise(r => setTimeout(r, wait * i));
  }
}

// ── 主流程 ───────────────────────────────────────────────────────────────────
async function main() {
  const dry = process.argv.includes('--dry-run');
  loadEnv();

  const token = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  const to    = process.env.LINE_USER_ID;
  if (!dry) {
    if (!token) throw new Error('缺少 LINE_CHANNEL_ACCESS_TOKEN，請看 README「LINE 早報」');
    if (!/^U[0-9a-f]{32}$/.test(to || '')) throw new Error('LINE_USER_ID 缺少或格式不對（應為 U 開頭共 33 碼）');
  }

  const now = Date.now();
  let since = now - DAY;
  try { since = Date.parse(JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')).lastSentAt) || since; } catch { /* 第一次執行 */ }

  const text = buildDigest({ ...(await loadNotes()), stocks: loadStocks(), since, now });
  if (dry) { console.log(text); return; }

  await pushLine(text, { token, to });
  fs.writeFileSync(STATE_FILE, JSON.stringify({ lastSentAt: new Date(now).toISOString() }) + '\n');
  console.log(`${new Date(now).toISOString()} ✓ 已推播（${text.length} 字）`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => {
    console.error(`${new Date().toISOString()} ✗ ${err.message}${err.cause ? `（${err.cause.code || err.cause.message}）` : ''}`);
    process.exitCode = 1;
  });
}
