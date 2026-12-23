# 年度晚宴 Bingo 遊戲系統 — Coding Agent 開發規格書

> 本文件基於既有「年度晚宴抽獎 App」（Node.js 原生 HTTP、零重度依賴、深色金邊舞台 UI、`xlsx-lite.js` 匯出）延伸設計，用於開發支援 **家用單房版（Phase 1）** 與 **雲端多房 / 公眾試玩版（Phase 2，部署目標：Vercel）** 的即時互動 Bingo 遊戲系統。

## 1. 技術棧與架構原則

* **核心引擎（共用）**：Node.js（>= 18/20 LTS）+ `bingo-engine.js`（純邏輯）。
* **家用版（Phase 1，本機/LAN）**：Node.js 原生 HTTP + **WebSocket**（`ws` 或輕量實作）+ **SQLite**（WAL 模式）。
* **雲端版（Phase 2，Vercel 部署目標）**：
  * **重要平台限制說明**：Vercel 為 **Serverless / Stateless** 環境，**不支援長時間持久的 WebSocket 伺服器連線，也不支援將本機 SQLite 檔案持久化寫入磁碟**。
  * **對應架構轉接層（Adapter）**：
    * **持久化層**：`store.js` 需抽象為介面（`HomeSqliteStore` / `CloudStore`）；雲端版建議對接託管資料庫（如 **Vercel Postgres / Neon / Turso (libSQL)** 或 **Upstash Redis**），並對每筆房間資料設定 24 小時 TTL 自動過期。
    * **即時通訊層**：雲端版改走 **託管 Realtime 服務（如 Pusher / Ably / Supabase Realtime）** 推送抽號、LISTEN 與 BINGO 動態，或以 **短輪詢（HTTP Polling，帶 `lastSeq` 增量）** 搭配 HTTP POST 操作作為零外部依賴方案。
* **匯出工具**：沿用既有 `xlsx-lite.js` 在記憶體產生 `.xlsx` Buffer 並直接串流下載（不寫入伺服器暫存檔，**家用版與雲端版皆完整提供 Excel 匯出功能**）。
* **前端**：原生 HTML / CSS / JS，沿用既有 `public/styles.css` 深色底＋金色光暈＋抽獎盒滾動動畫＋Canvas 彩帶＋Web Audio 音效風格。
* **權威狀態原則（Source of Truth）**：後端資料庫為唯一權威；前端僅作顯示與事件上報，**不可信任前端自行宣稱的中獎結果**。
* **多房擴展預留**：即使 Phase 1 家用版為單房（`room_id = 'HOME'`），所有資料表與事件從第一天起皆須攜帶 `room_id` 與 `round_no`。

## 2. 專案目錄與模組分工

```text
bingo-app/
├─ server.js           # 家用版：HTTP 靜態檔、REST API、WebSocket 升級入口
├─ ws-hub.js           # 家用版：WebSocket 房間廣播、心跳 (25-30s)、seq 增量補齊
├─ api/                # 雲端版 (Vercel Serverless Functions)：建房、抽號、標記、BINGO、匯出 Excel
├─ bingo-engine.js     # 共用純邏輯核心：卡片生成、FREE 格處理、連線/LISTEN/BINGO 判定、參數檢核
├─ store.js            # 持久化轉接介面：家用版 SQLite (WAL) / 雲端版 託管 DB + 24h TTL
├─ xlsx-lite.js        # 既有 Excel 匯出模組（沿用，純記憶體 Buffer 輸出，家用與雲端共用）
└─ public/
   ├─ host.html / host.js   # 主持人投影端（大廳、開房說明、抽號舞台、QR Code、右側即時聊天室、結算匯出）
   ├─ play.html / play.js   # 玩家手機端（掃碼加入、遊戲卡互動、LISTEN 狀態、BINGO 按鈕）
   └─ styles.css            # 共用深色金邊舞台樣式（延伸自抽獎 App）
```

## 3. 遊戲規則與設定（全面開放，不設 Tier 鎖）

### 3.1 預設值與可選參數

不再區分免費／付費 tier，**所有模式（家用版／雲端版）皆直接開放完整選項**：

* **預設設定**：**`5×5`（中央 `FREE`） / `1-75` / `1 線`**
* **盤面格子（`gridSize`）**：僅保留兩種（**不支援 4×4、6×6、7×7**）
  * `3×3`（Lite）：9 格，從 `1..N` 不重複抽樣，無 `FREE` 格，共 **8 條線**（3 橫 + 3 直 + 2 對角）。
  * `5×5`（Full）：25 格，從 `1..N` 不重複抽樣 24 個數字，中央格 `(row=2, col=2)` 固定為 **`FREE`** 且開局預設已標記，共 **12 條線**（5 橫 + 5 直 + 2 對角）。
* **數字範圍（`numberRange`）**：`25` (`1-25`) / `50` (`1-50`) / `75` (`1-75`)。
* **勝出條件（`winCondition` + `targetLines`）**：
  * `"lines"` 搭配 `targetLines`: `1`（1 線）/ `2`（2 線）/ `3`（3 線）
  * `"full_house"`（全滿：3×3 需 9/9；5×5 需 25/25 含 `FREE`）

### 3.2 選擇建議（內建於設定介面提示）

| 參加人數情境 | 建議格數 | 建議數字範圍 | 建議勝出條件 | 預期節奏／說明 |
| :--- | :--- | :--- | :--- | :--- |
| **2–10 人（小型派對）** | `3×3` | `1-25` | `1 線` | 節奏輕快，幾分鐘內分出勝負 |
| **10–30 人（小聚／部門）** | `3×3` 或 `5×5` | `1-25` / `1-50` | `1 線` | 想延長互動感可選 `5×5` |
| **30–100 人（中型晚宴）** | `5×5` | `1-75` | `1 線`（普獎）/ `2 線`（大獎） | 兼顧熱鬧與控場，減少太早秒中 |
| **100–200 人（大型晚宴）** | `5×5` | `1-75` | `2 線` / `3 線` / `全滿` | 拉長懸念，降低同時爆出大量贏家機率 |

> **防呆提示（UI 層）**：當 `參加人數 >= 50` 且選 `3×3 + 1 線` 時，或當 `numberRange` 過小（如 `5×5` 配 `1-25`）時，顯示警告提示「易同時多人中獎／幾乎全員同時全滿」。

### 3.3 設定 JSON Payload 範例

```json
{
  "maxPlayers": 50,
  "maxWinners": 5,
  "gridSize": 5,
  "freeCenter": true,
  "numberRange": 75,
  "winCondition": "lines",
  "targetLines": 1
}
```

## 4. 房間生命週期與自動刪除規則

* **家用版（`APP_MODE=home`）**：
  * 單房模式（`room_id = 'HOME'`），**不設時限（`expires_at = NULL`）**，永不自動刪除。
* **雲端版（`APP_MODE=cloud`）**：
  * **開房前說明**：於主持端「建立房間」畫面清楚顯示一行說明文字（例如：*「雲端房間與遊戲紀錄將於建立後 24 小時自動刪除，如需留存請自行匯出 Excel。」*）。
  * **時限固定 24 小時，靜默自動刪除**：
    * 每間房建立時寫入 `expires_at = created_at + 24 小時`（或透過 Redis 原生 `TTL = 86400` 秒）。
    * **不顯示到期前倒數提示、不發送警告彈窗**；到期後由資料庫 TTL 或定時排程靜悄悄地刪除該房的 `events`、`players`、`rounds`、`rooms` 紀錄。

## 5. 核心互動遊玩流程（手動按格 + 按 BINGO 才算中獎）

1. **大廳階段 (`lobby`)**：
   * 主持人投影主畫面顯示 QR Code（帶 `room` 參數），玩家手機掃碼或輸入網址。
   * 玩家輸入暱稱參加，伺服器於交易內檢查 `maxPlayers`，發放唯一 `playerId` + `playerSecret`（存於玩家瀏覽器 `localStorage` 用於 refresh 恢復）與隨機不重複的 Bingo 卡矩陣（`5×5` 中央 `FREE` 預先標記）。
2. **開始遊戲 (`playing`)**：
   * 主持人點擊「開始遊戲」，**自動隱藏／縮小 QR Code**。
   * 主持人每次點擊「抽號碼」，伺服器從未抽出池隨機抽 1 號，寫入資料庫並廣播／推送 `number:drawn`。
3. **玩家手動按格上報 (`card:mark`)**：
   * 玩家在手機上點擊格子，**只有已被伺服器抽出的號碼才有反應**，並發送 `card:mark` 至伺服器。
   * 伺服器驗證 `drawnNumbers.has(number)` 後寫入 `marked_json`。**未按動的格子不算已標記**。
4. **聽牌判定 (`LISTEN`)**：
   * 每次成功標記後，伺服器依據 **`marked`（已標記集合）** 檢查：尚未中獎，且再抽中／補點**任意 1 個**號碼是否可達標（`1/2/3 線` 或 `full_house`）。
   * 若首次進入聽牌狀態，更新玩家狀態為 `listen`，並推播事件至主持端右側聊天室與計數器。
5. **BINGO 按鈕與搶位結算 (`player:claim_bingo`)**：
   * 當玩家**已標記集合**滿足勝出條件時，伺服器下發 `bingo:eligible`，玩家畫面解鎖醒目的 **BINGO 按鈕**。**必須按下 BINGO 按鈕才算中獎**。
   * 伺服器於原子交易內複核卡片、已抽出號碼、`marked` 是否達標、`winners_count < maxWinners` 以及冪等鍵 `claimId`。
   * 複核通過後：寫入 `bingo_order`、玩家狀態轉為 `bingo`（卡片轉唯讀、流程結束），並於右側聊天室推播即時訊息（例如：`陳大文：BINGO!!!`）。
6. **結束遊戲 (`ended`) 與 Excel 匯出**：
   * 滿足以下任一條件即結束：中獎人數達 `maxWinners`、所有號碼已抽出、或主持人手動點擊「結束遊戲」。
   * 主畫面顯示中獎名單總覽，並提供「**匯出 Excel**」按鈕（**家用版與雲端版皆完整支援**）。
7. **重置與歷史封存**：
   * 主持人點擊「重置」（需二次確認 Modal），將當前局封存至 `rounds` 歷史表，`round_no + 1` 並回到 `lobby`。

## 6. SQLite Schema 設計（家用版；雲端版可對應至 Turso/Postgres）

* 必開設定（家用版 SQLite）：
  ```sql
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA busy_timeout = 5000;
  ```
* 資料表結構：
  1. **`rooms`**：`room_id (PK)`, `host_token_hash`, `status ('lobby'|'playing'|'ended')`, `round_no`, `settings_json`, `drawn_numbers_json`, `seq`, `expires_at (家用=NULL, 雲端=+24h)`, `created_at`, `updated_at`
  2. **`players`**：`player_id (PK)`, `room_id`, `round_no`, `session_hash`, `nickname`, `card_json`, `marked_json`, `status ('active'|'listen'|'bingo')`, `bingo_order`, `bingo_at`, `joined_at`
  3. **`events`**：`id (PK autoincrement)`, `room_id`, `round_no`, `seq`, `type ('join'|'draw'|'listen'|'bingo'|'end'|'system')`, `payload_json`, `created_at`
  4. **`rounds`（歷史封存）**：`id (PK)`, `room_id`, `round_no`, `settings_json`, `winners_json`, `drawn_numbers_json`, `started_at`, `ended_at`

## 7. 即時通訊協定與斷線重連策略

所有訊息採用統一 JSON 格式：`{ "type": "...", "roomId": "...", "seq": 12, "payload": { ... } }`

* **`host -> server`**：`host:auth`、`settings:update`（限 `lobby`）、`game:start`、`game:draw`（帶 `drawId` 防連點）、`game:end`、`game:reset`
* **`player -> server`**：`player:join`（新加入帶 `nickname`；重連帶 `playerId` + `playerSecret`）、`card:mark`、`player:claim_bingo`
* **`server -> client`**：`room:snapshot`、`number:drawn`、`feed:event`、`player:state`、`bingo:eligible`、`game:ended`、`error`
* **Refresh / 斷線恢復**：
  * 主持端以 `hostToken`（存於 `sessionStorage` 或 Cookie）恢復主持權限與完整快照。
  * 玩家端以 `playerId` + `playerSecret`（存於 `localStorage`）找回同一張卡片與已標記狀態。
  * 斷線重連時帶上 `lastSeq` 補齊遺漏事件。

## 8. Excel 匯出功能（家用版與雲端版共用）

* 家用版（`server.js`）與雲端版（`api/export.js`）皆直接引入既有 **`xlsx-lite.js`**，透過 `buildXlsxBuffer()` 在記憶體直接產生 `.xlsx` 的二進位 `Buffer` 並以 `Content-Disposition: attachment` 回傳下載，**無須寫入伺服器暫存檔**。
* API：`GET /api/export/results?roomId=...`（需帶 `hostToken` 驗證）。
* 匯出內容建議含兩個工作表：
  1. `中獎名單`（局數、盤面大小、數字範圍、勝出條件、中獎順序、暱稱、中獎時間）
  2. `已抽號碼`（抽號順序、號碼）

## 9. 分階段執行計畫與部署

### Phase 1：家用版（Single Room / LAN）
1. 實作 `bingo-engine.js`（預設 `5×5 / 1-75 / 1 線`，支援 `3×3`、`1-25/1-50/1-75`、`1/2/3 線/全滿`）與單元測試。
2. 實作 `store.js`（SQLite WAL + `BEGIN IMMEDIATE` 交易）與 `ws-hub.js`（WebSocket）。
3. 實作 `server.js`：監聽 `0.0.0.0`，啟動時自動偵測區網 IP 並列印連線網址；`APP_MODE=home` 時 `expires_at = NULL`。
4. 完成 `host.html` 與 `play.html`，串接 `xlsx-lite.js` 匯出。

### Phase 2：雲端版（Multi Room / 部署至 Vercel）
1. 將 `store.js` 擴充雲端轉接器（如 Turso/libSQL、Vercel Postgres/Neon 或 Upstash Redis），設定房間 **24 小時自動過期靜默刪除**（於開房前 UI 加入文字說明，不做到期前提醒）。
2. 在 `api/` 實作 Serverless Endpoints（含 `api/export.js` 呼叫 `xlsx-lite.js` 匯出 Excel），並以託管 Realtime（Pusher/Ably/Supabase）或帶 `lastSeq` 的短輪詢取代本機 WebSocket。
3. 加入單 IP 建房頻率限制與請求速率限制防濫用，部署至 Vercel。