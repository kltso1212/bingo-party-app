'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const engine = require('../bingo-engine');
const { HomeSqliteStore } = require('../store');
const { RoomService, DRAW_REVEAL_MS } = require('../room-service');

const HOST = 'host-token-test';

/** 固定種子的偽隨機數，讓抽號結果可重現（避免偶發抽完所有號碼造成測試不穩定） */
function seededRng(seed = 20240601) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function makeService(settings) {
  const store = new HomeSqliteStore({ dbPath: ':memory:' });
  store.init();
  const service = new RoomService({ store, mode: 'home', rng: seededRng((settings && settings.seed) || 20240601) });
  return { store, service };
}

async function newRoom(service, settings) {
  const out = await service.createRoom({
    roomId: 'HOME',
    hostToken: HOST,
    settings: settings || engine.DEFAULT_SETTINGS,
    ttlSeconds: null,
  });
  assert.equal(out.created, true);
  return out;
}

async function joinOk(service, nickname) {
  const out = await service.join('HOME', { nickname });
  return { playerId: out.playerId, playerSecret: out.playerSecret, card: out.res.player.card, out };
}

/** 一直抽到 predicate(state) 為真或抽完為止 */
async function drawUntil(service, roomId, predicate, max = 80) {
  const draws = [];
  for (let i = 0; i < max; i++) {
    const out = await service.draw(roomId, HOST, `draw-${i}-${Math.random()}`);
    if (out.res.duplicate) continue;
    draws.push(out.res.number);
    if (predicate(out.state)) break;
  }
  return draws;
}

test('建立房間、主持認證、玩家加入檢核', async () => {
  const { service, store } = makeService();
  await newRoom(service);

  await assert.rejects(() => service.getHostSnapshot('NOPE', HOST), (e) => e.code === 'ROOM_NOT_FOUND' && e.status === 404);
  await assert.rejects(() => service.getHostSnapshot('HOME', 'wrong'), (e) => e.code === 'BAD_HOST_TOKEN' && e.status === 401);
  const snap = await service.getHostSnapshot('HOME', HOST);
  assert.equal(snap.status, 'lobby');
  assert.equal(snap.roundNo, 1);
  assert.deepEqual({ ...snap.settings }, { ...engine.DEFAULT_SETTINGS });
  assert.equal(snap.expiresAt, null, '家用版 expires_at = NULL');

  await assert.rejects(() => service.join('HOME', { nickname: '   ' }), (e) => e.code === 'BAD_NICKNAME');
  const a = await joinOk(service, '陳大文');
  assert.equal(a.out.rejoined, false);
  assert.equal(a.out.playerSnapshot.you.nickname, '陳大文');
  assert.equal(a.out.playerSnapshot.you.card, null, '加入大廳時先不發卡');
  assert.equal(a.out.playerSnapshot.you.cardReady, false);
  assert.equal(a.out.playerSnapshot.you.markedCount, 0);
  assert.ok(!('playerSecret' in a.out.playerSnapshot));
  await assert.rejects(() => service.join('HOME', { nickname: '陳大文' }), (e) => e.code === 'NICKNAME_TAKEN');

  // 重連：帶 playerId + playerSecret 找回同一玩家（大廳階段仍無卡）
  const rejoin = await service.join('HOME', { playerId: a.playerId, playerSecret: a.playerSecret });
  assert.equal(rejoin.rejoined, true);
  assert.equal(rejoin.playerSecret, null);
  assert.equal(rejoin.playerSnapshot.you.card, null);
  await assert.rejects(() => service.join('HOME', { playerId: a.playerId, playerSecret: 'bad' }), (e) => e.code === 'BAD_CREDENTIALS');

  // 房間人數上限
  await service.updateSettings('HOME', HOST, { maxPlayers: 2 });
  const b = await joinOk(service, '王小明');
  await assert.rejects(() => service.join('HOME', { nickname: '第三人' }), (e) => e.code === 'ROOM_FULL');
  assert.ok(b.playerId);
  assert.equal(b.out.playerSnapshot.you.card, null);

  // 開始遊戲才發卡
  const started = await service.startGame('HOME', HOST);
  assert.equal(started.state.players[a.playerId].card[2][2], 'FREE');
  assert.equal(started.state.players[b.playerId].card[2][2], 'FREE');
  assert.equal(started.hostSnapshot.players.every((p) => p.cardReady), true);
  store.close();
});

test('更新設定：僅大廳、設定即時套用、盤面變更於開始遊戲時發卡、不可低於已加入人數', async () => {
  const { service, store } = makeService();
  await newRoom(service);
  const p = await joinOk(service, '小明');

  // 只改 maxWinners：大廳尚無卡片
  let out = await service.updateSettings('HOME', HOST, { maxWinners: 3 });
  assert.equal(out.res.layoutChanged, false);
  assert.equal(out.res.recarded, 0);
  assert.equal(out.state.settings.maxWinners, 3);
  assert.equal(out.state.players[p.playerId].card, null);

  // 改成 3×3：大廳仍不發卡，開始遊戲才依新盤面發卡
  out = await service.updateSettings('HOME', HOST, { gridSize: 3, numberRange: 25, targetLines: 2 });
  assert.equal(out.res.layoutChanged, true);
  assert.equal(out.res.recarded, 0, '大廳未發卡，無舊卡可重發');
  assert.equal(out.state.players[p.playerId].card, null);
  assert.equal(out.hostSnapshot.playersCount, 1);
  assert.ok(out.newEvents.some((e) => e.type === 'system' && e.payload.subtype === 'settings'));

  // maxPlayers 小於已加入人數 → 拒絕
  await assert.rejects(() => service.updateSettings('HOME', HOST, { maxPlayers: 1 }), (e) => e.code === 'VALIDATION');
  // 非法設定 → 拒絕
  await assert.rejects(() => service.updateSettings('HOME', HOST, { gridSize: 6 }), (e) => e.code === 'VALIDATION');
  // 非主持 → 拒絕
  await assert.rejects(() => service.updateSettings('HOME', 'bad', { maxWinners: 2 }), (e) => e.code === 'BAD_HOST_TOKEN');

  // 開始遊戲後依最新設定發卡，且不可再改設定
  const started = await service.startGame('HOME', HOST);
  const newCard = started.state.players[p.playerId].card;
  assert.equal(newCard.length, 3);
  assert.equal(engine.getCardNumbers(newCard).length, 9);
  await assert.rejects(() => service.updateSettings('HOME', HOST, { maxWinners: 2 }), (e) => e.code === 'NOT_LOBBY');
  store.close();
});

test('開始遊戲：至少 1 位玩家；遊戲開始後不可加入', async () => {
  const { service, store } = makeService();
  await newRoom(service);
  await assert.rejects(() => service.startGame('HOME', HOST), (e) => e.code === 'NO_PLAYERS');
  await assert.rejects(() => service.draw('HOME', HOST, 'd1'), (e) => e.code === 'GAME_NOT_STARTED');

  const joined = await joinOk(service, '小明');
  assert.equal(joined.card, null);
  const started = await service.startGame('HOME', HOST);
  assert.equal(started.state.status, 'playing');
  assert.equal(started.hostSnapshot.status, 'playing');
  assert.equal(started.state.players[joined.playerId].card.length, 5, '開始遊戲才發卡');
  assert.equal(started.state.players[joined.playerId].card[2][2], 'FREE');
  assert.ok(started.newEvents.some((e) => e.type === 'system' && e.payload.subtype === 'start'));
  await assert.rejects(() => service.startGame('HOME', HOST), (e) => e.code === 'ALREADY_PLAYING');
  await assert.rejects(() => service.join('HOME', { nickname: '遲到的人' }), (e) => e.code === 'NOT_LOBBY');
  store.close();
});

test('抽號碼：不重複、drawId 防連點、池空自動結束', async () => {
  const { service, store } = makeService();
  await newRoom(service, { ...engine.DEFAULT_SETTINGS, gridSize: 3, numberRange: 25, maxWinners: 5 });
  await joinOk(service, '小明');
  await service.startGame('HOME', HOST);

  const d1 = await service.draw('HOME', HOST, 'draw-A');
  assert.ok(d1.res.number >= 1 && d1.res.number <= 25);
  const d1dup = await service.draw('HOME', HOST, 'draw-A');
  assert.equal(d1dup.res.duplicate, true);
  assert.equal(d1dup.state.drawn.length, 1);
  assert.equal(d1dup.newEvents.length, 0);
  const d2 = await service.draw('HOME', HOST, 'draw-B');
  assert.notEqual(d2.res.number, d1.res.number);
  const drawEv = d2.newEvents.find((e) => e.type === 'draw');
  assert.equal(drawEv.payload.number, d2.res.number);
  assert.equal(drawEv.payload.drawIndex, 2);
  assert.equal(drawEv.payload.remaining, 23);

  // 對外的即時動態（feed）不帶抽出號碼；內部事件仍保留號碼供 number:drawn 與主持動畫使用
  const feedDraw = service.hostSnapshot(d2.state).feed.filter((e) => e.type === 'draw').pop();
  assert.equal(feedDraw.payload.drawIndex, 2);
  assert.equal('number' in feedDraw.payload, false, 'feed 不應揭露抽出號碼');

  // 抽完剩餘 23 個號碼
  let last = null;
  for (let i = 0; i < 23; i++) {
    last = await service.draw('HOME', HOST, `draw-rest-${i}`);
    if (i < 22) assert.equal(last.res.ended, false);
  }
  assert.equal(last.res.ended, true, '所有號碼抽完自動結束');
  assert.equal(last.state.status, 'ended');
  assert.equal(last.state.endReason, 'all_numbers');
  assert.equal(new Set(last.state.drawn).size, 25);
  const endEvents = last.newEvents.filter((e) => e.type === 'end');
  assert.equal(endEvents.length, 1);
  assert.equal(endEvents[0].payload.reason, 'all_numbers');
  assert.equal(endEvents[0].payload.message, '遊戲結束');
  await assert.rejects(() => service.draw('HOME', HOST, 'after-end'), (e) => e.code === 'GAME_ENDED');
  store.close();
});

test('手動標記 → 聽牌 LISTEN（僅首次推播）→ BINGO 按鈕搶位 → 名額額滿結束', async () => {
  const { service, store } = makeService();
  await newRoom(service, { ...engine.DEFAULT_SETTINGS, gridSize: 3, numberRange: 75, maxWinners: 1, targetLines: 1, winCondition: 'lines' });
  const a = await joinOk(service, '陳大文');
  const b = await joinOk(service, '王小明');
  const started = await service.startGame('HOME', HOST);
  const cardA = started.state.players[a.playerId].card;
  const cardB = started.state.players[b.playerId].card;

  // 未抽出的號碼不可標記
  const firstNum = engine.getCardNumbers(cardA)[0];
  await assert.rejects(
    () => service.mark('HOME', { playerId: a.playerId, playerSecret: a.playerSecret, number: firstNum }),
    (e) => e.code === 'NOT_DRAWN'
  );
  // 不在卡片上的號碼
  const notOnCard = Array.from({ length: 25 }, (_, i) => i + 1).find((n) => !engine.getCardNumbers(cardA).includes(n));
  await assert.rejects(
    () => service.mark('HOME', { playerId: a.playerId, playerSecret: a.playerSecret, number: notOnCard }),
    (e) => e.code === 'NOT_ON_CARD'
  );

  // 抽到 A 卡片第一列 3 個號碼與另一格 (1,0)，確保後續可測試「已聽牌不重複推播」
  const row0 = [cardA[0][0], cardA[0][1], cardA[0][2]];
  const extraCell = cardA[1][0];
  await drawUntil(service, 'HOME', (s) => [...row0, extraCell].every((n) => s.drawn.includes(n)));

  // 只標 1 格：3×3 每條線都還差 2 格 → 尚未聽牌
  let m = await service.mark('HOME', { playerId: a.playerId, playerSecret: a.playerSecret, number: row0[0] });
  assert.equal(m.res.evaluation.listen, false);
  assert.equal(m.res.evaluation.eligible, false);
  assert.equal(m.res.firstListen, false);
  assert.equal(m.newEvents.length, 0);
  assert.equal(m.state.players[a.playerId].status, 'active');

  // 第 2 格 → 只差 1 格完成第一列 → 首次聽牌（推播 1 次）
  m = await service.mark('HOME', { playerId: a.playerId, playerSecret: a.playerSecret, number: row0[1] });
  assert.equal(m.res.evaluation.listen, true);
  assert.equal(m.res.evaluation.eligible, false);
  assert.equal(m.res.firstListen, true);
  assert.ok(m.newEvents.some((e) => e.type === 'listen'));
  assert.equal(m.state.players[a.playerId].status, 'listen');
  // 重複標記同格：幂等成功、不重複推播
  const dupMark = await service.mark('HOME', { playerId: a.playerId, playerSecret: a.playerSecret, number: row0[0] });
  assert.equal(dupMark.res.duplicate, true);
  assert.equal(dupMark.newEvents.length, 0);

  // 再標一格無關的格子：仍聽牌、不重複推播
  m = await service.mark('HOME', { playerId: a.playerId, playerSecret: a.playerSecret, number: extraCell });
  assert.equal(m.res.firstListen, false, '已聽牌不重複推播');
  assert.equal(m.res.evaluation.listen, true);
  assert.equal(m.res.evaluation.eligible, false);
  assert.equal(m.newEvents.length, 0);
  assert.equal(m.state.players[a.playerId].status, 'listen');

  // 未達標不可 BINGO（僅依賴 marked：即使 drawn 有第三個號碼）
  await assert.rejects(
    () => service.claimBingo('HOME', { playerId: a.playerId, playerSecret: a.playerSecret, claimId: 'c1' }),
    (e) => e.code === 'NOT_ELIGIBLE'
  );

  // 標下第 3 個 → 可 BINGO（尚未中獎，但已達標未按 BINGO 仍視為「聽牌」狀態）
  m = await service.mark('HOME', { playerId: a.playerId, playerSecret: a.playerSecret, number: row0[2] });
  assert.equal(m.res.evaluation.eligible, true);
  assert.equal(m.res.becameEligible, true);
  assert.equal(m.playerView.eligible, true);
  assert.equal(m.playerView.status, 'listen');
  assert.equal(m.playerView.listen, true, '達標未按 BINGO 仍算聽牌');
  assert.equal(m.hostSnapshot.listeners.some((x) => x.playerId === a.playerId), true);
  assert.equal(m.hostSnapshot.eligiblePlayers.some((x) => x.playerId === a.playerId), true);
  assert.ok(m.newEvents.some((e) => e.type === 'system' && e.payload.subtype === 'eligible'));
  assert.equal(m.state.players[a.playerId].status, 'listen');

  // 按下 BINGO
  const claim = await service.claimBingo('HOME', { playerId: a.playerId, playerSecret: a.playerSecret, claimId: 'claim-1' });
  assert.equal(claim.res.bingoOrder, 1);
  assert.equal(claim.res.ended, true, 'maxWinners=1 額滿即結束');
  assert.equal(claim.state.status, 'ended');
  assert.equal(claim.state.endReason, 'max_winners');
  const bingoEv = claim.newEvents.find((e) => e.type === 'bingo');
  assert.equal(bingoEv.payload.message, '陳大文：BINGO!!!');
  assert.equal(bingoEv.payload.bingoOrder, 1);
  const endEv = claim.newEvents.find((e) => e.type === 'end');
  assert.equal(endEv.payload.reason, 'max_winners');
  assert.equal(endEv.payload.message, '遊戲結束');
  assert.equal(endEv.payload.winners.length, 1);
  assert.equal(claim.playerView.status, 'bingo');
  assert.equal(claim.playerView.bingoOrder, 1);

  // 同一 claimId 重送 → 幂等
  const claimDup = await service.claimBingo('HOME', { playerId: a.playerId, playerSecret: a.playerSecret, claimId: 'claim-1' });
  assert.equal(claimDup.res.duplicate, true);
  assert.equal(claimDup.res.bingoOrder, 1);
  assert.equal(claimDup.newEvents.length, 0);
  // 不同 claimId → ALREADY_BINGO
  await assert.rejects(
    () => service.claimBingo('HOME', { playerId: a.playerId, playerSecret: a.playerSecret, claimId: 'claim-2' }),
    (e) => e.code === 'ALREADY_BINGO'
  );
  // 遊戲已結束，其他人不可再 BINGO
  await assert.rejects(
    () => service.claimBingo('HOME', { playerId: b.playerId, playerSecret: b.playerSecret, claimId: 'claim-b' }),
    (e) => e.code === 'GAME_ENDED'
  );
  assert.ok(claim.state.events.some((e) => e.type === 'join'));
  store.close();
});

test('中獎者卡片轉唯讀；未按 BINGO 前仍無法阻止其他人搶先', async () => {
  const { service, store } = makeService();
  await newRoom(service, { ...engine.DEFAULT_SETTINGS, gridSize: 3, numberRange: 75, maxWinners: 2, targetLines: 1 });
  const a = await joinOk(service, '甲');
  const b = await joinOk(service, '乙');
  const started = await service.startGame('HOME', HOST);
  const cardA = started.state.players[a.playerId].card;
  const cardB = started.state.players[b.playerId].card;

  const rowA = [cardA[0][0], cardA[0][1], cardA[0][2]];
  const rowB = [cardB[0][0], cardB[0][1], cardB[0][2]];
  await drawUntil(service, 'HOME', (s) => [...rowA, ...rowB].every((n) => s.drawn.includes(n)));

  for (const n of rowA) await service.mark('HOME', { playerId: a.playerId, playerSecret: a.playerSecret, number: n });
  for (const n of rowB) await service.mark('HOME', { playerId: b.playerId, playerSecret: b.playerSecret, number: n });

  // B 先按 BINGO → 第 1 位
  const cb = await service.claimBingo('HOME', { playerId: b.playerId, playerSecret: b.playerSecret, claimId: 'b1' });
  assert.equal(cb.res.bingoOrder, 1);
  assert.equal(cb.res.ended, false);
  assert.equal(cb.state.status, 'playing');

  // B 的卡片轉唯讀
  const otherCell = engine.getCardNumbers(cardB).find((n) => !rowB.includes(n) && cb.state.drawn.includes(n));
  if (otherCell) {
    await assert.rejects(
      () => service.mark('HOME', { playerId: b.playerId, playerSecret: b.playerSecret, number: otherCell }),
      (e) => e.code === 'ALREADY_BINGO'
    );
  }

  // A 按 BINGO → 第 2 位、額滿結束
  const ca = await service.claimBingo('HOME', { playerId: a.playerId, playerSecret: a.playerSecret, claimId: 'a1' });
  assert.equal(ca.res.bingoOrder, 2);
  assert.equal(ca.res.ended, true);
  assert.equal(ca.state.endReason, 'max_winners');
  assert.deepEqual(ca.hostSnapshot.winners.map((w) => w.nickname), ['乙', '甲']);
  store.close();
});

test('全員中獎：所有玩家都按下 BINGO 後強制結束遊戲（all_winners）', async () => {
  const { service, store } = makeService();
  await newRoom(service, { ...engine.DEFAULT_SETTINGS, gridSize: 3, numberRange: 75, maxWinners: 5, targetLines: 1 });
  const a = await joinOk(service, '甲');
  const b = await joinOk(service, '乙');
  const started = await service.startGame('HOME', HOST);
  const cardA = started.state.players[a.playerId].card;
  const cardB = started.state.players[b.playerId].card;

  const rowA = [cardA[0][0], cardA[0][1], cardA[0][2]];
  const rowB = [cardB[0][0], cardB[0][1], cardB[0][2]];
  await drawUntil(service, 'HOME', (s) => [...rowA, ...rowB].every((n) => s.drawn.includes(n)));

  for (const n of rowA) await service.mark('HOME', { playerId: a.playerId, playerSecret: a.playerSecret, number: n });
  for (const n of rowB) await service.mark('HOME', { playerId: b.playerId, playerSecret: b.playerSecret, number: n });

  const ca = await service.claimBingo('HOME', { playerId: a.playerId, playerSecret: a.playerSecret, claimId: 'a1' });
  assert.equal(ca.res.bingoOrder, 1);
  assert.equal(ca.res.ended, false, '還有其他玩家尚未中獎');
  assert.equal(ca.state.status, 'playing');

  const cb = await service.claimBingo('HOME', { playerId: b.playerId, playerSecret: b.playerSecret, claimId: 'b1' });
  assert.equal(cb.res.bingoOrder, 2);
  assert.equal(cb.res.ended, true, '所有玩家皆已中獎 → 強制結束');
  assert.equal(cb.state.status, 'ended');
  assert.equal(cb.state.endReason, 'all_winners');
  const endEv = cb.newEvents.find((e) => e.type === 'end');
  assert.equal(endEv.payload.reason, 'all_winners');
  assert.equal(endEv.payload.message, '遊戲結束');
  assert.equal(endEv.payload.winners.length, 2);
  assert.equal(cb.hostSnapshot.status, 'ended');
  assert.equal(cb.hostSnapshot.endReason, 'all_winners');
  store.close();
});

test('主持人手動結束、重置封存歷史、round_no + 1、舊憑證失效', async () => {
  const { service, store } = makeService();
  await newRoom(service, { ...engine.DEFAULT_SETTINGS, gridSize: 3, numberRange: 25, maxWinners: 3 });
  const a = await joinOk(service, '甲');
  await service.startGame('HOME', HOST);
  await drawUntil(service, 'HOME', (s) => s.drawn.length >= 3);
  const ended = await service.endGame('HOME', HOST);
  assert.equal(ended.state.status, 'ended');
  assert.equal(ended.state.endReason, 'host');
  const hostEnd = ended.newEvents.find((e) => e.type === 'end' && e.payload.reason === 'host');
  assert.ok(hostEnd);
  assert.equal(hostEnd.payload.message, '遊戲結束');
  assert.equal(ended.hostSnapshot.endReason, 'host');
  await assert.rejects(() => service.endGame('HOME', HOST), (e) => e.code === 'GAME_ENDED');

  // 匯出資料（重置前）
  const before = await service.getExportData('HOME', HOST);
  assert.equal(before.current.roundNo, 1);
  assert.equal(before.current.drawnNumbers.length, 3);
  assert.equal(before.history.length, 0);

  // 重置
  const reset = await service.resetRoom('HOME', HOST);
  assert.equal(reset.state.status, 'lobby');
  assert.equal(reset.state.roundNo, 2);
  assert.deepEqual(reset.state.drawn, []);
  assert.equal(Object.keys(reset.state.players).length, 0);
  assert.equal(reset.state.settings.gridSize, 3, '設定保留');
  assert.equal(reset.hostSnapshot.playersCount, 0);
  assert.ok(reset.newEvents.some((e) => e.type === 'system' && e.payload.subtype === 'reset'));

  // 歷史封存
  const after = await service.getExportData('HOME', HOST);
  assert.equal(after.history.length, 1);
  assert.equal(after.history[0].roundNo, 1);
  assert.deepEqual(after.history[0].drawnNumbers, before.current.drawnNumbers);
  assert.equal(after.current.roundNo, 2);
  assert.equal(after.current.drawnNumbers.length, 0);

  // 舊玩家憑證失效（STALE_SESSION）：重連、標記、輪詢皆被拒絕並要求重新加入
  await assert.rejects(() => service.mark('HOME', { playerId: a.playerId, playerSecret: a.playerSecret, number: 1 }), (e) => e.code === 'STALE_SESSION');
  await assert.rejects(() => service.getPlayerSnapshot('HOME', a.playerId, a.playerSecret), (e) => e.code === 'STALE_SESSION');
  await assert.rejects(() => service.join('HOME', { playerId: a.playerId, playerSecret: a.playerSecret }), (e) => e.code === 'STALE_SESSION');
  await assert.rejects(() => service.poll('HOME', { playerId: a.playerId, playerSecret: a.playerSecret }), (e) => e.code === 'STALE_SESSION');
  // 下一局玩家可重新加入，取得新 playerId
  const next = await joinOk(service, 'HOME', '甲');
  assert.notEqual(next.playerId, a.playerId);
  assert.equal(next.out.state.roundNo, 2);
  store.close();
});

test('輪詢 poll：lastSeq 增量、主持與玩家視角', async () => {
  const { service, store } = makeService();
  await newRoom(service);
  const p = await joinOk(service, '甲');
  const seq0 = (await service.getHostSnapshot('HOME', HOST)).seq;
  await service.startGame('HOME', HOST);
  const d = await service.draw('HOME', HOST, 'd-1');

  const hostPoll = await service.poll('HOME', { lastSeq: seq0, hostToken: HOST });
  assert.equal(hostPoll.role, 'host');
  assert.equal(hostPoll.seq, d.state.seq);
  const types = hostPoll.events.map((e) => e.type);
  assert.ok(types.includes('feed:event'));
  assert.ok(types.includes('number:drawn'));
  const drawnEv = hostPoll.events.find((e) => e.type === 'number:drawn');
  assert.equal(drawnEv.payload.number, d.res.number);
  assert.ok(drawnEv.payload.revealInMs >= 0 && drawnEv.payload.revealInMs <= DRAW_REVEAL_MS, '附帶主持動畫剩餘揭曉時間');
  assert.ok(drawnEv.payload.drawnNumbers.includes(d.res.number));
  const pollFeedDraw = hostPoll.events.find((e) => e.type === 'feed:event' && e.payload.type === 'draw');
  assert.equal('number' in pollFeedDraw.payload.payload, false, 'feed 事件不帶抽出號碼');
  const snapFeedDraw = hostPoll.snapshot.feed.find((e) => e.type === 'draw');
  assert.equal('number' in snapFeedDraw.payload, false, 'snapshot feed 不帶抽出號碼');
  assert.equal(hostPoll.snapshot.drawnCount, 1);
  assert.equal(hostPoll.events.every((e) => e.seq > seq0), true);

  // 沒有任何新事件
  const empty = await service.poll('HOME', { lastSeq: hostPoll.seq, hostToken: HOST });
  assert.equal(empty.events.length, 0);

  // 玩家輪詢：只補當前局事件
  const playerPoll = await service.poll('HOME', { lastSeq: seq0, playerId: p.playerId, playerSecret: p.playerSecret });
  assert.equal(playerPoll.role, 'player');
  assert.ok(playerPoll.events.some((e) => e.type === 'number:drawn'));
  assert.equal(playerPoll.snapshot.you.nickname, '甲');
  assert.equal(playerPoll.snapshot.drawnNumbers.length, 1);
  await assert.rejects(() => service.poll('HOME', { lastSeq: 0, playerId: p.playerId, playerSecret: 'bad' }), (e) => e.code === 'BAD_CREDENTIALS');
  await assert.rejects(() => service.poll('HOME', { lastSeq: 0 }), (e) => e.code === 'NOT_AUTHENTICATED');
  store.close();
});

test('抽號揭曉時間：事件與主持快照共用 revealAt／serverNow／pendingDraw，過期後自動清除', async () => {
  const store = new HomeSqliteStore({ dbPath: ':memory:' });
  store.init();
  let nowMs = Date.parse('2026-01-01T00:00:00.000Z');
  const service = new RoomService({
    store,
    mode: 'home',
    rng: seededRng(30303),
    now: () => new Date(nowMs),
  });
  await service.createRoom({ roomId: 'HOME', hostToken: HOST, settings: engine.DEFAULT_SETTINGS, ttlSeconds: null });
  await service.join('HOME', { nickname: '甲' });
  await service.startGame('HOME', HOST);

  const draw = await service.draw('HOME', HOST, 'draw-sync-1');
  const revealAt = new Date(nowMs + DRAW_REVEAL_MS).toISOString();
  assert.equal(draw.hostSnapshot.serverNow, new Date(nowMs).toISOString());
  assert.ok(draw.hostSnapshot.pendingDraw, `抽號後 ${DRAW_REVEAL_MS}ms 內快照附帶 pendingDraw`);
  assert.equal(draw.hostSnapshot.pendingDraw.number, draw.res.number);
  assert.equal(draw.hostSnapshot.pendingDraw.drawIndex, 1);
  assert.equal(draw.hostSnapshot.pendingDraw.revealAt, revealAt);
  assert.equal(draw.hostSnapshot.pendingDraw.serverNow, new Date(nowMs).toISOString());
  assert.equal(draw.hostSnapshot.pendingDraw.revealInMs, DRAW_REVEAL_MS);

  // 400ms 後輪詢：事件與快照共用同一個 revealAt，剩餘時間同步遞減
  nowMs += 400;
  const polled = await service.poll('HOME', { lastSeq: 0, hostToken: HOST });
  const ev = polled.events.find((e) => e.type === 'number:drawn');
  assert.ok(ev);
  assert.equal(ev.payload.revealAt, revealAt);
  assert.equal(ev.payload.serverNow, new Date(nowMs).toISOString());
  assert.equal(ev.payload.revealInMs, DRAW_REVEAL_MS - 400);
  assert.equal(polled.snapshot.pendingDraw.revealAt, revealAt);
  assert.equal(polled.snapshot.pendingDraw.revealInMs, DRAW_REVEAL_MS - 400);

  // 累計 1000ms（超過舊版 950ms，但仍在延長後的窗口內）：pendingDraw 仍在，讓舞台有足夠時間對齊
  nowMs += 600;
  const mid = await service.getHostSnapshot('HOME', HOST);
  assert.ok(mid.pendingDraw, '延長窗口內仍保留 pendingDraw');
  assert.equal(mid.pendingDraw.revealInMs, DRAW_REVEAL_MS - 1000);

  // 超過揭曉窗口後：快照不再有 pendingDraw，直接呈現最新號碼
  nowMs += DRAW_REVEAL_MS - 1000 + 50;
  const after = await service.getHostSnapshot('HOME', HOST);
  assert.equal(after.pendingDraw, null);
  assert.ok(after.drawnNumbers.includes(draw.res.number));
  store.close();
});

test('舞台觀眾模式：4 位 PIN 唯讀快照／輪詢事件對齊，不可執行主持操作；變更 PIN 後舊 PIN 失效', async () => {
  const { service, store } = makeService();
  const STAGE_PIN = '2468';
  await service.createRoom({
    roomId: 'HOME',
    hostToken: HOST,
    stagePin: STAGE_PIN,
    settings: engine.DEFAULT_SETTINGS,
    ttlSeconds: null,
  });
  await joinOk(service, '甲');
  await service.startGame('HOME', HOST);
  const draw = await service.draw('HOME', HOST, 'stage-draw-1');

  const snap = await service.getStageSnapshot('HOME', STAGE_PIN);
  assert.equal(snap.role, 'stage');
  assert.equal(snap.roomId, 'HOME');
  assert.equal(snap.status, 'playing');
  assert.equal(snap.playersCount, 1);
  assert.equal(snap.drawnNumbers.length, 1);
  assert.ok(snap.pendingDraw, '舞台快照包含抽號中的 pendingDraw');
  assert.equal(snap.pendingDraw.number, draw.res.number);
  assert.equal(snap.pendingDraw.revealAt, draw.hostSnapshot.pendingDraw.revealAt, '舞台與主持共用同一個揭曉截止時間');
  assert.equal('players' in snap, false, '舞台快照不包含玩家名單或手牌細節');
  assert.equal('playersText' in snap, false);
  assert.equal('hostTokenHash' in snap, false);
  assert.equal('stagePinHash' in snap, false, '舞台快照不回傳 PIN 雜湊');
  assert.equal(JSON.stringify(snap).includes(STAGE_PIN), false, '快照不回傳舞台 PIN');

  const polled = await service.poll('HOME', { lastSeq: 0, stagePin: STAGE_PIN });
  assert.equal(polled.role, 'stage');
  assert.equal(polled.snapshot.role, 'stage');
  assert.ok(polled.events.some((e) => e.type === 'number:drawn'));
  assert.equal(polled.snapshot.pendingDraw.revealAt, draw.hostSnapshot.pendingDraw.revealAt);

  await assert.rejects(() => service.getStageSnapshot('HOME', '0000'), (e) => e.code === 'BAD_STAGE_PIN');
  await assert.rejects(() => service.getStageSnapshot('HOME', '12'), (e) => e.code === 'BAD_STAGE_PIN');
  await assert.rejects(() => service.getStageSnapshot('HOME', HOST), (e) => e.code === 'BAD_STAGE_PIN');
  await assert.rejects(() => service.getStageSnapshot('HOME', ''), (e) => e.code === 'BAD_STAGE_PIN');
  await assert.rejects(() => service.poll('HOME', { stagePin: '0000' }), (e) => e.code === 'BAD_STAGE_PIN');
  await assert.rejects(() => service.startGame('HOME', STAGE_PIN), (e) => e.code === 'BAD_HOST_TOKEN');
  await assert.rejects(() => service.setStagePin('HOME', STAGE_PIN, '1357'), (e) => e.code === 'BAD_HOST_TOKEN');
  await assert.rejects(() => service.setStagePin('HOME', HOST, '12a4'), (e) => e.code === 'VALIDATION');
  await assert.rejects(
    () => service.createRoom({ roomId: 'BADPIN', hostToken: HOST, stagePin: '123', settings: engine.DEFAULT_SETTINGS, ttlSeconds: null }),
    (e) => e.code === 'VALIDATION'
  );

  const rotated = await service.setStagePin('HOME', HOST, '1357');
  assert.equal(rotated.stagePin, '1357');
  await assert.rejects(() => service.authenticateStage('HOME', STAGE_PIN), (e) => e.code === 'BAD_STAGE_PIN');
  const snap2 = await service.getStageSnapshot('HOME', '1357');
  assert.equal(snap2.role, 'stage');
  store.close();
});

test('全滿模式（5×5）：24 個數字全部標記才可 BINGO，聽牌時只差 1 格', async () => {
  const { service, store } = makeService();
  await newRoom(service, { ...engine.DEFAULT_SETTINGS, gridSize: 5, numberRange: 25, winCondition: 'full_house', targetLines: null, maxWinners: 5 });
  const a = await joinOk(service, '大胃王');
  const started = await service.startGame('HOME', HOST);
  const nums = engine.getCardNumbers(started.state.players[a.playerId].card);
  // 抽完 25 個號碼會自動結束，因此只抽到 24 個（先避免抽到最後一個無關號碼？25 個全抽必結束）
  // 這裡改為抽到第 23 個卡片號碼就停止
  await drawUntil(service, 'HOME', (s) => nums.filter((n) => s.drawn.includes(n)).length >= 23, 25);

  // 站在權威伺服器狀態上驗證：只標記已抽出的卡片號碼
  const state = await store.getRoom('HOME');
  const markable = nums.filter((n) => state.drawn.includes(n));
  assert.ok(markable.length >= 23);
  // 標記 22 個 → 尚未聽牌（還差 2 格）
  let m = null;
  for (const n of markable.slice(0, 22)) {
    m = await service.mark('HOME', { playerId: a.playerId, playerSecret: a.playerSecret, number: n });
  }
  assert.equal(m.res.evaluation.eligible, false);
  assert.equal(m.res.evaluation.listen, false, '還差 2 格，尚未聽牌');
  // 第 23 個 → 聽牌
  m = await service.mark('HOME', { playerId: a.playerId, playerSecret: a.playerSecret, number: markable[22] });
  assert.equal(m.res.evaluation.listen, true);
  assert.equal(m.res.firstListen, true);
  assert.equal(m.playerView.status, 'listen');
  assert.equal(m.playerView.listenCells.length, 1);
  assert.equal(m.playerView.neededCells, 1);
  assert.equal(m.playerView.eligible, false);
  await assert.rejects(() => service.claimBingo('HOME', { playerId: a.playerId, playerSecret: a.playerSecret, claimId: 'x' }), (e) => e.code === 'NOT_ELIGIBLE');
  store.close();
});
