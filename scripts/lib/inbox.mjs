// 電腦 → 雲端的字幕交接：加密後放在獨立的 inbox 分支。
// repo 是公開的，節目全文不能明碼上傳；金鑰由兩邊都有的 LINE token 推導，不需要另外設定 secret。
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';

export const INBOX_BRANCH = 'inbox';
export const INBOX_FILE   = 'haojiao.enc';

function keyOf(secret) {
  if (!secret) throw new Error('缺少 LINE_CHANNEL_ACCESS_TOKEN，無法加解密字幕');
  return Buffer.from(hkdfSync('sha256', secret, 'signal-inbox', 'transcript-v1', 32));
}
export function seal(obj, secret) {
  const iv = randomBytes(12);
  const c  = createCipheriv('aes-256-gcm', keyOf(secret), iv);
  const body = Buffer.concat([c.update(gzipSync(JSON.stringify(obj))), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
}
export function open(text, secret) {
  const b = Buffer.from(text, 'base64');
  const d = createDecipheriv('aes-256-gcm', keyOf(secret), b.subarray(0, 12), { authTagLength: 16 });
  d.setAuthTag(b.subarray(12, 28));
  let plain;
  try { plain = Buffer.concat([d.update(b.subarray(28)), d.final()]); }
  catch { throw new Error('字幕解密失敗：電腦 .env 與 GitHub secret 的 LINE token 不一致'); }
  return JSON.parse(gunzipSync(plain));
}
