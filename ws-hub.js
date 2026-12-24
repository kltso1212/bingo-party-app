'use strict';

/**
 * ws-hub.js — 家用版 WebSocket 房間中樞
 *
 *  - 路徑：/ws（HTTP Upgrade）
 *  - 心跳：每 25 秒 ping 一次，未回應 pong 即 terminate
 *  - 認證：連線後 10 秒內必須送出 host:auth、stage:auth（4 位觀眾 PIN）或 player:join
 *  - 訊息格式：{ type, roomId, seq, payload }
 *  - 斷線重連：host:auth / stage:auth / player:join 可帶 lastSeq，伺服器於快照後補送遺漏事件
 *
 * 權威性：所有操作皆透過 RoomService → store.transact → room-logic 執行，
 *         這裡只負責連線管理與依結果廣播。
 */

const { WebSocketServer, WebSocket } = require('ws');
const { GameError } = require('./game-error');
const { toClientEvents, buildPlayerView } = require('./room-service');
const logic = require('./room-logic');

const AUTH_TIMEOUT_MS = 10000;
const CLOSE_SESSION_REPLACED = 4001;
const CLOSE_AUTH_TIMEOUT = 4008;

function normalizeRoomId(raw) {
  return typeof raw === 'string' ? raw.trim().toUpperCase() : '';
}

class WsHub {
  /**
   * @param {{ server: import('http').Server, service: import('./room-service').RoomService, path?: string, heartbeatMs?: number, logger?: Console }} options
   */
  constructor({ server, service, path = '/ws', heartbeatMs = 25000, logger = console }) {
    this.server = server;
    this.service = service;
    this.path = path;
    this.heartbeatMs = heartbeatMs;
    this.logger = logger;
    this.wss = null;
    this.rooms = new Map(); // roomId -> { hosts: Set<ws>, stages: Set<ws>, players: Map<playerId, ws> }
    this.heartbeatTimer = null;
    this._onUpgrade = this._handleUpgrade.bind(this);
  }

  attach() {
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
    this.server.on('upgrade', this._onUpgrade);
    this.wss.on('connection', (ws) => this._onConnection(ws));
    this.heartbeatTimer = setInterval(() => this._heartbeat(), this.heartbeatMs);
    if (typeof this.heartbeatTimer.unref === 'function') this.heartbeatTimer.unref();
    return this;
  }

  close() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    if (this.wss) {
      for (const ws of this.wss.clients) {
        try { ws.terminate(); } catch (_) { /* ignore */ }
      }
      try { this.wss.close(); } catch (_) { /* ignore */ }
    }
    this.server.removeListener('upgrade', this._onUpgrade);
    this.rooms.clear();
  }

  // -------------------------------------------------------------------------
  // 連線管理
  // -------------------------------------------------------------------------

  _handleUpgrade(req, socket, head) {
    let pathname = '';
    try {
      pathname = new URL(req.url, 'http://localhost').pathname;
    } catch (_) {
      pathname = '';
    }
    if (pathname !== this.path) {
      socket.destroy();
      return;
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.wss.emit('connection', ws, req);
    });
  }

  _onConnection(ws) {
    ws.isAlive = true;
    ws.ctx = { roomId: null, role: null, playerId: null, hostToken: null, playerSecret: null };
    ws.authTimer = setTimeout(() => {
      if (!ws.ctx || !ws.ctx.role) {
        try { ws.close(CLOSE_AUTH_TIMEOUT, 'AUTH_TIMEOUT'); } catch (_) { /* ignore */ }
      }
    }, AUTH_TIMEOUT_MS);
    if (typeof ws.authTimer.unref === 'function') ws.authTimer.unref();

    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('error', () => { /* close 事件會接手清理 */ });
    ws.on('close', () => {
      clearTimeout(ws.authTimer);
      this._unregister(ws);
    });
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        this._sendError(ws, 'BAD_MESSAGE', '不支援二進位訊息', null);
        return;
      }
      let msg;
      try {
        msg = JSON.parse(data.toString('utf8'));
      } catch (_) {
        this._sendError(ws, 'BAD_JSON', '訊息格式錯誤', null);
        return;
      }
      this._onMessage(ws, msg).catch((err) => {
        if (err instanceof GameError) {
          this._sendError(ws, err.code, err.message, msg && msg.type);
        } else {
          this.logger.error('[ws] 處理訊息時發生錯誤：', err);
          this._sendError(ws, 'INTERNAL', '伺服器發生錯誤，請再試一次', msg && msg.type);
        }
      });
    });
  }

  _heartbeat() {
    if (!this.wss) return;
    for (const ws of this.wss.clients) {
      if (ws.isAlive === false) {
        try { ws.terminate(); } catch (_) { /* ignore */ }
        continue;
      }
      ws.isAlive = false;
      try { ws.ping(); } catch (_) { /* ignore */ }
    }
  }

  _roomEntry(roomId) {
    let entry = this.rooms.get(roomId);
    if (!entry) {
      entry = { hosts: new Set(), stages: new Set(), players: new Map() };
      this.rooms.set(roomId, entry);
    }
    return entry;
  }

  _registerHost(ws, roomId, hostToken) {
    this._unregister(ws);
    const entry = this._roomEntry(roomId);
    entry.hosts.add(ws);
    ws.ctx = { roomId, role: 'host', playerId: null, hostToken, playerSecret: null };
    clearTimeout(ws.authTimer);
  }

  _registerStage(ws, roomId) {
    this._unregister(ws);
    const entry = this._roomEntry(roomId);
    entry.stages.add(ws);
    ws.ctx = { roomId, role: 'stage', playerId: null, hostToken: null, playerSecret: null };
    clearTimeout(ws.authTimer);
  }

  _registerPlayer(ws, roomId, playerId, playerSecret) {
    const entry = this._roomEntry(roomId);
    const existing = entry.players.get(playerId);
    if (existing && existing !== ws) {
      // 同一玩家在其他分頁／裝置重新連線：舊連線下線
      this._sendError(existing, 'SESSION_REPLACED', '你已在其他裝置重新連線', null);
      if (existing.ctx) existing.ctx = { roomId: null, role: null, playerId: null, hostToken: null, playerSecret: null };
      try { existing.close(CLOSE_SESSION_REPLACED, 'SESSION_REPLACED'); } catch (_) { /* ignore */ }
    }
    this._unregister(ws);
    const fresh = this._roomEntry(roomId);
    fresh.players.set(playerId, ws);
    ws.ctx = { roomId, role: 'player', playerId, hostToken: null, playerSecret };
    clearTimeout(ws.authTimer);
  }

  /** 解除連線的房間註冊（不關閉連線；重置後玩家仍可在同一條 WS 重新加入） */
  _unregister(ws) {
    const ctx = ws.ctx;
    if (!ctx || !ctx.roomId) return;
    const entry = this.rooms.get(ctx.roomId);
    if (entry) {
      if (ctx.role === 'host') entry.hosts.delete(ws);
      if (ctx.role === 'stage') entry.stages.delete(ws);
      if (ctx.role === 'player' && entry.players.get(ctx.playerId) === ws) entry.players.delete(ctx.playerId);
      if (entry.hosts.size === 0 && entry.stages.size === 0 && entry.players.size === 0) this.rooms.delete(ctx.roomId);
    }
    ws.ctx = { roomId: null, role: null, playerId: null, hostToken: null, playerSecret: null };
  }

  _requireHost(ws, roomId) {
    if (!ws.ctx || ws.ctx.role !== 'host' || ws.ctx.roomId !== roomId) {
      throw new GameError('FORBIDDEN', '需要主持人權限', 403);
    }
  }

  _requirePlayer(ws, roomId) {
    if (!ws.ctx || ws.ctx.role !== 'player' || ws.ctx.roomId !== roomId) {
      throw new GameError('NOT_AUTHENTICATED', '請先加入房間', 401);
    }
  }

  // -------------------------------------------------------------------------
  // 訊息送出
  // -------------------------------------------------------------------------

  _send(ws, type, roomId, seq, payload) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify({ type, roomId, seq, payload }));
    } catch (_) { /* ignore */ }
  }

  _sendError(ws, code, message, requestType) {
    this._send(ws, 'error', ws && ws.ctx ? ws.ctx.roomId || '' : '', 0, {
      code,
      message,
      requestType: requestType || null,
    });
  }

  _broadcast(roomId, type, seq, payload) {
    const entry = this.rooms.get(roomId);
    if (!entry) return;
    for (const ws of entry.hosts) this._send(ws, type, roomId, seq, payload);
    for (const ws of entry.stages) this._send(ws, type, roomId, seq, payload);
    for (const ws of entry.players.values()) this._send(ws, type, roomId, seq, payload);
  }

  _sendHostSnapshots(state) {
    const entry = this.rooms.get(state.roomId);
    if (!entry) return;
    const snapshot = this.service.hostSnapshot(state);
    for (const ws of entry.hosts) this._send(ws, 'room:snapshot', state.roomId, state.seq, snapshot);
  }

  _sendStageSnapshots(state) {
    const entry = this.rooms.get(state.roomId);
    if (!entry || entry.stages.size === 0) return;
    const snapshot = this.service.stageSnapshot(state);
    for (const ws of entry.stages) this._send(ws, 'room:snapshot', state.roomId, state.seq, snapshot);
  }

  _playerStatePayload(state, player) {
    return {
      you: buildPlayerView(state, player),
      roomStatus: state.status,
      roundNo: state.roundNo,
      seq: state.seq,
      settings: state.settings,
      winnersCount: logic.listWinners(state).length,
      maxWinners: state.settings.maxWinners,
      winners: logic.winnerSummaries(state),
    };
  }

  /** 對所有玩家連線發送各自的 player:state（已不在當前局的玩家改送 room:snapshot → needsRejoin） */
  _sendPlayerStates(state) {
    const entry = this.rooms.get(state.roomId);
    if (!entry) return;
    for (const [playerId, ws] of entry.players) {
      const player = state.players[playerId];
      if (player && player.roundNo === state.roundNo) {
        this._send(ws, 'player:state', state.roomId, state.seq, this._playerStatePayload(state, player));
      } else {
        this._send(ws, 'room:snapshot', state.roomId, state.seq, this.service.playerSnapshot(state, null));
      }
    }
  }

  _sendPlayerSnapshots(state) {
    const entry = this.rooms.get(state.roomId);
    if (!entry) return;
    for (const [playerId, ws] of entry.players) {
      const player = state.players[playerId] || null;
      this._send(ws, 'room:snapshot', state.roomId, state.seq, this.service.playerSnapshot(state, player));
    }
  }

  /** 把領域事件轉成前端訊息並廣播（number:drawn / feed:event / game:ended） */
  _broadcastEvents(state, newEvents) {
    for (const ce of toClientEvents(state, newEvents || [], this.service.now().getTime())) {
      this._broadcast(state.roomId, ce.type, ce.seq, ce.payload);
    }
  }

  _detachPlayers(roomId) {
    const entry = this.rooms.get(roomId);
    if (!entry) return;
    for (const ws of entry.players.values()) {
      ws.ctx = { roomId: null, role: null, playerId: null, hostToken: null, playerSecret: null };
    }
    entry.players.clear();
    if (entry.hosts.size === 0 && entry.stages.size === 0 && entry.players.size === 0) this.rooms.delete(roomId);
  }

  // -------------------------------------------------------------------------
  // 訊息路由
  // -------------------------------------------------------------------------

  async _onMessage(ws, msg) {
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') {
      throw new GameError('BAD_MESSAGE', '訊息格式錯誤', 400);
    }
    const type = msg.type;
    const payload = msg.payload && typeof msg.payload === 'object' ? msg.payload : {};
    const msgRoomId = normalizeRoomId(msg.roomId || payload.roomId || (ws.ctx && ws.ctx.roomId) || '');

    switch (type) {
      case 'host:auth':
        return this._onHostAuth(ws, msgRoomId, payload);
      case 'stage:auth':
        return this._onStageAuth(ws, msgRoomId, payload);
      case 'player:join':
        return this._onPlayerJoin(ws, msgRoomId, payload);
      case 'settings:update':
        return this._onSettingsUpdate(ws, msgRoomId, payload);
      case 'game:start':
        return this._onSimpleHost(ws, msgRoomId, 'start');
      case 'game:draw':
        return this._onDraw(ws, msgRoomId, payload);
      case 'game:end':
        return this._onSimpleHost(ws, msgRoomId, 'end');
      case 'game:reset':
        return this._onSimpleHost(ws, msgRoomId, 'reset');
      case 'card:mark':
        return this._onMark(ws, msgRoomId, payload);
      case 'player:claim_bingo':
        return this._onClaim(ws, msgRoomId, payload);
      default:
        throw new GameError('UNKNOWN_TYPE', `不支援的訊息類型：${type}`, 400);
    }
  }

  async _onHostAuth(ws, roomId, payload) {
    const hostToken = typeof payload.hostToken === 'string' ? payload.hostToken : '';
    const state = await this.service.authenticateHost(roomId, hostToken);
    this._registerHost(ws, roomId, hostToken);
    this._send(ws, 'room:snapshot', roomId, state.seq, this.service.hostSnapshot(state));

    // 補齊 lastSeq 之後的遺漏事件（重連時才帶 lastSeq；首次連線不補，避免重播舊動畫）
    const hasLastSeq = payload.lastSeq !== undefined && payload.lastSeq !== null && payload.lastSeq !== '';
    const lastSeq = hasLastSeq ? Number(payload.lastSeq) : NaN;
    if (Number.isFinite(lastSeq) && lastSeq >= 0 && lastSeq < state.seq) {
      const missed = state.events.filter((ev) => ev.seq > lastSeq);
      for (const ce of toClientEvents(state, missed, this.service.now().getTime())) {
        this._send(ws, ce.type, roomId, ce.seq, ce.payload);
      }
    }
  }

  async _onStageAuth(ws, roomId, payload) {
    const stagePin = typeof payload.pin === 'string' ? payload.pin : '';
    const state = await this.service.authenticateStage(roomId, stagePin);
    this._registerStage(ws, roomId);
    this._send(ws, 'room:snapshot', roomId, state.seq, this.service.stageSnapshot(state));

    // 補齊 lastSeq 之後的遺漏事件（僅當前局；首次連線不補，避免重播舊動畫）
    const hasLastSeq = payload.lastSeq !== undefined && payload.lastSeq !== null && payload.lastSeq !== '';
    const lastSeq = hasLastSeq ? Number(payload.lastSeq) : NaN;
    if (Number.isFinite(lastSeq) && lastSeq >= 0 && lastSeq < state.seq) {
      const missed = state.events.filter((ev) => ev.seq > lastSeq && ev.roundNo === state.roundNo);
      for (const ce of toClientEvents(state, missed, this.service.now().getTime())) {
        this._send(ws, ce.type, roomId, ce.seq, ce.payload);
      }
    }
  }

  /** 切斷房間內所有舞台連線（PIN 變更後舊觀眾需重新輸入 PIN） */
  detachStages(roomId) {
    const entry = this.rooms.get(roomId);
    if (!entry) return;
    for (const ws of Array.from(entry.stages)) {
      try { ws.close(4004, 'stage pin changed'); } catch (_) { /* ignore */ }
      this._unregister(ws);
    }
  }

  async _onPlayerJoin(ws, roomId, payload) {
    const isRejoin = Boolean(payload.playerId && payload.playerSecret);
    const params = isRejoin
      ? { playerId: payload.playerId, playerSecret: payload.playerSecret }
      : { nickname: payload.nickname };

    const out = await this.service.join(roomId, params);
    this._registerPlayer(ws, roomId, out.playerId, out.playerSecret || payload.playerSecret);
    const snapshot = { ...out.playerSnapshot };
    if (!out.rejoined && out.playerSecret) {
      // 新加入：憑證僅在此時回傳一次，玩家存於 localStorage 供日後重連
      snapshot.credentials = { playerId: out.playerId, playerSecret: out.playerSecret };
    }
    this._send(ws, 'room:snapshot', roomId, out.state.seq, snapshot);

    if (out.rejoined) {
      const hasLastSeq = payload.lastSeq !== undefined && payload.lastSeq !== null && payload.lastSeq !== '';
      const lastSeq = hasLastSeq ? Number(payload.lastSeq) : NaN;
      if (Number.isFinite(lastSeq) && lastSeq >= 0 && lastSeq < out.state.seq) {
        const missed = out.state.events.filter((ev) => ev.seq > lastSeq && ev.roundNo === out.state.roundNo);
        for (const ce of toClientEvents(out.state, missed, this.service.now().getTime())) {
          // 玩家只補 feed 事件；狀態已由 snapshot 完整還原
          if (ce.type === 'feed:event') this._send(ws, ce.type, roomId, ce.seq, ce.payload);
        }
      }
      return;
    }

    // 新玩家加入：推播 feed + 更新主持／舞台畫面大廳名單
    this._broadcastEvents(out.state, out.newEvents);
    this._sendHostSnapshots(out.state);
    this._sendStageSnapshots(out.state);
  }

  async _onSettingsUpdate(ws, roomId, payload) {
    this._requireHost(ws, roomId);
    const out = await this.service.updateSettings(roomId, ws.ctx.hostToken, payload.settings || payload);
    this._broadcastEvents(out.state, out.newEvents);
    this._sendPlayerSnapshots(out.state); // 盤面變更時已重新發卡
    this._sendHostSnapshots(out.state);
    this._sendStageSnapshots(out.state);
  }

  async _onSimpleHost(ws, roomId, action) {
    this._requireHost(ws, roomId);
    const token = ws.ctx.hostToken;
    let out;
    if (action === 'start') out = await this.service.startGame(roomId, token);
    else if (action === 'end') out = await this.service.endGame(roomId, token);
    else out = await this.service.resetRoom(roomId, token);

    this._broadcastEvents(out.state, out.newEvents);
    if (action === 'start') {
      this._sendPlayerSnapshots(out.state);
      this._sendHostSnapshots(out.state);
      this._sendStageSnapshots(out.state);
    } else if (action === 'end') {
      this._sendPlayerSnapshots(out.state);
      this._sendHostSnapshots(out.state);
      this._sendStageSnapshots(out.state);
    } else {
      // reset：先讓玩家收到 needsRejoin 快照，再解除玩家註冊（socket 保持連線可重新加入）
      this._sendPlayerSnapshots(out.state);
      this._sendHostSnapshots(out.state);
      this._sendStageSnapshots(out.state);
      this._detachPlayers(roomId);
    }
  }

  async _onDraw(ws, roomId, payload) {
    this._requireHost(ws, roomId);
    const out = await this.service.draw(roomId, ws.ctx.hostToken, payload.drawId);
    if (out.res.duplicate) {
      this._send(ws, 'room:snapshot', roomId, out.state.seq, out.hostSnapshot);
      return;
    }
    this._broadcastEvents(out.state, out.newEvents);
    this._sendHostSnapshots(out.state);
    this._sendStageSnapshots(out.state);
    if (out.res.ended) this._sendPlayerSnapshots(out.state);
  }

  async _onMark(ws, roomId, payload) {
    this._requirePlayer(ws, roomId);
    const out = await this.service.mark(roomId, {
      playerId: ws.ctx.playerId,
      playerSecret: ws.ctx.playerSecret,
      number: payload.number,
    });

    // 先回覆操作者自己的最新狀態
    this._send(ws, 'player:state', roomId, out.state.seq, this._playerStatePayload(out.state, out.res.player));
    const ev = out.res.evaluation;
    if (ev.eligible && !out.res.duplicate) {
      this._send(ws, 'bingo:eligible', roomId, out.state.seq, {
        you: out.playerView,
        linesCompleted: ev.linesCompleted,
        targetLines: ev.targetLines,
        winCondition: ev.winCondition,
        message: '已達成 BINGO 條件！快按下 BINGO 按鈕！',
      });
    }
    this._broadcastEvents(out.state, out.newEvents); // listen / eligible feed
    if (!out.res.duplicate) {
      // 更新聽牌／可 BINGO 計數
      this._sendHostSnapshots(out.state);
      this._sendStageSnapshots(out.state);
    }
  }

  async _onClaim(ws, roomId, payload) {
    this._requirePlayer(ws, roomId);
    const out = await this.service.claimBingo(roomId, {
      playerId: ws.ctx.playerId,
      playerSecret: ws.ctx.playerSecret,
      claimId: payload.claimId,
    });

    this._send(ws, 'player:state', roomId, out.state.seq, this._playerStatePayload(out.state, out.res.player));
    if (out.res.duplicate) return;

    this._broadcastEvents(out.state, out.newEvents); // bingo feed、可能緊接 end + game:ended
    this._sendHostSnapshots(out.state);
    this._sendStageSnapshots(out.state);
    this._sendPlayerStates(out.state); // 所有玩家更新自己的狀態／中獎名額
  }
}

module.exports = { WsHub, AUTH_TIMEOUT_MS };
