// RSS 抓取與解析（資料源共用）
import * as cheerio from 'cheerio';

const UA = 'Mozilla/5.0 (compatible; SignalBot/1.0; +https://github.com)';

export async function httpGet(url, { tries = 3, as = 'text' } = {}) {
  for (let i = 1; ; i++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'zh-TW,zh;q=0.9' }, signal: AbortSignal.timeout(40000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return as === 'buffer' ? new Uint8Array(await res.arrayBuffer()) : await res.text();
    } catch (err) {
      if (i >= tries) throw new Error(`${new URL(url).hostname}：${err.cause?.code || err.message}`);
      await new Promise(r => setTimeout(r, 1500 * i));
    }
  }
}

export const stripHtml = s => cheerio.load(String(s || '').replace(/<(br|\/p|\/li|\/div)[^>]*>/gi, '\n')).text()
  .replace(/[ \t\u00a0]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();

const httpsOnly = u => (/^https:\/\//.test(u || '') ? u : '');

/** 回傳新到舊的項目：{ guid, title, link, date(ms), text, categories, transcript } */
export async function readFeed(url) {
  const $ = cheerio.load(await httpGet(url), { xml: true });
  const items = $('item').toArray().map(el => {
    const get = tag => $(el).children(tag).first().text().trim();
    const link = httpsOnly(get('link'));
    return {
      guid: get('guid') || link || get('title'),
      title: stripHtml(get('title')),
      link,
      date: Date.parse(get('pubDate')) || 0,
      text: stripHtml(get('content\\:encoded') || get('description')),
      categories: $(el).children('category').toArray().map(c => $(c).text().trim()),
      transcript: httpsOnly($(el).children('podcast\\:transcript').first().attr('url')),
    };
  }).filter(i => i.title && i.date);
  if (!items.length) throw new Error(`${new URL(url).hostname}：RSS 沒有可用的項目`);
  return items.sort((a, b) => b.date - a.date);
}

/** SRT 逐字稿 → 純文字 */
export const srtToText = s => s.replace(/\r/g, '').split('\n')
  .filter(l => l.trim() && !/^\d+$/.test(l.trim()) && !l.includes('-->')).join(' ');
