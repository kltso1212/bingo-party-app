'use strict';

/**
 * cloud-router.js — 與執行環境無關的 REST API 核心（Vercel Serverless 與家用版 server.js 共用）
 *
 * handleApi(ctx) 接收已解析的請求資訊，回傳 { status, headers, body }：
 *   - body 為 Buffer（Excel 下載）或純物件（JSON，由呼叫端序列化）
 * 路由（皆在 /api 之下）：
 *   GET    /api/config
 *   GET    /api/meta
 *   POST   /api/rooms                        建立房間（雲端）／取得 HOME 房間與主持權杖（家用）
 *   GET    /api/rooms/:id/public             加入前公開資訊
 *   GET    /api/rooms/:id                    主持完整快照（X-Host-Token）
 *   GET    /api/rooms/:id/stage              舞台觀眾模式快照（X-Stage-Pin，4 位 PIN）
 *   POST   /api/rooms/:id/stage-pin          主持設定／變更舞台觀眾 PIN（X-Host-Token）
 *   GET    /api/rooms/:id/qr                 加入 QR Code（X-Host-Token 或舞台 X-Stage-Pin）
 *   PATCH  /api/rooms/:id/settings           更新設定（限大廳）
 *   POST   /api/rooms/:id/start | draw | end | reset
 *   POST   /api/rooms/:id/join | mark | claim
 *   GET    /api/rooms/:id/poll?lastSeq=...   短輪詢（帶 lastSeq 增量）
 *   GET    /api/export/results?roomId=...    Excel 匯出（X-Host-Token 或 hostToken 參數）
 */

const crypto = require('crypto');
const engine = require('./bingo-engine');
const logic = require('./room-logic');
const { GameError } = require('./game-error');
const { buildResultsXlsx } = require('./results-export');
const { DRAW_REVEAL_MS } = require('./room-service');

const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_CODE_LENGTH = 6;
const MAX_BODY_BYTES = 64 * 1024;
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const LIMITS = {
  apiPerMinute: 300,
  joinPerMinute: 600,
  playerPerMinute: 180,
  hostPerMinute: 300,
  pollPerMinute: 180,
  stageAuthPerMinute: 60, // 每房每 IP 的舞台 PIN 驗證（GET /stage）次數上限
  stageFailPerMinute: 10, // 每房每 IP 的 PIN 錯誤次數上限（降低 4 位數暴力猜測）
  stagePollPerMinute: 600, // 舞台裝置共用場地 IP，輪詢額度需高於一般玩家
  createRoomPerTenMinutes: 10,
  windowSeconds: 60,
  createWindowSeconds: 600,
};

function generateRoomCode(length = ROOM_CODE_LENGTH) {
  let code = '';
  for (let i = 0; i < length; i++) {
    code += ROOM_CODE_ALPHABET[crypto.randomInt(0, ROOM_CODE_ALPHABET.length)];
  }
  return code;
}

function generateHostToken() {
  return crypto.randomBytes(24).toString('base64url');
}

function normalizeRoomId(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim().toUpperCase();
}

function jsonResponse(status, data, extraHeaders = {}) {
  return {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extraHeaders },
    body: data,
  };
}

function errorResponse(status, code, message, extraHeaders = {}) {
  return jsonResponse(status, { ok: false, code, error: message }, extraHeaders);
}

function parseBody(raw) {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: {} };
  if (Buffer.isBuffer(raw)) {
    if (raw.length > MAX_BODY_BYTES) return { ok: false, status: 413, code: 'BODY_TOO_LARGE', error: '請求內容過大' };
    raw = raw.toString('utf8');
  }
  if (typeof raw === 'string') {
    if (Buffer.byteLength(raw, 'utf8') > MAX_BODY_BYTES) {
      return { ok: false, status: 413, code: 'BODY_TOO_LARGE', error: '請求內容過大' };
    }
    if (raw.trim() === '') return { ok: true, value: {} };
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, status: 400, code: 'BAD_JSON', error: '請求內容必須是 JSON 物件' };
      }
      return { ok: true, value: parsed };
    } catch (_) {
      return { ok: false, status: 400, code: 'BAD_JSON', error: 'JSON 格式錯誤' };
    }
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    if (JSON.stringify(raw).length > MAX_BODY_BYTES) {
      return { ok: false, status: 413, code: 'BODY_TOO_LARGE', error: '請求內容過大' };
    }
    return { ok: true, value: raw };
  }
  return { ok: false, status: 400, code: 'BAD_JSON', error: '請求內容必須是 JSON 物件' };
}

function getHeader(headers, name) {
  if (!headers) return '';
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) {
      const v = headers[key];
      return Array.isArray(v) ? String(v[0] || '') : String(v || '');
    }
  }
  return '';
}

/** 縮短後的 SHA-256（僅作為速率限制的 bucket 識別，不把原始憑證寫進儲存層） */
function shortHash(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex').slice(0, 16);
}

/**
 * 讀取主持／玩家憑證：優先使用 HTTP 標頭（避免憑證出現在 URL query 與 access log），
 * 其次才退回 query 參數（相容舊客戶端與測試）。
 */
function readCredential(query, headers) {
  return {
    hostToken: String(getHeader(headers, 'x-host-token') || query.hostToken || ''),
    stagePin: String(getHeader(headers, 'x-stage-pin') || ''),
    playerId: String(getHeader(headers, 'x-player-id') || query.playerId || ''),
    playerSecret: String(getHeader(headers, 'x-player-secret') || query.playerSecret || ''),
  };
}

function parsePath(rawPath) {
  let p = String(rawPath || '');
  const qIdx = p.indexOf('?');
  if (qIdx >= 0) p = p.slice(0, qIdx);
  if (!p.startsWith('/')) p = `/${p}`;
  // 正規化 /api 前綴：允許呼叫端傳 '/api/rooms/x' 或 '/rooms/x'
  if (p === '/api') p = '/';
  else if (p.startsWith('/api/')) p = p.slice(4);
  p = p.replace(/\/{2,}/g, '/');
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  return p.split('/').filter(Boolean).map((seg) => {
    try {
      return decodeURIComponent(seg);
    } catch (_) {
      return seg;
    }
  });
}

function metaPayload() {
  return {
    defaults: engine.DEFAULT_SETTINGS,
    limits: engine.LIMITS,
    gridSizes: engine.GRID_SIZES,
    numberRanges: engine.NUMBER_RANGES,
    targetLines: engine.TARGET_LINES,
    winConditions: engine.WIN_CONDITIONS,
    recommendations: engine.RECOMMENDATIONS,
    ruleNotes: engine.RULE_NOTES,
  };
}

function configPayload(service) {
  const mode = service.mode === 'cloud' ? 'cloud' : 'home';
  return {
    mode,
    realtime: mode === 'home' ? 'ws' : 'poll',
    pollIntervalMs: 1200,
    drawRevealMs: DRAW_REVEAL_MS,
    expiryHours: mode === 'cloud' ? Math.round((service.store.ttlSeconds || 86400) / 3600) : null,
    exportEnabled: true,
    wsPath: '/ws',
    appName: 'BINGO PARTY',
  };
}

function xlsxResponse(result) {
  const asciiName = result.fileName.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '');
  return {
    status: 200,
    headers: {
      'Content-Type': XLSX_MIME,
      'Content-Disposition': `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(result.fileName)}`,
      'Content-Length': String(result.buffer.length),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
    body: result.buffer,
  };
}

/**
 * 組出玩家加入連結（供主持／舞台取得 QR Code 與舞台大廳顯示）。
 * 家用版：請求來自 localhost 時改用 ctx.lanOrigin（手機可連的區網網址），避免 QR Code 指向 localhost。
 */
function buildJoinUrl(ctx, headers, roomId) {
  const hostHeader = getHeader(headers, 'x-forwarded-host') || getHeader(headers, 'host') || 'localhost';
  const proto = (getHeader(headers, 'x-forwarded-proto') || 'http').split(',')[0].trim();
  const hostOnly = hostHeader.split(',')[0].trim();
  const isLocalHost = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(hostOnly);
  const origin = isLocalHost && ctx.lanOrigin ? ctx.lanOrigin : `${proto}://${hostOnly}`;
  return `${origin}/play?room=${encodeURIComponent(roomId)}`;
}

/**
 * @param {object} ctx
 * @param {string} ctx.method
 * @param {string} ctx.path        例如 '/api/rooms/HOME/draw'
 * @param {object} [ctx.query]     查詢參數（字串值）
 * @param {object} [ctx.headers]   標頭（大小寫不拘）
 * @param {any}    [ctx.body]      已解析或原始 JSON 內容
 * @param {string} [ctx.ip]
 * @param {import('./room-service').RoomService} ctx.service
 * @param {import('./rate-limit').RateLimiter} [ctx.rateLimiter]
 * @param {{ roomId: string, hostToken: string }} [ctx.fixedRoom] 家用版固定房間設定（APP_MODE=home）
 * @param {Console} [ctx.logger]
 */
async function handleApi(ctx) {
  const service = ctx.service;
  const mode = service.mode === 'cloud' ? 'cloud' : 'home';
  const method = String(ctx.method || 'GET').toUpperCase();
  const query = ctx.query && typeof ctx.query === 'object' ? ctx.query : {};
  const headers = ctx.headers || {};
  const ip = ctx.ip || 'unknown';
  const logger = ctx.logger || console;
  const rateLimiter = ctx.rateLimiter || null;
  const segments = parsePath(ctx.path);

  const rateLimit = async (key, limit, windowSeconds) => {
    if (!rateLimiter) return null;
    const r = await rateLimiter.hit(key, limit, windowSeconds);
    if (!r.allowed) {
      return errorResponse(429, 'RATE_LIMITED', '請求過於頻繁，請稍後再試', { 'Retry-After': String(r.retryAfterSeconds) });
    }
    return null;
  };

  /**
   * 雲端速率限制：輪詢與玩家／主持操作以「憑證」計數，而不是只看來源 IP。
   * 派對場地（餐廳、辦公室、飯店 Wi-Fi）所有賓客共用同一個對外 IP，
   * 若以 IP 限制輪詢或標記，幾位玩家就會把整個場地的額度用完（1.2 秒輪詢 ≈ 50 次/分鐘/人）。
   *   - 建房：單 IP 10 次/10 分鐘
   *   - 輪詢：每個主持憑證／玩家憑證 180 次/分鐘
   *   - 玩家 mark / claim：每位玩家 180 次/分鐘
   *   - 主持操作（start/draw/settings/end/reset/qr/export）：每個主持憑證 300 次/分鐘
   *   - join：單 IP 600 次/分鐘（同一場地 NAT 可能一次湧入整間房的人）
   *   - 免憑證唯讀端點（config / meta / health / public）：不計入（加入前每 3 秒輪詢 public）
   */
  const rateLimitForRoute = async () => {
    if (mode !== 'cloud' || !rateLimiter) return null;

    if (segments.length === 1 && ['config', 'meta', 'health'].includes(segments[0])) return null;
    if (segments.length === 3 && segments[0] === 'rooms' && segments[2] === 'public') return null;

    if (segments.length === 1 && segments[0] === 'rooms') {
      return rateLimit(`create:${ip}`, LIMITS.createRoomPerTenMinutes, LIMITS.createWindowSeconds);
    }

    if (segments.length === 3 && segments[0] === 'rooms') {
      const roomId = normalizeRoomId(segments[1]);
      const action = segments[2];
      const cred = readCredential(query, headers);

      if (action === 'poll') {
        if (cred.stagePin) {
          // 舞台 PIN 為共用憑證，輪詢改以來源 IP 計數並給予較高額度（場地多台投影裝置）
          return rateLimit(`poll-stage:${roomId}:${ip}`, LIMITS.stagePollPerMinute, LIMITS.windowSeconds);
        }
        const who = cred.hostToken
          ? `host:${shortHash(cred.hostToken)}`
          : cred.playerId
            ? `player:${shortHash(`${cred.playerId}:${cred.playerSecret}`)}`
            : `ip:${ip}`;
        return rateLimit(`poll:${roomId}:${who}`, LIMITS.pollPerMinute, LIMITS.windowSeconds);
      }

      if (action === 'stage') {
        return rateLimit(`stage-auth:${roomId}:${ip}`, LIMITS.stageAuthPerMinute, LIMITS.windowSeconds);
      }

      if (action === 'qr' && !cred.hostToken && cred.stagePin) {
        // 舞台端以 PIN 取得加入 QR Code，套用舞台驗證額度與錯誤 PIN 限流
        return rateLimit(`stage-auth:${roomId}:${ip}`, LIMITS.stageAuthPerMinute, LIMITS.windowSeconds);
      }

      if (action === 'join') {
        return rateLimit(`join:${ip}`, LIMITS.joinPerMinute, LIMITS.windowSeconds);
      }

      if (action === 'mark' || action === 'claim') {
        let playerId = '';
        let playerSecret = '';
        const parsed = parseBody(ctx.body);
        if (parsed.ok) {
          playerId = String(parsed.value.playerId || '');
          playerSecret = String(parsed.value.playerSecret || '');
        }
        const who = playerId ? `player:${shortHash(`${playerId}:${playerSecret}`)}` : `ip:${ip}`;
        return rateLimit(`${action}:${roomId}:${who}`, LIMITS.playerPerMinute, LIMITS.windowSeconds);
      }

      const hostWho = cred.hostToken ? `host:${shortHash(cred.hostToken)}` : `ip:${ip}`;
      return rateLimit(`host:${roomId}:${hostWho}`, LIMITS.hostPerMinute, LIMITS.windowSeconds);
    }

    if (segments.length === 2 && segments[0] === 'export' && segments[1] === 'results') {
      const cred = readCredential(query, headers);
      const hostWho = cred.hostToken ? `host:${shortHash(cred.hostToken)}` : `ip:${ip}`;
      return rateLimit(`export:${hostWho}`, LIMITS.hostPerMinute, LIMITS.windowSeconds);
    }

    return rateLimit(`api:${ip}`, LIMITS.apiPerMinute, LIMITS.windowSeconds);
  };

  try {
    // ---- 雲端速率限制（家用版不限制）----
    if (mode === 'cloud') {
      const limited = await rateLimitForRoute();
      if (limited) return limited;
    }

    // ---- GET /api/config ----
    if (segments.length === 1 && segments[0] === 'config') {
      if (method !== 'GET') return errorResponse(405, 'METHOD_NOT_ALLOWED', '不支援的請求方法');
      return jsonResponse(200, { ok: true, ...configPayload(service) });
    }

    // ---- GET /api/meta ----
    if (segments.length === 1 && segments[0] === 'meta') {
      if (method !== 'GET') return errorResponse(405, 'METHOD_NOT_ALLOWED', '不支援的請求方法');
      return jsonResponse(200, { ok: true, ...metaPayload() });
    }

    // ---- GET /api/health ----
    if (segments.length === 1 && segments[0] === 'health') {
      const storage = service.store.backendName || (mode === 'cloud' ? 'cloud' : 'sqlite');
      const persistent = storage !== 'memory';
      const payload = { ok: true, mode, time: new Date().toISOString(), storage, persistent };
      if (!persistent) payload.warning = '未設定 Upstash Redis／Vercel KV，雲端房間僅存在單一實例的記憶體中';
      return jsonResponse(200, payload);
    }

    // ---- POST /api/rooms ----
    if (segments.length === 1 && segments[0] === 'rooms') {
      if (method !== 'POST') return errorResponse(405, 'METHOD_NOT_ALLOWED', '不支援的請求方法');
      const parsed = parseBody(ctx.body);
      if (!parsed.ok) return errorResponse(parsed.status, parsed.code, parsed.error);
      const body = parsed.value;

      if (mode === 'home') {
        const fixed = ctx.fixedRoom || { roomId: 'HOME', hostToken: '' };
        if (!fixed.hostToken) return errorResponse(500, 'CONFIG', '家用版尚未初始化主持權杖');
        const snapshot = await service.getHostSnapshot(fixed.roomId, fixed.hostToken);
        return jsonResponse(200, {
          ok: true,
          mode,
          roomId: fixed.roomId,
          hostToken: fixed.hostToken,
          stagePin: fixed.stagePin || null,
          expiresAt: null,
          snapshot,
        });
      }

      // 雲端：單 IP 建房頻率限制已於 rateLimitForRoute() 處理
      const check = engine.normalizeSettings(body.settings || engine.DEFAULT_SETTINGS);
      if (!check.ok) return errorResponse(400, 'VALIDATION', check.errors.join('；'));
      if (body.stagePin === undefined || body.stagePin === null || body.stagePin === '') {
        return errorResponse(400, 'VALIDATION', '開房時必須設定 4 位數字的舞台觀眾 PIN 碼');
      }
      let stagePin;
      try {
        stagePin = logic.normalizeStagePin(body.stagePin);
      } catch (err) {
        return errorResponse(400, 'VALIDATION', err.message);
      }

      const hostToken = generateHostToken();
      const ttlSeconds = service.store.ttlSeconds || 86400;
      for (let attempt = 0; attempt < 12; attempt++) {
        const roomId = generateRoomCode();
        const created = await service.createRoom({ roomId, hostToken, stagePin, settings: check.settings, ttlSeconds });
        if (created.created) {
          return jsonResponse(201, {
            ok: true,
            mode,
            roomId,
            hostToken,
            stagePin,
            expiresAt: created.state.expiresAt,
            snapshot: created.hostSnapshot,
          });
        }
      }
      throw new GameError('ROOM_CODE_EXHAUSTED', '暫時無法產生房間代碼，請再試一次', 503);
    }

    // ---- /api/export/results ----
    if (segments.length === 2 && segments[0] === 'export' && segments[1] === 'results') {
      if (method !== 'GET') return errorResponse(405, 'METHOD_NOT_ALLOWED', '不支援的請求方法');
      const roomId = normalizeRoomId(query.roomId || ctx.fixedRoom && ctx.fixedRoom.roomId);
      const hostToken = getHeader(headers, 'x-host-token') || query.hostToken || '';
      if (!roomId) return errorResponse(400, 'BAD_REQUEST', '缺少 roomId');
      const data = await service.getExportData(roomId, hostToken);
      const result = buildResultsXlsx(data);
      return xlsxResponse(result);
    }

    // ---- GET /api/rooms/:id → 主持完整快照（X-Host-Token）----
    if (segments.length === 2 && segments[0] === 'rooms') {
      if (method !== 'GET') return errorResponse(405, 'METHOD_NOT_ALLOWED', '不支援的請求方法');
      const roomId = normalizeRoomId(segments[1]);
      const snapshot = await service.getHostSnapshot(roomId, getHeader(headers, 'x-host-token') || query.hostToken);
      return jsonResponse(200, { ok: true, snapshot });
    }

    // ---- /api/rooms/:id/... ----
    if (segments.length === 3 && segments[0] === 'rooms') {
      const roomId = normalizeRoomId(segments[1]);
      const action = segments[2];
      const body = () => {
        const parsed = parseBody(ctx.body);
        if (!parsed.ok) throw new GameError(parsed.code, parsed.error, parsed.status);
        return parsed.value;
      };
      const hostToken = () => getHeader(headers, 'x-host-token') || query.hostToken || (body().hostToken || '');

      // 公開資訊（不需驗證，僅供加入頁顯示）
      if (action === 'public') {
        if (method !== 'GET') return errorResponse(405, 'METHOD_NOT_ALLOWED', '不支援的請求方法');
        const info = await service.getPublicInfo(roomId);
        return jsonResponse(200, { ok: true, room: info });
      }

      // 舞台觀眾模式快照（X-Stage-Pin）
      if (action === 'stage') {
        if (method !== 'GET') return errorResponse(405, 'METHOD_NOT_ALLOWED', '不支援的請求方法');
        const snapshot = await service.getStageSnapshot(roomId, getHeader(headers, 'x-stage-pin'));
        // 一併回傳加入連結，舞台大廳即使 QR Code 請求失敗也能顯示正確網址
        return jsonResponse(200, { ok: true, joinUrl: buildJoinUrl(ctx, headers, roomId), snapshot });
      }

      if (action === 'qr') {
        if (method !== 'GET') return errorResponse(405, 'METHOD_NOT_ALLOWED', '不支援的請求方法');
        const hostTok = getHeader(headers, 'x-host-token') || query.hostToken;
        const stagePin = getHeader(headers, 'x-stage-pin');
        if (hostTok) await service.authenticateHost(roomId, hostTok);
        else if (stagePin) await service.authenticateStage(roomId, stagePin);
        else await service.authenticateHost(roomId, '');
        const joinUrl = buildJoinUrl(ctx, headers, roomId);
        const QRCode = require('qrcode');
        const dataUrl = await QRCode.toDataURL(joinUrl, {
          errorCorrectionLevel: 'M',
          margin: 1,
          width: 480,
          color: { dark: '#0b1020', light: '#ffffff' },
        });
        return jsonResponse(200, { ok: true, joinUrl, dataUrl });
      }

      if (action === 'poll') {
        if (method !== 'GET') return errorResponse(405, 'METHOD_NOT_ALLOWED', '不支援的請求方法');
        const cred = readCredential(query, headers);
        const result = await service.poll(roomId, {
          lastSeq: query.lastSeq,
          hostToken: cred.hostToken || undefined,
          stagePin: cred.stagePin || undefined,
          playerId: cred.playerId,
          playerSecret: cred.playerSecret,
        });
        return jsonResponse(200, { ok: true, ...result });
      }

      if (action === 'join') {
        if (method !== 'POST') return errorResponse(405, 'METHOD_NOT_ALLOWED', '不支援的請求方法');
        const b = body();
        const out = await service.join(roomId, {
          nickname: b.nickname,
          playerId: b.playerId,
          playerSecret: b.playerSecret,
        });
        return jsonResponse(200, {
          ok: true,
          rejoined: out.rejoined,
          playerId: out.playerId,
          playerSecret: out.playerSecret,
          snapshot: out.playerSnapshot,
        });
      }

      if (action === 'mark') {
        if (method !== 'POST') return errorResponse(405, 'METHOD_NOT_ALLOWED', '不支援的請求方法');
        const b = body();
        const out = await service.mark(roomId, {
          playerId: b.playerId,
          playerSecret: b.playerSecret,
          number: b.number,
        });
        return jsonResponse(200, {
          ok: true,
          duplicate: Boolean(out.res.duplicate),
          eligible: out.res.evaluation.eligible,
          listen: out.res.evaluation.listen,
          player: out.playerView,
          snapshot: out.playerSnapshot,
        });
      }

      if (action === 'claim') {
        if (method !== 'POST') return errorResponse(405, 'METHOD_NOT_ALLOWED', '不支援的請求方法');
        const b = body();
        const out = await service.claimBingo(roomId, {
          playerId: b.playerId,
          playerSecret: b.playerSecret,
          claimId: b.claimId,
        });
        return jsonResponse(200, {
          ok: true,
          duplicate: Boolean(out.res.duplicate),
          bingoOrder: out.res.bingoOrder,
          ended: Boolean(out.res.ended),
          player: out.playerView,
          snapshot: out.playerSnapshot,
        });
      }

      // 以下皆為主持操作
      if (action === 'settings' && method === 'PATCH') {
        const b = body();
        const out = await service.updateSettings(roomId, hostToken(), b.settings || b);
        return jsonResponse(200, { ok: true, snapshot: out.hostSnapshot });
      }
      if (action === 'start' && method === 'POST') {
        const out = await service.startGame(roomId, hostToken());
        return jsonResponse(200, { ok: true, snapshot: out.hostSnapshot });
      }
      if (action === 'draw' && method === 'POST') {
        const b = body();
        const out = await service.draw(roomId, hostToken(), b.drawId);
        return jsonResponse(200, {
          ok: true,
          duplicate: Boolean(out.res.duplicate),
          number: out.res.number,
          ended: Boolean(out.res.ended),
          snapshot: out.hostSnapshot,
        });
      }
      if (action === 'end' && method === 'POST') {
        const out = await service.endGame(roomId, hostToken());
        return jsonResponse(200, { ok: true, snapshot: out.hostSnapshot });
      }
      if (action === 'reset' && method === 'POST') {
        const out = await service.resetRoom(roomId, hostToken());
        return jsonResponse(200, { ok: true, snapshot: out.hostSnapshot });
      }
      if (action === 'stage-pin' && method === 'POST') {
        const b = body();
        const out = await service.setStagePin(roomId, hostToken(), b.pin);
        // 家用版同步更新 fixedRoom 的目前 PIN，讓主持重新整理時仍取得同一組 PIN
        if (mode === 'home' && ctx.fixedRoom) ctx.fixedRoom.stagePin = out.stagePin;
        if (typeof ctx.onStagePinChanged === 'function') {
          try { ctx.onStagePinChanged(roomId); } catch (_) { /* ignore */ }
        }
        return jsonResponse(200, { ok: true, stagePin: out.stagePin });
      }

      return errorResponse(404, 'NOT_FOUND', '找不到 API 路徑');
    }

    return errorResponse(404, 'NOT_FOUND', '找不到 API 路徑');
  } catch (err) {
    if (err instanceof GameError) {
      // 4 位數 PIN 空間較小：雲端版對錯誤 PIN 額外累計失敗次數，超過即回 429 減緩暴力猜測
      if (err.code === 'BAD_STAGE_PIN' && mode === 'cloud' && rateLimiter && segments.length === 3 && segments[0] === 'rooms') {
        const roomId = normalizeRoomId(segments[1]);
        const fail = await rateLimiter.hit(`stage-fail:${roomId}:${ip}`, LIMITS.stageFailPerMinute, LIMITS.windowSeconds);
        if (!fail.allowed) {
          return errorResponse(429, 'RATE_LIMITED', 'PIN 碼嘗試次數過多，請稍後再試', { 'Retry-After': String(fail.retryAfterSeconds) });
        }
      }
      return errorResponse(err.status || 400, err.code || 'ERROR', err.message);
    }
    logger.error('[api] 未預期錯誤：', err);
    return errorResponse(500, 'INTERNAL', '伺服器發生錯誤，請稍後再試');
  }
}

module.exports = {
  handleApi,
  generateRoomCode,
  generateHostToken,
  parsePath,
  metaPayload,
  configPayload,
  ROOM_CODE_ALPHABET,
  ROOM_CODE_LENGTH,
  LIMITS,
};
