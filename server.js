'use strict';

/**
 * server.js — 本機伺服器
 *
 *  預設（APP_MODE=home）：家用版
 *    - 靜態檔（public/）、REST API（/api/*）、WebSocket（/ws）
 *    - SQLite（WAL）持久化，單房 room_id = 'HOME'，expires_at = NULL 永不自動刪除
 *    - 監聽 0.0.0.0 並於啟動時列印區網連線網址
 *
 *  APP_MODE=cloud（或 --mode=cloud）：本機預演雲端版
 *    - 不啟用 WebSocket，前端改用 REST + 短輪詢（與 Vercel 部署相同行為）
 *    - CloudStore：有 Upstash/KV 環境變數時連線 Upstash，否則使用記憶體後端（24h TTL）
 *    - 單 IP 建房與請求速率限制
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const engine = require('./bingo-engine');
const { createStore } = require('./store');
const { RoomService } = require('./room-service');
const { WsHub } = require('./ws-hub');
const { handleApi } = require('./cloud-router');
const { RateLimiter } = require('./rate-limit');

const ROOT_DIR = __dirname;
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const ENV_FILE = path.join(ROOT_DIR, '.env');
const MAX_BODY_BYTES = 64 * 1024;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
};

// ---------------------------------------------------------------------------
// 環境設定
// ---------------------------------------------------------------------------

function loadEnvFile(envPath = ENV_FILE) {
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key && process.env[key] === undefined) process.env[key] = val;
  }
}

function parseCliMode(argv) {
  for (const arg of argv) {
    const m = /^--mode=(home|cloud)$/.exec(arg);
    if (m) return m[1];
  }
  return null;
}

/**
 * 列出本機可供區網連線的 IPv4 網址，並把「最可能讓手機連到」的排在最前面：
 * 1. 排除虛擬網卡（Hyper-V / WSL / VirtualBox / VMware / Docker / VPN 等）與 169.254.x.x 連結本機位址
 * 2. 依網段排序：192.168.x.x → 10.x.x.x → 172.16–31.x.x → 其他
 * 3. 同網段時 Wi-Fi / 無線網卡優先於有線，其餘維持系統順序
 */
function getLanUrls(port) {
  const VIRTUAL_RE = /vethernet|hyper-v|wsl|virtualbox|vmware|vmnet|docker|loopback|tailscale|zerotier|^tun|^tap|bluetooth|teredo|isatap|npcap/i;
  const WIRELESS_RE = /wi-?fi|wlan|wireless|無線|airport/i;
  const WIRED_RE = /ethernet|^en|^eth|gbe|有線/i;

  function nameScore(name) {
    if (WIRELESS_RE.test(name)) return 0;
    if (WIRED_RE.test(name)) return 1;
    return 2;
  }
  function addrScore(addr) {
    if (/^192\.168\./.test(addr)) return 0;
    if (/^10\./.test(addr)) return 1;
    const m = /^172\.(\d+)\./.exec(addr);
    if (m) {
      const second = Number(m[1]);
      if (second >= 16 && second <= 31) return 2;
    }
    return 3;
  }

  const candidates = [];
  const ifaces = os.networkInterfaces();
  let order = 0;
  for (const name of Object.keys(ifaces)) {
    if (VIRTUAL_RE.test(name)) continue;
    for (const info of ifaces[name] || []) {
      if (info.family !== 'IPv4' || info.internal) continue;
      if (/^169\.254\./.test(info.address)) continue;
      candidates.push({
        address: info.address,
        order: order++,
        rank: addrScore(info.address) * 10 + nameScore(name),
      });
    }
  }
  candidates.sort((a, b) => a.rank - b.rank || a.order - b.order);
  return candidates.map((c) => `http://${c.address}:${port}`);
}

/**
 * 主持人在 localhost 開啟時，QR Code 要指向手機可連的區網網址。
 * 容器內自動偵測只會得到 Docker 內部 IP，因此可用 LAN_ORIGIN 明確覆寫（例如 http://192.168.1.20:3000）。
 */
function resolveLanOrigin(port, env = process.env) {
  const override = String((env && env.LAN_ORIGIN) || '').trim();
  if (override) return override.replace(/\/+$/, '');
  return getLanUrls(port)[0] || null;
}

// ---------------------------------------------------------------------------
// 靜態檔
// ---------------------------------------------------------------------------

function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
    return;
  }

  let rel;
  if (pathname === '/' || pathname === '/index.html') rel = 'index.html';
  else if (pathname === '/host' || pathname === '/host/') rel = 'host.html';
  else if (pathname === '/play' || pathname === '/play/') rel = 'play.html';
  else if (pathname === '/stage' || pathname === '/stage/') rel = 'stage.html';
  else rel = pathname.replace(/^\/+/, '');

  if (rel === 'favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  }

  let decoded;
  try {
    decoded = decodeURIComponent(rel);
  } catch (_) {
    decoded = rel;
  }
  const filePath = path.resolve(PUBLIC_DIR, decoded);
  if (!filePath.startsWith(PUBLIC_DIR + path.sep) && filePath !== PUBLIC_DIR) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const headers = {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': ext === '.html' ? 'no-cache' : 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    };
    res.writeHead(200, headers);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    fs.createReadStream(filePath).pipe(res);
  });
}

// ---------------------------------------------------------------------------
// 建立伺服器
// ---------------------------------------------------------------------------

function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;
    req.on('data', (chunk) => {
      if (done) return;
      total += chunk.length;
      if (total > limit) {
        done = true;
        const err = new Error('BODY_TOO_LARGE');
        err.code = 'BODY_TOO_LARGE';
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
  });
}

function clientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim();
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

function sendJson(res, status, data, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(data), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

/**
 * 建立一個 Bingo 伺服器實例（不自動監聽）。
 * @param {{ mode?: string, dbPath?: string, env?: object, logger?: Console, now?: Function, rng?: Function, upstash?: object, ttlSeconds?: number }} [options]
 */
function createApp(options = {}) {
  const env = options.env || process.env;
  const logger = options.logger || console;
  const mode = options.mode || env.APP_MODE || 'home';
  const store = createStore({
    mode,
    dbPath: options.dbPath || env.DB_PATH,
    env,
    logger,
    ttlSeconds: options.ttlSeconds,
    upstash: options.upstash,
  });
  store.init();

  const service = new RoomService({
    store,
    mode,
    now: options.now,
    rng: options.rng,
  });
  const rateLimiter = mode === 'cloud' ? new RateLimiter({ backend: store.backend || null }) : null;

  let fixedRoom = null; // { roomId:'HOME', hostToken, stagePin }
  let hub = null;

  const server = http.createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch (_) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }
    const pathname = url.pathname;

    if (pathname === '/api' || pathname.startsWith('/api/')) {
      let rawBody = '';
      try {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          const buf = await readBody(req);
          rawBody = buf.toString('utf8');
        }
      } catch (err) {
        if (err && err.code === 'BODY_TOO_LARGE') {
          sendJson(res, 413, { ok: false, code: 'BODY_TOO_LARGE', error: '請求內容過大' });
          return;
        }
        sendJson(res, 400, { ok: false, code: 'BAD_REQUEST', error: '無法讀取請求內容' });
        return;
      }

      const query = {};
      for (const [k, v] of url.searchParams.entries()) query[k] = v;

      const result = await handleApi({
        method: req.method,
        path: pathname,
        query,
        headers: req.headers,
        body: rawBody,
        ip: clientIp(req),
        service,
        rateLimiter,
        fixedRoom,
        onStagePinChanged: mode === 'home' ? (roomId) => { if (hub) hub.detachStages(roomId); } : null,
        lanOrigin: mode === 'home' ? resolveLanOrigin(server.address() ? server.address().port : 3000, env) : null,
        logger,
      });

      const headers = { ...result.headers };
      if (Buffer.isBuffer(result.body)) {
        headers['Content-Length'] = headers['Content-Length'] || String(result.body.length);
        res.writeHead(result.status, headers);
        res.end(req.method === 'HEAD' ? undefined : result.body);
      } else {
        sendJson(res, result.status, result.body, headers);
      }
      return;
    }

    serveStatic(req, res, pathname);
  });

  async function start() {
    if (mode === 'home') {
      fixedRoom = {
        roomId: 'HOME',
        hostToken: crypto.randomBytes(24).toString('hex'),
        stagePin: String(crypto.randomInt(0, 10000)).padStart(4, '0'),
      };
      await service.ensureFixedRoom({
        roomId: fixedRoom.roomId,
        hostToken: fixedRoom.hostToken,
        stagePin: fixedRoom.stagePin,
        settings: engine.DEFAULT_SETTINGS,
      });
      hub = new WsHub({ server, service, logger }).attach();
    } else {
      // 雲端模式：每間房 24h TTL，定期清理（Upstash 由 Redis TTL 原生處理）
      const sweepTimer = setInterval(() => {
        store.pruneExpired().catch(() => {});
      }, 5 * 60 * 1000);
      if (typeof sweepTimer.unref === 'function') sweepTimer.unref();
      server.on('close', () => clearInterval(sweepTimer));
    }
    return server;
  }

  async function close() {
    if (hub) hub.close();
    await new Promise((resolve) => {
      server.close(() => resolve());
      // 強制關閉 keep-alive 連線，避免測試卡住
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    });
    store.close();
  }

  return { server, store, service, mode, rateLimiter, start, close, getHub: () => hub, getFixedRoom: () => fixedRoom };
}

// ---------------------------------------------------------------------------
// 啟動（CLI）
// ---------------------------------------------------------------------------

function listenWithFallback(server, port, host, logger) {
  return new Promise((resolve, reject) => {
    let current = port;
    let attempts = 0;
    const onError = (err) => {
      if (err && err.code === 'EADDRINUSE' && attempts < 20) {
        attempts++;
        current++;
        logger.warn(`[server] 埠號 ${current - 1} 已被佔用，改試 ${current}…`);
        setTimeout(() => server.listen(current, host), 30);
      } else {
        reject(err);
      }
    };
    server.on('error', onError);
    server.once('listening', () => {
      server.removeListener('error', onError);
      resolve(current);
    });
    server.listen(current, host);
  });
}

async function main() {
  loadEnvFile(ENV_FILE);
  const cliMode = parseCliMode(process.argv.slice(2));
  const mode = cliMode || process.env.APP_MODE || 'home';
  const defaultHost = mode === 'home' ? '0.0.0.0' : '127.0.0.1';
  const host = process.env.HOST || defaultHost;
  const basePort = Number(process.env.PORT) || 3000;

  const app = createApp({ mode });
  await app.start();
  const port = await listenWithFallback(app.server, basePort, host, console);

  console.log('');
  console.log('  ✦ BINGO PARTY · 互動式 BINGO 遊戲 ✦');
  console.log(`  模式：${mode === 'home' ? '家用版（SQLite WAL + WebSocket）' : '網頁版・本機預演（短輪詢 + 24h TTL）'}`);
  console.log('  舞台投影：開啟 /stage 輸入房號與主持設定的 4 位 PIN 即可觀看（唯讀觀眾模式）。');
  console.log('');
  if (mode === 'home') {
    console.log(`  主持畫面：http://localhost:${port}/host`);
    const lanOverride = String(process.env.LAN_ORIGIN || '').trim().replace(/\/+$/, '');
    const lan = lanOverride ? [lanOverride] : getLanUrls(port);
    if (lan.length > 0) {
      console.log(lanOverride
        ? '  區網連線網址（LAN_ORIGIN 覆寫；手機請連同一個 Wi-Fi）：'
        : '  區網連線網址（手機請連同一個 Wi-Fi）：');
      for (const u of lan) {
        console.log(`    • 主持畫面 ${u}/host`);
        console.log(`    • 玩家加入 ${u}/play  （掃描主持畫面 QR Code 即可加入）`);
      }
    } else {
      console.log('  未偵測到區網 IP，僅限本機使用。');
    }
    console.log(`  資料庫：${app.store.dbPath}（room_id = HOME，永不自動刪除）`);
  } else {
    console.log(`  首頁：http://localhost:${port}/  （主持畫面 /host、玩家加入 /play）`);
    console.log(`  儲存後端：${app.store.backendName}${app.store.backendName === 'memory' ? '（重啟後資料消失；正式部署請設定 Upstash / Vercel KV 環境變數）' : ''}`);
    console.log('  房間與紀錄於建立後 24 小時自動過期刪除（靜默，不發提醒）。');
  }
  console.log('  按 Ctrl+C 停止伺服器。');
  console.log('');

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    console.log('\n[server] 正在關閉…');
    try {
      await app.close();
    } catch (_) { /* ignore */ }
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[server] 啟動失敗：', err);
    process.exit(1);
  });
}

module.exports = { createApp, getLanUrls, resolveLanOrigin, loadEnvFile, MIME_TYPES, MAX_BODY_BYTES };
