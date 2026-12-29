#!/usr/bin/env node
// 每天早上推一張卡片（Flex Message）到自己的 LINE：市場情緒、交集標的、行動建議、觀察清單。
// 由 GitHub Actions（daily.yml）執行；不呼叫 Claude API。
//
//   npm run digest:dry   只印出內容，不推播
//   npm run digest       真的推播
//   --daily              排程用：台灣時間 8 點前不推、同一天只推一次（紀錄在 data/digest-state.json）
//
// 設定（環境變數，或專案根目錄的 .env）：
//   LINE_CHANNEL_ACCESS_TOKEN  LINE 官方帳號的 channel access token
//   LINE_USER_ID               收件人（U 開頭共 33 碼）；只推給這個人，不廣播
//   STOCKS_DIR                 選股清單匯出檔所在資料夾，預設「下載」
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { ROOT, PATHS, readStore, byNewest } from './lib/store.mjs';

const require = createRequire(import.meta.url);
const { buildTkIndex, tallyTickers, mentionStats, calc } = require('../core.js');

const RAW_BASE   = 'https://raw.githubusercontent.com/Avis0930/signal/main/';
const STATE_FILE = path.join(ROOT, 'data/digest-state.json');
const SEND_HOUR  = 8;    // 台灣時間
const DAY        = 86400000;
const SITE_URL   = 'https://avis0930.github.io/signal/';
const TREND_DAYS = 7;    // 趨勢區塊看幾天
const CROSS_DAYS = 30;   // 交集標的看幾天
const MAX_STOCKS = 8;
const MAX_TREND  = 4;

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
  // Actions 裡的檔案就是最新的；raw.githubusercontent 有幾分鐘快取，反而可能是舊的
  if (process.env.GITHUB_ACTIONS) return { recs: files.flatMap(readStore).sort(byNewest), offline: false };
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

// ── Flex 元件 ────────────────────────────────────────────────────────────────
const C = { bull: '#15803d', bear: '#dc2626', neutral: '#b45309', text: '#1a1d2e', sub: '#5b6380', faint: '#8a91ab', accent: '#3a6ef0' };
const SENT = {
  bullish: { label: '看多', icon: '📈', color: C.bull },
  bearish: { label: '看空', icon: '📉', color: C.bear },
  neutral: { label: '中立', icon: '➡️', color: C.neutral },
};
const sentOf = r => SENT[r.analysis?.sentiment] || SENT.neutral;

const clip = (t, n) => { const a = [...String(t || '')]; return a.length > n ? a.slice(0, n - 1).join('') + '…' : a.join(''); };
const txt  = (t, o = {}) => ({ type: 'text', text: clip(t, 300) || '—', size: 'sm', color: C.text, wrap: true, ...o });
const box  = (layout, contents, o = {}) => ({ type: 'box', layout, contents, ...o });
const tag  = (t, color) => box('vertical', [txt(t, { size: 'xs', color: '#ffffff', weight: 'bold', align: 'center', wrap: false })],
  { backgroundColor: color, cornerRadius: '6px', paddingAll: '3px', width: '58px', flex: 0 });
const section = (title, note, rows) => [
  { type: 'separator', margin: 'xl' },
  box('baseline', [
    txt(title, { size: 'md', weight: 'bold', flex: 0, wrap: false }),
    ...(note ? [txt(note, { size: 'xxs', color: C.faint, align: 'end' })] : []),
  ], { margin: 'xl', spacing: 'sm' }),
  ...rows,
];

// ── 內容整理 ─────────────────────────────────────────────────────────────────
const noteDate = r => r.analysis?.date || dayTW(r.created_at);
const minusDays = (d, n) => new Date(Date.parse(d) - n * DAY).toISOString().slice(0, 10);
const inRange = (recs, from, to) => recs.filter(r => noteDate(r) >= from && noteDate(r) <= to);
const shortTitle = r => r.analysis?.episode ? ((r.analysis.source || '') + ' ' + r.analysis.episode).trim() : r.title;

/** 舊筆記的建議裡夾帶個人資產金額（50 萬／每月 1 萬…），推播時略去 */
const hideAmount = t => t.replace(/的?約?\s*(?<!\d)(?:105|50|1)\s*萬(?![\d張片台人])元?/g, '');

/** 近 N 天的筆記；完全沒有時退回「最後有筆記的 N 天」，由呼叫端標明日期 */
function recentWindow(recs, days, now) {
  const today = dayTW(now);
  const from  = minusDays(today, days - 1);
  const list  = inRange(recs, from, today);
  if (list.length) return { from, to: today, list, stale: false };
  const to = recs.map(noteDate).sort().at(-1);
  const f  = minusDays(to, days - 1);
  return { from: f, to, list: inRange(recs, f, to), stale: true };
}

/** 從最新一篇往回 N 天。交集與建議用這個，久沒更新時才不會變成空白 */
function latestWindow(recs, days) {
  const to = noteDate(recs[0]);
  const from = minusDays(to, days - 1);
  return { from, to, list: inRange(recs, from, to) };
}

/** Podcast 與產業研究都提過的個股，依近期提及次數排序 */
function crossTickers(recs, recent, idx) {
  const isInd = r => r.analysis?.type === 'industry_research';
  const pods = tallyTickers(recs.filter(r => !isInd(r)), idx);
  const inds = tallyTickers(recs.filter(isInd), idx);
  return Object.entries(tallyTickers(recent, idx))
    .filter(([k]) => pods[k] && inds[k])
    .sort(([a, x], [b, y]) => y.count - x.count || (pods[b].count + inds[b].count) - (pods[a].count + inds[a].count))
    .map(([, t]) => t);
}

const ADVICE = [
  { key: 'avoid', label: '避免',   color: C.bear,    re: /避免|避開|不追|不宜|不要|切勿|暫不|暫緩|不急於|減碼|停損/ },
  { key: 'now',   label: '現在做', color: C.bull,    re: /定期|分批|投入|買進|買入|加碼|持有|維持/ },
  { key: 'watch', label: '觀察',   color: C.neutral, re: /觀察|等待|留意|評估|關注|注意|謹慎|警覺/ },
];
/** 從新到舊找，現在做／觀察／避免 各取一條；句子先歸到最優先的類別，同一句不重複使用 */
function pickAdvice(recs) {
  const got = {};
  for (const r of recs) {
    const lines = hideAmount(r.analysis?.portfolio_advice || '').split(/[\n。；;]+/).map(l => l.trim()).filter(l => l.length >= 6);
    const used = new Set(Object.values(got).map(g => g.line));
    const take = (a, test) => {
      if (got[a.key]) return;
      const line = lines.find(l => !used.has(l) && test(l));
      if (line) { got[a.key] = { ...a, line, from: clip(shortTitle(r), 30) + ' ' + md(noteDate(r)) }; used.add(line); }
    };
    ADVICE.forEach(a => take(a, l => ADVICE.find(x => x.re.test(l)) === a));
    ADVICE.forEach(a => take(a, l => a.re.test(l)));
    if (ADVICE.every(a => got[a.key])) break;
  }
  return ['now', 'watch', 'avoid'].map(k => got[k]).filter(Boolean);
}

// ── 各區塊 ───────────────────────────────────────────────────────────────────
function marketSection(recs, fresh, idx, now) {
  const latest = recs[0];
  const s = sentOf(latest);
  const reason = String(latest.analysis?.sentiment_reason || latest.analysis?.market_view || '').split('。')[0];
  const rows = [
    box('horizontal', [
      tag(s.label, s.color),
      txt(shortTitle(latest) + '｜' + noteDate(latest), { weight: 'bold', gravity: 'center' }),
    ], { margin: 'md', spacing: 'md' }),
    ...(reason ? [txt(clip(reason, 120), { size: 'sm', color: C.sub, margin: 'md' })] : []),
  ];

  const ep = recs.find(r => r.analysis?.episode);
  if (ep && ep !== latest) rows.push(txt('最新一集：' + shortTitle(ep) + '｜' + noteDate(ep), { size: 'xs', color: C.faint, margin: 'md' }));

  if (fresh.length) {
    (fresh[0].analysis?.summary || []).slice(0, 3).forEach(p => rows.push(txt('• ' + clip(p, 90), { margin: 'md' })));
    if (fresh.length > 1) rows.push(txt('另有新筆記：' + fresh.slice(1).map(r => clip(shortTitle(r), 40)).join('、'), { size: 'xs', color: C.faint, margin: 'md' }));
  }

  const w = recentWindow(recs, TREND_DAYS, now);
  const n = k => w.list.filter(r => sentOf(r) === SENT[k]).length;
  const tk = Object.values(tallyTickers(w.list, idx));
  const names = (a, b) => tk.filter(t => t[a] > t[b]).sort((x, y) => y[a] - x[a] || y.count - x.count)
    .slice(0, MAX_TREND).map(t => t.display).join('、') || '無';
  const often = tk.filter(t => t.count > 1).sort((x, y) => y.count - x.count)
    .slice(0, MAX_TREND).map(t => t.display + ' ' + t.count + ' 次').join('、');
  const line = (label, color, value) => box('horizontal', [
    txt(label, { size: 'xs', color, weight: 'bold', flex: 2 }), txt(value, { size: 'xs', color: C.sub, flex: 7 }),
  ], { margin: 'sm' });
  rows.push(box('vertical', [
    txt((w.stale ? '最後一週' : '近 ' + TREND_DAYS + ' 天') + '趨勢　' + md(w.from) + '–' + md(w.to) + '，' + w.list.length + ' 篇', { size: 'xs', weight: 'bold' }),
    line('情緒', C.text, '看多 ' + n('bullish') + '・看空 ' + n('bearish') + '・中立 ' + n('neutral')),
    line('偏多', C.bull, names('bull', 'bear')),
    line('偏空', C.bear, names('bear', 'bull')),
    line('常提到', C.accent, often || '無'),
  ], { backgroundColor: '#f0f4fb', cornerRadius: '8px', paddingAll: '12px', margin: 'lg' }));
  return section('📊 市場', fresh.length ? '今日新筆記 ' + fresh.length + ' 篇' : '最新一篇', rows);
}

function crossSection(recs, idx) {
  // 30 天湊不滿 3 檔就放寬到 90 天，標題會標明日期範圍
  let w, top;
  for (const days of [CROSS_DAYS, 90]) {
    w = latestWindow(recs, days);
    top = crossTickers(recs, w.list, idx).slice(0, 3);
    if (top.length === 3) break;
  }
  const rows = top.map((t, i) => box('horizontal', [
    txt(['🥇', '🥈', '🥉'][i], { flex: 0 }),
    txt(t.display, { weight: 'bold', flex: 5 }),
    txt(t.count + ' 次', { flex: 2, align: 'end', color: C.sub }),
    txt(t.bull + t.bear ? t.bull + '多' + t.bear + '空' : '都中立', { flex: 3, align: 'end', weight: 'bold', color: t.bull > t.bear ? C.bull : t.bear > t.bull ? C.bear : C.neutral }),
  ], { margin: 'md', spacing: 'sm' }));
  if (!rows.length) rows.push(txt('這段期間沒有同時出現在 Podcast 與產業研究的個股', { color: C.faint, margin: 'md' }));
  return section('🎯 標的', '交集 Top 3・' + md(w.from) + '–' + md(w.to), rows);
}

function adviceSection(recs) {
  const list = pickAdvice(recs.filter(r => r.analysis?.portfolio_advice).slice(0, 5));
  const same = new Set(list.map(a => a.from)).size === 1;
  const rows = list.map(a => box('horizontal', [
    tag(a.label, a.color),
    txt(clip(a.line, 110) + (same ? '' : '（' + a.from + '）')),
  ], { margin: 'lg', spacing: 'md' }));
  if (!rows.length) rows.push(txt('近期筆記沒有行動建議', { color: C.faint, margin: 'md' }));
  return section('💡 建議', same ? '來自 ' + list[0].from : '', rows);
}

function stocksSection(stocks, recs, idx, now) {
  if (!stocks) return []; // 還沒匯出過清單就不佔版面
  if (stocks.error) return section('⭐ 觀察清單', '', [txt('匯出檔讀取失敗，請重新匯出', { color: C.bear, margin: 'md' })]);

  // 同一檔可能分析過很多次，只看最新一筆
  const latest = new Map();
  const stamp = s => (s.date || '') + '|' + (s.createdAt || '');
  for (const s of stocks.analyses) {
    const key = String(s.code || s.name).toUpperCase();
    if (!latest.has(key) || stamp(s) > stamp(latest.get(key))) latest.set(key, s);
  }
  const list = [...latest.values()]
    .filter(s => !['已出場', '放棄'].includes(s.status))
    .map(s => {
      const r   = calc(s);
      const buy = s.status === '已進場' ? s.entryPrice : s.status === '已持有' ? s.holdPrice : 0;
      return { s, r, stop: buy > 0 && s.price < buy * 0.85, m: mentionStats(s.name, s.code, recs, idx) };
    })
    .sort((a, b) => (b.stop - a.stop)
      || (!!b.s.starred - !!a.s.starred)
      || ((b.r.rec === '建議進場') - (a.r.rec === '建議進場')));
  if (!list.length) return [];

  // 刻意不放買入價、張數、損益：訊息會留在 LINE 上
  const recColor = { 建議進場: C.bull, 繼續觀察: C.neutral, 不建議: C.bear };
  const rows = list.slice(0, MAX_STOCKS).map(({ s, r, stop, m }) => box('vertical', [
    box('horizontal', [
      txt((s.starred ? '⭐ ' : '') + s.name + ' ' + s.code, { weight: 'bold', flex: 5 }),
      txt(r.rec, { flex: 3, align: 'end', weight: 'bold', color: recColor[r.rec] }),
    ]),
    txt([s.status, m.total ? '筆記 ' + m.bull + '多' + m.bear + '空' : '', md(s.date) + ' 價格'].filter(Boolean).join('・'), { size: 'xs', color: C.faint }),
    ...(stop ? [txt('🔴 已跌破停損價', { size: 'xs', color: C.bear, weight: 'bold' })] : []),
    ...r.alerts.map(a => txt('⚠️ ' + a.text, { size: 'xs', color: C.neutral })),
  ], { margin: 'md' }));
  if (list.length > MAX_STOCKS) rows.push(txt('另有 ' + (list.length - MAX_STOCKS) + ' 檔', { size: 'xs', color: C.faint, margin: 'md' }));
  const exported = dayTW(stocks.exportedAt);
  if (daysAgo(exported, now) > 7) rows.push(txt('⏰ 清單超過一週沒更新，記得重新匯出', { size: 'xs', color: C.neutral, margin: 'md' }));
  return section('⭐ 觀察清單', list.length + ' 檔・' + md(exported) + ' 匯出', rows);
}

export function buildDigest({ recs: input, offline = false, stocks, since, now = Date.now() }) {
  if (!input.length) throw new Error('沒有任何筆記資料，不推播');
  const recs  = [...input].sort((a, b) => noteDate(b).localeCompare(noteDate(a)) || byNewest(a, b));
  const idx   = buildTkIndex(recs);
  const fresh = recs.filter(r => Date.parse(r.updated_at || r.created_at) > since);
  const stale = recentWindow(recs, TREND_DAYS, now).stale;
  const headline = fresh.length ? '今日有 ' + fresh.length + ' 篇新筆記'
    : stale ? '今日無新筆記，近 7 天也沒有，以下為最後一週趨勢'
    : '今日無新筆記，以下為近 7 天趨勢';

  const bubble = {
    type: 'bubble', size: 'giga',
    header: box('vertical', [
      txt('🎙 Signal 早報　' + dayTW(now), { size: 'lg', weight: 'bold', color: '#ffffff' }),
      txt(headline, { size: 'xs', color: '#dbe5ff', margin: 'sm' }),
    ], { backgroundColor: C.accent, paddingAll: '18px' }),
    body: box('vertical', [
      ...marketSection(recs, fresh, idx, now).slice(1), // 第一個區塊緊接標題，不需要分隔線
      ...crossSection(recs, idx),
      ...adviceSection(recs),
      ...stocksSection(stocks, recs, idx, now),
    ], { paddingAll: '18px', paddingTop: '4px' }),
    footer: box('vertical', [
      { type: 'button', style: 'primary', height: 'sm', color: C.accent, action: { type: 'uri', label: '查看 Signal 完整版', uri: SITE_URL } },
      ...(offline ? [txt('⚠ 今天連不上 GitHub，用的是本機舊資料', { size: 'xxs', color: C.bear, align: 'center' })] : []),
      txt('個人筆記整理，非投資建議', { size: 'xxs', color: C.faint, align: 'center' }),
    ], { spacing: 'sm', paddingAll: '14px' }),
  };
  const top = recs[0];
  const altText = clip('Signal 早報：' + shortTitle(top) + ' ' + sentOf(top).label + '，' + headline, 390);
  return { type: 'flex', altText, contents: bubble };
}

/** 把卡片攤平成文字：dry-run 預覽，以及卡片被 LINE 拒收時的備援 */
export function flexToText(msg) {
  const walk = n => n.type === 'text' ? [n.text]
    : n.type === 'separator' ? ['────────']
    : n.type === 'button' ? ['▶ ' + n.action.label + ' ' + n.action.uri]
    : ['horizontal', 'baseline'].includes(n.layout) ? [n.contents.flatMap(walk).join('　')]
    : (n.contents || []).flatMap(walk);
  const b = msg.contents;
  return [b.header, b.body, b.footer].flatMap(walk).join('\n').slice(0, 4900);
}

// ── LINE ─────────────────────────────────────────────────────────────────────
export async function pushLine(message, { token, to, fetchFn = fetch, wait = 5000, retryKey = randomUUID() }) { // 重試用同一把 key，LINE 會擋掉重複訊息
  for (let i = 1; ; i++) {
    let problem;
    try {
      const res = await fetchFn('https://api.line.me/v2/bot/message/push', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-Line-Retry-Key': retryKey },
        body: JSON.stringify({ to, messages: [message] }),
        signal: AbortSignal.timeout(30000),
      });
      if (res.ok || res.status === 409) return; // 409 = 這把 key 已經送達過
      problem = new Error(`LINE HTTP ${res.status}：${(await res.text()).slice(0, 300)}`);
      problem.status = res.status;
      if (res.status < 500) problem.fatal = true;
    } catch (err) {
      problem = err;
    }
    if (problem.fatal || i === 3) throw problem;
    await new Promise(r => setTimeout(r, wait * i));
  }
}

/** 只查收件人資料、不發訊息：這次不推播時也能提早發現金鑰失效 */
async function checkLine({ token, to }) {
  const res = await fetch(`https://api.line.me/v2/bot/profile/${to}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`LINE 金鑰或收件人檢查失敗：HTTP ${res.status}`);
  console.log('LINE 金鑰與收件人檢查正常');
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

  const daily = process.argv.includes('--daily');
  const now = Date.now();
  let last = 0;
  try { last = Date.parse(JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')).lastSentAt) || 0; } catch { /* 第一次執行 */ }
  const since = last || now - DAY;
  if (daily) {
    const hour = Number(new Date(now).toLocaleString('en-US', { timeZone: 'Asia/Taipei', hour: 'numeric', hourCycle: 'h23' }));
    if (hour < SEND_HOUR) { console.log(`還沒到台灣時間 ${SEND_HOUR} 點，這次不推`); return checkLine({ token, to }); }
    if (last && dayTW(last) === dayTW(now)) { console.log('今天已經推播過'); return checkLine({ token, to }); }
  }
  // 每日推播用固定 key：萬一推完卻沒存到紀錄，下一輪也不會重複送
  const dayKey = kind => {
    if (!daily) return undefined;
    const x = createHash('sha256').update(`${to}|${dayTW(now)}|${kind}`).digest('hex');
    return `${x.slice(0, 8)}-${x.slice(8, 12)}-4${x.slice(13, 16)}-8${x.slice(17, 20)}-${x.slice(20, 32)}`;
  };

  const msg = buildDigest({ ...(await loadNotes()), stocks: loadStocks(), since, now });
  if (dry) { console.log(flexToText(msg)); return; }

  let kind = '卡片';
  try {
    await pushLine(msg, { token, to, retryKey: dayKey('flex') });
  } catch (err) {
    if (err.status !== 400) throw err; // 只有「內容被拒收」才改送文字；金鑰、額度、網路問題照實回報
    console.error(`⚠ 卡片被拒收，改送純文字：${err.message}`);
    await pushLine({ type: 'text', text: flexToText(msg) }, { token, to, retryKey: dayKey('text') });
    kind = '純文字';
  }
  fs.writeFileSync(STATE_FILE, JSON.stringify({ lastSentAt: new Date(now).toISOString() }) + '\n');
  console.log(`${new Date(now).toISOString()} ✓ 已推播（${kind}）`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => {
    console.error(`${new Date().toISOString()} ✗ ${err.message}${err.cause ? `（${err.cause.code || err.cause.message}）` : ''}`);
    process.exitCode = 1;
  });
}
