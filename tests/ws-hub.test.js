'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');
const { createApp } = require('../server');

const silentLogger = { error() {}, warn() {}, log() {} };

function seededRng(seed = 777) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

async function startServer(t, seed, extraOptions = {}) {
  const app = createApp({ mode: 'home', dbPath: ':memory:', rng: seededRng(seed), logger: silentLogger, ...extraOptions });
  await app.start();
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const port = app.server.address().port;
  const clients = [];
  t.after(async () => {
    for (const c of clients) c.close();
    await new Promise((r) => setTimeout(r, 30));
    await app.close();
  });
  const connect = (url) => {
    const c = connectWs(url);
    clients.push(c);
    return c;
  };
  return {
    app,
    port,
    wsUrl: `ws://127.0.0.1:${port}/ws`,
    base: `http://127.0.0.1:${port}`,
    hostToken: app.getFixedRoom().hostToken,
    stagePin: app.getFixedRoom().stagePin,
    connect,
  };
}

function connectWs(url) {
  const ws = new WebSocket(url);
  const messages = [];
  const waiters = [];

  ws.on('message', (data) => {
    const msg = JSON.parse(data.toString('utf8'));
    messages.push(msg);
    for (let i = waiters.length - 1; i >= 0; i--) {
      const w = waiters[i];
      if (w.predicate(msg)) {
        waiters.splice(i, 1);
        clearTimeout(w.timer);
        w.resolve(msg);
      }
    }
  });

  const client = {
    ws,
    messages,
    opened: new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    }),
    send(type, roomId, payload = {}) {
      ws.send(JSON.stringify({ type, roomId, seq: 0, payload }));
    },
    waitFor(predicate, { timeout = 3000 } = {}) {
      const found = messages.find(predicate);
      if (found) return Promise.resolve(found);
      const callsite = new Error('callsite').stack.split('\n').slice(2, 4).join(' | ');
      return new Promise((resolve, reject) => {
        const w = { predicate, resolve };
        w.timer = setTimeout(() => {
          const i = waiters.indexOf(w);
          if (i >= 0) waiters.splice(i, 1);
          reject(new Error(`等待訊息逾時（${callsite}）；已收到：${JSON.stringify(messages)}`));
        }, timeout);
        waiters.push(w);
      });
    },
    clear() {
      messages.length = 0;
    },
    close() {
      try { ws.terminate(); } catch (_) { /* ignore */ }
    },
  };
  return client;
}

test('WebSocket 完整流程：主持認證、玩家加入、開始、抽號、標記、BINGO、結束、重置', async (t) => {
  const { wsUrl, hostToken, connect } = await startServer(t, 424242);

  const host = connect(wsUrl);
  const player = connect(wsUrl);
  await Promise.all([host.opened, player.opened]);

  // 主持認證
  host.send('host:auth', 'HOME', { hostToken: 'wrong-token' });
  const badAuth = await host.waitFor((m) => m.type === 'error');
  assert.equal(badAuth.payload.code, 'BAD_HOST_TOKEN');
  host.clear();
  host.send('host:auth', 'HOME', { hostToken, lastSeq: 0 });
  const hostSnap = await host.waitFor((m) => m.type === 'room:snapshot');
  assert.equal(hostSnap.payload.role, 'host');
  assert.equal(hostSnap.payload.status, 'lobby');

  // 未加入前不可操作
  player.send('game:start', 'HOME', {});
  const err = await player.waitFor((m) => m.type === 'error');
  assert.equal(err.payload.code, 'FORBIDDEN');

  // 玩家加入
  player.clear();
  host.clear();
  player.send('player:join', 'HOME', { nickname: '陳大文' });
  const joinSnap = await player.waitFor((m) => m.type === 'room:snapshot');
  assert.ok(joinSnap.payload.you);
  assert.equal(joinSnap.payload.you.nickname, '陳大文');
  assert.equal(joinSnap.payload.you.card, null, '大廳階段不發卡');
  assert.equal(joinSnap.payload.you.cardReady, false);
  // 新加入的 snapshot 附帶一次性憑證（供玩家存入 localStorage 以便重連）
  assert.ok(joinSnap.payload.credentials && joinSnap.payload.credentials.playerId);
  assert.ok(joinSnap.payload.credentials.playerSecret);
  // 暱稱重複：保持連線、回 error
  const player2 = connect(wsUrl);
  await player2.opened;
  player2.send('player:join', 'HOME', { nickname: '陳大文' });
  const dupErr = await player2.waitFor((m) => m.type === 'error');
  assert.equal(dupErr.payload.code, 'NICKNAME_TAKEN');

  // 主持收到名單更新與加入 feed（注意 join 後 feed 可能先於 snapshot 抵達，因此合併等待）
  const hostJoinSnap = await host.waitFor((m) => m.type === 'room:snapshot' && m.payload.playersCount === 1);
  assert.equal(hostJoinSnap.payload.players[0].nickname, '陳大文');
  assert.ok(host.messages.some((m) => m.type === 'feed:event' && m.payload.type === 'join'));

  // 主持開始遊戲
  host.clear();
  player.clear();
  host.send('game:start', 'HOME', {});
  const startedHost = await host.waitFor((m) => m.type === 'room:snapshot' && m.payload.status === 'playing');
  assert.equal(startedHost.payload.status, 'playing');
  const startedPlayer = await player.waitFor((m) => m.type === 'room:snapshot' && m.payload.status === 'playing');
  assert.equal(startedPlayer.payload.you.status, 'active');
  assert.equal(startedPlayer.payload.you.card.length, 5, '開始遊戲時才發放卡片');
  assert.equal(startedPlayer.payload.you.card[2][2], 'FREE');
  const card = startedPlayer.payload.you.card;

  // 主持抽號直到玩家第一列 3 個號碼都出現
  const row0 = [...card[0]];
  const drawn = new Set();
  let drawIndex = 0;
  let lastDrawSeq = 0;
  while (!row0.every((n) => drawn.has(n))) {
    const drawId = `draw-${drawIndex++}`;
    host.send('game:draw', 'HOME', { drawId });
    const drawnMsg = await player.waitFor((m) => m.type === 'number:drawn' && m.seq > lastDrawSeq);
    lastDrawSeq = drawnMsg.seq;
    drawn.add(drawnMsg.payload.number);
    assert.ok(drawIndex < 75, '應可在 75 次內抽到第一列號碼');
  }
  // 同一 drawId 重送：不應新增事件
  const hostSeqBefore = host.messages[host.messages.length - 1].seq;
  const drawsBefore = player.messages.filter((m) => m.type === 'number:drawn').length;
  host.send('game:draw', 'HOME', { drawId: `draw-${drawIndex - 1}` });
  await host.waitFor((m) => m.type === 'room:snapshot' && m.seq >= hostSeqBefore);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(player.messages.filter((m) => m.type === 'number:drawn').length, drawsBefore, '重複 drawId 不重播');

  // 玩家標記 5×5 第一列：前 3 格未聽牌；第 4 格 → 只差 1 格 → 聽牌 feed；第 5 格 → eligible
  player.clear();
  for (let i = 0; i < 3; i++) {
    player.send('card:mark', 'HOME', { number: row0[i] });
    const s = await player.waitFor((m) => m.type === 'player:state' && m.payload.you.marked.length === i + 1);
    assert.equal(s.payload.you.listen, false);
  }
  const s3 = player.messages.find((m) => m.type === 'player:state' && m.payload.you.marked.length === 3);
  assert.equal(s3.payload.you.listen, false);

  player.clear();
  player.send('card:mark', 'HOME', { number: row0[3] });
  let state = await player.waitFor((m) => m.type === 'player:state');
  assert.equal(state.payload.you.listen, true);
  const listenFeed = await player.waitFor((m) => m.type === 'feed:event' && m.payload.type === 'listen');
  assert.equal(listenFeed.payload.payload.nickname, '陳大文');
  const hostListenFeed = await host.waitFor((m) => m.type === 'feed:event' && m.payload.type === 'listen');
  assert.equal(hostListenFeed.payload.payload.nickname, '陳大文');

  // 未達標不可 BINGO
  player.clear();
  player.send('player:claim_bingo', 'HOME', { claimId: 'claim-1' });
  const notEligible = await player.waitFor((m) => m.type === 'error');
  assert.equal(notEligible.payload.code, 'NOT_ELIGIBLE');
  assert.equal(notEligible.payload.requestType, 'player:claim_bingo');

  player.clear();
  player.send('card:mark', 'HOME', { number: row0[4] });
  state = await player.waitFor((m) => m.type === 'player:state');
  assert.equal(state.payload.you.eligible, true);
  assert.equal(state.payload.you.status, 'listen', '達標未按 BINGO 仍視為聽牌');
  assert.equal(state.payload.you.listen, true);
  const eligibleMsg = await player.waitFor((m) => m.type === 'bingo:eligible');
  assert.equal(eligibleMsg.payload.winCondition, 'lines');

  // 重複標記：幂等成功
  player.clear();
  player.send('card:mark', 'HOME', { number: row0[4] });
  state = await player.waitFor((m) => m.type === 'player:state');
  assert.equal(state.payload.you.eligible, true);

  // 按下 BINGO → feed bingo、主持名單更新、玩家狀態更新
  player.clear();
  player.send('player:claim_bingo', 'HOME', { claimId: 'claim-1' });
  const bingoFeed = await player.waitFor((m) => m.type === 'feed:event' && m.payload.type === 'bingo');
  assert.equal(bingoFeed.payload.payload.message, '陳大文：BINGO!!!');
  assert.equal(bingoFeed.payload.payload.bingoOrder, 1);
  const bingoState = await player.waitFor((m) => m.type === 'player:state' && m.payload.you.status === 'bingo');
  assert.equal(bingoState.payload.you.bingoOrder, 1);
  assert.equal(bingoState.payload.winnersCount, 1);
  const hostWinnerSnap = await host.waitFor((m) => m.type === 'room:snapshot' && m.payload.winnersCount === 1);
  assert.equal(hostWinnerSnap.payload.winners[0].nickname, '陳大文');

  // 同一 claimId 重送：幂等，不重播 bingo feed
  const bingosBefore = player.messages.filter((m) => m.type === 'feed:event' && m.payload.type === 'bingo').length;
  player.send('player:claim_bingo', 'HOME', { claimId: 'claim-1' });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(player.messages.filter((m) => m.type === 'feed:event' && m.payload.type === 'bingo').length, bingosBefore);

  // 唯一玩家中獎 → 所有玩家已中獎，強制結束遊戲
  const ended = await player.waitFor((m) => m.type === 'game:ended');
  assert.equal(ended.payload.reason, 'all_winners');
  assert.equal(ended.payload.message, '遊戲結束');
  assert.equal(ended.payload.winners[0].nickname, '陳大文');

  // 重置：玩家收到 needsRejoin 快照
  player.clear();
  host.send('game:reset', 'HOME', {});
  const resetSnap = await player.waitFor((m) => m.type === 'room:snapshot' && m.payload.needsRejoin === true);
  assert.equal(resetSnap.payload.status, 'lobby');
  assert.equal(resetSnap.payload.roundNo, 2);
  assert.equal(resetSnap.payload.you, null);

  // 重置後同一條 socket 可直接重新加入
  player.clear();
  player.send('player:join', 'HOME', { nickname: '新玩家' });
  const rejoinSnap = await player.waitFor((m) => m.type === 'room:snapshot');
  assert.equal(rejoinSnap.payload.you.nickname, '新玩家');
  assert.equal(rejoinSnap.payload.roundNo, 2);
  assert.ok(rejoinSnap.payload.credentials && rejoinSnap.payload.credentials.playerSecret, '新加入會再獲發一次憑證');
});

test('WebSocket：玩家重連會取代舊連線（close 4001），host 以 lastSeq 可補事件', async (t) => {
  const { app, wsUrl, hostToken, connect } = await startServer(t, 99);

  const host = connect(wsUrl);
  const p1 = connect(wsUrl);
  await Promise.all([host.opened, p1.opened]);
  host.send('host:auth', 'HOME', { hostToken });
  await host.waitFor((m) => m.type === 'room:snapshot');

  // 直接透過 service 加入以取得 playerSecret（模擬玩家曾加入）
  const joined = await app.service.join('HOME', { nickname: '小美' });
  p1.send('player:join', 'HOME', { playerId: joined.playerId, playerSecret: joined.playerSecret, lastSeq: 0 });
  const snap = await p1.waitFor((m) => m.type === 'room:snapshot');
  assert.equal(snap.payload.you.nickname, '小美');
  assert.equal(snap.payload.credentials, undefined, '憑證重連不再回傳密鑰');

  // 第二條連線重連同一玩家 → 舊連線被關閉 4001
  const p2 = connect(wsUrl);
  await p2.opened;
  const closed = new Promise((resolve) => p1.ws.once('close', (code) => resolve(code)));
  p2.send('player:join', 'HOME', { playerId: joined.playerId, playerSecret: joined.playerSecret, lastSeq: 0 });
  const snap2 = await p2.waitFor((m) => m.type === 'room:snapshot');
  assert.equal(snap2.payload.credentials, undefined);
  assert.equal(await closed, 4001);

  // 主持畫面操作產生事件後，新連線 host 以 lastSeq 補齊
  await app.service.startGame('HOME', hostToken);
  const hostSeq = (await app.service.getHostSnapshot('HOME', hostToken)).seq;
  const d = await app.service.draw('HOME', hostToken, 'draw-x');
  assert.equal(d.res.duplicate, false);
  const host2 = connect(wsUrl);
  await host2.opened;
  host2.send('host:auth', 'HOME', { hostToken, lastSeq: hostSeq });
  await host2.waitFor((m) => m.type === 'room:snapshot');
  const missed = await host2.waitFor((m) => m.type === 'number:drawn');
  assert.equal(missed.payload.number, d.res.number);
  assert.ok(missed.payload.revealInMs >= 0 && missed.payload.revealInMs <= 1600);
  const drawFeed = await host2.waitFor((m) => m.type === 'feed:event' && m.payload.type === 'draw');
  assert.equal('number' in drawFeed.payload.payload, false, 'feed 事件不含抽出號碼');
  assert.ok(!('number' in (host2.messages.find((m) => m.type === 'room:snapshot').payload.feed.find((e) => e.type === 'draw').payload)));
});

test('WebSocket：兩個主持端收到同一抽號事件與 pendingDraw，可同步播放揭曉動畫', async (t) => {
  const { app, wsUrl, hostToken, connect } = await startServer(t, 707);
  const hostA = connect(wsUrl);
  const hostB = connect(wsUrl);
  await Promise.all([hostA.opened, hostB.opened]);
  hostA.send('host:auth', 'HOME', { hostToken });
  hostB.send('host:auth', 'HOME', { hostToken });
  await Promise.all([hostA.waitFor((m) => m.type === 'room:snapshot'), hostB.waitFor((m) => m.type === 'room:snapshot')]);

  await app.service.join('HOME', { nickname: '甲' });
  await app.service.startGame('HOME', hostToken);
  hostA.clear();
  hostB.clear();

  hostA.send('game:draw', 'HOME', { drawId: 'two-hosts-1' });
  const evA = await hostA.waitFor((m) => m.type === 'number:drawn');
  const evB = await hostB.waitFor((m) => m.type === 'number:drawn');
  assert.equal(evA.payload.number, evB.payload.number);
  assert.equal(evA.payload.drawIndex, evB.payload.drawIndex);
  assert.equal(evA.payload.revealAt, evB.payload.revealAt, '兩台主持端共用同一個揭曉截止時間');
  assert.ok(evA.payload.revealAt && evA.payload.serverNow);
  assert.ok(evA.payload.revealInMs >= 0 && evA.payload.revealInMs <= 1600);

  const snapB = await hostB.waitFor((m) => m.type === 'room:snapshot' && m.payload.drawnCount === 1);
  assert.ok(snapB.payload.pendingDraw, '抽號中的主持快照附帶 pendingDraw，前端可據此對齊動畫');
  assert.equal(snapB.payload.pendingDraw.number, evA.payload.number);
  assert.equal(snapB.payload.pendingDraw.revealAt, evA.payload.revealAt);
});

test('WebSocket：舞台觀眾 stage:auth（4 位 PIN）收到主持抽號事件與快照，且不可執行主持操作；PIN 變更後切斷舞台', async (t) => {
  const { app, base, wsUrl, hostToken, stagePin, connect } = await startServer(t, 808);
  const wrongPin = stagePin === '0000' ? '1111' : '0000';

  const stage = connect(wsUrl);
  await stage.opened;
  stage.send('stage:auth', 'HOME', { pin: wrongPin });
  const badStage = await stage.waitFor((m) => m.type === 'error');
  assert.equal(badStage.payload.code, 'BAD_STAGE_PIN');
  assert.equal(badStage.payload.requestType, 'stage:auth');

  stage.clear();
  stage.send('stage:auth', 'HOME', { pin: stagePin });
  const stageSnap = await stage.waitFor((m) => m.type === 'room:snapshot');
  assert.equal(stageSnap.payload.role, 'stage');
  assert.equal(stageSnap.payload.roomId, 'HOME');
  assert.equal('players' in stageSnap.payload, false, '舞台快照不含玩家名單／手牌');
  assert.equal('hostTokenHash' in stageSnap.payload, false);
  assert.equal('stagePinHash' in stageSnap.payload, false);
  assert.equal(JSON.stringify(stageSnap.payload).includes(stagePin), false, '舞台快照不回傳 PIN');

  // 舞台角色不可操作主持指令
  stage.send('game:draw', 'HOME', { drawId: 'stage-forbidden' });
  const forbidden = await stage.waitFor((m) => m.type === 'error');
  assert.equal(forbidden.payload.code, 'FORBIDDEN');
  assert.equal(forbidden.payload.requestType, 'game:draw');

  const host = connect(wsUrl);
  await host.opened;
  host.send('host:auth', 'HOME', { hostToken });
  await host.waitFor((m) => m.type === 'room:snapshot');

  await app.service.join('HOME', { nickname: '甲' });
  host.send('game:start', 'HOME', {});
  await stage.waitFor((m) => m.type === 'room:snapshot' && m.payload.status === 'playing');

  stage.clear();
  host.clear();
  host.send('game:draw', 'HOME', { drawId: 'stage-draw-1' });
  const hostEv = await host.waitFor((m) => m.type === 'number:drawn');
  const stageEv = await stage.waitFor((m) => m.type === 'number:drawn');
  assert.equal(stageEv.payload.number, hostEv.payload.number);
  assert.equal(stageEv.payload.drawIndex, hostEv.payload.drawIndex);
  assert.equal(stageEv.payload.revealAt, hostEv.payload.revealAt, '主持與舞台共用同一個揭曉截止時間');

  const stageDrawSnap = await stage.waitFor((m) => m.type === 'room:snapshot' && m.payload.drawnCount === 1);
  assert.equal(stageDrawSnap.payload.role, 'stage');
  assert.ok(stageDrawSnap.payload.pendingDraw);
  assert.equal(stageDrawSnap.payload.pendingDraw.number, hostEv.payload.number);
  assert.equal(stageDrawSnap.payload.pendingDraw.revealAt, hostEv.payload.revealAt);

  // 舞台以 lastSeq 重新認證可補齊事件
  const stage2 = connect(wsUrl);
  await stage2.opened;
  stage2.send('stage:auth', 'HOME', { pin: stagePin, lastSeq: hostEv.seq - 1 });
  await stage2.waitFor((m) => m.type === 'room:snapshot');
  const missed = await stage2.waitFor((m) => m.type === 'number:drawn');
  assert.equal(missed.payload.number, hostEv.payload.number);

  // 主持透過 REST 變更舞台 PIN：已連線舞台收到 4004 關閉，舊 PIN 失效、新 PIN 可重新觀看
  const newPin = stagePin === '1357' ? '2468' : '1357';
  const closed = new Promise((resolve) => stage.ws.once('close', (code) => resolve(code)));
  const badRotate = await fetch(`${base}/api/rooms/HOME/stage-pin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Stage-Pin': stagePin },
    body: JSON.stringify({ pin: newPin }),
  });
  assert.equal(badRotate.status, 401);
  const rotate = await fetch(`${base}/api/rooms/HOME/stage-pin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Host-Token': hostToken },
    body: JSON.stringify({ pin: newPin }),
  });
  assert.equal(rotate.status, 200);
  assert.equal((await rotate.json()).stagePin, newPin);
  const closeCode = await Promise.race([closed, new Promise((r) => setTimeout(() => r(-1), 2000))]);
  assert.equal(closeCode, 4004, 'PIN 變更後既有舞台連線應被切斷');
  assert.equal(app.getFixedRoom().stagePin, newPin, '家用版固定房間的 PIN 同步更新');

  const oldFetch = await fetch(`${base}/api/rooms/HOME/stage`, { headers: { 'X-Stage-Pin': stagePin } });
  assert.equal(oldFetch.status, 401);
  const newFetch = await fetch(`${base}/api/rooms/HOME/stage`, { headers: { 'X-Stage-Pin': newPin } });
  assert.equal(newFetch.status, 200);

  const stage3 = connect(wsUrl);
  await stage3.opened;
  stage3.send('stage:auth', 'HOME', { pin: newPin });
  const snap3 = await stage3.waitFor((m) => m.type === 'room:snapshot');
  assert.equal(snap3.payload.role, 'stage');
});

test('家用伺服器 HTTP：/api/config、/api/rooms 回 HOME 與 hostToken、QR 端點、匯出', async (t) => {
  const { app, base, hostToken } = await startServer(t, 1);

  const cfg = await (await fetch(`${base}/api/config`)).json();
  assert.equal(cfg.mode, 'home');
  assert.equal(cfg.realtime, 'ws');
  assert.equal(cfg.drawRevealMs, 1600, '前端與伺服器共用抽號揭曉時間');

  const created = await (await fetch(`${base}/api/rooms`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
  assert.equal(created.roomId, 'HOME');
  assert.equal(created.hostToken, hostToken);
  assert.match(created.stagePin, /^\d{4}$/, '家用版回傳 4 位舞台觀眾 PIN');
  assert.equal(created.expiresAt, null);
  const stageSnap = await (await fetch(`${base}/api/rooms/HOME/stage`, { headers: { 'X-Stage-Pin': created.stagePin } })).json();
  assert.equal(stageSnap.snapshot.role, 'stage');
  assert.match(stageSnap.joinUrl, /\/play\?room=HOME$/, '舞台登入回應附帶加入連結');
  const wrongStage = await fetch(`${base}/api/rooms/HOME/stage`, { headers: { 'X-Stage-Pin': created.stagePin === '0000' ? '1111' : '0000' } });
  assert.equal(wrongStage.status, 401);
  assert.equal((await wrongStage.json()).code, 'BAD_STAGE_PIN');
  // 舞台端可用 PIN 取得加入 QR Code（供舞台大廳顯示掃碼加入）
  const stageQr = await fetch(`${base}/api/rooms/HOME/qr`, { headers: { 'X-Stage-Pin': created.stagePin } });
  assert.equal(stageQr.status, 200);
  const stageQrBody = await stageQr.json();
  assert.ok(stageQrBody.dataUrl.startsWith('data:image/png;base64,'));
  assert.match(stageQrBody.joinUrl, /\/play\?room=HOME$/);

  // 靜態舞台頁
  const stagePage = await fetch(`${base}/stage?room=HOME`);
  assert.equal(stagePage.status, 200);
  assert.match(stagePage.headers.get('content-type') || '', /text\/html/);
  assert.match(await stagePage.text(), /舞台投影/);

  const qrNoAuth = await fetch(`${base}/api/rooms/HOME/qr`);
  assert.equal(qrNoAuth.status, 401);
  const qr = await (await fetch(`${base}/api/rooms/HOME/qr?hostToken=${encodeURIComponent(hostToken)}`)).json();
  assert.equal(qr.ok, true);
  assert.ok(qr.dataUrl.startsWith('data:image/png;base64,'));
  assert.match(qr.joinUrl, /\/play\?room=HOME$/);

  const expNoAuth = await fetch(`${base}/api/export/results?roomId=HOME`);
  assert.equal(expNoAuth.status, 401);
  const exp = await fetch(`${base}/api/export/results?roomId=HOME`, { headers: { 'X-Host-Token': hostToken } });
  assert.equal(exp.status, 200);
  assert.equal(Buffer.from(await exp.arrayBuffer()).subarray(0, 2).toString('utf8'), 'PK');

  // 靜態入口頁（若 public/index.html 已建立應回 200）
  const root = await fetch(`${base}/`);
  assert.ok([200, 404].includes(root.status));
  assert.ok(app);
});

test('家用伺服器 HTTP：LAN_ORIGIN 覆寫 localhost 開啟時的 QR Code 區網網址（容器化用）', async (t) => {
  const { base, hostToken, stagePin } = await startServer(t, 3, { env: { LAN_ORIGIN: 'http://192.168.50.10:3000/' } });
  const qr = await (await fetch(`${base}/api/rooms/HOME/qr`, { headers: { 'X-Host-Token': hostToken } })).json();
  assert.equal(qr.ok, true);
  assert.equal(qr.joinUrl, 'http://192.168.50.10:3000/play?room=HOME');
  // 舞台登入回應的加入連結也套用 LAN_ORIGIN（不依賴 QR 端點）
  const stageLogin = await (await fetch(`${base}/api/rooms/HOME/stage`, { headers: { 'X-Stage-Pin': stagePin } })).json();
  assert.equal(stageLogin.joinUrl, 'http://192.168.50.10:3000/play?room=HOME');
  // 舞台以 PIN 取得的 QR Code 同樣指向區網網址
  const stageQr = await (await fetch(`${base}/api/rooms/HOME/qr`, { headers: { 'X-Stage-Pin': stagePin } })).json();
  assert.equal(stageQr.joinUrl, 'http://192.168.50.10:3000/play?room=HOME');
});
