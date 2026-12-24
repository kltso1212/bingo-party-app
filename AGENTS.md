# AGENTS.md

互動式多人 BINGO 遊戲（Node.js 22、零建置、無前端框架）。同時支援「家用版」（SQLite + WebSocket）與「雲端版」（Vercel Serverless + REST 短輪詢 + Upstash Redis／KV）。

## 1. 常用指令

環境：Node.js 22.x（使用內建 `node:sqlite` 與 `node:test`）。只有 `qrcode`、`ws` 兩個正式相依。

| 用途 | 指令 |
| --- | --- |
| 安裝依賴 | `npm install`（Docker 內用 `npm ci --omit=dev`） |
| 啟動家用版 | `npm start`（= `node server.js`，預設 `APP_MODE=home`，埠 3000） |
| 本機預演雲端版 | `npm run start:cloud`（`--mode=cloud`，預設埠 3100） |
| Vercel 本機 | `npm run vercel:dev`（需另裝 Vercel CLI） |
| 建置（Build） | 無建置步驟：無打包器、無轉譯、`public/` 直接提供靜態檔 |
| Docker | `npm run docker:up` / `npm run docker:down` / `npm run docker:logs` |
| Docker（無 Node 主機） | `docker compose up -d --build`；`docker build -t bingo-party-app:latest .` |
| 全部測試 | `npm test`（= `node --test "tests/*.test.js"`） |
| 單一測試檔 | `node --test tests/room-service.test.js` |
| 單一測試案例 | `node --test --test-name-pattern "<測試名稱片段>" tests/room-service.test.js` |
| Lint / Typecheck | 專案未設定 ESLint／Prettier／TypeScript／tsconfig，沒有 lint 或 typecheck 腳本；僅可用 `node --check <file.js>` 檢查語法 |

- 無 CI/CD 設定（沒有 `.github/` 或 pipeline）。品質閘門就是 `npm test`，提交前務必執行。
- 部署：Vercel 由 `vercel.json` 決定路由與標頭（`api/index.js` 為 catch-all、`api/export.js` 處理匯出）；家用 Docker 預設 `APP_MODE=home`，健康檢查為 `GET /api/health`。
- **後端沒有熱重載（常見假故障）**：改完 `server.js`、`cloud-router.js`、`room-service.js`、`room-logic.js`、`store.js`、`ws-hub.js` 後必須重啟 `npm start`；舊 process 仍會執行舊版程式碼與舊 schema。另外 `server.js` 遇埠號被佔用會自動改聽下一個埠（3000 → 3001…），若瀏覽器仍連 3000 就會打到舊 server，症狀包括「舞台 QR Code 產生失敗、加入網址仍是 localhost、新 API 回 401／404、PIN 驗證失敗」。偵錯前先確認監聽埠與 process（Windows：`Get-NetTCPConnection -State Listen | Where-Object LocalPort -eq 3000`，再用 `Get-CimInstance Win32_Process -Filter "ProcessId=<pid>"` 看命令列），先停掉舊 `node server.js` 再重啟。
- **QR Code／加入網址不可 fallback 到 localhost**：`cloud-router.js` 的 `buildJoinUrl(ctx, headers, roomId)` 在家用版收到 localhost／127.0.0.1 Host 時會改用 `ctx.lanOrigin`（`LAN_ORIGIN` 或自動偵測區網 IP）；主持與舞台的 QR Code、舞台登入回應的 `joinUrl` 都必須走這個 helper。前端 `stage.js` 不可用 `window.location.origin` 當失敗 fallback，QR 請求失敗也不可永久快取錯誤狀態，必須顯示重試。

## 2. 架構與模組邊界

分層慣例：**傳輸層 → 應用層 → 純規則層 → 儲存層**，家用與雲端共用同一套規則與應用層。

| 目錄／檔案 | 職責 |
| --- | --- |
| 根目錄 `server.js` | 家用版 HTTP 靜態檔、`/api/*`、`/ws` 升級、`.env` 載入、區網 IP 偵測；`--mode=cloud` 時改走 REST |
| `ws-hub.js` | 家用版 WebSocket 中樞：主持／玩家驗證、心跳、廣播、`lastSeq` 補齊 |
| `cloud-adapter.js`、`api/` | Vercel Serverless 轉接層；單例快取 service/store/rateLimiter |
| `cloud-router.js` | 平台無關 REST 路由（`handleApi(ctx)` 回傳 `{status, headers, body}`）；家用與 Vercel 共用 |
| `room-service.js` | 應用層：憑證驗證、呼叫 `store.transact`、組裝主持／玩家視圖；**唯一**讓傳輸層呼叫的操作入口 |
| `room-logic.js` | 權威遊戲規則（純狀態轉換、就地 mutate state、零 I/O）：加入、標記、BINGO、抽號、設定、結束、重置 |
| `bingo-engine.js` | 卡片生成、FREE、連線／全滿判定、聽牌（LISTEN）、設定正規化與建議（純函式） |
| `store.js` | 持久化介面 `init/getRoom/createRoom/transact/deleteRoom/pruneExpired/close`；`HomeSqliteStore`（WAL、`BEGIN IMMEDIATE`）與 `CloudStore`（Upstash REST + Lua CAS，未設定退回記憶體，24h TTL） |
| `game-error.js` | 領域錯誤 `GameError(code, message, status)` |
| `results-export.js`、`xlsx-lite.js` | 匯出資料整形與純記憶體 `.xlsx` Buffer 產生（不寫暫存檔） |
| `rate-limit.js` | 雲端版速率限制（家用版不限制） |
| `public/` | 原生 HTML/CSS/JS 前端：首頁、主持畫面、玩家畫面、`common.js`（API、傳輸模式切換、音效）；**只負責顯示與上報** |
| `scripts/docker-home.js` | Docker Compose 啟動輔助（偵測區網 IP、帶入 `LAN_ORIGIN`） |
| `tests/` | `node:test` + `node:assert/strict`，涵蓋引擎、房間流程、REST／限流、WS、匯出、Docker 輔助 |

資料流：

- 家用：Client → WebSocket/REST → `RoomService` → `store.transact` → `room-logic`/`bingo-engine` → state → snapshot 廣播／`lastSeq` 補齊。
- 雲端：Client（短輪詢 1.2s）→ REST → `RoomService` → `CloudStore.transact`（CAS）→ 同上；狀態事件以遞增 `seq`／`lastSeq` 增量同步。
- 新增遊戲規則：先改 `room-logic.js` / `bingo-engine.js`（純函式、可用注入的 `now`/`rng` 測試），再由 `RoomService` 暴露；**不要**在傳輸層或前端重複實作規則。
- 新增 API：在 `cloud-router.js` 統一處理，同步更新 `tests/cloud-router.test.js`；若新增獨立 Vercel 路徑，同步改 `vercel.json` rewrites。
- 狀態變更一律走 `store.transact`；交易函式回傳 `{ ok: false }` 或拋 `GameError` 即不寫回。修改儲存格式需相容家用 SQLite schema 與雲端單一 JSON 文件。

## 3. 程式碼慣例

- 後端為 CommonJS：`'use strict';`、`require` / `module.exports`、2 空格縮排、單引號、分號；註解與文件用繁體中文，識別碼用英文。前端 `public/*.js` 為 IIFE，無模組打包。
- 錯誤處理：領域錯誤一律 `throw new GameError('UPPER_SNAKE_CODE', '中文訊息', httpStatus)`。REST 由 `cloud-router.js` 統一轉為 `{ ok:false, code, error }`；WS 透過 error 訊息回傳。非 `GameError` 只記錄 log 並回 `500 INTERNAL`，不洩漏內部細節。可忽略的清理用 `catch (_) { /* ignore */ }`。
- 驗證與正規化集中：設定經 `engine.normalizeSettings`（失敗丟 `GameError('VALIDATION', ...)`）；body 上限 64KB、JSON 必須是物件、roomId 轉大寫。
- 憑證：主持／玩家憑證走 HTTP 標頭 `X-Host-Token`、`X-Player-Id`、`X-Player-Secret`（query 僅相容舊客戶端）；只存 SHA-256 雜湊，比對用 `crypto.timingSafeEqual`，隨機值用 `crypto.randomInt/randomBytes`。回應與快照不得包含 `hostTokenHash`、`playerSecret` 或他人手牌。
- 狀態可測試性：`RoomService` 注入 `now` 與 `rng`，測試使用固定種子 RNG 與 `HomeSqliteStore({ dbPath: ':memory:' })`，不碰真實資料庫。跨模式共用行為兩邊都要測。
- 常數集中於檔案頂部（上限、TTL、時間、白名單）；硬編碼魔術數字避免散落。
- 前端：所有 BINGO 資格、聽牌、抽號、勝出名額判定以伺服器為準；不可在前端自行判定中獎或放行操作。

## 4. 安全與禁區（Boundaries）

**禁止提交／外洩**

- `.env`、`.env.local` 及任何 `.env.*`（僅 `.env.example` 已追蹤且必須保持無真實密鑰）；不要印出或貼出內容。
- `.vercel/`（本機 metadata）、`data/`、`*.db*`（含 WAL/SHM）、`repomix-output.xml`、`PLAN.md`、`*.log` 均已 gitignore；不要強制加入版本控制。

**不可手改／直接刪除**

- `node_modules/`、`package-lock.json`（用 npm 更新）、`.vercel/`、`data/bingo.db` 與 Docker volume `bingo-data`（執行中資料；WAL 模式勿直接複製熱檔，備份需先 `docker compose stop bingo` 再 `cp`）。
- 無自動生成原始碼目錄（無 `dist/`、`generated/`）；`public/` 是手寫原始碼，不是建置產物。
- 不可執行 `docker compose down -v`（會刪除 `bingo-data` 資料 volume），除非使用者明確要求並確認；`npm run docker:down` 只移除容器、保留 volume。

**不可破壞的行為與安全機制**

- 不可放寬或移除 `vercel.json` 安全標頭、`/api` rewrite、`maxDuration`，以及雲端 24h TTL、速率限制、64KB body 上限。
- 不可繞過 `RoomService`／`store.transact` 直接寫入 store 或 DB，也不可修改已儲存的 `hostToken`/玩家密鑰雜湊比對邏輯。
- 重置（reset）是封存當前局、局數 +1、玩家憑證失效的正式流程；不要用刪庫或手改 DB 代替。
- 新增或修改外部相依前先確認必要（目前僅 `qrcode`、`ws`）；禁止引入需要建置步驟的前端框架或 TypeScript，除非使用者明確要求並同步更新指令與文件。
- 修改 API 路徑、請求／回應格式、錯誤碼或遊戲規則時，必須同步更新 `tests/` 與 README 的相關章節；不要只改前端讓測試失效。
