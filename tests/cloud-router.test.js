'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const engine = require('../bingo-engine');
const {
  CloudStore,
  MemoryCloudBackend,
  UpstashCloudBackend,
  CLOUD_TTL_SECONDS,
  ROOM_KEY_PREFIX,
} = require('../store');
const { RoomService } = require('../room-service');
const { handleApi, LIMITS } = require('../cloud-router');
const { RateLimiter } = require('../rate-limit');

function makeCloud(ttlSeconds = CLOUD_TTL_SECONDS) {
  const backend = new MemoryCloudBackend();
  const store = new CloudStore({ backend, ttlSeconds });
  store.init();
  let seed = 20260101;
  const rng = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const service = new RoomService({ store, mode: 'cloud', rng });
  const rateLimiter = new RateLimiter({ backend: null });
  return { backend, store, service, rateLimiter };
}

async function api(env, { method = 'GET', path, query = {}, headers = {}, body, ip = '10.0.0.1' }) {
  return handleApi({
    method,
    path,
    query,
    headers,
    body,
    ip,
    service: env.service,
    rateLimiter: env.rateLimiter,
    fixedRoom: env.fixedRoom,
    logger: { error() {}, warn() {}, log() {} },
  });
}

async function createRoom(env, settings, ip = '10.0.0.1', stagePin = '2468') {
  const res = await api(env, { method: 'POST', path: '/api/rooms', body: { settings, stagePin }, ip });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body;
}

test('CloudStore：24h TTL、建立後寫入 expires_at、過期即消失', async () => {
  const backend = new MemoryCloudBackend();
  const store = new CloudStore({ backend });
  const now = new Date('2026-01-01T00:00:00.000Z');
  const t0 = backend.now();
  const created = await store.createRoom({
    roomId: 'ABC123',
    hostTokenHash: 'h',
    status: 'lobby',
    roundNo: 1,
    settings: { ...engine.DEFAULT_SETTINGS },
    drawn: [],
    seq: 0,
    expiresAt: new Date(now.getTime() + CLOUD_TTL_SECONDS * 1000).toISOString(),
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    players: {},
    events: [],
    rounds: [],
  });
  assert.equal(created, true);
  // 重複 roomId 不可覆寫
  assert.equal(await store.createRoom({ roomId: 'ABC123', hostTokenHash: 'x', players: {}, events: [], rounds: [], seq: 0 }), false);

  // 檢查底層 TTL 與 key 前綴
  const entry = backend.map.get(`${ROOM_KEY_PREFIX}ABC123`);
  assert.ok(entry);
  assert.ok(entry.expiresAt >= t0 + CLOUD_TTL_SECONDS * 1000 && entry.expiresAt <= backend.now() + CLOUD_TTL_SECONDS * 1000);
  assert.equal(CLOUD_TTL_SECONDS, 86400);

  // CAS 交易：版本遞增
  const res = await store.transact('ABC123', (doc) => {
    doc.seq += 1;
    return { ok: true, seq: doc.seq };
  }, { nowIso: now.toISOString() });
  assert.deepEqual(res, { ok: true, seq: 1 });
  let doc = await store.getRoom('ABC123', now.toISOString());
  assert.equal(doc.version, 2);
  assert.equal(doc.seq, 1);

  // fn 回傳 { ok:false } 時不寫回
  const rejected = await store.transact('ABC123', () => ({ ok: false, error: 'nope' }), { nowIso: now.toISOString() });
  assert.equal(rejected.ok, false);
  doc = await store.getRoom('ABC123', now.toISOString());
  assert.equal(doc.version, 2);

  // 24 小時後：視為過期並刪除
  const after = new Date(now.getTime() + CLOUD_TTL_SECONDS * 1000 + 1).toISOString();
  assert.equal(await store.getRoom('ABC123', after), null);
  assert.equal(backend.map.has(`${ROOM_KEY_PREFIX}ABC123`), false);
  // 底層 TTL：時間推進 24h 也自動失效
  await store.createRoom({ roomId: 'TTL001', hostTokenHash: 'h', players: {}, events: [], rounds: [], seq: 0 });
  backend.now = () => Date.now() + (CLOUD_TTL_SECONDS + 1) * 1000;
  assert.equal(await backend.get(`${ROOM_KEY_PREFIX}TTL001`), null);
});

test('CloudStore：CAS 版本衝突時重新載入並重試', async () => {
  const backend = new MemoryCloudBackend();
  const store = new CloudStore({ backend });
  await store.createRoom({ roomId: 'CAS001', hostTokenHash: 'h', seq: 0, players: {}, events: [], rounds: [] });

  const origCas = backend.cas.bind(backend);
  let conflictsLeft = 2;
  let calls = 0;
  backend.cas = async (...args) => {
    calls++;
    if (conflictsLeft > 0) {
      conflictsLeft--;
      return false; // 模擬其他實例搶先寫入
    }
    return origCas(...args);
  };

  let attempts = 0;
  const res = await store.transact('CAS001', (doc) => {
    attempts++;
    doc.seq = (doc.seq || 0) + 1;
    return { ok: true, attempts, seq: doc.seq };
  });
  assert.equal(calls, 3);
  assert.equal(attempts, 3);
  assert.equal(res.ok, true);
  const doc = await store.getRoom('CAS001');
  assert.equal(doc.version, 2);
  assert.equal(doc.seq, 1);
});

test('UpstashCloudBackend：REST 指令格式（GET / SET NX EX / EVAL CAS / pipeline 速率限制）', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body, auth: init.headers.Authorization });
    if (url.endsWith('/pipeline')) {
      return { ok: true, json: async () => [{ result: 1 }, { result: 1 }] };
    }
    if (body[0] === 'GET') return { ok: true, json: async () => ({ result: '{"version":3}' }) };
    if (body[0] === 'SET') return { ok: true, json: async () => ({ result: 'OK' }) };
    if (body[0] === 'EVAL') {
      // 模擬 Lua CAS：版本相符回 1（body = [EVAL, script, numkeys, key, expectedVersion, newValue, ttl]）
      return { ok: true, json: async () => ({ result: body[4] === '3' ? 1 : 0 }) };
    }
    return { ok: true, json: async () => ({ result: 1 }) };
  };
  const backend = new UpstashCloudBackend({ url: 'https://example.upstash.io/', token: 'tok', fetchImpl });
  assert.equal(backend.name, 'upstash');

  assert.equal(await backend.get('k'), '{"version":3}');
  assert.equal(calls[0].url, 'https://example.upstash.io');
  assert.equal(calls[0].auth, 'Bearer tok');
  assert.deepEqual(calls[0].body, ['GET', 'k']);

  assert.equal(await backend.setNX('k', 'v', { ttlSeconds: 86400 }), true);
  assert.deepEqual(calls[1].body, ['SET', 'k', 'v', 'NX', 'EX', '86400']);

  assert.equal(await backend.cas('k', 3, 'v2', { ttlSeconds: 86400 }), true);
  assert.equal(calls[2].body[0], 'EVAL');
  assert.equal(calls[2].body[1].includes('redis.call'), true);
  assert.deepEqual(calls[2].body.slice(2), ['1', 'k', '3', 'v2', '86400']);
  assert.equal(await backend.cas('k', 2, 'v3', { ttlSeconds: 86400 }), false);

  assert.equal(await backend.incrWithTtl('rl:k', 60), 1);
  assert.equal(calls[4].url, 'https://example.upstash.io/pipeline');
  assert.deepEqual(calls[4].body, [['INCR', 'rl:k'], ['EXPIRE', 'rl:k', '60']]);

  await backend.del('k');
  assert.equal(calls[5].url, 'https://example.upstash.io');
  assert.deepEqual(calls[5].body, ['DEL', 'k']);
});

test('REST API：config / meta / 建房 201 與 24h 有效期 / 單 IP 建房速率限制', async () => {
  const env = makeCloud();
  const cfg = await api(env, { path: '/api/config' });
  assert.equal(cfg.status, 200);
  assert.equal(cfg.body.mode, 'cloud');
  assert.equal(cfg.body.realtime, 'poll');
  assert.equal(cfg.body.drawRevealMs, 1600);
  assert.equal(cfg.body.expiryHours, 24);
  assert.equal(cfg.body.exportEnabled, true);

  const meta = await api(env, { path: '/api/meta' });
  assert.equal(meta.status, 200);
  assert.equal(meta.body.recommendations.length, 4);
  assert.equal(meta.body.defaults.gridSize, 5);
  assert.equal(meta.body.defaults.numberRange, 75);
  assert.equal(meta.body.defaults.targetLines, 1);

  const body = await createRoom(env, { gridSize: 5, numberRange: 50, winCondition: 'lines', targetLines: 2, maxPlayers: 20, maxWinners: 3 });
  assert.match(body.roomId, /^[A-HJ-NP-Z2-9]{6}$/);
  assert.ok(body.hostToken && body.hostToken.length >= 32);
  assert.equal(body.stagePin, '2468');
  assert.equal(body.snapshot.settings.gridSize, 5);
  assert.equal(body.snapshot.expiresAt, body.expiresAt);
  const diff = new Date(body.expiresAt).getTime() - Date.now();
  assert.ok(diff > 86000 * 1000 && diff <= 86400 * 1000 + 5000, 'expiresAt 應為建立後 24 小時');

  // 無效設定
  const bad = await api(env, { method: 'POST', path: '/api/rooms', body: { settings: { gridSize: 4 } }, ip: '10.0.0.9' });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.code, 'VALIDATION');

  // 開房必須提供 4 位數字舞台觀眾 PIN
  const missingPin = await api(env, { method: 'POST', path: '/api/rooms', body: { settings: engine.DEFAULT_SETTINGS }, ip: '10.0.0.7' });
  assert.equal(missingPin.status, 400);
  assert.equal(missingPin.body.code, 'VALIDATION');
  const badPin = await api(env, { method: 'POST', path: '/api/rooms', body: { settings: engine.DEFAULT_SETTINGS, stagePin: '12ab' }, ip: '10.0.0.7' });
  assert.equal(badPin.status, 400);
  assert.equal(badPin.body.code, 'VALIDATION');
  const shortPin = await api(env, { method: 'POST', path: '/api/rooms', body: { settings: engine.DEFAULT_SETTINGS, stagePin: '123' }, ip: '10.0.0.7' });
  assert.equal(shortPin.status, 400);
  assert.equal(shortPin.body.code, 'VALIDATION');

  // 單 IP 建房限制：10 分鐘 10 次
  for (let i = 0; i < 10; i++) {
    await createRoom(env, undefined, '10.0.0.50');
  }
  const limited = await api(env, { method: 'POST', path: '/api/rooms', body: {}, ip: '10.0.0.50' });
  assert.equal(limited.status, 429);
  assert.equal(limited.body.code, 'RATE_LIMITED');
  assert.ok(Number(limited.headers['Retry-After']) >= 1);
  // 其他 IP 不受影響（仍需帶舞台 PIN）
  const other = await api(env, { method: 'POST', path: '/api/rooms', body: { stagePin: '1357' }, ip: '10.0.0.51' });
  assert.equal(other.status, 201);
  assert.equal(other.body.stagePin, '1357');
});

test('REST API：完整遊玩流程（建房 → 加入 → 設定 → 開始 → 抽號 → 標記 → BINGO → 輪詢 → 匯出）', async () => {
  const env = makeCloud();
  const room = await createRoom(env, { gridSize: 3, numberRange: 75, winCondition: 'lines', targetLines: 1, maxPlayers: 10, maxWinners: 5 });
  const roomId = room.roomId;
  const host = { 'x-host-token': room.hostToken };

  // 公開資訊
  const pub = await api(env, { path: `/api/rooms/${roomId}/public` });
  assert.equal(pub.status, 200);
  assert.equal(pub.body.room.status, 'lobby');
  assert.equal(pub.body.room.settings.gridSize, 3);

  // 未帶主持權杖不可讀取主持快照或匯出
  assert.equal((await api(env, { path: `/api/rooms/${roomId}` })).status, 401);
  assert.equal((await api(env, { path: '/api/export/results', query: { roomId } })).status, 401);

  // 玩家加入
  const join = await api(env, { method: 'POST', path: `/api/rooms/${roomId}/join`, body: { nickname: '陳大文' } });
  assert.equal(join.status, 200);
  assert.ok(join.body.playerId && join.body.playerSecret);
  assert.equal(join.body.snapshot.role, 'player');
  assert.equal(join.body.snapshot.you.card, null, '大廳階段先不發卡');
  const { playerId, playerSecret } = join.body;
  const joinSeq = join.body.snapshot.seq;

  // 暱稱重複
  const dup = await api(env, { method: 'POST', path: `/api/rooms/${roomId}/join`, body: { nickname: '陳大文' } });
  assert.equal(dup.status, 409);
  assert.equal(dup.body.code, 'NICKNAME_TAKEN');

  // 大廳更新設定（PATCH，僅大廳）
  const patch = await api(env, {
    method: 'PATCH',
    path: `/api/rooms/${roomId}/settings`,
    headers: host,
    body: { settings: { maxWinners: 2 } },
  });
  assert.equal(patch.status, 200);
  assert.equal(patch.body.snapshot.settings.maxWinners, 2);
  assert.equal(patch.body.snapshot.settings.gridSize, 3);

  // 開始遊戲
  const start = await api(env, { method: 'POST', path: `/api/rooms/${roomId}/start`, headers: host });
  assert.equal(start.status, 200);
  assert.equal(start.body.snapshot.status, 'playing');
  // 開始遊戲後玩家輪詢才取得卡片
  const pollStarted = await api(env, { path: `/api/rooms/${roomId}/poll`, query: { playerId, playerSecret, lastSeq: String(joinSeq) } });
  assert.equal(pollStarted.status, 200);
  assert.equal(pollStarted.body.snapshot.you.card.length, 3);
  assert.equal(pollStarted.body.snapshot.you.cardReady, true);
  const card = pollStarted.body.snapshot.you.card;

  // 開始後不可加入、不可改設定
  const late = await api(env, { method: 'POST', path: `/api/rooms/${roomId}/join`, body: { nickname: '遲到' } });
  assert.equal(late.status, 409);
  assert.equal(late.body.code, 'NOT_LOBBY');
  const patch2 = await api(env, { method: 'PATCH', path: `/api/rooms/${roomId}/settings`, headers: host, body: { settings: { maxWinners: 1 } } });
  assert.equal(patch2.status, 409);
  assert.equal(patch2.body.code, 'NOT_LOBBY');

  // 抽號（帶 drawId 防連點）直到第一列 3 個號碼都被抽出
  const row0 = [card[0][0], card[0][1], card[0][2]];
  let seqBeforeDraw = start.body.snapshot.seq;
  let draws = 0;
  while (true) {
    const drawId = `d-${draws}`;
    const d = await api(env, { method: 'POST', path: `/api/rooms/${roomId}/draw`, headers: host, body: { drawId } });
    assert.equal(d.status, 200, JSON.stringify(d.body));
    draws++;
    if (draws === 1) {
      const again = await api(env, { method: 'POST', path: `/api/rooms/${roomId}/draw`, headers: host, body: { drawId } });
      assert.equal(again.body.duplicate, true, '同一 drawId 不重複抽號');
      assert.equal(again.body.snapshot.drawnCount, 1);
    }
    if (row0.every((n) => d.body.snapshot.drawnNumbers.includes(n))) break;
    assert.ok(draws < 75, '應可在 75 次內抽到第一列號碼');
  }

  // 抽取後主持輪詢（lastSeq 增量）
  const pollHost = await api(env, { path: `/api/rooms/${roomId}/poll`, query: { hostToken: room.hostToken, lastSeq: String(seqBeforeDraw) } });
  assert.equal(pollHost.status, 200);
  assert.equal(pollHost.body.role, 'host');
  assert.ok(pollHost.body.events.some((e) => e.type === 'number:drawn'));
  const drawnEvents = pollHost.body.events.filter((e) => e.type === 'number:drawn');
  // 同 drawId 的重送不應產生額外事件
  assert.equal(drawnEvents.length, draws);
  assert.ok(drawnEvents.every((e) => e.payload.revealInMs >= 0 && e.payload.revealInMs <= 1600));
  assert.ok(drawnEvents.every((e) => typeof e.payload.revealAt === 'string' && typeof e.payload.serverNow === 'string'));
  const feedDrawEvents = pollHost.body.events.filter((e) => e.type === 'feed:event' && e.payload.type === 'draw');
  assert.ok(feedDrawEvents.length > 0);
  assert.ok(feedDrawEvents.every((e) => !('number' in e.payload.payload)), 'feed 事件不含抽出號碼');
  assert.ok(pollHost.body.snapshot.feed.filter((e) => e.type === 'draw').every((e) => !('number' in e.payload)));
  assert.ok(pollHost.body.events.every((e) => e.seq > seqBeforeDraw));
  const seqAfterDraws = pollHost.body.seq;
  const pollHostEmpty = await api(env, { path: `/api/rooms/${roomId}/poll`, query: { hostToken: room.hostToken, lastSeq: String(seqAfterDraws) } });
  assert.equal(pollHostEmpty.body.events.length, 0);

  // 玩家標記：不在卡片上的號碼 → 400 NOT_ON_CARD；卡片上但尚未抽出的號碼 → 409 NOT_DRAWN
  const notOnCard = Array.from({ length: 75 }, (_, i) => i + 1).find((n) => !engine.getCardNumbers(card).includes(n));
  const badCard = await api(env, { method: 'POST', path: `/api/rooms/${roomId}/mark`, body: { playerId, playerSecret, number: notOnCard } });
  assert.equal(badCard.status, 400);
  assert.equal(badCard.body.code, 'NOT_ON_CARD');
  const drawnSetAfterDraws = new Set(pollHost.body.snapshot.drawnNumbers);
  const notDrawn = engine.getCardNumbers(card).find((n) => !drawnSetAfterDraws.has(n));
  if (notDrawn !== undefined) {
    const badMark = await api(env, { method: 'POST', path: `/api/rooms/${roomId}/mark`, body: { playerId, playerSecret, number: notDrawn } });
    assert.equal(badMark.status, 409);
    assert.equal(badMark.body.code, 'NOT_DRAWN');
  }
  // 未加入者不可標記
  const noAuth = await api(env, { method: 'POST', path: `/api/rooms/${roomId}/mark`, body: { playerId: 'p_x', playerSecret: 'nope', number: row0[0] } });
  assert.equal(noAuth.status, 409);
  assert.equal(noAuth.body.code, 'STALE_SESSION');

  // 標記第一列 → 第 3 格 eligible
  for (let i = 0; i < 3; i++) {
    const m = await api(env, { method: 'POST', path: `/api/rooms/${roomId}/mark`, body: { playerId, playerSecret, number: row0[i] } });
    assert.equal(m.status, 200, JSON.stringify(m.body));
    if (i === 1) {
      assert.equal(m.body.listen, true, '標記 2 格後聽牌');
      assert.equal(m.body.eligible, false);
      assert.equal(m.body.player.listen, true);
    }
    if (i === 2) {
      assert.equal(m.body.eligible, true);
      assert.equal(m.body.player.linesCompleted, 1);
      assert.equal(m.body.player.status, 'listen', '達標未按 BINGO 仍不算中獎，但視為聽牌');
      assert.equal(m.body.player.listen, true);
      assert.equal(m.body.player.eligible, true);
    }
  }

  // 輪詢玩家：應看到 listen feed
  const pollPlayer = await api(env, {
    path: `/api/rooms/${roomId}/poll`,
    query: { playerId, playerSecret, lastSeq: String(seqBeforeDraw) },
  });
  assert.equal(pollPlayer.status, 200);
  assert.equal(pollPlayer.body.role, 'player');
  assert.ok(pollPlayer.body.events.some((e) => e.type === 'feed:event' && e.payload.type === 'listen'));
  assert.equal(pollPlayer.body.snapshot.you.eligible, true);

  // 按下 BINGO
  const claim = await api(env, { method: 'POST', path: `/api/rooms/${roomId}/claim`, body: { playerId, playerSecret, claimId: 'claim-abc' } });
  assert.equal(claim.status, 200, JSON.stringify(claim.body));
  assert.equal(claim.body.bingoOrder, 1);
  assert.equal(claim.body.ended, true, '唯一玩家中獎即所有玩家已中獎，強制結束遊戲');
  assert.equal(claim.body.snapshot.endReason, 'all_winners');
  assert.equal(claim.body.player.status, 'bingo');
  // 幂等重送
  const claimAgain = await api(env, { method: 'POST', path: `/api/rooms/${roomId}/claim`, body: { playerId, playerSecret, claimId: 'claim-abc' } });
  assert.equal(claimAgain.status, 200);
  assert.equal(claimAgain.body.duplicate, true);
  assert.equal(claimAgain.body.bingoOrder, 1);
  // 不同 claimId → 409
  const claimOther = await api(env, { method: 'POST', path: `/api/rooms/${roomId}/claim`, body: { playerId, playerSecret, claimId: 'claim-xyz' } });
  assert.equal(claimOther.status, 409);
  assert.equal(claimOther.body.code, 'ALREADY_BINGO');

  // 主持快照
  const snap = await api(env, { path: `/api/rooms/${roomId}`, headers: host });
  assert.equal(snap.status, 200);
  assert.equal(snap.body.snapshot.status, 'ended');
  assert.equal(snap.body.snapshot.endReason, 'all_winners');
  assert.equal(snap.body.snapshot.winnersCount, 1);
  assert.equal(snap.body.snapshot.winners[0].nickname, '陳大文');
  assert.ok(snap.body.snapshot.feed.some((e) => e.type === 'bingo' && e.payload.message === '陳大文：BINGO!!!'));

  // 輪詢主持：bingo feed
  const pollBingo = await api(env, { path: `/api/rooms/${roomId}/poll`, query: { hostToken: room.hostToken, lastSeq: String(seqAfterDraws) } });
  assert.ok(pollBingo.body.events.some((e) => e.type === 'feed:event' && e.payload.type === 'bingo'));

  // 匯出 Excel
  const exp = await api(env, { path: '/api/export/results', query: { roomId }, headers: host });
  assert.equal(exp.status, 200);
  assert.ok(Buffer.isBuffer(exp.body));
  assert.equal(exp.body.subarray(0, 2).toString('utf8'), 'PK');
  assert.equal(exp.headers['Content-Type'], 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  assert.match(exp.headers['Content-Disposition'], new RegExp(`attachment; filename="bingo-results-${roomId}-R1\\.xlsx"`));
  assert.equal(Number(exp.headers['Content-Length']), exp.body.length);

  // 已因全員中獎而結束，主持人不可重複結束
  const end = await api(env, { method: 'POST', path: `/api/rooms/${roomId}/end`, headers: host });
  assert.equal(end.status, 409);
  assert.equal(end.body.code, 'GAME_ENDED');

  // 玩家輪詢看到結束事件
  const pollEnd = await api(env, { path: `/api/rooms/${roomId}/poll`, query: { playerId, playerSecret, lastSeq: String(seqAfterDraws) } });
  const endedEv = pollEnd.body.events.find((e) => e.type === 'game:ended');
  assert.ok(endedEv);
  assert.equal(endedEv.payload.reason, 'all_winners');
  assert.equal(endedEv.payload.message, '遊戲結束');
  assert.equal(endedEv.payload.winners[0].nickname, '陳大文');
  assert.equal(pollEnd.body.snapshot.endReason, 'all_winners');

  // 重置：round 2、玩家憑證失效
  const reset = await api(env, { method: 'POST', path: `/api/rooms/${roomId}/reset`, headers: host });
  assert.equal(reset.status, 200);
  assert.equal(reset.body.snapshot.roundNo, 2);
  assert.equal(reset.body.snapshot.status, 'lobby');
  const stale = await api(env, { path: `/api/rooms/${roomId}/poll`, query: { playerId, playerSecret, lastSeq: '0' } });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'STALE_SESSION');
  // 匯出包含歷史局數
  const exp2 = await api(env, { path: '/api/export/results', query: { roomId }, headers: host });
  assert.equal(exp2.status, 200);
});

test('REST API：舞台觀眾模式（X-Stage-Pin 讀取快照／輪詢、不可操作遊戲、主持可變更 PIN 並限制猜測）', async () => {
  const env = makeCloud();
  const room = await createRoom(env, { gridSize: 3, numberRange: 75, winCondition: 'lines', targetLines: 1, maxPlayers: 10, maxWinners: 5 });
  const roomId = room.roomId;
  const host = { 'x-host-token': room.hostToken };
  assert.equal(room.stagePin, '2468', '建房回傳舞台觀眾 PIN');
  const stage = { 'x-stage-pin': room.stagePin };

  const join = await api(env, { method: 'POST', path: `/api/rooms/${roomId}/join`, body: { nickname: '甲' } });
  assert.equal(join.status, 200);
  await api(env, { method: 'POST', path: `/api/rooms/${roomId}/start`, headers: host });

  // 無 PIN／錯 PIN／格式錯誤／拿主持權杖當 PIN 皆不可讀取舞台快照
  const noPin = await api(env, { path: `/api/rooms/${roomId}/stage` });
  assert.equal(noPin.status, 401);
  assert.equal(noPin.body.code, 'BAD_STAGE_PIN');
  assert.equal((await api(env, { path: `/api/rooms/${roomId}/stage`, headers: { 'x-stage-pin': '0000' } })).status, 401);
  assert.equal((await api(env, { path: `/api/rooms/${roomId}/stage`, headers: { 'x-stage-pin': '12' } })).status, 401);
  assert.equal((await api(env, { path: `/api/rooms/${roomId}/stage`, headers: { 'x-stage-pin': room.hostToken } })).status, 401);
  const stageSnap = await api(env, { path: `/api/rooms/${roomId}/stage`, headers: stage });
  assert.equal(stageSnap.status, 200);
  assert.equal(stageSnap.body.snapshot.role, 'stage');
  assert.match(stageSnap.body.joinUrl, new RegExp(`/play\\?room=${roomId}$`), '舞台快照附帶正確的加入連結');
  assert.equal(stageSnap.body.snapshot.playersCount, 1);
  assert.equal('players' in stageSnap.body.snapshot, false);
  assert.equal('hostTokenHash' in stageSnap.body.snapshot, false);
  assert.equal('stagePinHash' in stageSnap.body.snapshot, false);
  assert.equal(JSON.stringify(stageSnap.body).includes(room.stagePin), false, '快照不回傳舞台 PIN');

  // 舞台端可用 PIN 取得加入 QR Code（不需主持權杖）；錯 PIN 不可取得
  const stageQr = await api(env, { path: `/api/rooms/${roomId}/qr`, headers: stage });
  assert.equal(stageQr.status, 200);
  assert.equal(stageQr.body.ok, true);
  assert.ok(stageQr.body.dataUrl.startsWith('data:image/png;base64,'));
  assert.match(stageQr.body.joinUrl, new RegExp(`/play\\?room=${roomId}$`));
  const wrongStageQr = await api(env, { path: `/api/rooms/${roomId}/qr`, headers: { 'x-stage-pin': '0000' } });
  assert.equal(wrongStageQr.status, 401);
  assert.equal(wrongStageQr.body.code, 'BAD_STAGE_PIN');
  assert.equal((await api(env, { path: `/api/rooms/${roomId}/qr` })).status, 401);

  // 抽號後舞台輪詢可取得同一個 number:drawn 與 pendingDraw
  const draw = await api(env, { method: 'POST', path: `/api/rooms/${roomId}/draw`, headers: host, body: { drawId: 'stage-d1' } });
  assert.equal(draw.status, 200);
  const pollStage = await api(env, { path: `/api/rooms/${roomId}/poll`, query: { lastSeq: '0' }, headers: stage });
  assert.equal(pollStage.status, 200);
  assert.equal(pollStage.body.role, 'stage');
  const ev = pollStage.body.events.find((e) => e.type === 'number:drawn');
  assert.ok(ev);
  assert.equal(ev.payload.number, draw.body.number);
  assert.equal(pollStage.body.snapshot.pendingDraw.revealAt, ev.payload.revealAt);
  assert.equal(pollStage.body.snapshot.pendingDraw.revealAt, draw.body.snapshot.pendingDraw.revealAt);

  // 舞台 PIN 不可執行主持操作
  const forbidden = await api(env, { method: 'POST', path: `/api/rooms/${roomId}/draw`, headers: stage, body: { drawId: 'stage-hack' } });
  assert.equal(forbidden.status, 401);
  assert.equal(forbidden.body.code, 'BAD_HOST_TOKEN');
  const forbiddenReset = await api(env, { method: 'POST', path: `/api/rooms/${roomId}/reset`, headers: stage, body: {} });
  assert.equal(forbiddenReset.status, 401);
  assert.equal(forbiddenReset.body.code, 'BAD_HOST_TOKEN');

  // 舞台 PIN 不可用來變更 PIN；主持可變更並讓舊 PIN 失效
  const rotateBad = await api(env, { method: 'POST', path: `/api/rooms/${roomId}/stage-pin`, headers: stage, body: { pin: '1357' } });
  assert.equal(rotateBad.status, 401);
  assert.equal(rotateBad.body.code, 'BAD_HOST_TOKEN');
  const badNewPin = await api(env, { method: 'POST', path: `/api/rooms/${roomId}/stage-pin`, headers: host, body: { pin: '12' } });
  assert.equal(badNewPin.status, 400);
  assert.equal(badNewPin.body.code, 'VALIDATION');
  const rotate = await api(env, { method: 'POST', path: `/api/rooms/${roomId}/stage-pin`, headers: host, body: { pin: '1357' } });
  assert.equal(rotate.status, 200);
  assert.equal(rotate.body.stagePin, '1357');
  const oldStage = await api(env, { path: `/api/rooms/${roomId}/stage`, headers: stage });
  assert.equal(oldStage.status, 401);
  assert.equal(oldStage.body.code, 'BAD_STAGE_PIN');
  const newStage = { 'x-stage-pin': rotate.body.stagePin };
  assert.equal((await api(env, { path: `/api/rooms/${roomId}/stage`, headers: newStage })).status, 200);
  assert.equal((await api(env, { path: `/api/rooms/${roomId}/poll`, headers: newStage })).body.role, 'stage');

  // 4 位數 PIN 空間小：同一房同一 IP 錯誤嘗試過多會被限流
  env.rateLimiter.now = () => 1_700_000_000_000;
  const bruteIp = '203.0.113.99';
  for (let i = 0; i < LIMITS.stageFailPerMinute; i++) {
    const wrong = await api(env, { path: `/api/rooms/${roomId}/stage`, headers: { 'x-stage-pin': '0000' }, ip: bruteIp });
    assert.equal(wrong.status, 401, `第 ${i + 1} 次錯誤 PIN 應回 401`);
  }
  const blocked = await api(env, { path: `/api/rooms/${roomId}/stage`, headers: { 'x-stage-pin': '0000' }, ip: bruteIp });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.body.code, 'RATE_LIMITED');
});

test('REST API：場地共用 IP 不互相排擠（輪詢／玩家操作依憑證限流、header 憑證、health 後端資訊）', async () => {
  const env = makeCloud();
  const sharedIp = '203.0.113.7'; // 模擬餐廳／辦公室 Wi-Fi 的單一對外 IP
  const room = await createRoom(env, { maxPlayers: 20, maxWinners: 5 }, sharedIp);
  const roomId = room.roomId;

  const joinA = await api(env, { method: 'POST', path: `/api/rooms/${roomId}/join`, body: { nickname: '甲' }, ip: sharedIp });
  const joinB = await api(env, { method: 'POST', path: `/api/rooms/${roomId}/join`, body: { nickname: '乙' }, ip: sharedIp });
  assert.equal(joinA.status, 200);
  assert.equal(joinB.status, 200);
  const a = joinA.body;
  const b = joinB.body;

  // 免憑證唯讀端點（加入前每 3 秒輪詢 public）不受單 IP 限制
  for (let i = 0; i < LIMITS.apiPerMinute + 50; i++) {
    const pub = await api(env, { path: `/api/rooms/${roomId}/public`, ip: sharedIp });
    assert.equal(pub.status, 200);
  }

  // 玩家 A 以標頭帶憑證輪詢（不放在 URL query）：180 次內全部成功，第 181 次才 429
  const pollA = () => api(env, {
    path: `/api/rooms/${roomId}/poll`,
    query: { lastSeq: '0' },
    headers: { 'x-player-id': a.playerId, 'x-player-secret': a.playerSecret },
    ip: sharedIp,
  });
  const pollCountBefore = env.rateLimiter.mem.size; // 僅確認限流器有被使用
  for (let i = 0; i < LIMITS.pollPerMinute; i++) {
    const res = await pollA();
    assert.equal(res.status, 200, `第 ${i + 1} 次輪詢應成功`);
    assert.equal(res.body.role, 'player');
    if (i === 0) assert.equal(res.body.snapshot.you.nickname, '甲');
  }
  const overA = await pollA();
  assert.equal(overA.status, 429);
  assert.equal(overA.body.code, 'RATE_LIMITED');
  assert.ok(Number(overA.headers['Retry-After']) >= 1);
  assert.ok(env.rateLimiter.mem.size >= pollCountBefore);

  // 同一 IP 的玩家 B 仍有自己的輪詢額度；主持憑證也各自獨立
  const pollBSameIp = await api(env, {
    path: `/api/rooms/${roomId}/poll`,
    query: { lastSeq: '0' },
    headers: { 'x-player-id': b.playerId, 'x-player-secret': b.playerSecret },
    ip: sharedIp,
  });
  assert.equal(pollBSameIp.status, 200);
  assert.equal(pollBSameIp.body.snapshot.you.nickname, '乙');
  const hostPoll = await api(env, {
    path: `/api/rooms/${roomId}/poll`,
    query: { lastSeq: '0' },
    headers: { 'x-host-token': room.hostToken },
    ip: sharedIp,
  });
  assert.equal(hostPoll.status, 200);
  assert.equal(hostPoll.body.role, 'host');

  // 玩家 mark 依玩家憑證限流（未抽出的號碼回 409，但仍計入次數）；不影響同 IP 的其他玩家
  const markA = () => api(env, {
    method: 'POST',
    path: `/api/rooms/${roomId}/mark`,
    body: { playerId: a.playerId, playerSecret: a.playerSecret, number: 1 },
    ip: sharedIp,
  });
  for (let i = 0; i < LIMITS.playerPerMinute; i++) {
    const res = await markA();
    assert.notEqual(res.status, 429, `第 ${i + 1} 次標記不應被限流`);
    assert.equal(res.status, 409);
  }
  assert.equal((await markA()).status, 429);
  const markB = await api(env, {
    method: 'POST',
    path: `/api/rooms/${roomId}/mark`,
    body: { playerId: b.playerId, playerSecret: b.playerSecret, number: 1 },
    ip: sharedIp,
  });
  assert.equal(markB.status, 409, '玩家 B 不受玩家 A 的額度影響');

  // 錯誤的 header 憑證不可通過
  const badHeaderPoll = await api(env, {
    path: `/api/rooms/${roomId}/poll`,
    headers: { 'x-player-id': a.playerId, 'x-player-secret': 'wrong' },
    ip: sharedIp,
  });
  assert.equal(badHeaderPoll.status, 401);
  assert.equal(badHeaderPoll.body.code, 'BAD_CREDENTIALS');

  // health 揭露儲存後端是否持久化
  const health = await api(env, { path: '/api/health' });
  assert.equal(health.status, 200);
  assert.equal(health.body.storage, 'memory');
  assert.equal(health.body.persistent, false);
  assert.ok(health.body.warning);
});

test('REST API：過期房間回 404；未知路徑 404；方法錯誤 405；家用模式固定 HOME', async () => {
  const env = makeCloud();
  const room = await createRoom(env);
  const host = { 'x-host-token': room.hostToken };
  // 讓底層文件立即過期
  const backendEntry = env.backend.map.get(`${ROOM_KEY_PREFIX}${room.roomId}`);
  backendEntry.expiresAt = Date.now() - 1;
  const gone = await api(env, { path: `/api/rooms/${room.roomId}`, headers: host });
  assert.equal(gone.status, 404);
  assert.equal(gone.body.code, 'ROOM_NOT_FOUND');
  assert.equal(env.backend.map.has(`${ROOM_KEY_PREFIX}${room.roomId}`), false, '過期房間被刪除');

  assert.equal((await api(env, { path: '/api/nope' })).status, 404);
  assert.equal((await api(env, { method: 'DELETE', path: '/api/config' })).status, 405);
  assert.equal((await api(env, { method: 'GET', path: '/api/rooms' })).status, 405);
  assert.equal((await api(env, { method: 'POST', path: '/api/rooms', body: '{bad json' })).status, 400);

  // 家用模式：POST /api/rooms 取得 HOME、固定權杖與舞台觀眾 PIN（不設 TTL、不受速率限制）
  const homeBackend = new MemoryCloudBackend();
  const homeStore = new CloudStore({ backend: homeBackend });
  const homeEnv = {
    service: new RoomService({ store: homeStore, mode: 'home' }),
    rateLimiter: new RateLimiter(),
    fixedRoom: { roomId: 'HOME', hostToken: 'home-token', stagePin: '4321' },
  };
  const created = await homeEnv.service.createRoom({ roomId: 'HOME', hostToken: 'home-token', stagePin: '4321', settings: engine.DEFAULT_SETTINGS, ttlSeconds: null });
  assert.equal(created.created, true);
  const homeCfg = await api(homeEnv, { path: '/api/config' });
  assert.equal(homeCfg.body.mode, 'home');
  assert.equal(homeCfg.body.realtime, 'ws');
  assert.equal(homeCfg.body.expiryHours, null);
  for (let i = 0; i < 15; i++) {
    const r = await api(homeEnv, { method: 'POST', path: '/api/rooms', body: {}, ip: '1.2.3.4' });
    assert.equal(r.status, 200);
    assert.equal(r.body.roomId, 'HOME');
    assert.equal(r.body.hostToken, 'home-token');
    assert.equal(r.body.stagePin, '4321');
    assert.equal(r.body.snapshot.expiresAt, null);
  }
  // 家用版舞台以 PIN 讀取
  const homeStage = await api(homeEnv, { path: '/api/rooms/HOME/stage', headers: { 'x-stage-pin': '4321' } });
  assert.equal(homeStage.status, 200);
  assert.equal(homeStage.body.snapshot.role, 'stage');
  assert.equal((await api(homeEnv, { path: '/api/rooms/HOME/stage', headers: { 'x-stage-pin': '0000' } })).status, 401);
  // 主持變更 PIN 後，POST /api/rooms 回傳新的 PIN
  const homeRotate = await api(homeEnv, { method: 'POST', path: '/api/rooms/HOME/stage-pin', headers: { 'x-host-token': 'home-token' }, body: { pin: '9876' } });
  assert.equal(homeRotate.status, 200);
  assert.equal(homeRotate.body.stagePin, '9876');
  const homeAgain = await api(homeEnv, { method: 'POST', path: '/api/rooms', body: {}, ip: '1.2.3.4' });
  assert.equal(homeAgain.body.stagePin, '9876');
  const homeExport = await api(homeEnv, { path: '/api/export/results', query: { roomId: 'HOME' }, headers: { 'x-host-token': 'home-token' } });
  assert.equal(homeExport.status, 200);
  assert.ok(Buffer.isBuffer(homeExport.body));
});
