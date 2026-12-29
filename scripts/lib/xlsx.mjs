// 極簡 xlsx 讀取：只取一張工作表的文字，不處理格式／公式
import { unzipSync, strFromU8 } from 'fflate';

// 有些產生器會替每個標籤加命名空間前綴（<x:sheet>），先統一拿掉
const noPrefix = xml => xml.replace(/<(\/?)[A-Za-z][\w]*:(?=[A-Za-z])/g, '<$1');

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = s => s.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi,
  (m, x, d, n) => (x ? String.fromCodePoint(parseInt(x, 16)) : d ? String.fromCodePoint(Number(d)) : ENT[n] ?? m));
const texts = xml => decode([...xml.matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g)].map(m => m[1]).join(''));

/** 回傳以第一列為欄名的物件陣列 */
export function readSheet(buf, sheetName) {
  const zip  = unzipSync(buf, { filter: f => /^xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/[^/]+\.xml)$/.test(f.name) });
  const file = n => (zip[n] ? noPrefix(strFromU8(zip[n])) : '');
  const tag  = [...file('xl/workbook.xml').matchAll(/<sheet\s[^>]*>/g)].map(m => m[0])
    .find(t => decode((t.match(/\sname="([^"]*)"/) || [])[1] || '') === sheetName);
  if (!tag) throw new Error(`Excel 裡找不到工作表「${sheetName}」，格式可能改了`);
  const rid = (tag.match(/r:id="([^"]+)"/) || [])[1];
  const rel = [...file('xl/_rels/workbook.xml.rels').matchAll(/<Relationship\s[^>]*>/g)].map(m => m[0]).find(r => r.includes(`Id="${rid}"`));
  const target = (rel?.match(/Target="([^"]+)"/) || [])[1] || '';
  const sheet  = file(target.startsWith('/') ? target.slice(1) : 'xl/' + target);
  const shared = [...file('xl/sharedStrings.xml').matchAll(/<si>([\s\S]*?)<\/si>/g)].map(m => texts(m[1]));

  const rows = [...sheet.matchAll(/<row(?:\s[^>]*)?>([\s\S]*?)<\/row>/g)].map(r => {
    const out = {};
    for (const [, attrs, body = ''] of r[1].matchAll(/<c\s([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const col = (attrs.match(/r="([A-Z]+)/) || [])[1];
      const val = (body.match(/<v>([^<]*)<\/v>/) || [])[1];
      out[col] = /t="s"/.test(attrs) ? shared[Number(val)] || '' : body.includes('<is>') ? texts(body) : decode(val || '');
    }
    return out;
  });
  const head = rows.shift() || {};
  return rows.map(r => Object.fromEntries(Object.entries(head).map(([c, name]) => [name, r[c] || ''])));
}
