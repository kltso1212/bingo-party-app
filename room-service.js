'use strict';

/**
 * room-service.js — 應用層：驗證身分、呼叫 store.transact 執行 room-logic，並產生前端視圖。
 * 家用版（ws-hub.js）與雲端版（cloud-router.js）共用同一組操作，確保行為一致。
 */

const engine = require('./bingo-engine');
const logic = require('./room-logic');
const { GameError } = require('./game-error');

const FEED_LIMIT = 80;
/**
 * 抽號揭曉動畫時間（毫秒）：主持畫面動畫播完前，不向玩家公佈新抽出的號碼。
 * 雲端版舞台端每 600ms 輪詢一次，1600ms 窗口可吸收一次輪詢加上 serverless／Redis 延遲；
 * 舞台端若仍晚到，會由收到事件當下補播完整一次動畫（見 public/stage.js）。
 */
const DRAW_REVEAL_MS = 1600;

/** 即時動態 payload：抽號事件不帶抽出號碼（號碼只透過 number:drawn 與主持畫面動畫呈現） */
function publicFeedPayload(type, payload) {
  if (!payload || typeof payload !== 'object') return {};
  if (type === 'draw') {
    const { number, ...rest } = payload;
    return rest;
  }
  return payload;
}

function feedForState(state, limit = FEED_LIMIT) {
  const events = (state.events || []).filter((ev) => ev.roundNo === state.roundNo);
  return events.slice(-limit).map((ev) => ({
    seq: ev.seq,
    type: ev.type,
    payload: publicFeedPayload(ev.type, ev.payload),
    createdAt: ev.createdAt,
  }));
}

/** 玩家視圖（自己的卡片、標記、是否可 BINGO / 聽牌） */
function buildPlayerView(state, player) {
  const settings = state.settings;
  const size = settings.gridSize;
  const totalCells = size * size;
  const totalLines = engine.getLines(size).length;
  const targetLines = settings.winCondition === 'lines' ? settings.targetLines : null;

  if (!player.card) {
    // 大廳尚未發卡（卡片於主持人按下「開始遊戲」時才發放）
    return {
      playerId: player.playerId,
      nickname: player.nickname,
      card: null,
      cardReady: false,
      marked: [...(player.marked || [])],
      status: player.status,
      bingoOrder: player.bingoOrder ?? null,
      bingoAt: player.bingoAt ?? null,
      joinedAt: player.joinedAt,
      markedCount: 0,
      totalCells,
      linesCompleted: 0,
      targetLines,
      totalLines,
      winCondition: settings.winCondition,
      eligible: false,
      listen: false,
      listenCells: [],
      neededCells: totalCells,
      markable: [],
    };
  }

  const evaluation = engine.evaluateCard(player.card, player.marked, state.drawn, settings);
  const drawnSet = new Set(state.drawn);
  const markedSet = new Set(player.marked);
  const markable = engine
    .getCardNumbers(player.card)
    .filter((n) => drawnSet.has(n) && !markedSet.has(n))
    .sort((a, b) => a - b);
  // 達成中獎條件但尚未按下 BINGO 時仍視為「聽牌」狀態（BINGO 按鈕仍可解鎖）
  const notBingo = player.status !== 'bingo';
  const listen = notBingo && (evaluation.listen || evaluation.eligible || player.status === 'listen');

  return {
    playerId: player.playerId,
    nickname: player.nickname,
    card: player.card,
    cardReady: true,
    marked: [...player.marked],
    status: player.status,
    bingoOrder: player.bingoOrder ?? null,
    bingoAt: player.bingoAt ?? null,
    joinedAt: player.joinedAt,
    markedCount: evaluation.markedCount,
    totalCells: evaluation.totalCells,
    linesCompleted: evaluation.linesCompleted,
    targetLines: evaluation.targetLines,
    totalLines: evaluation.totalLines,
    winCondition: evaluation.winCondition,
    eligible: evaluation.eligible,
    listen,
    listenCells: evaluation.listenCells,
    neededCells: evaluation.neededCells,
    markable,
  };
}

function playerSummary(state, player) {
  const view = buildPlayerView(state, player);
  return {
    playerId: view.playerId,
    nickname: view.nickname,
    status: view.status,
    cardReady: view.cardReady,
    bingoOrder: view.bingoOrder,
    bingoAt: view.bingoAt,
    joinedAt: view.joinedAt,
    markedCount: view.markedCount,
    totalCells: view.totalCells,
    linesCompleted: view.linesCompleted,
    targetLines: view.targetLines,
    winCondition: view.winCondition,
    eligible: view.eligible,
    listen: view.listen,
    isWinner: view.status === 'bingo',
    markableCount: view.markable.length,
  };
}

/** 主持完整快照 */
function buildHostSnapshot(state, extra = {}) {
  const total = state.settings.numberRange;
  const nowMs = Number.isFinite(extra.nowMs) ? extra.nowMs : Date.now();
  const players = logic.listPlayers(state).map((p) => playerSummary(state, p));
  const winners = logic.winnerSummaries(state);
  const pendingEv = findPendingDrawEvent(state, nowMs);
  return {
    role: 'host',
    mode: extra.mode || 'home',
    roomId: state.roomId,
    status: state.status,
    roundNo: state.roundNo,
    seq: state.seq,
    settings: state.settings,
    settingsText: engine.describeSettings(state.settings),
    players,
    playersCount: players.length,
    maxPlayers: state.settings.maxPlayers,
    listeners: players.filter((p) => p.listen).map((p) => ({ playerId: p.playerId, nickname: p.nickname })),
    eligiblePlayers: players
      .filter((p) => p.eligible && p.status !== 'bingo')
      .map((p) => ({ playerId: p.playerId, nickname: p.nickname })),
    winners,
    winnersCount: winners.length,
    maxWinners: state.settings.maxWinners,
    drawnNumbers: [...state.drawn],
    drawnCount: state.drawn.length,
    remainingCount: Math.max(0, total - state.drawn.length),
    totalNumbers: total,
    startedAt: state.roundStartedAt || null,
    endedAt: state.endedAt || null,
    endReason: state.endReason || null,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
    expiresAt: state.expiresAt || null,
    roundsPlayed: (state.rounds || []).length,
    serverNow: new Date(nowMs).toISOString(),
    // 最新一次抽號尚在揭曉時間內時附帶完整 payload，讓主持／舞台端對齊同一個揭曉時間
    pendingDraw: state.status === 'playing' && pendingEv ? buildNumberDrawnPayload(state, pendingEv, nowMs) : null,
    feed: feedForState(state),
  };
}

/** 舞台唯讀快照：只包含投影所需的公開資訊，不含主持憑證或玩家卡片細節 */
function buildStageSnapshot(state, extra = {}) {
  const total = state.settings.numberRange;
  const nowMs = Number.isFinite(extra.nowMs) ? extra.nowMs : Date.now();
  const winners = logic.winnerSummaries(state);
  const pendingEv = findPendingDrawEvent(state, nowMs);
  return {
    role: 'stage',
    mode: extra.mode || 'home',
    roomId: state.roomId,
    status: state.status,
    roundNo: state.roundNo,
    seq: state.seq,
    settings: state.settings,
    settingsText: engine.describeSettings(state.settings),
    playersCount: logic.listPlayers(state).length,
    maxPlayers: state.settings.maxPlayers,
    listenersCount: logic.listPlayers(state).filter((p) => {
      const view = buildPlayerView(state, p);
      return view.listen;
    }).length,
    eligibleCount: logic.listPlayers(state).filter((p) => {
      const view = buildPlayerView(state, p);
      return view.eligible && view.status !== 'bingo';
    }).length,
    winners,
    winnersCount: winners.length,
    maxWinners: state.settings.maxWinners,
    drawnNumbers: [...state.drawn],
    drawnCount: state.drawn.length,
    remainingCount: Math.max(0, total - state.drawn.length),
    totalNumbers: total,
    startedAt: state.roundStartedAt || null,
    endedAt: state.endedAt || null,
    endReason: state.endReason || null,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
    expiresAt: state.expiresAt || null,
    roundsPlayed: (state.rounds || []).length,
    serverNow: new Date(nowMs).toISOString(),
    // 最新一次抽號尚在揭曉時間內時附帶完整 payload，讓舞台端與主持端對齊同一個揭曉時間
    pendingDraw: state.status === 'playing' && pendingEv ? buildNumberDrawnPayload(state, pendingEv, nowMs) : null,
    feed: feedForState(state),
  };
}

/** 玩家快照（含自己的卡片狀態；重置後 you 為 null） */
function buildPlayerSnapshot(state, player, extra = {}) {
  const total = state.settings.numberRange;
  const winners = logic.winnerSummaries(state);
  const playersCount = logic.listPlayers(state).length;
  let message = '';
  if (!player) {
    if (state.status === 'ended') message = '本局已結束，等待主持人重置下一局';
    else if (state.status === 'playing') message = '你不在本局遊戲中，請等待下一局開始';
    else message = '本局已重新開始，請再次加入';
  }
  return {
    role: 'player',
    mode: extra.mode || 'home',
    roomId: state.roomId,
    status: state.status,
    roundNo: state.roundNo,
    seq: state.seq,
    settings: state.settings,
    settingsText: engine.describeSettings(state.settings),
    playersCount,
    maxPlayers: state.settings.maxPlayers,
    maxWinners: state.settings.maxWinners,
    winnersCount: winners.length,
    winners,
    drawnNumbers: [...state.drawn],
    drawnCount: state.drawn.length,
    remainingCount: Math.max(0, total - state.drawn.length),
    totalNumbers: total,
    startedAt: state.roundStartedAt || null,
    endedAt: state.endedAt || null,
    endReason: state.endReason || null,
    you: player ? buildPlayerView(state, player) : null,
    needsRejoin: !player,
    message,
  };
}

/** 未加入前的公開房間資訊（掃碼加入畫面顯示設定與狀態） */
function buildPublicInfo(state) {
  const players = logic.listPlayers(state);
  return {
    roomId: state.roomId,
    status: state.status,
    roundNo: state.roundNo,
    settings: state.settings,
    settingsText: engine.describeSettings(state.settings),
    playersCount: players.length,
    maxPlayers: state.settings.maxPlayers,
    winnersCount: logic.listWinners(state).length,
    maxWinners: state.settings.maxWinners,
    roundStartedAt: state.roundStartedAt || null,
  };
}

/** 把領域事件轉成前端統一訊息（輪詢與 WS 補齊共用） */
function buildEndedPayload(state, endEvent) {
  const sameRound = endEvent.roundNo === state.roundNo;
  const settings = sameRound ? state.settings : null;
  return {
    reason: endEvent.payload.reason,
    endedAt: endEvent.createdAt,
    message: endEvent.payload.message,
    winners: (endEvent.payload.winners || []).map((w) => ({ ...w })),
    drawnNumbers: sameRound ? [...state.drawn] : [],
    drawnCount: sameRound ? state.drawn.length : endEvent.payload.drawnCount || 0,
    settings: settings ? { ...settings, text: engine.describeSettings(settings) } : null,
    roundNo: endEvent.roundNo,
  };
}

function buildNumberDrawnPayload(state, ev, nowMs) {
  const sameRound = ev.roundNo === state.roundNo;
  const total = ev.payload.total || (sameRound ? state.settings.numberRange : 0);
  const drawnNumbers = sameRound ? [...state.drawn] : [];
  const drawnAt = Date.parse(ev.createdAt);
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const revealAtMs = Number.isFinite(drawnAt) ? drawnAt + DRAW_REVEAL_MS : null;
  const revealInMs = revealAtMs !== null
    ? Math.max(0, Math.min(DRAW_REVEAL_MS, revealAtMs - now))
    : 0;
  return {
    number: ev.payload.number,
    drawIndex: ev.payload.drawIndex,
    remaining: ev.payload.remaining,
    total,
    drawnNumbers,
    drawnCount: ev.payload.drawIndex,
    remainingCount: ev.payload.remaining,
    totalNumbers: total,
    at: ev.createdAt,
    revealAt: revealAtMs !== null ? new Date(revealAtMs).toISOString() : null,
    serverNow: new Date(now).toISOString(),
    revealInMs,
  };
}

/** 找出當前局最新一次抽號事件；若仍在揭曉時間內則回傳，否則 null */
function findPendingDrawEvent(state, nowMs) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  for (let i = state.events.length - 1; i >= 0; i--) {
    const ev = state.events[i];
    if (ev.roundNo !== state.roundNo) continue;
    if (ev.type !== 'draw') continue;
    const drawnAt = Date.parse(ev.createdAt);
    if (Number.isFinite(drawnAt) && drawnAt + DRAW_REVEAL_MS > now) return ev;
    return null;
  }
  return null;
}

function toClientEvents(state, events, nowMs) {
  const out = [];
  for (const ev of events) {
    if (ev.type === 'draw') {
      out.push({ seq: ev.seq, type: 'number:drawn', payload: buildNumberDrawnPayload(state, ev, nowMs) });
    }
    out.push({
      seq: ev.seq,
      type: 'feed:event',
      payload: {
        type: ev.type,
        payload: publicFeedPayload(ev.type, ev.payload),
        createdAt: ev.createdAt,
        roundNo: ev.roundNo,
      },
    });
    if (ev.type === 'end') {
      out.push({ seq: ev.seq, type: 'game:ended', payload: buildEndedPayload(state, ev) });
    }
  }
  return out;
}

class RoomService {
  /**
   * @param {{ store: object, mode?: string, now?: () => Date, rng?: () => number }} options
   */
  constructor({ store, mode = 'home', now = () => new Date(), rng = Math.random }) {
    this.store = store;
    this.mode = mode;
    this.now = now;
    this.rng = rng;
  }

  _nowIso() {
    return this.now().toISOString();
  }

  _ctx() {
    return { now: this.now, rng: this.rng };
  }

  hostSnapshot(state, nowMs) {
    const at = Number.isFinite(nowMs) ? nowMs : this.now().getTime();
    return buildHostSnapshot(state, { mode: this.mode, nowMs: at });
  }

  stageSnapshot(state, nowMs) {
    const at = Number.isFinite(nowMs) ? nowMs : this.now().getTime();
    return buildStageSnapshot(state, { mode: this.mode, nowMs: at });
  }

  playerSnapshot(state, player) {
    return buildPlayerSnapshot(state, player, { mode: this.mode });
  }

  playerView(state, player) {
    return buildPlayerView(state, player);
  }

  async _loadRoom(roomId) {
    if (!roomId || typeof roomId !== 'string') {
      throw new GameError('ROOM_NOT_FOUND', '找不到房間（可能已過期或被刪除）', 404);
    }
    const state = await this.store.getRoom(roomId, this._nowIso());
    if (!state) throw new GameError('ROOM_NOT_FOUND', '找不到房間（可能已過期、已被刪除，或房間代碼有誤）', 404);
    return state;
  }

  async _mutate(roomId, fn) {
    let captured = null;
    const res = await this.store.transact(roomId, (state) => {
      const r = fn(state);
      captured = state;
      return r;
    });
    if (res === null) {
      throw new GameError('ROOM_NOT_FOUND', '找不到房間（可能已過期、已被刪除，或房間代碼有誤）', 404);
    }
    return { res, state: captured, newEvents: (res && res.newEvents) || [] };
  }

  // ---- 房間建立 ----

  /**
   * 建立房間（roomId 已存在時回傳 { created:false }）。
   * ttlSeconds 有值時寫入 expiresAt = now + ttl（雲端 24h）；家用版傳 null → 永不過期。
   */
  async createRoom({ roomId, hostToken, stagePin = null, settings, ttlSeconds = null }) {
    const now = this.now();
    const expiresAt = ttlSeconds ? new Date(now.getTime() + ttlSeconds * 1000).toISOString() : null;
    const pin = stagePin === null || stagePin === undefined ? null : logic.normalizeStagePin(stagePin);
    const state = logic.createRoomState({
      roomId,
      hostTokenHash: logic.sha256Hex(hostToken),
      stagePinHash: pin ? logic.sha256Hex(pin) : null,
      settings,
      now: now.toISOString(),
      expiresAt,
    });
    const created = await this.store.createRoom(state);
    if (!created) return { created: false };
    return { created: true, state, hostSnapshot: this.hostSnapshot(state) };
  }

  /** 確保單房（家用 HOME）存在；exists 時會重新核發 hostToken／舞台觀眾 PIN（伺服器重啟後更新） */
  async ensureFixedRoom({ roomId, hostToken, stagePin = null, settings }) {
    const existing = await this.store.getRoom(roomId, this._nowIso());
    if (!existing) {
      const created = await this.createRoom({ roomId, hostToken, stagePin, settings, ttlSeconds: null });
      return { created: created.created, state: created.state };
    }
    const pin = stagePin === null || stagePin === undefined ? null : logic.normalizeStagePin(stagePin);
    // 重新核發主持與舞台觀眾 PIN
    const { state } = await this._mutate(roomId, (s) => {
      s.hostTokenHash = logic.sha256Hex(hostToken);
      if (pin) s.stagePinHash = logic.sha256Hex(pin);
      return { newEvents: [] };
    });
    return { created: false, state };
  }

  // ---- 認證 ----

  async authenticateHost(roomId, hostToken) {
    const state = await this._loadRoom(roomId);
    logic.assertHost(state, hostToken);
    return state;
  }

  async authenticateStage(roomId, stagePin) {
    const state = await this._loadRoom(roomId);
    logic.assertStage(state, stagePin);
    return state;
  }

  async authenticatePlayer(roomId, playerId, playerSecret) {
    const state = await this._loadRoom(roomId);
    const player = logic.authPlayer(state, playerId, playerSecret);
    return { state, player };
  }

  async getHostSnapshot(roomId, hostToken) {
    const state = await this.authenticateHost(roomId, hostToken);
    return this.hostSnapshot(state);
  }

  async getStageSnapshot(roomId, stagePin) {
    const state = await this.authenticateStage(roomId, stagePin);
    return this.stageSnapshot(state);
  }

  /** 主持設定／變更舞台觀眾 PIN（舊 PIN 立即失效，舊舞台連線應由傳輸層切斷） */
  async setStagePin(roomId, hostToken, stagePin) {
    const pin = logic.normalizeStagePin(stagePin);
    const out = await this._mutate(roomId, (state) => {
      logic.assertHost(state, hostToken);
      state.stagePinHash = logic.sha256Hex(pin);
      return { newEvents: [] };
    });
    return { stagePin: pin, state: out.state };
  }

  async getPlayerSnapshot(roomId, playerId, playerSecret) {
    const { state, player } = await this.authenticatePlayer(roomId, playerId, playerSecret);
    return this.playerSnapshot(state, player);
  }

  async getPublicInfo(roomId) {
    const state = await this._loadRoom(roomId);
    return buildPublicInfo(state);
  }

  // ---- 主持操作 ----

  async updateSettings(roomId, hostToken, settings) {
    const out = await this._mutate(roomId, (state) =>
      logic.updateSettingsOp(state, { hostToken, settings }, this._ctx())
    );
    return { ...out, hostSnapshot: this.hostSnapshot(out.state) };
  }

  async startGame(roomId, hostToken) {
    const out = await this._mutate(roomId, (state) => logic.startGameOp(state, { hostToken }, this._ctx()));
    return { ...out, hostSnapshot: this.hostSnapshot(out.state) };
  }

  async draw(roomId, hostToken, drawId) {
    const out = await this._mutate(roomId, (state) => logic.drawOp(state, { hostToken, drawId }, this._ctx()));
    return { ...out, hostSnapshot: this.hostSnapshot(out.state) };
  }

  async endGame(roomId, hostToken) {
    const out = await this._mutate(roomId, (state) => logic.endGameOp(state, { hostToken }, this._ctx()));
    return { ...out, hostSnapshot: this.hostSnapshot(out.state) };
  }

  async resetRoom(roomId, hostToken) {
    const out = await this._mutate(roomId, (state) => logic.resetRoomOp(state, { hostToken }, this._ctx()));
    return { ...out, hostSnapshot: this.hostSnapshot(out.state) };
  }

  // ---- 玩家操作 ----

  async join(roomId, params) {
    const out = await this._mutate(roomId, (state) => logic.joinOp(state, params || {}, this._ctx()));
    const player = out.res.player;
    return {
      ...out,
      playerId: player.playerId,
      playerSecret: out.res.playerSecret || null,
      rejoined: Boolean(out.res.rejoined),
      playerSnapshot: this.playerSnapshot(out.state, player),
      hostSnapshot: this.hostSnapshot(out.state),
    };
  }

  async mark(roomId, params) {
    const out = await this._mutate(roomId, (state) => logic.markCardOp(state, params || {}, this._ctx()));
    const player = out.res.player;
    return {
      ...out,
      playerView: this.playerView(out.state, player),
      playerSnapshot: this.playerSnapshot(out.state, player),
      hostSnapshot: this.hostSnapshot(out.state),
    };
  }

  async claimBingo(roomId, params) {
    const out = await this._mutate(roomId, (state) => logic.claimBingoOp(state, params || {}, this._ctx()));
    const player = out.res.player;
    return {
      ...out,
      playerView: this.playerView(out.state, player),
      playerSnapshot: this.playerSnapshot(out.state, player),
      hostSnapshot: this.hostSnapshot(out.state),
    };
  }

  // ---- 輪詢 / 補齊 ----

  /**
   * 輪詢：以 hostToken、舞台 PIN 或 playerId+playerSecret 驗證，回傳 lastSeq 之後的客戶端事件 + 最新快照。
   */
  async poll(roomId, { lastSeq = 0, hostToken, stagePin, playerId, playerSecret } = {}) {
    const state = await this._loadRoom(roomId);
    const since = Number.isFinite(Number(lastSeq)) ? Math.max(0, Math.trunc(Number(lastSeq))) : 0;
    const nowMs = this.now().getTime();

    if (hostToken) {
      logic.assertHost(state, hostToken);
      const events = toClientEvents(state, state.events.filter((ev) => ev.seq > since), nowMs);
      return { role: 'host', seq: state.seq, events, snapshot: this.hostSnapshot(state, nowMs) };
    }

    if (stagePin) {
      logic.assertStage(state, stagePin);
      const events = toClientEvents(
        state,
        state.events.filter((ev) => ev.seq > since && ev.roundNo === state.roundNo),
        nowMs
      );
      return { role: 'stage', seq: state.seq, events, snapshot: this.stageSnapshot(state, nowMs) };
    }

    const player = logic.authPlayer(state, playerId, playerSecret);
    const events = toClientEvents(
      state,
      state.events.filter((ev) => ev.seq > since && ev.roundNo === state.roundNo),
      nowMs
    );
    return { role: 'player', seq: state.seq, events, snapshot: this.playerSnapshot(state, player) };
  }

  // ---- 匯出 ----

  async getExportData(roomId, hostToken) {
    const state = await this.authenticateHost(roomId, hostToken);
    const current = {
      roundNo: state.roundNo,
      settings: state.settings,
      winners: logic.winnerSummaries(state),
      drawnNumbers: [...state.drawn],
      startedAt: state.roundStartedAt || null,
      endedAt: state.endedAt || null,
      endReason: state.endReason || null,
    };
    return {
      roomId: state.roomId,
      exportedAt: this._nowIso(),
      status: state.status,
      roundNo: state.roundNo,
      settings: state.settings,
      history: (state.rounds || []).map((r) => ({ ...r })),
      current,
    };
  }
}

module.exports = {
  RoomService,
  DRAW_REVEAL_MS,
  buildPlayerView,
  buildHostSnapshot,
  buildStageSnapshot,
  buildPlayerSnapshot,
  buildPublicInfo,
  buildEndedPayload,
  buildNumberDrawnPayload,
  toClientEvents,
  feedForState,
};
