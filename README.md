# Signal

投資筆記分析 + 選股工具。靜態站跑在 GitHub Pages（手機可直接用，不需要 `npm start`），
GitHub Actions 每天自動抓 Podcast、新聞整理成筆記，再推一則 LINE 早報；其他筆記可在網頁手動匯入。

> 每日自動抓取已停用：來源站從 EP721 起改為密碼保護。`fetch-gooaye.yml` 仍可手動執行。

```
index.html                     單頁 App（輸入筆記 / 統計儀表板）
stocks.html                    選股工具（嵌在 index.html 的「選股」分頁）
core.js                        標的比對／趨勢／選股評分（網頁與 LINE 早報共用）
prompts.js                     PROMPT_PODCAST / PROMPT_INDUSTRY（前端與 Actions 共用同一份）
data/podcasts/notes.json       Podcast 筆記（主檔，最新 50 集）
data/podcasts/archive/notes.json   歸檔（超過 50 集自動搬過來，不刪資料）
data/industry-research/notes.json  產業研究筆記（不歸檔）
data/archive/legacy-notes-2026-05.json  舊版 data/notes.json 原樣保留（內容已含在主檔內）
scripts/fetch-gooaye.mjs       抓取 + Claude 分析（只能手動觸發）
scripts/collect.mjs            每日資料源抓取（Podcast／新聞／社工 Excel）
scripts/line-digest.mjs        LINE 早報（run_digest.bat 是本機備用）
scripts/import-note.mjs        手動匯入／刪除（由網頁表單觸發）
scripts/check.mjs              本機自檢（不需網路）
scripts/serve.mjs              本機預覽（零依賴）
```

## 運作方式

**讀取**：頁面直接 `fetch` 上面那幾個 JSON（帶 `?t=` 時間戳避開 CDN 快取）。
預設開在統計儀表板，所以開頁就會把主檔與歸檔都載進來；「查看歷史」只是把歸檔項目顯示出來。

**寫入**：GitHub Pages 是靜態的，所以儲存／刪除會用你的 PAT 觸發
`import-note.yml`，由 Actions 驗證 JSON 後 commit。網頁會等 run 跑完（約 40 秒）再自動重新載入。

**抓取（目前停用排程）**：`fetch-gooaye.yml` → 讀主檔＋歸檔算出最新集數 → 走
索引頁 → 區間頁（`ep-700-to-800`）→ 單集頁三層找新集數 → cheerio 擷取正文 →
Claude（`claude-sonnet-5`, max_tokens 4000, thinking 關閉）→ 驗證 → 寫檔 → commit。
執行結果看 Actions 的 log 與 run 頁面上方的 Summary，不另外發通知。
索引頁解析失敗時會自動改用「直接探測網址」的後備方式。

## 首次設定

1. 建一個 **public** repo（私有 repo 開 Pages 需要 GitHub Pro），把這個資料夾推上 `main`
2. **Settings → Pages** → Source 選 `Deploy from a branch`，分支 `main`、資料夾 `/ (root)`
3. **Settings → Actions → General → Workflow permissions** 改成 **Read and write permissions**
   （否則 Actions 無法 commit）
4. **Settings → Secrets and variables → Actions → New repository secret**，建 1 個：

   | Secret | 內容 |
   |---|---|
   | `ANTHROPIC_API_KEY` | Claude API key |

5. 手機存檔用的 token：**Settings（個人）→ Developer settings → Personal access tokens →
   Fine-grained tokens** → Repository access 只勾這個 repo → Permissions 只給
   **Actions: Read and write** → 產生後貼進網頁右上角 ⚙

6. 補檔：**Actions → 抓取股癌筆記（手動）→ Run workflow**，`max_episodes` 填 `20`，
   一次把落後的集數補完。
   不確定來源站版面有沒有變的話，先用 `dry_run = true` 跑一次，只抓網頁不花 API 費用。

## 儀表板篩選門檻

中期趨勢的判定門檻是 `core.js` 的 `MT_*`；顯示數量是 `index.html` 的
`MT_VISIBLE` / `FREQ_*` / `CROSS_*`：

| 常數 | 預設 | 意義 |
|---|---|---|
| `MT_WINDOW_DAYS` | 30 | 中期趨勢視窗天數 |
| `MT_MIN_MENTIONS` | 2 | 視窗內至少被提到幾次 |
| `MT_MIN_DIRECTIONAL` | 2 | 至少幾次多／空表態才判方向（neutral 不算） |
| `MT_STRONG_RATIO` | 0.7 | 持續看好／持續壓制的比例門檻 |
| `MT_TURN_LO` / `MT_TURN_HI` | 0.4 / 0.6 | 開始轉向的比例區間 |
| `MT_VISIBLE` | 10 | 中期趨勢每區塊預設顯示幾個 |
| `FREQ_TOP` / `FREQ_VISIBLE` | 20 / 10 | 標的出現頻率取前幾名 / 先顯示幾名 |
| `CROSS_VISIBLE` | 15 | 交集個股先顯示幾檔 |

比例的分母是「多＋空表態次數」，不含 neutral —— neutral 只代表那集沒對它表態，
拿它當分母會把 6 多 1 空 2 中性（總比例 67%）這種明顯偏多的標的擋在 70% 門檻外。
方向來源是筆記裡每個標的自己的 `stance` 欄位，缺欄位才退回「整集情緒＋關鍵字」推測。

## 選股工具

評分規則是 `core.js` 的 `calc()`。個股旁的「筆記 N 次」來自所有 Podcast 與產業研究筆記。
分析、買入價、張數只存在瀏覽器 localStorage，不會進 repo；換瀏覽器或裝置要用「匯出／匯入」搬。

## LINE 早報

Flex Message 卡片，內容：📊 市場（最新一集、情緒與原因、近 7 天趨勢）、🎯 標的（近 30 天交集 Top 3）、
💡 建議（現在做／觀察／避免）、⭐ 觀察清單（匯出過才會出現）。不含買入價、張數、損益與資產金額，也不呼叫 Claude API。
期間內完全沒有筆記時，改用「最後有筆記的那段期間」並標明日期。

由 `daily.yml` 在台灣時間 8 點後的第一次執行推出，一天一則。需要兩個 repo secret：
`LINE_CHANNEL_ACCESS_TOKEN`、`LINE_USER_ID`（只推給這個人，不廣播）。

- GitHub 排程常延遲數小時，所以每小時觸發一次來提高準時機率，但**不保證 8:00 整**。
- 觀察清單只存在瀏覽器與本機匯出檔，不會上傳，所以 Actions 推的早報沒有這一區。
- 本機預覽：`npm run digest:dry`；本機實際推播：`.env`（見 `env.example`）+ `npm run digest`。

## 每日資料源（daily.yml）

| 來源 | 內容 | 說明 |
|---|---|---|
| M平方部落格、Stratechery | RSS 內文 | 最新一篇 600 字以上的公開文章；付費文預覽、公告略過 |
| 游庭皓的財經皓角 | YouTube 字幕 | 由電腦抓好送來（見下），隔天早報才有 |
| 定錨 Podcast | 節目說明 | 2026-07 後沒更新，超過一週的不處理 |
| Bloomberg Tech | 官方逐字稿 | RSS 內附 |
| Fed、SEC、Semafor Business、鉅亨網 | 標題與摘要 | 每天合併成一篇「每日新聞」 |
| 社工日常知識庫 Excel | 節目條目 | 檔名集數比現有最新集數新才匯入，存成 podcast |

- 用 `claude-haiku-5-5` 整理，存成 `industry_research`；增減來源改 `scripts/collect.mjs` 最上面的清單。
- 每個 Podcast 只看最新一集，處理過的以 `analysis.guid` 判斷，不會重複花錢。
- 只存自己的摘要與來源連結，不存原文。
- 沒有做：Threads（沒有 RSS）、X（API 按則收費）。
- 本機試跑：`npm run collect:dry`

### 財經皓角（電腦排程）

YouTube 會擋 GitHub 主機，所以字幕由 Windows 排程 `SignalHaojiao` 在平日 9:30 起抓（每 30 分鐘試一次到 12:00，送出後就停），
執行 `run_haojiao.bat`，紀錄在 `haojiao.log`。電腦沒開那天就跳過。

- 字幕加密後放在 `inbox` 分支，每天覆蓋、不留歷史；`daily.yml` 解密整理，只把摘要寫進 `data/`。
- 加密金鑰由 LINE token 推導：換 token 時 `.env` 與 GitHub secret 要一起換。
- 重建環境：`python -m venv .venv` 後 `.venv\Scripts\pip install youtube-transcript-api truststore`。

## 本機

```bash
npm install
npm run check      # 資料檔 / prompts / 前端引用自檢
npm run dev        # http://localhost:3333 預覽
npm run fetch:dry  # 只抓網頁不呼叫 API
```

## 注意

- 這個 repo 是 public，`data/` 裡的筆記內容任何人都看得到。
- PAT 只存在填入它的那台裝置的瀏覽器 localStorage，不會進入 repo；換手機要重新填。
- 單次 `workflow_dispatch` 的 `raw` 輸入上限約 60KB，一般筆記遠低於此。
- `prompts.js` 是前端和 Actions 的單一來源，改 prompt 兩邊同時生效。
- 沒有 commit `package-lock.json`；workflow 用 `npm install`。要鎖版本的話在本機
  `npm install` 後把產生的 lock 檔 commit 上去即可。
