# BINGO PARTY

**互動式多人 BINGO 遊戲系統** — 主持人用大螢幕投影抽號，賓客用手機掃 QR Code 加入，即時同步聽牌、按下 BINGO 搶名額，把尾牙、派對與聚會的氣氛炒到最高點！

- 🎤 **主持畫面**：大螢幕抽號舞台、即時抽號動畫、彩帶與音效、玩家／聽牌／BINGO 計數、中獎名單與即時動態
- 📺 **唯讀舞台投影（觀眾模式）**：主持建立房間時設定 4 位數 PIN；另一台投影機／副螢幕開啟 `/stage` 輸入房號＋PIN 即可觀看公開投影狀態與同步抽號動畫，不具任何遊戲操作權限
- 📱 **玩家畫面**：掃碼或輸入房號加入、專屬 BINGO 卡片、手動標記、聽牌提示、BINGO 按鈕搶位
- ⚖️ **權威判定**：抽號、標記、聽牌、BINGO 資格、中獎順序、結束條件全部由後端判定，前端只負責顯示與上報操作
- 📊 **Excel 匯出**：一鍵下載中獎名單與已抽號碼（`.xlsx`，兩個工作表）
- 🏠 **家用版**：單一 Node.js 程式 + SQLite + WebSocket，區網內穩定零延遲
- ☁️ **雲端版**：Vercel Serverless + Upstash Redis／Vercel KV，短輪詢同步，免維運即可對外分享

> 🔗 **線上 Demo**：<https://the-interactive-bingo-game.vercel.app>

---

## 畫面擷取

> 以下為網頁版本機預演畫面；家用版介面相同，加入連結與 QR Code 會自動改為區網網址。

| 首頁 | 建立房間／規則設定 |
| :---: | :---: |
| ![首頁](docs/screenshots/home.png) | ![建立房間](docs/screenshots/create-room.png) |

| 主持大廳（QR Code 加入） | 抽號舞台 |
| :---: | :---: |
| ![主持大廳](docs/screenshots/lobby.png) | ![抽號舞台](docs/screenshots/host-playing.png) |

<p align="center">
  <img src="docs/screenshots/player-card.png" alt="玩家手機卡片畫面" width="360" />
  <br />
  <sub>玩家手機畫面：已達成 BINGO 條件，等待按下 BINGO 按鈕搶位</sub>
</p>

---

## 遊戲玩法

1. **主持人建立房間並投影畫面**：選擇盤面、數字範圍、勝出條件與中獎名額，並設定 4 位數的舞台觀眾 PIN（雲端版開房表單可預填隨機 PIN 或自行修改；家用版由伺服器啟動時產生並顯示在主持畫面）；畫面會顯示 6 碼房號（家用版為 `HOME`）與 QR Code。若使用獨立投影螢幕，直接開啟首頁的舞台投影入口或 `/stage`，輸入房號與 PIN 即可觀看唯讀投影畫面（舞台大廳也會顯示加入 QR Code）。
2. **賓客加入大廳**：手機掃描 QR Code 或輸入房號，填寫暱稱即可加入；此時尚未發卡。
3. **主持人按下「開始遊戲」**：系統為每位玩家發放專屬 BINGO 卡片，並開放抽號。
4. **抽號與標記**：主持人抽出號碼，玩家手機上被抽出的號碼會亮起；玩家手動點擊亮起的格子完成連線（只有被抽出的號碼才能標記）。
5. **聽牌（LISTEN）**：尚未中獎，但再補標任意 1 格即可達成勝出條件時，系統會推播聽牌提示。
6. **按下 BINGO 搶中獎名額**：達成條件後 BINGO 按鈕解鎖，**必須按下 BINGO 才算中獎**；依按下順序決定中獎順序，名額額滿或符合結束條件時本局結束。
7. **結算與下一局**：可匯出 Excel 留存，或重置下一局（舊玩家憑證失效，需重新加入）。

### 規則與設定

| 項目 | 選項 |
| :--- | :--- |
| **盤面大小** | `3×3`（9 格、無 FREE、8 條線）或 `5×5`（25 格、中央 `FREE` 開局即標記、12 條線） |
| **數字範圍** | `1-25`、`1-50`、`1-75`，抽出不放回，抽完即結束 |
| **勝出條件** | 連線 `1`／`2`／`3` 線，或全滿（Full House） |
| **參加人數上限** | 2–300 人 |
| **中獎名額** | 1–50 位 |
| **預設值** | `5×5`、`1-75`、`1 線`、上限 50 人、中獎名額 5 位 |

- **結束原因**：中獎名額額滿、所有號碼抽完、所有玩家皆已中獎，或主持人手動結束；所有情況一律顯示「遊戲結束」。
- **大廳設定**：僅在大廳可修改，調整後自動套用；開始遊戲後鎖定，重置下一局才能再改。
- **重置**：二次確認後封存當前局，局數 +1 並清空玩家。
- **防呆提醒**：人數較多搭配小盤面／小數字範圍時，介面會提示可能太快結束。
- **內建建議表**：建立房間頁提供 2–10 人、10–30 人、30–100 人、100–200 人的盤面與規則建議。

---

## 部署方式

| 模式 | 適合場景 | 即時通訊 | 資料儲存 | 房間生命週期 |
| :--- | :--- | :--- | :--- | :--- |
| **家用版**（`APP_MODE=home`） | 本機／區網，主持電腦接投影、賓客連同一個 Wi-Fi | WebSocket | SQLite（Node 內建 `node:sqlite`，WAL） | 固定 `HOME` 房，永不刪除 |
| **雲端版**（`APP_MODE=cloud`） | Vercel Serverless／本機預演 | 短輪詢（HTTP Polling + `lastSeq`） | Upstash Redis／Vercel KV（未設定時退回記憶體） | 6 碼房號，建立後 24 小時自動刪除 |

兩者共用同一套後端規則、前端介面、Excel 匯出與測試。

### 環境需求

- **Node.js >= 22.5**（使用內建 `node:sqlite`；開發與測試環境為 Node 24）
- Docker 部署需 Docker 與 Docker Compose（可選）

```bash
npm install
```

### 方案一：家用版部署（本機／區網）

適合在家裡、教室、教會、社區活動中心等有穩定 Wi-Fi 的室內場合。

```bash
npm start
# 等同：node server.js（APP_MODE=home）
```

啟動後終端機會列出：

- **主持畫面**：`http://localhost:3000/host`（另列出區網網址，例如 `http://192.168.8.49:3000/host`）
- **唯讀舞台投影（觀眾模式）**：由首頁入口開啟 `/stage`（或直接開 `/stage?room=HOME`），輸入房號 `HOME` 與主持畫面顯示的 4 位舞台 PIN 即可觀看；PIN 不會放在網址，重新啟動伺服器後會重新產生並顯示在主持畫面。舞台大廳會顯示加入房間的 QR Code，方便賓客直接掃碼加入
- **玩家加入**：`http://<區網IP>:3000/play`（或直接掃描主持畫面的 QR Code）
- **SQLite 資料庫**：`./data/bingo.db`（可用 `DB_PATH` 覆寫）

運作方式：

- 主持畫面自動取得固定的 `HOME` 房、本次啟動的 `hostToken` 與舞台觀眾 PIN，重新整理分頁後自動恢復；主持也可在畫面上隨時更新 PIN（舊 PIN 立即失效，已連線的舞台會自動回到登入畫面）。
- 玩家掃 QR Code 或輸入連結，填暱稱加入；憑證存在瀏覽器 `localStorage`，重新整理可自動回到遊戲。
- 家用版前端使用 WebSocket（`/ws`），操作即時廣播；SQLite 交易確保狀態一致。
- 主持畫面若以 `localhost`／`127.0.0.1` 開啟，QR Code 會自動改用區網 IP，手機才能掃碼連線（優先選擇 Wi-Fi／實體網卡，排除虛擬網卡與 `169.254.x.x`）。
- 多個主持畫面（例如手機操作＋電腦投影）與唯讀舞台共用伺服器的抽號揭曉時間（`drawRevealMs`，預設 1600ms，由 `/api/config` 下發）；非抽號端也會同步播放滾動動畫後才顯示新號碼。舞台端若因輪詢或網路延遲較晚收到事件，仍會由收到當下完整播放一次約 950ms 的滾動動畫才揭曉，不會直接跳到結果；重新整理時若已過揭曉窗口則直接顯示最新號碼、不重播舊動畫。
- 舞台端沒有開始、抽號、結束、重置或改設定等操作，也讀不到玩家名單與手牌；路由為 `GET /api/rooms/:id/stage`（`X-Stage-Pin` 標頭，回傳 `{ snapshot, joinUrl }`）、`GET /api/rooms/:id/qr`（舞台以 `X-Stage-Pin` 取得加入 QR Code）與 WebSocket `stage:auth`（`{ pin }`）。PIN 外流或需更換時，主持可呼叫 `POST /api/rooms/:id/stage-pin`（`X-Host-Token`，body `{ pin }`）或直接使用主持畫面的「更新 PIN」，舊 PIN 立即失效並切斷既有舞台連線。
- 重新啟動伺服器會沿用既有房間與局數，但會產生新的 `hostToken` 與舞台 PIN；主持畫面會自動重新取得。

#### 家用版 Docker 部署

映像檔預設以家用模式啟動，SQLite 存在 volume `bingo-data`，內建健康檢查 `GET /api/health`。

**一鍵啟動（需在主機安裝 Node.js 執行輔助腳本）**

```bash
npm run docker:up      # 自動偵測區網 IP → 帶入 LAN_ORIGIN → 建置並啟動
npm run docker:logs    # 跟隨容器日誌
npm run docker:down    # 停止並移除容器（保留資料 volume）
```

**純 Docker Compose（主機未安裝 Node.js）**

```bash
docker compose up -d --build
docker compose logs -f bingo
docker compose down          # 加 -v 才會刪除資料庫
```

**Docker CLI**

```bash
docker build -t bingo-party-app:latest .
docker run -d --name bingo --init --restart unless-stopped \
  -p 3000:3000 -v bingo-data:/app/data bingo-party-app:latest
```

Docker 注意事項：

- **QR Code 區網網址**：容器內自動偵測只會得到 Docker 內部 IP，請使用 `npm run docker:up` 自動帶入 `LAN_ORIGIN`，或在 `.env` 設定 `LAN_ORIGIN`（例如 `http://192.168.1.20:3000`），或直接以 `http://<主機區網IP>:3000/host` 開啟主持畫面。
- **埠號調整**：在 `.env` 改 `PORT` 並同步調整 `LAN_ORIGIN`；容器內部固定監聽 3000。
- **資料備份**：先 `docker compose stop bingo`，再 `docker compose cp bingo:/app/data ./bingo-data-backup`（WAL 模式不建議寫入中只複製 `bingo.db`），完成後 `docker compose start bingo`；也可直接從主持畫面匯出 Excel。
- **區網連線**：Windows／macOS 的 Docker Desktop 需允許防火牆放行同網段裝置；Linux 可用 `--network host` 讓偵測到的區網 IP 與主機一致。
- **容器跑雲端模式**：加上 `-e APP_MODE=cloud` 與 Upstash／KV 環境變數即可（未設定會退回記憶體後端，重啟即失）。

### 方案二：雲端版部署（Vercel）

適合需要對外分享、跨地點或不想自己維護伺服器的活動。

#### 本機預演

```bash
npm run start:cloud
# 等同：node server.js --mode=cloud
```

- 首頁：`http://localhost:3100/`（埠號被佔用會自動遞增；可用 `PORT` 指定）
- `/host` 無憑證時顯示「建立新房間」表單（含 4 位舞台觀眾 PIN，會預填一組隨機數字，可自行修改），建立後網址變為 `/host?room=XXXXXX`；主持畫面可查看與更新 PIN
- 玩家加入：`/play?room=XXXXXX` 或首頁輸入 6 碼房號
- 唯讀舞台：首頁有舞台投影入口，或直接開啟 `/stage` 輸入房號與 4 位舞台 PIN（重新整理會沿用分頁 `sessionStorage` 內的房號／PIN 自動重連；大廳顯示加入 QR Code）
- 未設定 Upstash／KV 時使用記憶體後端，重啟後資料消失，僅供流程驗證

#### 部署到 Vercel

1. 將專案推上 Git repo 並在 Vercel 匯入（Framework Preset 選 **Other**；Node.js 版本選 **22.x**）。
2. 在 Vercel 專案設定環境變數：
   - **必要**：`UPSTASH_REDIS_REST_URL`、`UPSTASH_REDIS_REST_TOKEN`（或 Vercel KV／Upstash Marketplace 整合自動帶入的 `KV_REST_API_URL`、`KV_REST_API_TOKEN`）
   - **選填**：`APP_MODE=cloud`（`api/*` 已固定使用雲端模式，未設定亦可）
3. **區域建議**：將 Vercel Functions 執行區域與 Upstash Redis Primary Region 設在同一個、且離活動場地最近的區域，可大幅降低輪詢延遲。
4. 部署後檢查 `GET /api/health` 應回傳 `{ ok: true, mode: "cloud", storage: "upstash", persistent: true }`；若為 `storage: "memory"`、`persistent: false`，代表環境變數未生效，資料會跨實例不一致且重啟即失。
5. 路由由 `vercel.json` 處理：`public/` 為靜態檔，`/host`、`/play` 對應到 HTML，`/api/*` 由 `api/[...route].js` 接手，`/api/export/results` 由 `api/export.js` 接手；全域安全標頭已設定。
6. 雲端模式前端會自動改用短輪詢（1.2 秒，動作後立即更新；分頁切到背景時暫停輪詢，回到前景立即補一次）；唯讀舞台端縮短為 0.6 秒，並搭配 1600ms 的抽號揭曉窗口（每次抽號仍只是一個原子操作，不拆成開始／完成兩階段）與舞台端晚到補播機制，降低 serverless 延遲造成動畫被吃掉或慢半拍的機會。

> ⚠️ Vercel Serverless 不支援長時間 WebSocket 與本機 SQLite，雲端模式請務必設定 Upstash／KV。
> 💡 大型活動（數十人以上）請先確認 Vercel 方案與 Upstash 額度：每位玩家約 50 次／分鐘輪詢。

本機要驗證 Vercel 行為可安裝 Vercel CLI 後執行 `npm run vercel:dev`。

### 環境變數（參考 `.env.example`）

伺服器啟動時會自動載入專案根目錄的 `.env`（若存在）。

| 變數 | 說明 | 預設 |
| :--- | :--- | :--- |
| `APP_MODE` | `home` 或 `cloud`（命令列 `--mode=` 優先） | `home` |
| `HOST` | 監聽位址；家用版預設 `0.0.0.0`，雲端本機預演預設 `127.0.0.1` | 依模式 |
| `PORT` | 起始埠號（被佔用時自動往後嘗試） | `3000` |
| `DB_PATH` | 家用版 SQLite 檔案路徑 | `./data/bingo.db` |
| `LAN_ORIGIN` | 家用版 QR Code 區網網址覆寫（如 `http://192.168.1.20:3000`） | 自動偵測 |
| `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` | 雲端版 Upstash Redis REST 後端 | 未設定 → 記憶體 |
| `KV_REST_API_URL` / `KV_REST_API_TOKEN` | Vercel KV 變數名稱（與 Upstash 擇一） | — |

---

## 應用場景

| 場景 | 建議模式 | 說明 |
| :--- | :--- | :--- |
| 🎄 **家庭聚會、朋友派對** | 家用版 | 10–30 人，主持電腦接電視／投影，大家連同一個 Wi-Fi 掃碼即玩 |
| 🏢 **公司尾牙、春酒、部門活動** | 雲端版 | 50–200 人，預先建立房間並投影 QR Code，不受場地 Wi-Fi 限制 |
| 💍 **婚禮、生日派對、聯誼活動** | 雲端版 | 賓客用自己的行動網路即可加入，二進場或抽獎橋段快速炒熱氣氛 |
| 🏫 **學校、教會、社區活動** | 家用版或雲端版 | 室內有穩定網路可選家用版；跨場地或需遠距參與選雲端版 |
| 💻 **遠距活動、線上聚會** | 雲端版 | 分享連結與房號，任何人開啟瀏覽器即可加入 |
| 🎁 **尾牙抽獎、攤位集點** | 任一模式 | 可自訂連線數與中獎名額，並匯出中獎名單 Excel 存檔 |

---

## Demo

- **線上體驗**：<https://the-interactive-bingo-game.vercel.app>
  - 主持畫面：<https://the-interactive-bingo-game.vercel.app/host>（建立房間）
  - 玩家加入：<https://the-interactive-bingo-game.vercel.app/play>（輸入 6 碼房號）
- **本機試玩**：

  ```bash
  npm install
  npm start
  # 主持：http://localhost:3000/host
  # 玩家：http://localhost:3000/play
  ```

> 線上 Demo 使用 Upstash Redis，房間與遊戲紀錄會於建立後 **24 小時自動刪除**，如需留存請於結算畫面匯出 Excel。

---

## 功能細節

### Excel 匯出

主持畫面結算後按「匯出 Excel」，下載兩個工作表的 `.xlsx`：

1. **中獎名單**：局數、盤面大小、數字範圍、勝出條件、中獎順序、暱稱、中獎時間（含歷史各局）
2. **已抽號碼**：抽號順序、號碼

全程在記憶體產生 Buffer，不寫入伺服器暫存檔；檔名格式如 `bingo-results-HOME-R1.xlsx`。

### 儲存與安全

- **家用版**：SQLite WAL 模式，所有狀態變更在 `BEGIN IMMEDIATE` 交易內原子執行；`hostToken`、舞台觀眾 PIN（4 位數字）與玩家密鑰只存 SHA-256 雜湊，比對使用時間安全比較；舞台 PIN 欄位於舊資料庫啟動時自動遷移新增。
- **雲端版**：每間房以單一 Redis key 保存（TTL 24 小時），以 version CAS + Lua 原子交易處理多人同時標記／搶 BINGO；`hostToken`、`X-Stage-Pin`、玩家憑證只放 HTTP 標頭，不進 URL（舞台 PIN 也不放在連結或網址）。舞台快照只含公開投影資訊，不含憑證雜湊、玩家名單或手牌；舞台 PIN 不可執行主持操作，亦不可用來變更 PIN。
- **速率限制（雲端版）**：建房每 IP 10 次／10 分鐘、`join` 每 IP 600 次／分鐘、輪詢與玩家操作依各憑證獨立計數（避免派對場地共用 IP 互相排擠）；舞台 PIN 驗證每房每 IP 60 次／分鐘、錯誤 PIN 每房每 IP 10 次／分鐘（降低 4 位數暴力猜測）、舞台輪詢每房每 IP 600 次／分鐘（同場地多台投影裝置共用 IP）；超限回傳 `429` + `Retry-After`；家用版不限制。
- **音效**：Web Audio 合成音效，右上角可切換開關（存在 `localStorage`）；首次互動後解鎖。

---

## 技術架構與目錄

```text
bingo-party-app/
├─ server.js            # HTTP 靜態檔、REST API、家用 WebSocket 升級入口、區網 IP 偵測
├─ ws-hub.js            # 家用版 WebSocket 中樞：主持/舞台/玩家驗證、廣播、心跳、lastSeq 補齊
├─ cloud-router.js      # 平台無關的 REST 路由（家用與 Vercel 共用）
├─ cloud-adapter.js     # Vercel Serverless 轉接 cloud-router
├─ room-service.js      # 房間操作層：交易封裝、快照、輪詢、公開資訊
├─ room-logic.js        # 共用純狀態轉換（加入、標記、BINGO、抽號、設定、結束、重置）
├─ bingo-engine.js      # 卡片生成、FREE、連線/全滿判定、聽牌、設定檢核與建議
├─ store.js             # HomeSqliteStore / CloudStore（Upstash REST + Lua、記憶體）
├─ results-export.js    # 匯出資料整形與工作表產生
├─ xlsx-lite.js         # 純記憶體 .xlsx Buffer 產生器（無外部相依）
├─ rate-limit.js        # 雲端速率限制
├─ api/                 # Vercel Functions 入口
├─ public/              # 前端：首頁、主持畫面、唯讀舞台（stage）、玩家畫面、共用工具與樣式
├─ scripts/             # 家用 Docker 啟動輔助
├─ tests/               # node:test 測試（47 項）
├─ Dockerfile / docker-compose.yml
├─ vercel.json / .env.example
└─ package.json
```

**技術棧**：Node.js 22、原生 HTTP、`ws`、`node:sqlite`、Upstash Redis REST、原生 HTML/CSS/JS（無前端框架與建置步驟）、Canvas、Web Audio、`qrcode`。

### 測試

```bash
npm test
# node --test "tests/*.test.js"
```

涵蓋引擎規則、房間流程、雲端 REST 與限流、Excel 匯出、WebSocket 重連、舞台觀眾 PIN 權限與抽號揭曉同步、Docker 啟動輔助，共 47 項測試。

---

## 授權

本專案採用 [MIT License](LICENSE) 授權，歡迎自由使用、修改與分發。
