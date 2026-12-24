'use strict';

/**
 * room-logic.js — 權威遊戲規則（純狀態轉換，零 I/O）
 *
 * 所有函式皆對傳入的 room state 物件操作（mutate），不直接存取資料庫或網路。
 * state 由 store.js 的 HomeSqliteStore / CloudStore 在原子交易中載入、執行、寫回，
 * 因此家用版（SQLite BEGIN IMMEDIATE）與雲端版（CAS）共享完全相同的規則。
 *
 * state 形狀：
 * {
 *   version, roomId, hostTokenHash, stagePinHash, status: 'lobby'|'playing'|'ended', roundNo,
 *   settings, drawn: number[], seq, expiresAt, createdAt, updatedAt,
 *   roundStartedAt, endedAt, endReason, recentDrawIds: string[],
 *   players: { [playerId]: Player }, events: Event[], rounds: ArchivedRound[]
 * }
 */

const crypto = require('crypto');
const engine = require('./bingo-engine');
const { GameError } = require('./game-error');

const MAX_STORED_EVENTS = 800;
const MAX_RECENT_DRAW_IDS = 40;

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function randomId(prefix, bytes = 8) {
  return `${prefix}${crypto.randomBytes(bytes).toString('hex')}`;
}

function randomSecret() {
  return crypto.randomBytes(24).toString('base64url');
}

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function normalizeCtx(ctx = {}) {
  const nowDate = typeof ctx.now === 'function' ? ctx.now() : ctx.now ? new Date(ctx.now) : new Date();
  const now = nowDate instanceof Date ? nowDate.toISOString() : new Date(nowDate).toISOString();
  return {
    now,
    rng: typeof ctx.rng === 'function' ? ctx.rng : Math.random,
  };
}

/** 舞台觀眾 PIN：固定 4 位數字，僅作為觀眾模式的簡易觀看門檻 */
const STAGE_PIN_PATTERN = /^\d{4}$/;

function normalizeStagePin(raw) {
  const pin = typeof raw === 'string' ? raw.trim() : (typeof raw === 'number' ? String(raw) : '');
  if (!STAGE_PIN_PATTERN.test(pin)) {
    throw new GameError('VALIDATION', '舞台觀眾 PIN 碼必須是 4 位數字', 400);
  }
  return pin;
}

/** 建立全新房間狀態（尚未寫入任何儲存） */
function createRoomState({ roomId, hostTokenHash, stagePinHash = null, settings, now, expiresAt = null }) {
  const canonical = engine.normalizeSettings(settings || {});
  if (!canonical.ok) {
    throw new GameError('VALIDATION', canonical.errors.join('；'), 400);
  }
  const createdAt = new Date(now).toISOString();
  return {
    version: 0,
    roomId,
    hostTokenHash,
    stagePinHash,
    status: 'lobby',
    roundNo: 1,
    settings: canonical.settings,
    drawn: [],
    seq: 0,
    expiresAt,
    createdAt,
    updatedAt: createdAt,
    roundStartedAt: null,
    endedAt: null,
    endReason: null,
    recentDrawIds: [],
    players: {},
    events: [],
    rounds: [],
  };
}

/** 附加事件並遞增 seq */
function emitEvent(state, type, payload, now) {
  state.seq = (state.seq || 0) + 1;
  const event = {
    seq: state.seq,
    roundNo: state.roundNo,
    type,
    payload: payload || {},
    createdAt: now,
  };
  state.events.push(event);
  if (state.events.length > MAX_STORED_EVENTS) {
    state.events.splice(0, state.events.length - MAX_STORED_EVENTS);
  }
  return event;
}

/** 當前局玩家（依加入順序） */
function listPlayers(state) {
  return Object.values(state.players || {})
    .filter((p) => p.roundNo === state.roundNo)
    .sort((a, b) => String(a.joinedAt).localeCompare(String(b.joinedAt)) || String(a.playerId).localeCompare(String(b.playerId)));
}

/** 當前局中獎名單（依中獎順序） */
function listWinners(state) {
  return listPlayers(state)
    .filter((p) => p.status === 'bingo' && Number.isInteger(p.bingoOrder))
    .sort((a, b) => a.bingoOrder - b.bingoOrder);
}

function winnerSummary(player) {
  return {
    playerId: player.playerId,
    nickname: player.nickname,
    bingoOrder: player.bingoOrder,
    bingoAt: player.bingoAt,
  };
}

function winnerSummaries(state) {
  return listWinners(state).map(winnerSummary);
}

function totalNumbers(state) {
  return state.settings.numberRange;
}

// ---------------------------------------------------------------------------
// 權限與玩家查找
// ---------------------------------------------------------------------------

function assertHost(state, hostToken) {
  const hash = sha256Hex(hostToken || '');
  if (!hostToken || !safeEqualHex(hash, state.hostTokenHash || '')) {
    throw new GameError('BAD_HOST_TOKEN', '主持權限驗證失敗，請重新整理頁面', 401);
  }
}

/** 舞台觀眾模式：輸入正確 4 位 PIN 才能讀取舞台快照／事件，仍不可執行任何主持或玩家操作 */
function assertStage(state, stagePin) {
  const pin = typeof stagePin === 'string' ? stagePin.trim() : '';
  if (!STAGE_PIN_PATTERN.test(pin) || !state.stagePinHash) {
    throw new GameError('BAD_STAGE_PIN', '舞台 PIN 碼錯誤或尚未設定', 401);
  }
  if (!safeEqualHex(sha256Hex(pin), state.stagePinHash)) {
    throw new GameError('BAD_STAGE_PIN', '舞台 PIN 碼錯誤或尚未設定', 401);
  }
}

/**
 * 以 playerId + playerSecret 找回當前局玩家。
 * 找不到（例如重置後）或密鑰錯誤一律視為工作階段失效，前端應清除 localStorage 重新加入。
 */
function authPlayer(state, playerId, playerSecret) {
  if (!playerId || !playerSecret || typeof playerId !== 'string' || typeof playerSecret !== 'string') {
    throw new GameError('NOT_AUTHENTICATED', '請先加入房間', 401);
  }
  const player = state.players[playerId];
  if (!player || player.roundNo !== state.roundNo) {
    throw new GameError('STALE_SESSION', '本局已更新，請重新加入房間', 409);
  }
  if (!safeEqualHex(sha256Hex(playerSecret), player.sessionHash || '')) {
    throw new GameError('BAD_CREDENTIALS', '玩家驗證失敗，請重新加入房間', 401);
  }
  return player;
}

// ---------------------------------------------------------------------------
// 大廳：加入 / 重連
// ---------------------------------------------------------------------------

/**
 * 玩家加入（新加入帶 nickname）或重連（帶 playerId + playerSecret）。
 * 成功回傳 { rejoined, player, playerSecret?, newEvents }。
 */
function joinOp(state, params, ctx) {
  const { now, rng } = normalizeCtx(ctx);
  const { nickname, playerId, playerSecret } = params || {};

  // 重連流程
  if (playerId && playerSecret) {
    const player = authPlayer(state, playerId, playerSecret);
    return { rejoined: true, player, newEvents: [] };
  }
  if (playerId && !playerSecret) {
    throw new GameError('STALE_SESSION', '本局已更新，請重新加入房間', 409);
  }

  // 新加入：僅限大廳
  if (state.status === 'playing') {
    throw new GameError('NOT_LOBBY', '遊戲已開始，暫時無法加入；請等待主持人重置下一局', 409);
  }
  if (state.status === 'ended') {
    throw new GameError('NOT_LOBBY', '本局已結束，請等待主持人重置下一局', 409);
  }

  const nick = engine.normalizeNickname(nickname);
  if (!nick.ok) {
    throw new GameError('BAD_NICKNAME', nick.error, 400);
  }

  const current = listPlayers(state);
  if (current.length >= state.settings.maxPlayers) {
    throw new GameError('ROOM_FULL', `房間已滿（上限 ${state.settings.maxPlayers} 人）`, 409);
  }
  if (current.some((p) => p.nickname === nick.value)) {
    throw new GameError('NICKNAME_TAKEN', '這個暱稱已被使用，請換一個', 409);
  }

  const newPlayerId = randomId('p_', 8);
  const secret = randomSecret();
  const player = {
    playerId: newPlayerId,
    roundNo: state.roundNo,
    sessionHash: sha256Hex(secret),
    nickname: nick.value,
    card: null, // 大廳階段先不發卡，主持人按下「開始遊戲」時才發放
    marked: [],
    status: 'active',
    bingoOrder: null,
    bingoAt: null,
    joinedAt: now,
    claimId: null,
  };
  state.players[newPlayerId] = player;

  const event = emitEvent(state, 'join', { playerId: newPlayerId, nickname: nick.value, message: `${nick.value} 加入了遊戲` }, now);
  return { rejoined: false, player, playerSecret: secret, newEvents: [event] };
}

// ---------------------------------------------------------------------------
// 主持人操作
// ---------------------------------------------------------------------------

/** 更新設定（僅大廳）。盤面大小或數字範圍變動時，開始遊戲會依新設定發卡。 */
function updateSettingsOp(state, params, ctx) {
  const { now } = normalizeCtx(ctx);
  assertHost(state, params && params.hostToken);
  if (state.status !== 'lobby') {
    throw new GameError('NOT_LOBBY', '僅在大廳階段可修改遊戲設定', 409);
  }
  const current = listPlayers(state);
  const merged = engine.mergeSettings(state.settings, (params && params.settings) || {});
  const check = engine.validateSettings(merged);
  if (!check.ok) {
    throw new GameError('VALIDATION', check.errors.join('；'), 400);
  }
  if (merged.maxPlayers < current.length) {
    throw new GameError('VALIDATION', `人數上限不可小於目前已加入的人數（${current.length} 人）`, 400);
  }
  const canonical = engine.normalizeSettings(merged);
  if (!canonical.ok) {
    throw new GameError('VALIDATION', canonical.errors.join('；'), 400);
  }
  const prev = state.settings;
  const next = canonical.settings;
  const layoutChanged = prev.gridSize !== next.gridSize || prev.numberRange !== next.numberRange;
  state.settings = next;

  let recarded = 0;
  if (layoutChanged) {
    // 大廳期間尚未發卡（或舊資料曾發過卡）：清空卡片，等開始遊戲時依新盤面統一發卡
    for (const player of current) {
      if (player.card !== null && player.card !== undefined) recarded++;
      player.card = null;
      player.marked = [];
      player.status = 'active';
      player.bingoOrder = null;
      player.bingoAt = null;
      player.claimId = null;
    }
  }

  const desc = engine.describeSettings(next);
  const event = emitEvent(
    state,
    'system',
    {
      subtype: 'settings',
      settings: next,
      recarded,
      message: `主持人更新了設定：${desc.summary}${layoutChanged ? '（開始遊戲時將依新設定發卡）' : ''}`,
    },
    now
  );
  return { settings: next, layoutChanged, recarded, newEvents: [event] };
}

/** 開始遊戲（大廳 → playing）：此時才為所有玩家發放卡片 */
function startGameOp(state, params, ctx) {
  const { now, rng } = normalizeCtx(ctx);
  assertHost(state, params && params.hostToken);
  if (state.status === 'playing') {
    throw new GameError('ALREADY_PLAYING', '遊戲已經開始了', 409);
  }
  if (state.status === 'ended') {
    throw new GameError('GAME_ENDED', '本局已結束，請先重置後再開始', 409);
  }
  const current = listPlayers(state);
  if (current.length === 0) {
    throw new GameError('NO_PLAYERS', '至少需要 1 位玩家加入才能開始遊戲', 409);
  }

  state.status = 'playing';
  state.roundStartedAt = now;
  state.endedAt = null;
  state.endReason = null;
  state.recentDrawIds = [];
  // 開始遊戲才發卡，並確保所有玩家皆為乾淨狀態（FREE 格由引擎自動視為已標記）
  for (const player of current) {
    player.card = engine.generateCard(state.settings, rng);
    player.marked = [];
    player.status = 'active';
    player.bingoOrder = null;
    player.bingoAt = null;
    player.claimId = null;
  }

  const event = emitEvent(state, 'system', { subtype: 'start', message: '遊戲開始！已為所有玩家發卡，主持人開始抽號碼' }, now);
  return { newEvents: [event] };
}

/** 內部：結束本局並發出 end 事件（所有結束原因一律顯示「遊戲結束」） */
function finishGame(state, reason, now) {
  state.status = 'ended';
  state.endedAt = now;
  state.endReason = reason;
  return emitEvent(state, 'end', { reason, message: '遊戲結束', winners: winnerSummaries(state), drawnCount: state.drawn.length }, now);
}

/** 抽號碼（playing）。drawId 用於防連點 / 冪等重送。 */
function drawOp(state, params, ctx) {
  const { now, rng } = normalizeCtx(ctx);
  assertHost(state, params && params.hostToken);
  if (state.status === 'lobby') {
    throw new GameError('GAME_NOT_STARTED', '遊戲尚未開始，請先按「開始遊戲」', 409);
  }
  if (state.status === 'ended') {
    throw new GameError('GAME_ENDED', '本局已結束，請重置後再開始新的一局', 409);
  }

  const drawId = params && params.drawId ? String(params.drawId).slice(0, 80) : '';
  if (drawId && Array.isArray(state.recentDrawIds) && state.recentDrawIds.includes(drawId)) {
    return { duplicate: true, newEvents: [] };
  }

  const number = engine.drawNextNumber(state.drawn, state.settings.numberRange, rng);
  if (number === null) {
    const endEvent = finishGame(state, 'all_numbers', now);
    return { duplicate: false, number: null, newEvents: [endEvent], ended: true, endEvent };
  }

  state.drawn.push(number);
  if (drawId) {
    state.recentDrawIds.push(drawId);
    if (state.recentDrawIds.length > MAX_RECENT_DRAW_IDS) {
      state.recentDrawIds.splice(0, state.recentDrawIds.length - MAX_RECENT_DRAW_IDS);
    }
  }

  const total = totalNumbers(state);
  const event = emitEvent(
    state,
    'draw',
    { number, drawIndex: state.drawn.length, remaining: total - state.drawn.length, total },
    now
  );
  const newEvents = [event];
  let endEvent = null;

  if (state.drawn.length >= total) {
    endEvent = finishGame(state, 'all_numbers', now);
    newEvents.push(endEvent);
  }

  return { duplicate: false, number, event, newEvents, ended: Boolean(endEvent), endEvent };
}

/** 主持人手動結束遊戲（僅 playing） */
function endGameOp(state, params, ctx) {
  const { now } = normalizeCtx(ctx);
  assertHost(state, params && params.hostToken);
  if (state.status === 'lobby') {
    throw new GameError('GAME_NOT_STARTED', '遊戲尚未開始，無法結束', 409);
  }
  if (state.status === 'ended') {
    throw new GameError('GAME_ENDED', '本局已經結束了', 409);
  }
  const endEvent = finishGame(state, 'host', now);
  return { newEvents: [endEvent], endEvent };
}

/** 封存當前局到 rounds 歷史 */
function archiveCurrentRound(state, now) {
  const round = {
    roundNo: state.roundNo,
    settings: state.settings,
    winners: winnerSummaries(state),
    drawnNumbers: [...state.drawn],
    startedAt: state.roundStartedAt || state.createdAt,
    endedAt: state.endedAt || now,
    reason: state.endReason || null,
  };
  const idx = state.rounds.findIndex((r) => r.roundNo === state.roundNo);
  if (idx >= 0) state.rounds[idx] = round;
  else state.rounds.push(round);
  if (state.rounds.length > 60) state.rounds.splice(0, state.rounds.length - 60);
  return round;
}

/** 重置：封存當前局、round_no + 1、回到大廳（保留設定，清空玩家與已抽號碼） */
function resetRoomOp(state, params, ctx) {
  const { now } = normalizeCtx(ctx);
  assertHost(state, params && params.hostToken);
  const archived = archiveCurrentRound(state, now);

  state.roundNo += 1;
  state.status = 'lobby';
  state.drawn = [];
  state.players = {};
  state.roundStartedAt = null;
  state.endedAt = null;
  state.endReason = null;
  state.recentDrawIds = [];

  const event = emitEvent(
    state,
    'system',
    {
      subtype: 'reset',
      archivedRoundNo: archived.roundNo,
      message: `主持人已重置遊戲，準備第 ${state.roundNo} 局`,
    },
    now
  );
  return { archived, newEvents: [event] };
}

// ---------------------------------------------------------------------------
// 玩家操作
// ---------------------------------------------------------------------------

/** 手動標記一格。只有已被抽出的號碼才可標記；未按的格子不算。 */
function markCardOp(state, params, ctx) {
  const { now } = normalizeCtx(ctx);
  const player = authPlayer(state, params && params.playerId, params && params.playerSecret);

  if (state.status === 'lobby') {
    throw new GameError('NOT_PLAYING', '遊戲尚未開始', 409);
  }
  if (state.status === 'ended') {
    throw new GameError('GAME_ENDED', '本局已結束', 409);
  }
  if (player.status === 'bingo') {
    throw new GameError('ALREADY_BINGO', '恭喜你！你已經 BINGO 了', 409);
  }
  if (!player.card) {
    throw new GameError('NOT_PLAYING', '尚未取得卡片，請等待主持人開始遊戲', 409);
  }

  const check = engine.validateMark(player.card, state.drawn, player.marked, params && params.number);
  if (!check.ok) {
    // 重複標記視為幂等成功，避免網路重送造成錯誤
    if (check.code === 'ALREADY_MARKED') {
      const evaluation = engine.evaluateCard(player.card, player.marked, state.drawn, state.settings);
      return { duplicate: true, player, evaluation, newEvents: [], firstListen: false, becameEligible: false };
    }
    throw new GameError(check.code, check.error, check.code === 'NOT_ON_CARD' || check.code === 'BAD_NUMBER' ? 400 : 409);
  }

  const prevStatus = player.status;
  const prevEvaluation = engine.evaluateCard(player.card, player.marked, state.drawn, state.settings);
  player.marked.push(check.number);
  player.marked.sort((a, b) => a - b);

  const evaluation = engine.evaluateCard(player.card, player.marked, state.drawn, state.settings);
  const newEvents = [];
  let firstListen = false;
  let becameEligible = false;

  if (evaluation.eligible) {
    // 已達成 BINGO 條件但尚未按下 BINGO：仍視為「聽牌」狀態，BINGO 按鈕保持解鎖
    player.status = 'listen';
    if (!prevEvaluation.eligible) {
      becameEligible = true;
      const ev = emitEvent(
        state,
        'system',
        {
          subtype: 'eligible',
          playerId: player.playerId,
          nickname: player.nickname,
          message: `🔥 ${player.nickname} 已達成 BINGO 條件，等待按下 BINGO 按鈕！`,
        },
        now
      );
      newEvents.push(ev);
    }
  } else if (evaluation.listen) {
    player.status = 'listen';
    if (prevStatus !== 'listen') {
      firstListen = true;
      const ev = emitEvent(
        state,
        'listen',
        {
          playerId: player.playerId,
          nickname: player.nickname,
          listenCells: evaluation.listenCells.length,
          message: `🔔 ${player.nickname} 聽牌了！再 1 個號碼就 BINGO`,
        },
        now
      );
      newEvents.push(ev);
    }
  } else {
    player.status = 'active';
  }

  return { duplicate: false, player, evaluation, newEvents, firstListen, becameEligible };
}

/**
 * 按下 BINGO 按鈕：原子複核卡片、已抽號碼、marked 是否達標、名額與 claimId 幂等。
 */
function claimBingoOp(state, params, ctx) {
  const { now } = normalizeCtx(ctx);
  const player = authPlayer(state, params && params.playerId, params && params.playerSecret);
  const claimId = params && params.claimId ? String(params.claimId).slice(0, 80) : '';

  // 幂等：同一 claimId 重送回傳相同結果
  if (player.status === 'bingo') {
    if (claimId && player.claimId && player.claimId === claimId) {
      const evaluation = engine.evaluateCard(player.card, player.marked, state.drawn, state.settings);
      return { ok: true, duplicate: true, bingoOrder: player.bingoOrder, player, evaluation, newEvents: [], ended: state.status === 'ended' };
    }
    throw new GameError('ALREADY_BINGO', `你已經 BINGO 了（第 ${player.bingoOrder} 位）`, 409);
  }

  if (state.status === 'lobby') {
    throw new GameError('NOT_PLAYING', '遊戲尚未開始，無法 BINGO', 409);
  }
  if (state.status === 'ended') {
    throw new GameError('GAME_ENDED', '本局已結束，無法再 BINGO', 409);
  }

  // 權威複核：只看伺服器手上的卡片、已抽出號碼與已標記集合
  if (!player.card) {
    throw new GameError('NOT_ELIGIBLE', '尚未取得卡片，請等待主持人開始遊戲', 409);
  }
  const evaluation = engine.evaluateCard(player.card, player.marked, state.drawn, state.settings);
  if (!evaluation.eligible) {
    throw new GameError('NOT_ELIGIBLE', '尚未達成勝出條件，請繼續標記號碼', 409);
  }

  const winnersCount = listWinners(state).length;
  const maxWinners = state.settings.maxWinners;
  if (winnersCount >= maxWinners) {
    throw new GameError('WINNERS_FULL', '中獎名額已滿', 409);
  }

  const bingoOrder = winnersCount + 1;
  player.status = 'bingo';
  player.bingoOrder = bingoOrder;
  player.bingoAt = now;
  player.claimId = claimId || null;

  const newEvents = [];
  const bingoEvent = emitEvent(
    state,
    'bingo',
    {
      playerId: player.playerId,
      nickname: player.nickname,
      bingoOrder,
      lines: evaluation.linesCompleted,
      targetLines: evaluation.targetLines,
      winCondition: state.settings.winCondition,
      message: `${player.nickname}：BINGO!!!`,
    },
    now
  );
  newEvents.push(bingoEvent);

  let endEvent = null;
  if (bingoOrder >= maxWinners) {
    endEvent = finishGame(state, 'max_winners', now);
    newEvents.push(endEvent);
  } else {
    // 所有玩家都已中獎：強制結束遊戲
    const currentPlayers = listPlayers(state);
    if (currentPlayers.length > 0 && currentPlayers.every((p) => p.status === 'bingo')) {
      endEvent = finishGame(state, 'all_winners', now);
      newEvents.push(endEvent);
    }
  }

  return {
    ok: true,
    duplicate: false,
    bingoOrder,
    player,
    evaluation,
    bingoEvent,
    endEvent,
    ended: Boolean(endEvent),
    newEvents,
  };
}

module.exports = {
  sha256Hex,
  randomId,
  randomSecret,
  safeEqualHex,
  STAGE_PIN_PATTERN,
  normalizeStagePin,
  createRoomState,
  emitEvent,
  listPlayers,
  listWinners,
  winnerSummary,
  winnerSummaries,
  totalNumbers,
  assertHost,
  assertStage,
  authPlayer,
  joinOp,
  updateSettingsOp,
  startGameOp,
  drawOp,
  endGameOp,
  archiveCurrentRound,
  resetRoomOp,
  markCardOp,
  claimBingoOp,
};
