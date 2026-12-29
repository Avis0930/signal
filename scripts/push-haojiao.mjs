#!/usr/bin/env node
// 在自己的電腦跑：抓「游庭皓的財經皓角」今天的字幕，加密後送到 GitHub 的 inbox 分支。
// （YouTube 會擋 GitHub 主機，所以這一步只能在家用網路做；整理由 daily.yml 負責）
//
//   npm run haojiao        抓今天的並送出；今天已送過就直接結束
//   npm run haojiao:dry    只抓取，不送出
//
// Windows 排程 SignalHaojiao 平日 9:30 起每 30 分鐘試一次到 12:00，字幕晚出來也接得到。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { ROOT } from './lib/store.mjs';
import { httpGet } from './lib/feeds.mjs';
import { seal, INBOX_BRANCH, INBOX_FILE } from './lib/inbox.mjs';

const CHANNEL = 'UC0lbAQVpenvfA2QqzsRtL_g';
const STATE   = path.join(ROOT, '.haojiao-state.json'); // 只留在本機
const PYTHON  = path.join(ROOT, '.venv/Scripts/python.exe');
const DRY     = process.argv.includes('--dry-run');
const today   = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' });
const log     = m => console.log(`${new Date().toISOString()} ${m}`);

/** 今天那集：標題以 2026/12/29 這種日期開頭。RSS 常回 503，失敗就改看頻道的直播頁 */
async function findToday() {
  const [y, m, d] = today.split('-').map(Number);
  const isToday = t => { const x = t.match(/^\s*(\d{4})\/(\d{1,2})\/(\d{1,2})/); return x && +x[1] === y && +x[2] === m && +x[3] === d; };
  const unxml = s => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  try {
    const xml = await httpGet(`https://www.youtube.com/feeds/videos.xml?channel_id=${CHANNEL}`);
    const list = xml.split('<entry>').slice(1).map(e => ({ id: e.match(/<yt:videoId>([\w-]{11})</)?.[1], title: unxml(e.match(/<title>([^<]*)</)?.[1] || '') }));
    const hit = list.find(v => v.id && isToday(v.title));
    if (hit) return hit;
  } catch (err) { log(`RSS 失敗，改看頻道頁：${err.message}`); }

  for (const tab of ['streams', 'videos']) {
    const html = await httpGet(`https://www.youtube.com/channel/${CHANNEL}/${tab}`);
    const ids = [...new Set([...html.matchAll(/"videoId":"([\w-]{11})"/g)].map(x => x[1]))].slice(0, 4);
    for (const id of ids) {
      try {
        const { title, author_url } = JSON.parse(await httpGet(`https://www.youtube.com/oembed?format=json&url=https://www.youtube.com/watch?v=${id}`));
        if (author_url && isToday(title)) return { id, title };
      } catch { /* 這支查不到就看下一支 */ }
    }
  }
  return null;
}

/** 做一個沒有上一版的 commit 強制推到 inbox：不累積歷史，也不碰工作目錄 */
function publish(content) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never',
    GIT_AUTHOR_NAME: 'signal-pc', GIT_AUTHOR_EMAIL: 'noreply@example.com', GIT_COMMITTER_NAME: 'signal-pc', GIT_COMMITTER_EMAIL: 'noreply@example.com' };
  const git = (args, input) => execFileSync('git', args, { cwd: ROOT, env, input, encoding: 'utf8', timeout: 90000, stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  const blob   = git(['hash-object', '-w', '--stdin'], content);
  const tree   = git(['mktree'], `100644 blob ${blob}\t${INBOX_FILE}\n`);
  const commit = git(['commit-tree', tree, '-m', `inbox ${today}`]);
  git(['push', '--force', 'origin', `${commit}:refs/heads/${INBOX_BRANCH}`]);
}

async function main() {
  let last = '';
  try { last = JSON.parse(fs.readFileSync(STATE, 'utf8')).date; } catch { /* 第一次 */ }
  if (last === today && !DRY) return log('今天已送出');

  const video = await findToday();
  if (!video) return log('今天還沒有新節目（或今天停播）');

  const r = spawnSync(PYTHON, [path.join(ROOT, 'scripts/transcript.py'), video.id], { encoding: 'utf8', timeout: 90000, maxBuffer: 1e7 });
  if (r.error) throw r.error;
  if (r.status === 3) return log(`字幕還沒好：${video.title}`);
  if (r.status !== 0) throw new Error(`字幕抓取失敗：${(r.stderr || '').trim().slice(-300)}`);
  const text = r.stdout.trim();
  if (text.length < 2000) return log(`字幕只有 ${text.length} 字，可能還沒完成`);
  if (DRY) return log(`會送出「${video.title}」（${text.length} 字）`);

  if (fs.existsSync(path.join(ROOT, '.env'))) process.loadEnvFile(path.join(ROOT, '.env'));
  publish(seal({ guid: `yt:${video.id}`, title: video.title, date: today, link: `https://www.youtube.com/watch?v=${video.id}`, text }, process.env.LINE_CHANNEL_ACCESS_TOKEN));
  fs.writeFileSync(STATE, JSON.stringify({ date: today, id: video.id }) + '\n');
  log(`✓ 已送出「${video.title}」（${text.length} 字）`);
}
main().catch(err => { log(`✗ ${err.stderr || err.message}`); process.exitCode = 1; });
