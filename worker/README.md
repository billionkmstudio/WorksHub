# 文章庫（/library）

由 Threads / IG / Facebook 分享嘅文章，經 Worker 存入 Cloudflare D1，Gemini 自動分類。資料唔會入 repo（repo 係 public）。

## 一次性部署（順序好重要：先做 1–3，先好 merge / deploy）

1. 建資料庫：`npx wrangler d1 create workshub-library`，將輸出嘅 `database_id` 貼入 `wrangler.jsonc` 取代 `REPLACE_WITH_D1_ID`。
2. 建表：`npx wrangler d1 execute workshub-library --remote --file worker/schema.sql`
3. 設 secret：
   - `npx wrangler secret put LIB_TOKEN`（自己諗一個長密碼，例如 32 位隨機字串；頁面同 iPhone 捷徑都用佢）
   - `npx wrangler secret put GEMINI_API_KEY`（同新聞腳本用同一條 key 都得；唔設就全部「未分類」）
4. 確認 GitHub Secrets 嘅 `CLOUDFLARE_API_TOKEN` 有 **D1 Edit** 權限（原本 Edit Cloudflare Workers 範本未必有），否則 workflow deploy 會失敗。
5. Merge 後 deploy。開 `https://workshub.me/library`，輸入 LIB_TOKEN。

## iPhone 分享鍵捷徑（Shortcuts App）

新增捷徑，名稱「儲去 WorksHub」，喺設定開啟 **在「分享表單」中顯示**，接收類型揀 **URL、文字**：

1. 動作「取得 URL 內容」
   - URL：`https://workshub.me/api/lib`
   - 方法：POST
   - 標頭：`Authorization` = `Bearer 你的LIB_TOKEN`；`Content-Type` = `application/json`
   - 要求本文：JSON，加兩個欄位：`text`（文字）= 「捷徑輸入」；`note`（文字）= 留空（想加備註就先加一個「要求輸入」動作）
2. 動作「顯示通知」，內容用上一步結果，確認已儲存。

之後喺 Threads / IG / FB 撳分享 → 揀「儲去 WorksHub」就完成。用 `text` 欄位就連連結同純文字分享都啱用，Worker 會自動由文字入面抽連結。

## API

全部要 `Authorization: Bearer <LIB_TOKEN>`。

- `GET /api/lib` 全部文章 + 分類清單
- `POST /api/lib` `{url?, text?, note?}` 儲存（相同連結自動去重，會清走 utm / igshid / fbclid 等追蹤參數）
- `PATCH /api/lib/:id` `{category?, tags?, note?, title?}`
- `POST /api/lib/:id/ai` 重新 AI 分類
- `DELETE /api/lib/:id`

- `GET /api/lib/categories` 分類清單
- `POST /api/lib/categories` `{op:"add",name}` / `{op:"rename",name,to}` / `{op:"delete",name}`（刪除後文章退返「未分類」）

分類喺 `/library` 頁面「⚙ 管理分類」自訂，存喺 D1 嘅 `categories` 表（第一次用自動起表，填入 `worker/index.js` 嘅 `DEFAULT_CATEGORIES`）。AI 按呢個清單分類。

## 已知限制

- 社交平台貼文要登入先睇到內容，Worker 抓唔到全文時只靠連結、標題同你嘅備註去分類，會較粗疏。手動加入時連文字一齊貼會準好多。
- 密碼係單一 token，適合個人用；唔好分享個頁面畀其他人。

# 流量 Dashboard（/traffic）

一頁睇晒所有 live 網站嘅流量：Cloudflare Web Analytics（訪客、referrer、國家）、GA4（工作階段、渠道、Organic Search）、Search Console（Google 點擊、曝光、排名、關鍵字）。網站清單自動發現，按 hostname 合併；同前一段時間比較。結果快取 1 小時，撳「重新拉取」即時更新。密碼同文章庫一樣用 `LIB_TOKEN`。

## 一次性設定（三個來源各自獨立，缺咗邊個就跳過邊個）

### Cloudflare Web Analytics
1. Cloudflare → My Profile → API Tokens → Create Custom Token，權限：**Account → Account Analytics → Read**（如果網站清單讀唔到，再加 **Account → Account Settings → Read**）。
2. `npx wrangler secret put CF_ANALYTICS_TOKEN`
3. `npx wrangler secret put CF_ACCOUNT_ID`（Cloudflare 首頁右邊嘅 Account ID）

### Google（GA4 + Search Console 共用一個 service account）
1. console.cloud.google.com → 開一個 project → APIs & Services → Library，啟用 **Google Analytics Data API**、**Google Analytics Admin API**、**Google Search Console API**。
2. IAM & Admin → Service Accounts → Create，唔使畀任何角色 → Keys → Add key → JSON，下載。
3. `npx wrangler secret put GOOGLE_SA_JSON`，貼入成個 JSON 檔內容（一行）。
4. **GA4**：每個 property → 管理 → 資源存取管理 → 加入 service account 嘅 email（`xxx@xxx.iam.gserviceaccount.com`），角色「檢視者」。
5. **Search Console**：每個 property → 設定 → 使用者和權限 → 新增使用者，同一個 email，權限「受限」。

### 可選
- `TRAFFIC_HIDE`：逗號分隔嘅 hostname，或者冇網址嘅 GA4 property 名，唔想喺 Dashboard 顯示（例如測試網站）。`webward.app`（轉址）同「WorksHub Traffic」已經預設隱藏（`worker/traffic.js` 嘅 `DEFAULT_HIDE`）。可以用 `wrangler secret put` 或者 Cloudflare 介面嘅 Variables 設定。

## 說明
- 數據計到琴日為止。Search Console 本身慢 2–3 日，最近幾日嘅點擊會偏低。
- 「自然搜尋 %」優先用 GA4 嘅 Organic Search；冇 GA4 嘅網站就用 Cloudflare referrer 估（Google、Bing、DuckDuckGo 等當自然搜尋，ChatGPT、Perplexity 等另計「AI 助手」）。
- Search Console 用 Domain property（`sc-domain:`）時，會按網頁網址分返每個子網域。
- Workers 免費方案每個請求最多 50 個外部請求；網站清單快取 12 小時，大約 10 個網站以內冇問題。

# 收藏同步（/api/favs）

痛點／靈感頁撳「☆ 收藏」嘅內容存喺同一個 D1 嘅 `favorites` 表（Worker 第一次用自動起表，唔使手動跑 schema），任何裝置都睇到同一份。密碼同文章庫一樣用 `LIB_TOKEN`；同一部裝置已經登入過 `/library` 就會自動用返，唔使再輸入。

- 每部裝置第一次連上時，會將本機原有收藏自動上傳。
- 冇網時照樣可以收藏／移除，會排隊，連線後自動同步。
- 匯出／匯入保留做備份。

API（全部要 `Authorization: Bearer <LIB_TOKEN>`）：
- `GET /api/favs` 全部收藏
- `POST /api/favs` `{items:[{id,kind,day,savedAt,item}]}`（相同 id 略過）
- `DELETE /api/favs` `{id}` 或 `{ids:[...]}`
