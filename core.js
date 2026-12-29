// Signal 共用核心：標的比對、趨勢計算、選股評分
// index.html／stocks.html 用 <script src="core.js"> 載入；scripts/line-digest.mjs 用 createRequire 讀取。
// 規則只寫在這裡，網頁與 LINE 推播才不會算出不同答案。

// ── 中期趨勢門檻 ─────────────────────────────────────────────────────────────
const MT_WINDOW_DAYS     = 30;   // 中期趨勢視窗
const MT_MIN_MENTIONS    = 2;    // 視窗內至少被提到幾次才納入
const MT_MIN_DIRECTIONAL = 2;    // 至少要有幾次多／空表態才判方向（neutral 不算）
const MT_STRONG_RATIO    = 0.7;  // 持續看好／持續壓制門檻
const MT_TURN_LO         = 0.4;  // 開始轉向區間下限
const MT_TURN_HI         = 0.6;  // 開始轉向區間上限

// ── 標的比對 ─────────────────────────────────────────────────────────────────
// 標的解析：把「欣興」「3037」「欣興 3037」「欣興3037」視為同一個 key。
// 族群類提法（族群／概念股／類股／供應鏈…）用獨立 key，避免污染個股統計。
const TK_GENERIC = new Set([
  '美股','台股','大盤','市場','整體','全球','亞洲','中國','美國','台灣',
  '科技股','成長股','個股','族群','廠務設備股','中小型股','新興市場',
  '美國房地產','美股科技巨頭','電子零組件',
]);
const TK_GROUP_RE = /(族群|概念股|類股|供應鏈|產業鏈|題材|龍頭|生態系|供應商|廠商|大盤|指數)/;
const TK_TW_RE    = /(?<![A-Za-z\d])\d{4,6}[A-Z]?(?![A-Za-z\d])/g;
const TK_US_RE    = /(?<![A-Za-z])[A-Z]{2,5}(?![A-Za-z])/g;
const TK_ZH_RE    = /[一-龥]+/g;
const TK_EN_RE    = /[A-Z][a-z]{2,}(?:[A-Z][a-z]+)*/g;
const ZH_NOISE    = new Set(['族群','類股','概念股','供應鏈','產業鏈','題材','龍頭','生態系','供應商','廠商','推測']);

function parseTk(name) {
  const raw = (name || '').trim();
  if (!raw) return null;
  // 保留括號內容（提供更多線索），只把括號換成空白；去掉「推測」等標註詞。
  const noise = new RegExp([...ZH_NOISE].join('|'), 'g');
  const cleaned = raw
    .replace(/[（(]/g, ' ').replace(/[)）]/g, ' ')
    .replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;
  const isGroup = TK_GROUP_RE.test(cleaned);
  const tw  = (cleaned.match(TK_TW_RE) || []).map(s => s.toUpperCase());
  const us  = (cleaned.match(TK_US_RE) || []).map(s => s.toUpperCase());
  const zh  = (cleaned.match(TK_ZH_RE) || [])
                .map(s => s.replace(noise, '').trim())
                .filter(s => s.length >= 2);
  const en  = (cleaned.match(TK_EN_RE) || []).filter(s => !us.includes(s.toUpperCase()));
  return { raw, cleaned, isGroup, tw, us, zh, en };
}

function buildTkIndex(recs) {
  const zhToCode = {}, enToCode = {}, codeToZh = {}, codeToEn = {};
  (recs || []).forEach(r => {
    (r.analysis?.tickers || []).forEach(t => {
      const p = parseTk(t.name);
      if (!p || p.isGroup) return;
      const code = p.tw[0] || p.us[0];
      if (!code) return;
      const zh = p.zh[0];
      const en = p.en[0];
      if (zh) {
        if (!zhToCode[zh]) zhToCode[zh] = code;
        if (!codeToZh[code]) codeToZh[code] = zh;
      }
      if (en) {
        const k = en.toLowerCase();
        if (!enToCode[k]) enToCode[k] = code;
        if (!codeToEn[code]) codeToEn[code] = en;
      }
    });
  });
  return { zhToCode, enToCode, codeToZh, codeToEn };
}

function tkResolve(name, idx) {
  const p = parseTk(name);
  if (!p) return null;
  if (p.cleaned.length < 2) return null;
  if (TK_GENERIC.has(p.cleaned)) return null;

  if (p.isGroup) {
    const tag = p.cleaned.replace(/\s+/g, '');
    return { key: 'group:' + tag, display: p.cleaned, isGroup: true };
  }

  // 優先順序：台股代號 → 用中文名查到的代號 → US 代號 → 用英文名查到的代號。
  // 中文名查表優先於 US 代號，避免「信XX電(推測信昌電)」這種情況把 "XX" 誤判成代號。
  let code = p.tw[0];
  if (!code && p.zh[0] && idx && idx.zhToCode[p.zh[0]]) code = idx.zhToCode[p.zh[0]];
  if (!code) code = p.us[0];
  if (!code && p.en[0] && idx && idx.enToCode[p.en[0].toLowerCase()]) code = idx.enToCode[p.en[0].toLowerCase()];

  const zh = p.zh[0] || (code && idx && idx.codeToZh[code]) || '';
  const en = p.en[0] || (code && idx && idx.codeToEn[code]) || '';

  if (code) {
    const display = zh ? `${zh} ${code}` : (en ? `${en} ${code}` : code);
    return { key: 'tk:' + code, display, isGroup: false };
  }
  if (zh) return { key: 'zh:' + zh, display: zh, isGroup: false };
  if (en) return { key: 'en:' + en.toLowerCase(), display: en, isGroup: false };
  return { key: 'raw:' + p.cleaned.toLowerCase(), display: p.cleaned, isGroup: false };
}

// ── 短期訊號 / 中期趨勢 ──────────────────────────────────────────────────────
function buildWatchData(recs, idx) {
  idx = idx || buildTkIndex(recs);
  const LEVERAGE = new Set(['tqqq','sqqq','正2','00631l','00632r','upro','spxl','tecl','fngu','soxl','0050正2']);
  const negKw = /壓制|風險|下跌|看空|擔心|地緣|戰爭|不確定|警示|避開|利空/;
  const posKw = /看好|看多|布局|加碼|機會|上漲|受惠|強勢|偏多|觀察買進|買進/;
  const buyKw = /繼續|加碼|分批|買入|買進|定投|持有|佈局|布局|觀察買進|觀察/;
  const now7  = new Date(Date.now() -  7 * 86400000);
  const now30 = new Date(Date.now() - MT_WINDOW_DAYS * 86400000);

  const isLev = (key, raw) => {
    const code = key.startsWith('tk:') ? key.slice(3).toLowerCase() : '';
    return (code && LEVERAGE.has(code)) || LEVERAGE.has((raw || '').toLowerCase());
  };

  const adviceBuySet = new Set();
  recs.forEach(r => {
    const advice = r.analysis?.portfolio_advice || '';
    if (!advice) return;
    const lines = advice.split(/[\n。；;]+/);
    (r.analysis?.tickers || []).forEach(t => {
      const r2 = tkResolve(t.name, idx);
      if (!r2) return;
      const probe = (t.name || '').replace(/[\s　]/g, '').slice(0, 2);
      if (!probe) return;
      const matchLines = lines.filter(l => l.includes(probe));
      if (matchLines.some(l => buyKw.test(l))) adviceBuySet.add(r2.key);
    });
  });

  const tkSeries = {};
  recs.forEach(r => {
    const recDate = r.analysis?.date ? new Date(r.analysis.date) : new Date(r.created_at);
    const epSent  = r.analysis?.sentiment || 'neutral';
    (r.analysis?.tickers || []).forEach(t => {
      const r2 = tkResolve(t.name, idx);
      if (!r2 || r2.isGroup) return;          // 族群跟個股分開計算，watch 區只看個股
      if (isLev(r2.key, t.name)) return;
      const ctx = t.context || '';
      // 以筆記裡該標的自己的 stance 為準；只有缺欄位時才退回「整集情緒＋關鍵字」推測。
      // （用整集情緒推個股會把空方訊號抹平：整集 bearish 的集數很少，但個股 bearish 不少）
      let stance;
      if (t.stance === 'bullish')      stance = 'bull';
      else if (t.stance === 'bearish') stance = 'bear';
      else if (t.stance === 'neutral') stance = 'neutral';
      else if (epSent === 'bullish' || posKw.test(ctx)) stance = 'bull';
      else if (epSent === 'bearish' || negKw.test(ctx)) stance = 'bear';
      else stance = 'neutral';
      if (!tkSeries[r2.key]) tkSeries[r2.key] = { display: r2.display, mentions: [] };
      tkSeries[r2.key].mentions.push({ date: recDate, stance });
    });
  });

  const st = { bull: [], bear: [], watch: [] };
  Object.entries(tkSeries).forEach(([key, d]) => {
    const w7 = d.mentions.filter(m => m.date >= now7);
    if (!w7.length) return;
    w7.sort((a, b) => b.date - a.date);
    const bullN = w7.filter(m => m.stance === 'bull').length;
    const bearN = w7.filter(m => m.stance === 'bear').length;
    const isAdvBuy = adviceBuySet.has(key);
    if (bullN > bearN)                   st.bull.push({ key, name: d.display });
    else if (bearN > bullN && !isAdvBuy) st.bear.push(d.display);
    else                                 st.watch.push(d.display);
  });

  // 中期趨勢：視窗內要夠常被提到，而且方向要夠一致才列進來。
  // 比例的分母用「多＋空表態次數」而非總次數 —— neutral 只代表那集沒表態，
  // 拿它稀釋比例會讓 6 多 1 空 2 中性（67%）這種明顯偏多的標的被 70% 門檻刷掉。
  const mt = { bull: [], bear: [], turn: [] };
  Object.entries(tkSeries).forEach(([key, d]) => {
    const name     = d.display;
    const lev      = isLev(key, name);
    const isAdvBuy = adviceBuySet.has(key);
    const w30      = d.mentions.filter(m => m.date >= now30);
    if (w30.length < MT_MIN_MENTIONS) return;

    const bullN = w30.filter(m => m.stance === 'bull').length;
    const bearN = w30.filter(m => m.stance === 'bear').length;
    const directional = bullN + bearN;
    if (directional < MT_MIN_DIRECTIONAL) return;   // 表態太少，方向不可信

    const bullR = bullN / directional;
    const row   = { key, name, bullN, bearN, total: w30.length, bullR };

    if (bullR >= MT_STRONG_RATIO) {
      mt.bull.push(row);
    } else if (1 - bullR >= MT_STRONG_RATIO && !lev && !isAdvBuy) {
      mt.bear.push(row);
    } else if (bullR >= MT_TURN_LO && bullR <= MT_TURN_HI) {
      mt.turn.push(row);
    }
  });
  // 一律按視窗內出現次數排序，次數相同再比方向強度
  const byMentions = k => (a, b) => b.total - a.total || b[k] - a[k];
  mt.bull.sort(byMentions('bullN'));
  mt.bear.sort(byMentions('bearN'));
  mt.turn.sort((a, b) => b.total - a.total);

  const mtBullKeys  = new Set(mt.bull.map(t => t.key));
  const stBullConf  = st.bull.filter(t => mtBullKeys.has(t.key));
  const stBullOther = st.bull.filter(t => !mtBullKeys.has(t.key));

  return { st, mt, stBullConf, stBullOther };
}

// ── 個股提及統計 ─────────────────────────────────────────────────────────────
/** 回傳 { key: { display, count, bull, bear } }，不含族群類提法 */
function tallyTickers(recs, idx) {
  const out = {};
  recs.forEach(r => (r.analysis?.tickers || []).forEach(t => {
    const k = tkResolve(t.name, idx);
    if (!k || k.isGroup) return;
    const o = out[k.key] || (out[k.key] = { display: k.display, count: 0, bull: 0, bear: 0 });
    o.count++;
    if (t.stance === 'bullish') o.bull++;
    else if (t.stance === 'bearish') o.bear++;
  }));
  return out;
}

// ── 單一個股在筆記中的提及 ───────────────────────────────────────────────────
/** 回傳 { total, bull, bear, neutral, recent, items }；items 新到舊，recent 是中期視窗內的次數 */
function mentionStats(name, code, recs, idx) {
  const keys = new Set();
  const cd = String(code || '').trim().toUpperCase();
  const nm = String(name || '').trim();
  if (cd) keys.add('tk:' + cd);
  // 筆記可能從頭到尾只寫中文名、沒寫代號，所以名稱也要能對上
  const byName = nm ? tkResolve(nm, idx) : null;
  if (byName && !byName.isGroup && !(cd && byName.key.startsWith('tk:'))) keys.add(byName.key);

  const since = Date.now() - MT_WINDOW_DAYS * 86400000;
  const out = { total: 0, bull: 0, bear: 0, neutral: 0, recent: 0, items: [] };
  recs.forEach(r => {
    const hit = (r.analysis?.tickers || []).find(t => {
      const k = tkResolve(t.name, idx);
      return k && !k.isGroup && keys.has(k.key);
    });
    if (!hit) return;
    const date = r.analysis?.date || String(r.created_at || '').slice(0, 10);
    const stance = hit.stance === 'bullish' ? 'bull' : hit.stance === 'bearish' ? 'bear' : 'neutral';
    out.total++;
    out[stance]++;
    if (new Date(date).getTime() >= since) out.recent++;
    out.items.push({ title: r.title, date, stance, context: hit.context || '' });
  });
  out.items.sort((a, b) => String(b.date).localeCompare(String(a.date)));
  return out;
}

// ── 選股評分（趨勢／均線距離／量／本益比／外資）──────────────────────────────
function calc(d) {
  const checks = {};
  let score = 0, maxScore = 0;

  // 1. 趨勢方向
  if (d.price > 0 && d.ma20 > 0) {
    maxScore += 1;
    const bull = d.price > d.ma20;
    checks.trend = bull
      ? { s: 'pass', icon: '✅', label: '趨勢方向', val: '多頭（股價 > MA20）' }
      : { s: 'fail', icon: '❌', label: '趨勢方向', val: '空頭（股價 < MA20）' };
    if (bull) score += 1;
  }

  // 2. 均線距離
  if (d.price > 0 && d.ma20 > 0) {
    maxScore += 1;
    const pct = ((d.price - d.ma20) / d.ma20) * 100;
    if (pct < 10) {
      checks.mad = { s: 'pass', icon: '✅', label: '均線距離', val: `距 MA20 ${pct.toFixed(1)}%（安全）` };
      score += 1;
    } else if (pct <= 15) {
      checks.mad = { s: 'warn', icon: '⚠️', label: '均線距離', val: `距 MA20 ${pct.toFixed(1)}%（需注意）` };
      score += 0.5;
    } else {
      checks.mad = { s: 'fail', icon: '❌', label: '均線距離', val: `距 MA20 ${pct.toFixed(1)}%（偏貴）` };
    }
  }

  // 3. 量的狀況
  if (d.volume > 0 && d.avgVol > 0) {
    maxScore += 1;
    const r = d.volume / d.avgVol;
    if (r < 1.5) {
      checks.vol = { s: 'pass', icon: '✅', label: '量的狀況', val: `量比 ${r.toFixed(2)}x（正常）` };
      score += 1;
    } else if (r <= 2) {
      checks.vol = { s: 'warn', icon: '⚠️', label: '量的狀況', val: `量比 ${r.toFixed(2)}x（量增注意）` };
      score += 0.5;
    } else {
      checks.vol = { s: 'fail', icon: '❌', label: '量的狀況', val: `量比 ${r.toFixed(2)}x（暴增謹慎）` };
    }
  }

  // 4. 本益比
  if (d.pe > 0) {
    maxScore += 1;
    if (d.pe < 25) {
      checks.pe = { s: 'pass', icon: '✅', label: '本益比', val: `${d.pe}x（合理）` };
      score += 1;
    } else if (d.pe <= 40) {
      checks.pe = { s: 'warn', icon: '⚠️', label: '本益比', val: `${d.pe}x（偏貴）` };
      score += 0.5;
    } else {
      checks.pe = { s: 'fail', icon: '❌', label: '本益比', val: `${d.pe}x（很貴）` };
    }
  }

  // 5. 外資整體（只有明確選擇才計入）
  if (d.foreign === '買超') {
    maxScore += 1; score += 1;
    checks.foreign = { s: 'pass', icon: '✅', label: '外資整體', val: '買超（偏正面）' };
  } else if (d.foreign === '賣超') {
    maxScore += 1;
    checks.foreign = { s: 'warn', icon: '⚠️', label: '外資整體', val: '賣超（小心）' };
  }

  // 建議
  const ratio = maxScore > 0 ? score / maxScore : 0;
  let rec, recCls;
  if (ratio >= 0.8)       { rec = '建議進場'; recCls = 'rec-enter'; }
  else if (ratio >= 0.4)  { rec = '繼續觀察'; recCls = 'rec-watch'; }
  else                    { rec = '不建議';   recCls = 'rec-no'; }

  // 空頭時最高「繼續觀察」
  if (checks.trend && checks.trend.s === 'fail' && rec === '建議進場') {
    rec = '繼續觀察'; recCls = 'rec-watch';
  }

  const stopLoss  = d.price > 0 ? +(d.price * 0.85).toFixed(2) : 0;
  const entryLow  = d.ma20  > 0 ? +(d.ma20  * 0.95).toFixed(2) : 0;
  const entryHigh = d.ma20  > 0 ? +(d.ma20  * 1.05).toFixed(2) : 0;

  // 股價超出進場區間上限 → 最高「繼續觀察」
  let priceOverRange = false;
  if (entryHigh > 0 && d.price > entryHigh) {
    priceOverRange = true;
    if (rec === '建議進場') { rec = '繼續觀察'; recCls = 'rec-watch'; }
  }

  // K 線型態警示
  const alerts = [];

  // 1. 開高走低
  if (d.open > 0 && d.price > 0 && d.open > d.price) {
    const dropPct = ((d.open - d.price) / d.open) * 100;
    if (dropPct > 2) {
      alerts.push({ level: 'warn', text: `今日開高走低，注意賣壓（跌幅 ${dropPct.toFixed(1)}%）` });
    }
  }

  // 2. 跌破均線
  if (d.price > 0 && d.ma5 > 0 && d.price < d.ma5) {
    alerts.push({ level: 'warn', text: '跌破 MA5，短期轉弱' });
  }
  if (d.price > 0 && d.ma20 > 0 && d.price < d.ma20) {
    alerts.push({ level: 'danger', text: '跌破 MA20，趨勢轉空' });
  }

  // 3. 大量下跌（紅K + 量 > 均量 2 倍）
  if (d.open > 0 && d.price > 0 && d.volume > 0 && d.avgVol > 0) {
    const isRed = d.price < d.open;
    const vr    = d.volume / d.avgVol;
    if (isRed && vr > 2) {
      alerts.push({ level: 'danger', text: `大量下跌，賣壓沉重，謹慎（量比 ${vr.toFixed(1)}x）` });
    }
  }

  // 4. 任一警示觸發 → 最高「繼續觀察」
  if (alerts.length > 0 && rec === '建議進場') {
    rec = '繼續觀察'; recCls = 'rec-watch';
  }

  return { checks, score, maxScore, rec, recCls, stopLoss, entryLow, entryHigh, priceOverRange, alerts };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { MT_WINDOW_DAYS, buildTkIndex, tkResolve, buildWatchData, tallyTickers, mentionStats, calc };
}
