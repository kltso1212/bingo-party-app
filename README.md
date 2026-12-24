# BINGO PARTY — 互動式 BINGO 遊戲系統

依 `PLAN.md` 實作的即時互動 Bingo 系統，同時提供兩種模式：

| 模式 | 使用情境 | 通訊 | 儲存 | 房間 |
| :--- | :--- | :--- | :--- | :--- |
| **家用版**（`APP_MODE=home`） | 本機／區網（主持電腦接投影、賓客手機連同一個 Wi-Fi） | WebSocket（`ws`） | SQLite WAL（Node 內建 `node:sqlite`） | 固定 `HOME`、`expires_at = NULL` 永不刪除 |
| **網頁版**（`APP_MODE=cloud`） | Vercel Serverless／本機預演 | 短輪詢（HTTP Polling + `lastSeq`） | Upstash Redis REST／Vercel KV（未設定時退回記憶體） | 每 10 分鐘可建 10 間 6 碼房、建立後 24 小時 TTL 靜默刪除 |

前端沿用深色金邊舞台風格：抽獎盒滾動動畫、Canvas 彩帶、Web Audio 音效，以及純記憶體輸出的 `xlsx-lite.js` Excel 匯出。**所有規則（抽號、標記、聽牌、BINGO 資格、中獎順序、結束條件）皆由後端權威判定**，前端只負責顯示與上報操作。

---

## 1. 快速開始

需求：**Node.js >= 22.5**（使用內建 `node:sqlite`；開發與測試環境為 Node v24）。

```bash
npm install
```

### 1.1 家用版（Phase 1）

```bash
npm start
# 等同：node server.js    （APP_MODE=home）
```

啟動後終端機會列出：

- 主持畫面：`http://localhost:3000/host`（另列出區網網址，例如 `http://192.168.8.49:3000/host`）
- 玩家加入：`http://<區網IP>:3000/play`（或直接掃描主持畫面的 QR Code）
- SQLite 資料庫：`./data/bingo.db`（可用 `DB_PATH` 覆寫）

家用版流程：

1. 主持人開啟 `/host` → 自動取得固定的 `HOME` 房與本次伺服器啟動產生的 `hostToken`（存於 `sessionStorage`），畫面顯示房號、加入連結、QR Code 與即時動態（僅顯示 BINGO 訊息）。
2. 玩家掃 QR 或輸入連結 → 填暱稱加入（憑證 `playerId` + `playerSecret` 存於 `localStorage`）；加入後先在大廳等候，**主持人按下「開始遊戲」時才會發放專屬卡片**。
3. 主持人在大廳可調整設定（**調整後自動套用，免按儲存**；盤面／範圍變更會在開始時依最新設定發卡）；開始遊戲後抽號，玩家手動點亮起的格子，達成條件後**必須按 BINGO 按鈕**才算中獎。
4. 遊戲結束（名額額滿／所有號碼抽完／所有玩家皆已中獎／主持人手動結束，一律顯示「遊戲結束」）→ 可「匯出 Excel」或「重置下一局」（二次確認，封存當前局）。

> 家用版若以 `localhost`／`127.0.0.1` 開啟主持畫面，QR Code 與加入連結會自動改用**區網 IP**，手機才能掃碼連線。區網 IP 會優先選擇 Wi-Fi／實體網卡（`192.168.x.x` → `10.x.x.x` → `172.16-31.x.x`），並排除 Hyper-V／WSL／VirtualBox／VMware 等虛擬網卡與 `169.254.x.x`。

### 1.2 網頁版（Phase 2）

本機預演（記憶體後端，重啟後資料消失，適合驗證流程）：

```bash
npm run start:cloud
# 等同：node server.js --mode=cloud
```

- 首頁 `http://localhost:3100/`（若 3000 被佔用會自動遞增埠號；可用 `PORT` 指定）
- 主持畫面 `/host`：無憑證時顯示「建立新房間」表單（含設定、建議表、防呆警告與 **24 小時自動刪除說明**）→ 建立後網址變為 `/host?room=XXXXXX`。
- 玩家加入 `/play?room=XXXXXX` 或首頁輸入 6 碼房號加入。

### 1.3 環境變數（參考 `.env.example`）

伺服器啟動時會自動載入專案根目錄的 `.env`（若存在）。

| 變數 | 說明 | 預設 |
| :--- | :--- | :--- |
| `APP_MODE` | `home` 或 `cloud`（命令列 `--mode=` 優先） | `home` |
| `HOST` | 監聽位址；家用版預設 `0.0.0.0` 讓手機可連，雲端本機預演預設 `127.0.0.1` | 依模式 |
| `PORT` | 起始埠號（被佔用時自動往後嘗試） | `3000` |
| `DB_PATH` | 家用版 SQLite 檔案路徑 | `./data/bingo.db` |
| `LAN_ORIGIN` | 家用版 QR Code 區網網址覆寫（容器內自動偵測只會得到 Docker 內部 IP；例如 `http://192.168.1.20:3000`；`npm run docker:up` 會自動偵測帶入） | 自動偵測區網 IP |
| `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` | 雲端版 Upstash Redis REST 後端 | 未設定 → 記憶體後端 |
| `KV_REST_API_URL` / `KV_REST_API_TOKEN` | 或使用 Vercel KV 變數名稱（擇一） | — |

> Vercel 部署時 `api/*` 恆為雲端模式（不需 `APP_MODE`）；正式環境**必須**設定 Upstash／KV 變數，否則 `/api/health` 會回報 `persistent: false` 並在函式日誌輸出錯誤。

---

## 2. 遊戲規則與設定

- **盤面**：`3×3`（9 格、無 FREE、8 條線）或 `5×5`（25 格、中央 `FREE` 開局即已標記、12 條線）。`freeCenter` 由 `gridSize` 自動決定。
- **數字範圍**：`25`（1-25）／`50`（1-50）／`75`（1-75）；抽出不放回，全部抽完即自動結束（`all_numbers`）。
- **勝出條件**：`lines` 搭配 `targetLines` `1`／`2`／`3` 線，或 `full_house` 全滿（3×3 需 9/9；5×5 需 25/25 含 FREE；`targetLines = null`）。
- **人數與名額**：`maxPlayers` 2–300、`maxWinners` 1–50。
- **預設**：`5×5` / `1-75` / `1 線` / 上限 50 人 / 中獎名額 5 位。
- **手動按格**：只有「已被抽出的號碼」才能標記；重複標記視為幂等成功；未抽出的號碼在前端不送請求（toast＋搖動提示），後端仍會拒絕（`NOT_DRAWN` 409）。
- **聽牌（LISTEN）**：尚未 BINGO，且再補標任意 1 格即可達標，首次進入時推播 `🔔 暱稱 聽牌了！…`；**已達成中獎條件但尚未按下 BINGO 按鈕時，狀態仍維持 `listen`（聽牌）**，也會計入聽牌人數。
- **可 BINGO（eligible）**：已標記集合達標時解鎖 BINGO 按鈕，首次達成推播 `🔥 暱稱 已達成 BINGO 條件，等待按下 BINGO 按鈕！`；**未按 BINGO 不算中獎**，也不阻止其他人搶先。
- **BINGO 搶位**：`claimId` 幂等；同一 `claimId` 重送回原 `bingoOrder` 且不重播事件；中獎者卡片轉唯讀。所有玩家皆已按下 BINGO 時立即強制結束本局（`all_winners`）。
- **即時動態**：主持畫面右側與玩家畫面底部只顯示 `bingo` 事件（例如「陳大文：BINGO!!!」）；加入、抽號、聽牌、系統與結束訊息都不會出現在即時動態中。主持畫面以增量方式更新動態清單，既有項目不重建、不重播進場動畫（避免雲端輪詢時整欄閃動）。
- **結束原因** `endReason`：`max_winners`（中獎名額額滿）、`all_numbers`（抽號池空）、`all_winners`（所有玩家已中獎）、`host`（主持人手動結束）；所有結束方式在主持與玩家結算畫面一律顯示「遊戲結束」，`end` 事件訊息亦統一為「遊戲結束」。
- **重置**：一律二次確認 Modal；封存當前局（含空局）到 `rounds`、`round_no + 1`、回到 `lobby` 並清空玩家（舊玩家憑證立即失效，重連回 `STALE_SESSION` 409）。
- **大廳設定更新**：僅 `lobby` 可改；調整後自動套用（前端防抖送出，免按儲存；失敗會還原表單並提示）；`maxPlayers` 不可小於目前人數；`gridSize` 或 `numberRange` 變更時不需重新發卡，開始遊戲時一律依當下最新設定發給所有玩家新卡。玩家加入大廳時 `card = null`。
- **防呆警告（UI）**：參加人數 ≥ 50 且 `3×3 + 1 線`；或 `5×5 + 1-25`。

---

## 3. 目錄結構

```text
bingo-party-app/
├─ server.js            # HTTP 靜態檔、REST API、家用 WebSocket 升級入口、區網 IP 偵測
├─ ws-hub.js            # 家用版 WebSocket 中樞：host:auth / 玩家加入 / 廣播 / 心跳 / lastSeq 補齊
├─ cloud-router.js      # 與平台無關的 REST 路由（家用與 Vercel 共用）
├─ cloud-adapter.js     # Vercel Serverless (req,res) → cloud-router 轉接
├─ room-service.js      # 房間操作層：交易封裝、host/player snapshot、poll、公開資訊
├─ room-logic.js        # 共用純狀態轉換（加入、標記、BINGO、抽號、設定、結束、重置）＋錯誤碼
├─ bingo-engine.js      # 卡片生成、FREE、連線/全滿判定、聽牌判定、設定檢核/正規化/描述、警告
├─ store.js             # HomeSqliteStore / CloudStore（Upstash REST + Lua、Memory 後端）
├─ results-export.js    # 匯出資料整形 + 產生兩個工作表（中獎名單、已抽號碼）
├─ xlsx-lite.js         # 純記憶體 .xlsx Buffer 產生器（無外部相依）
├─ rate-limit.js        # 雲端速率限制（Upstash 共享計數或記憶體）
├─ game-error.js        # GameError(code, message, status)
├─ api/
│  ├─ [...route].js     # Vercel catch-all：/api/*
│  └─ export.js         # /api/export/results（由 vercel.json rewrite）
├─ public/
│  ├─ index.html / home.js     # 入口頁（家用／雲端導引）
│  ├─ host.html / host.js      # 主持畫面（建房、大廳、抽號舞台、結算匯出）
│  ├─ play.html / play.js      # 玩家加入（加入、卡片、聽牌、BINGO）
│  ├─ common.js                # 共用工具、音效、彩帶、WsTransport、PollTransport
│  └─ styles.css               # 深色金邊舞台樣式
├─ scripts/
│  └─ docker-home.js     # 家用 Docker 啟動輔助（自動偵測主機區網 IP 並帶入 LAN_ORIGIN）
├─ tests/               # node:test 測試（42 項）
├─ Dockerfile / docker-compose.yml / .dockerignore   # 容器化（家用版）
├─ vercel.json / .vercelignore
├─ .env.example
└─ package.json
```

---

## 4. 即時通訊協定（家用 WebSocket）

端點：`ws://<host>/ws`；所有訊息格式：`{ type, roomId, seq, payload }`。

**host → server**

| type | payload | 說明 |
| :--- | :--- | :--- |
| `host:auth` | `{ hostToken, lastSeq? }` | 首次不需 `lastSeq`，重連帶 `lastSeq` 補送遺漏事件 |
| `settings:update` | `{ settings }` | 僅 `lobby` |
| `game:start` | `{}` | 需至少 1 位玩家 |
| `game:draw` | `{ drawId }` | `drawId` 防連點／重送（去重涵蓋最近 40 筆） |
| `game:end` | `{}` | 手動結束 |
| `game:reset` | `{}` | 封存並 `round_no + 1` |

**player → server**

| type | payload | 說明 |
| :--- | :--- | :--- |
| `player:join` | `{ nickname }` 或 `{ playerId, playerSecret, lastSeq? }` | 新加入僅限大廳；重連補送只補 `feed:event` |
| `card:mark` | `{ number }` | 只有已抽出且未標記的號碼有效 |
| `player:claim_bingo` | `{ claimId }` | 幂等搶位 |

**server → client**

| type | 說明 |
| :--- | :--- |
| `room:snapshot` | 主持完整快照／玩家個人化快照；**新加入**的玩家快照會一次性附帶 `payload.credentials = { playerId, playerSecret }` |
| `number:drawn` | `{ number, drawIndex, remaining, total, drawnNumbers, drawnCount, remainingCount, totalNumbers, at, revealInMs }`；`revealInMs`（0–950ms）為主持畫面抽號動畫剩餘時間，玩家畫面在此期間不提前亮起或公佈號碼 |
| `feed:event` | `{ type, payload, createdAt, roundNo }`（type: `join`／`draw`／`listen`／`bingo`／`end`／`system`，system 子類型 `start`／`settings`／`eligible`／`reset`）；`draw` 的 payload **不含抽出號碼**（僅 `drawIndex`／`remaining`／`total`），抽號號碼只透過 `number:drawn` 與主持畫面動畫呈現。前端只把 `bingo` 事件放進即時動態 |
| `player:state` | `{ you, roomStatus, roundNo, seq, settings, winnersCount, maxWinners, winners }` |
| `bingo:eligible` | `{ you, ... }` 解鎖 BINGO 按鈕 |
| `game:ended` | `{ reason, endedAt, message, winners, drawnNumbers, drawnCount, settings, roundNo }` |
| `error` | `{ code, message, requestType }`（`requestType` 為觸發錯誤的原始訊息 type） |

- 玩家重連同一帳號時舊連線以 close code `4001` 被取代。
- 家用版 REST 動作端點（`/api/rooms/:id/start` 等）主要供雲端模式與工具使用；**家用版前端一律走 WebSocket**，以確保所有即時用戶收到廣播。

---

## 5. REST API（雲端版與家用版共用；家用版位址固定 `HOME`）

| 方法 | 路徑 | 驗證 | 說明 |
| :--- | :--- | :--- | :--- |
| GET | `/api/config` | — | `{ mode, realtime, pollIntervalMs, expiryHours, exportEnabled, wsPath, appName }` |
| GET | `/api/meta` | — | 預設設定、建議表 `recommendations`、`ruleNotes` |
| GET | `/api/health` | — | 健康檢查：`{ ok, mode, time, storage, persistent, warning? }`（`storage` 為 `upstash`／`memory`／`sqlite`） |
| POST | `/api/rooms` | — | 家用：回 `HOME` 房 + 本次啟動的 `hostToken`；雲端：建 6 碼房（避開 `0/O/1/I`），201 回 `{ roomId, hostToken, expiresAt, snapshot }` |
| GET | `/api/rooms/:id` | `X-Host-Token` | 主持完整快照 |
| GET | `/api/rooms/:id/public` | — | 公開資訊（狀態、設定文字、人數、名額等） |
| GET | `/api/rooms/:id/qr` | `X-Host-Token` | `{ joinUrl, dataUrl }`（PNG data URL；家用版 localhost 自動改用區網網址） |
| GET | `/api/rooms/:id/poll?lastSeq=` | `X-Host-Token` 或 `X-Player-Id` + `X-Player-Secret`（標頭優先；亦相容 query 帶 `hostToken`／`playerId`+`playerSecret`） | `{ role, seq, events, snapshot }` 增量輪詢 |
| POST | `/api/rooms/:id/join` | — | `{ nickname }` 新加入或 `{ playerId, playerSecret }` 重連；回 `{ rejoined, playerId, playerSecret, snapshot }`（重連 `playerSecret` 為 `null`，新加入只回傳一次密鑰） |
| POST | `/api/rooms/:id/mark` | body 帶玩家憑證 | `{ number }`；回 `{ snapshot, player, eligible, ... }` |
| POST | `/api/rooms/:id/claim` | body 帶玩家憑證 | `{ claimId }`；回 `{ snapshot, player, ... }` |
| PATCH | `/api/rooms/:id/settings` | `X-Host-Token` | 限大廳 |
| POST | `/api/rooms/:id/start` / `end` / `reset` | `X-Host-Token` | 主持操作 |
| POST | `/api/rooms/:id/draw` | `X-Host-Token` | `{ drawId }` |
| GET | `/api/export/results?roomId=` | `X-Host-Token`（建議）或 query `hostToken` | 下載 `.xlsx`（記憶體 Buffer） |

錯誤回應統一為 `{ ok: false, code, error }`。常見錯誤碼：`BAD_HOST_TOKEN`(401)、`FORBIDDEN`(403)、`BAD_CREDENTIALS`(401)、`NOT_AUTHENTICATED`(401)、`STALE_SESSION`(409)、`ROOM_NOT_FOUND`(404)、`ROOM_FULL`(409)、`NICKNAME_TAKEN`(409)、`NOT_LOBBY`(409)、`NOT_DRAWN`(409)、`NOT_ELIGIBLE`(409)、`WINNERS_FULL`(409)、`GAME_ENDED`(409)、`ALREADY_BINGO`(409)、`RATE_LIMITED`(429 + `Retry-After`)。

家用版錯誤碼補充：`authPlayer` 未知或舊局 `playerId` → `STALE_SESSION`；密鑰錯誤 → `BAD_CREDENTIALS`；缺憑證 → `NOT_AUTHENTICATED`；`NOT_ON_CARD` / `BAD_NUMBER` 為 400。

---

## 6. 儲存與生命週期

### 家用版（`HomeSqliteStore`）

- `PRAGMA journal_mode = WAL; synchronous = NORMAL; busy_timeout = 5000;`
- 所有狀態變更在 `BEGIN IMMEDIATE` 交易內執行（`store.transact`），失敗不寫回。
- 資料表：`rooms`（含 `recent_draw_ids_json`、`round_started_at`、`ended_at`、`end_reason`）、`players`（含 `claim_id`）、`events`、`rounds`，皆帶 `room_id` 與 `round_no`。
- `HOME` 房 `expires_at = NULL`，永不刪除；重啟伺服器後沿用既有房間與局數，但會產生新的 `hostToken`（主持畫面會自動重新取得）。
- `hostToken` 只存 SHA-256 雜湊；玩家密鑰亦只存雜湊。

### 雲端版（`CloudStore`）

- 每間房以單一 key `bingo:room:{roomId}` 保存（含 TTL 86400 秒），以 version CAS 重試（最多 25 次，吸收多人同時標記／搶 BINGO 的突發競爭）；Upstash 後端以 Lua `EVAL` 原子執行交易。文件內事件上限 800 筆、`recentDrawIds` 40 筆、`rounds` 60 筆；大廳/目前局 feed 最多回傳 80 筆。
- 到期後由 Redis TTL 或 `pruneExpired()`（伺服器每 5 分鐘）靜默刪除，不發任何提醒。
- 速率限制（**以憑證計數，避免派對場地共用 Wi-Fi 出口 IP 時互相排擠**）：
  - 建房：單 IP `10 次/10 分鐘`
  - 輪詢：每個主持憑證／玩家憑證 `180 次/分鐘`（1.2 秒輪詢約 50 次/分鐘/人）
  - 玩家 `mark`／`claim`：每位玩家 `180 次/分鐘`
  - 主持操作（`settings`／`start`／`draw`／`end`／`reset`／`qr`／`export`）：每個主持憑證 `300 次/分鐘`
  - `join`：單 IP `600 次/分鐘`（同一場地 NAT 可能整間房同時加入）
  - 免憑證唯讀端點（`config`／`meta`／`health`／`public`）不計入（玩家加入前每 3 秒輪詢 `public`）
  - 超限一律 `429` + `Retry-After`；家用版不限制。
- 輪詢憑證只放 HTTP 標頭（`X-Host-Token`／`X-Player-Id`+`X-Player-Secret`），不放在 URL；速率限制 bucket 只存憑證的 SHA-256 前綴。

---

## 7. Excel 匯出

`GET /api/export/results?roomId=...`（需 `hostToken`）回傳 `.xlsx` 串流，內含兩個工作表：

1. **中獎名單**：局數、盤面大小、數字範圍、勝出條件、中獎順序、暱稱、中獎時間（含歷史各局；尚無中獎者時列 placeholder）。
2. **已抽號碼**：抽號順序、號碼。

檔名格式如 `bingo-results-HOME-R1.xlsx`；全程在記憶體以 `xlsx-lite.js` 產生 Buffer，不寫入伺服器暫存檔。家用版與雲端版共用 `results-export.js`。

---

## 8. Docker 容器化（家用版；可切換雲端模式）

映像檔預設以家用版啟動（`APP_MODE=home`、`HOST=0.0.0.0`、`PORT=3000`，SQLite 存於 `/app/data/bingo.db` 的 volume `bingo-data`）。`Dockerfile` 為多階段建置、以非 root 的 `node` 使用者執行、內建 `HEALTHCHECK` 打 `GET /api/health`；`docker-compose.yml` 加上 `init`、log 輪轉（10 MB × 3）與 `no-new-privileges`。

### 8.1 一鍵啟動（推薦，需在主機安裝 Node.js 來執行輔助腳本）

```bash
npm run docker:up      # 自動偵測主機區網 IP → 帶入 LAN_ORIGIN → docker compose up -d --build
npm run docker:logs    # 跟隨容器日誌（Ctrl+C 只離開日誌，不會停止容器）
npm run docker:down    # 停止並移除容器（保留 bingo-data volume）
```

`docker:up` 會先讀取專案根目錄的 `.env`（若存在；shell 環境變數優先），自動把主機區網網址帶入 `LAN_ORIGIN`，完成後直接印出主持與玩家網址。若想自行指定埠號或區網網址，在 `.env` 設定（兩個埠號請保持一致）：

```dotenv
PORT=3000
LAN_ORIGIN=http://192.168.1.20:3000
```

### 8.2 純 Docker Compose（主機未安裝 Node.js 時）

```bash
docker compose up -d --build
docker compose logs -f bingo
docker compose down          # 保留 volume；加 -v 才會刪除資料庫
```

或在專案根目錄建立 `.env`（Docker Compose 會自動讀取，且 `.dockerignore` 已排除、不會打包進映像檔）設定 `PORT` 與 `LAN_ORIGIN`，再執行 `docker compose up -d --build`。不設 `LAN_ORIGIN` 時，請改用 `http://<主機區網IP>:<PORT>/host` 開啟主持畫面（Host 標頭即為區網 IP，QR Code 會直接指向該網址）。

### 8.3 Docker CLI

```bash
docker build -t bingo-party-app:latest .
docker run -d --name bingo --init --restart unless-stopped \
  -p 3000:3000 -v bingo-data:/app/data bingo-party-app:latest
```

- 主持畫面：`http://localhost:3000/host`；玩家加入：`http://<主機區網IP>:3000/play`。
- **QR Code 區網網址**：主持人在主機以 `http://localhost:3000/host` 開啟時，後端會把 QR Code 指向區網網址；但容器內自動偵測只會得到 Docker 內部 IP（如 `172.17.0.x`）。請使用 `npm run docker:up` 自動帶入，或設定 `LAN_ORIGIN`，或直接以區網網址開啟主持畫面。啟動日誌也會改印 `LAN_ORIGIN` 的實際網址。
- **埠號被佔用**：在 `.env` 改 `PORT=8080` 並同步調整 `LAN_ORIGIN`（例如 `http://192.168.1.20:8080`）；容器內部仍固定監聽 3000。
- 健康檢查：`docker ps` 顯示 `healthy`；或 `curl http://localhost:3000/api/health` 應看到 `"storage":"sqlite","persistent":true`。
- 資料保存：`docker compose down` 保留 volume，`docker compose down -v` 才會刪除資料庫。備份請先 `docker compose stop bingo`，再 `docker compose cp bingo:/app/data ./bingo-data-backup`，完成後 `docker compose start bingo`（WAL 模式不建議在寫入中只複製 `bingo.db`）；也可從主持畫面匯出 Excel。
- 區網連線：`-p 3000:3000` 預設綁定主機所有介面；Windows／macOS 的 Docker Desktop 需允許防火牆放行同網段裝置連線。Linux 上如要讓伺服器偵測到的區網 IP 與主機一致，可改用 `--network host`。
- 以容器跑雲端模式（短輪詢 + Upstash／Vercel KV，適合預演或自架）：

  ```bash
  docker run -d --name bingo-cloud --init -p 3100:3000 \
    -e APP_MODE=cloud \
    -e UPSTASH_REDIS_REST_URL=https://xxxx.upstash.io \
    -e UPSTASH_REDIS_REST_TOKEN=xxxx \
    bingo-party-app:latest
  ```

  未設定 Upstash／KV 時會退回記憶體後端（重啟即失，僅供流程預演；`/api/health` 會顯示 `storage: "memory"`）。

---

## 9. 部署到 Vercel（雲端版）

1. 將專案推上 Git repo 並在 Vercel 匯入（Framework Preset：**Other**；`package.json` 的 `engines.node` 已固定為 `22.x`，請確認 Vercel 專案設定為 Node.js 22.x）。
2. 在 Vercel 專案設定環境變數：
   - 必要：`UPSTASH_REDIS_REST_URL`、`UPSTASH_REDIS_REST_TOKEN`（或 Vercel KV／Upstash Marketplace 整合自動帶入的 `KV_REST_API_URL`、`KV_REST_API_TOKEN`）
   - 選填：`APP_MODE=cloud`（`api/*` 經 `cloud-adapter.js` 已固定使用雲端模式，未設定亦可）
3. 區域建議：把 Vercel Functions 的執行區域（Project Settings → Functions → Function Region）與 Upstash Redis 的 Primary Region 設在**同一個、且離活動場地最近**的區域，可大幅降低每次輪詢的來回延遲（每次輪詢至少 1 次 Redis 讀取 + CAS 寫入）。
4. 部署後檢查：
   - `GET /api/health` 應回傳 `{ ok: true, mode: "cloud", storage: "upstash", persistent: true }`；若為 `storage: "memory"`、`persistent: false`，代表環境變數未生效，房間資料會跨實例不一致且重啟即失。
   - `/` 首頁、`/host` 主持畫面、`/play` 玩家加入：`public/` 由 `vercel.json` 的 `outputDirectory` 輸出為靜態檔，`/host`、`/play` 由 rewrites 對應到 `public/host.html`、`public/play.html`。
   - `/api/*` 由 `api/[...route].js` 接手，`/api/export/results` 由 `api/export.js` 接手。
   - 全域安全標頭（`X-Content-Type-Options`、`X-Frame-Options`、`Referrer-Policy`、`Permissions-Policy`）已由 `vercel.json` 的 `headers` 加上。
   - 前端偵測 `mode=cloud` 後自動改用短輪詢（1200ms，動作後立即 kick；**分頁切到背景時暫停輪詢**，回到前景立即補一次）。
5. 注意：**Vercel Serverless 不支援長時間 WebSocket 與本機 SQLite**，雲端模式請務必設定 Upstash／KV；`node:sqlite` 僅在 `APP_MODE=home` 延遲載入，Vercel 不會觸碰。
6. 用量提醒：每位玩家約 `50 次/分鐘` 輪詢（背景分頁不計），每次輪詢為 1 次函式呼叫與數次 Redis 指令；大型活動（數十人以上）請先確認 Vercel 方案與 Upstash 額度。

本機要驗證 Vercel 行為可安裝 Vercel CLI 後執行 `npm run vercel:dev`（`vercel dev`）。

---

## 10. 測試

```bash
npm test
# node --test "tests/*.test.js"
```

目前 42 項全部通過：

- `tests/bingo-engine.test.js`（15）：卡片生成、FREE、連線/全滿判定、聽牌、設定檢核與正規化、警告、描述文字。
- `tests/room-service.test.js`（11）：建房、加入檢核（大廳先不發卡）、開始遊戲發卡、設定即時套用、抽號與去重、標記/LISTEN/eligible/BINGO、名額／全員中獎／手動結束、重置封存與舊憑證失效、輪詢、全滿模式。
- `tests/cloud-router.test.js`（7）：雲端 REST 流程、poll、rate limit（含共用 IP 時依憑證限流與 header 憑證）、TTL、匯出、health 後端資訊等。
- `tests/results-export.test.js`（4）：xlsx 兩工作表內容與空狀態。
- `tests/ws-hub.test.js`（4）：WebSocket 完整流程、重連取代（4001）與 lastSeq、家用 HTTP（config/rooms/qr/export）、`LAN_ORIGIN` 覆寫 QR 區網網址；並驗證新加入快照才附帶 `credentials`。
- `tests/docker-home.test.js`（3）：Docker 啟動輔助的 PORT 解析、`LAN_ORIGIN` 正規化／自動偵測／覆寫優先，以及 compose 環境變數換算。

---

## 11. 設計取捨與注意事項

- **權威判定**：`room-logic.js` 為純狀態轉換，操作於 `store.transact` 內原子執行；違規一律拋 `GameError`，交易不寫回。
- **去重範圍**：`drawId` 去重與 `claimId` 冪等依賴文件內最近紀錄（draw 40 筆）；更舊的重送會被視為新操作。玩家 `claimId` 只保留最後一次，中獎後以 `ALREADY_BINGO` 拒絕其他 claimId。
- **連線恢復**：主持憑證存 `sessionStorage`（key `bingo_host_creds`，分頁關閉即失效）；玩家憑證存 `localStorage`（key `bingo_player_creds:{roomId}`）。家用版伺服器重啟導致 `hostToken` 變更時，主持畫面會自動重新取得；玩家憑證不受影響。
- **重置後玩家**：舊玩家收到 `needsRejoin` 快照或 `STALE_SESSION`，自動清除本地憑證並回到加入畫面重新輸入暱稱。
- **場地共用 IP**：派對場地所有手機通常共用同一個對外 IP，因此雲端版不以 IP 限制輪詢、標記與主持操作，改以各憑證（主持權杖／玩家密鑰）獨立計數；只有建房與 `join` 以 IP 限制。
- **憑證不進 URL**：雲端輪詢與匯出以 HTTP 標頭傳遞主持／玩家憑證（後端仍相容 query 參數作為 fallback），避免寫入 access log 或瀏覽器歷史。
- **家用版事件廣播**：僅 WebSocket 操作會即時廣播；直接呼叫家用版 REST 動作端點不會推送給 WS 用戶（前端不使用此路徑）。
- **音效**：需首次使用者手勢解鎖 Web Audio；右上角可切換開關（存在 `localStorage` 的 `bingo_sound`）。
- **Node 版本**：`node:sqlite` 於啟動時延遲載入，僅家用模式需要；雲端模式不觸碰 SQLite。
