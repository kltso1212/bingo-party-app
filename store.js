'use strict';

/**
 * store.js — 持久化轉接介面
 *
 *  - HomeSqliteStore：家用版（Node.js 內建 node:sqlite、WAL、BEGIN IMMEDIATE 交易），
 *                     資料表：rooms / players / events / rounds（皆含 room_id 與 round_no）。
 *  - CloudStore：雲端版（Vercel Serverless），將整間房間存成單一 JSON 文件並設定 24 小時 TTL；
 *                可搭配 Upstash Redis REST（UPSTASH_REDIS_REST_URL/TOKEN 或 Vercel KV 的
 *                KV_REST_API_URL/KV_REST_API_TOKEN），未設定時退回單程序記憶體後端（僅適合本機開發）。
 *
 * 兩種 adapter 都提供相同的介面：
 *   init(), createRoom(state), getRoom(roomId, nowIso), transact(roomId, fn), deleteRoom(roomId),
 *   pruneExpired(nowIso), close()
 * transact(roomId, fn) 會以原子方式載入 state、執行 fn(state)、將結果寫回；fn 回傳 { ok:false } 或拋錯則不寫回。
 */

const path = require('path');
const fs = require('fs');
const { GameError } = require('./game-error');

const CLOUD_TTL_SECONDS = 86400; // 24 小時
const ROOM_KEY_PREFIX = 'bingo:room:';

function safeJsonParse(text, fallback) {
  if (text === null || text === undefined) return fallback;
  try {
    return JSON.parse(text);
  } catch (_) {
    return fallback;
  }
}

// ===========================================================================
// 家用版：SQLite (node:sqlite)
// ===========================================================================

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS rooms (
  room_id TEXT PRIMARY KEY,
  host_token_hash TEXT NOT NULL,
  stage_pin_hash TEXT,
  status TEXT NOT NULL CHECK (status IN ('lobby','playing','ended')),
  round_no INTEGER NOT NULL DEFAULT 1,
  settings_json TEXT NOT NULL,
  drawn_numbers_json TEXT NOT NULL DEFAULT '[]',
  seq INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  round_started_at TEXT,
  ended_at TEXT,
  end_reason TEXT,
  recent_draw_ids_json TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS players (
  player_id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  round_no INTEGER NOT NULL,
  session_hash TEXT NOT NULL,
  nickname TEXT NOT NULL,
  card_json TEXT NOT NULL,
  marked_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','listen','bingo')),
  bingo_order INTEGER,
  bingo_at TEXT,
  joined_at TEXT NOT NULL,
  claim_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_players_room_round ON players (room_id, round_no);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id TEXT NOT NULL,
  round_no INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('join','draw','listen','bingo','end','system')),
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_events_room_seq ON events (room_id, seq);

CREATE TABLE IF NOT EXISTS rounds (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id TEXT NOT NULL,
  round_no INTEGER NOT NULL,
  settings_json TEXT NOT NULL,
  winners_json TEXT NOT NULL,
  drawn_numbers_json TEXT NOT NULL,
  started_at TEXT,
  ended_at TEXT,
  UNIQUE (room_id, round_no)
);
`;

class HomeSqliteStore {
  /**
   * @param {{ dbPath?: string }} [options] dbPath 可為檔案路徑或 ':memory:'
   */
  constructor(options = {}) {
    this.mode = 'home';
    this.backendName = 'sqlite';
    this.dbPath = options.dbPath || path.join(__dirname, 'data', 'bingo.db');
    this.db = null;
  }

  init() {
    if (this.db) return this;
    // 延遲載入：雲端 Serverless 環境不會執行到這裡，避免不支援 node:sqlite 的執行環境出錯
    const { DatabaseSync } = require('node:sqlite');
    if (this.dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec(SCHEMA_SQL);
    // 舊版資料庫升級：補上舞台觀眾 PIN 雜湊欄位（既有房間可再由主持設定）
    const roomCols = this.db.prepare('PRAGMA table_info(rooms)').all();
    if (!roomCols.some((c) => c.name === 'stage_pin_hash')) {
      this.db.exec('ALTER TABLE rooms ADD COLUMN stage_pin_hash TEXT');
    }
    this._stmt = {
      getRoom: this.db.prepare('SELECT * FROM rooms WHERE room_id = ?'),
      getPlayers: this.db.prepare('SELECT * FROM players WHERE room_id = ? AND round_no = ? ORDER BY joined_at ASC'),
      getEvents: this.db.prepare('SELECT seq, round_no, type, payload_json, created_at FROM events WHERE room_id = ? ORDER BY seq ASC'),
      getRounds: this.db.prepare('SELECT * FROM rounds WHERE room_id = ? ORDER BY round_no ASC'),
      upsertRoom: this.db.prepare(`
        INSERT INTO rooms (room_id, host_token_hash, stage_pin_hash, status, round_no, settings_json, drawn_numbers_json, seq, expires_at,
                           created_at, updated_at, round_started_at, ended_at, end_reason, recent_draw_ids_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(room_id) DO UPDATE SET
          host_token_hash = excluded.host_token_hash,
          stage_pin_hash = excluded.stage_pin_hash,
          status = excluded.status,
          round_no = excluded.round_no,
          settings_json = excluded.settings_json,
          drawn_numbers_json = excluded.drawn_numbers_json,
          seq = excluded.seq,
          expires_at = excluded.expires_at,
          updated_at = excluded.updated_at,
          round_started_at = excluded.round_started_at,
          ended_at = excluded.ended_at,
          end_reason = excluded.end_reason,
          recent_draw_ids_json = excluded.recent_draw_ids_json
      `),
      upsertPlayer: this.db.prepare(`
        INSERT INTO players (player_id, room_id, round_no, session_hash, nickname, card_json, marked_json, status,
                             bingo_order, bingo_at, joined_at, claim_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(player_id) DO UPDATE SET
          room_id = excluded.room_id,
          round_no = excluded.round_no,
          session_hash = excluded.session_hash,
          nickname = excluded.nickname,
          card_json = excluded.card_json,
          marked_json = excluded.marked_json,
          status = excluded.status,
          bingo_order = excluded.bingo_order,
          bingo_at = excluded.bingo_at,
          joined_at = excluded.joined_at,
          claim_id = excluded.claim_id
      `),
      deletePlayer: this.db.prepare('DELETE FROM players WHERE player_id = ?'),
      deletePlayersOfRoom: this.db.prepare('DELETE FROM players WHERE room_id = ?'),
      getPlayerIds: this.db.prepare('SELECT player_id FROM players WHERE room_id = ?'),
      insertEvent: this.db.prepare(
        'INSERT OR IGNORE INTO events (room_id, round_no, seq, type, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)'
      ),
      upsertRound: this.db.prepare(`
        INSERT INTO rounds (room_id, round_no, settings_json, winners_json, drawn_numbers_json, started_at, ended_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(room_id, round_no) DO UPDATE SET
          settings_json = excluded.settings_json,
          winners_json = excluded.winners_json,
          drawn_numbers_json = excluded.drawn_numbers_json,
          started_at = excluded.started_at,
          ended_at = excluded.ended_at
      `),
      deleteEvents: this.db.prepare('DELETE FROM events WHERE room_id = ?'),
      deleteRounds: this.db.prepare('DELETE FROM rounds WHERE room_id = ?'),
      deleteRoom: this.db.prepare('DELETE FROM rooms WHERE room_id = ?'),
      listExpired: this.db.prepare('SELECT room_id FROM rooms WHERE expires_at IS NOT NULL AND expires_at <= ?'),
    };
    return this;
  }

  _requireDb() {
    if (!this.db) this.init();
    return this.db;
  }

  /** 讀取房間（含 players / events / rounds）→ state 或 null；過期房間順手刪除 */
  getRoom(roomId, nowIso = new Date().toISOString()) {
    this._requireDb();
    const row = this._stmt.getRoom.get(roomId);
    if (!row) return null;
    if (row.expires_at && row.expires_at <= nowIso) {
      this.deleteRoom(roomId);
      return null;
    }
    return this._hydrate(row);
  }

  _hydrate(row) {
    const players = {};
    for (const p of this._stmt.getPlayers.all(row.room_id, row.round_no)) {
      players[p.player_id] = {
        playerId: p.player_id,
        roundNo: p.round_no,
        sessionHash: p.session_hash,
        nickname: p.nickname,
        card: safeJsonParse(p.card_json, []),
        marked: safeJsonParse(p.marked_json, []),
        status: p.status,
        bingoOrder: p.bingo_order,
        bingoAt: p.bingo_at,
        joinedAt: p.joined_at,
        claimId: p.claim_id || null,
      };
    }
    const events = this._stmt.getEvents.all(row.room_id).map((e) => ({
      seq: e.seq,
      roundNo: e.round_no,
      type: e.type,
      payload: safeJsonParse(e.payload_json, {}),
      createdAt: e.created_at,
    }));
    const rounds = this._stmt.getRounds.all(row.room_id).map((r) => ({
      roundNo: r.round_no,
      settings: safeJsonParse(r.settings_json, {}),
      winners: safeJsonParse(r.winners_json, []),
      drawnNumbers: safeJsonParse(r.drawn_numbers_json, []),
      startedAt: r.started_at,
      endedAt: r.ended_at,
    }));
    return {
      version: 0,
      roomId: row.room_id,
      hostTokenHash: row.host_token_hash,
      stagePinHash: row.stage_pin_hash || null,
      status: row.status,
      roundNo: row.round_no,
      settings: safeJsonParse(row.settings_json, {}),
      drawn: safeJsonParse(row.drawn_numbers_json, []),
      seq: row.seq,
      expiresAt: row.expires_at || null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      roundStartedAt: row.round_started_at || null,
      endedAt: row.ended_at || null,
      endReason: row.end_reason || null,
      recentDrawIds: safeJsonParse(row.recent_draw_ids_json, []),
      players,
      events,
      rounds,
    };
  }

  /** 寫回整間房間；prevSeq 用於只插入新事件 */
  _persist(state, prevSeq) {
    const s = this._stmt;
    s.upsertRoom.run(
      state.roomId,
      state.hostTokenHash,
      state.stagePinHash || null,
      state.status,
      state.roundNo,
      JSON.stringify(state.settings),
      JSON.stringify(state.drawn || []),
      state.seq || 0,
      state.expiresAt || null,
      state.createdAt,
      state.updatedAt || state.createdAt,
      state.roundStartedAt || null,
      state.endedAt || null,
      state.endReason || null,
      JSON.stringify(state.recentDrawIds || [])
    );

    // 玩家：以 state.players 為準（reset 後 state.players 為空 → 清空當前局玩家）
    const existing = s.getPlayerIds.all(state.roomId).map((r) => r.player_id);
    const keep = new Set(Object.keys(state.players || {}));
    for (const pid of existing) {
      if (!keep.has(pid)) s.deletePlayer.run(pid);
    }
    for (const p of Object.values(state.players || {})) {
      s.upsertPlayer.run(
        p.playerId,
        state.roomId,
        p.roundNo,
        p.sessionHash,
        p.nickname,
        JSON.stringify(p.card),
        JSON.stringify(p.marked || []),
        p.status,
        p.bingoOrder ?? null,
        p.bingoAt ?? null,
        p.joinedAt,
        p.claimId ?? null
      );
    }

    // 事件：只追加 seq 大於載入時的事件
    for (const ev of state.events || []) {
      if (ev.seq > prevSeq) {
        s.insertEvent.run(state.roomId, ev.roundNo, ev.seq, ev.type, JSON.stringify(ev.payload || {}), ev.createdAt);
      }
    }

    // 歷史局數封存
    for (const r of state.rounds || []) {
      s.upsertRound.run(
        state.roomId,
        r.roundNo,
        JSON.stringify(r.settings),
        JSON.stringify(r.winners || []),
        JSON.stringify(r.drawnNumbers || []),
        r.startedAt || null,
        r.endedAt || null
      );
    }
  }

  /** 建立新房間；roomId 已存在時回傳 false（不覆寫） */
  createRoom(state) {
    this._requireDb();
    const db = this.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const exists = this._stmt.getRoom.get(state.roomId);
      if (exists) {
        db.exec('ROLLBACK');
        return false;
      }
      this._persist(state, -1);
      db.exec('COMMIT');
      return true;
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch (_) { /* ignore */ }
      throw err;
    }
  }

  /**
   * 原子交易：載入 → fn(state) → 寫回。room 不存在回傳 null。
   * fn 回傳 { ok:false, ... } 時不寫回（但仍 COMMIT 空交易）。
   */
  transact(roomId, fn) {
    this._requireDb();
    const db = this.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = this._stmt.getRoom.get(roomId);
      if (!row) {
        db.exec('ROLLBACK');
        return null;
      }
      if (row.expires_at && row.expires_at <= new Date().toISOString()) {
        this._deleteRoomRows(roomId);
        db.exec('COMMIT');
        return null;
      }
      const state = this._hydrate(row);
      const prevSeq = state.seq;
      const prevUpdatedAt = row.updated_at;
      const result = fn(state);
      if (result && result.ok === false) {
        db.exec('ROLLBACK');
        return result;
      }
      // 只有真的發生變化才更新 updated_at（seq 增加或 updatedAt 被 fn 改動）
      if (!state.updatedAt || state.updatedAt === prevUpdatedAt) {
        state.updatedAt = new Date().toISOString();
      }
      this._persist(state, prevSeq);
      db.exec('COMMIT');
      return result;
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch (_) { /* ignore */ }
      throw err;
    }
  }

  _deleteRoomRows(roomId) {
    this._stmt.deleteEvents.run(roomId);
    this._stmt.deletePlayersOfRoom.run(roomId);
    this._stmt.deleteRounds.run(roomId);
    this._stmt.deleteRoom.run(roomId);
  }

  deleteRoom(roomId) {
    this._requireDb();
    const db = this.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      this._deleteRoomRows(roomId);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch (_) { /* ignore */ }
      throw err;
    }
  }

  /** 刪除所有已過期的房間（家用版 expires_at 為 NULL，通常不會刪到任何資料） */
  pruneExpired(nowIso = new Date().toISOString()) {
    this._requireDb();
    const rows = this._stmt.listExpired.all(nowIso);
    for (const r of rows) this.deleteRoom(r.room_id);
    return rows.length;
  }

  close() {
    if (this.db) {
      try { this.db.close(); } catch (_) { /* ignore */ }
      this.db = null;
    }
  }
}

// ===========================================================================
// 雲端版：CloudStore + 後端（Upstash Redis REST / 記憶體）
// ===========================================================================

/** 記憶體內後端（單程序；適合本機開發與測試，不適合多實例正式環境） */
class MemoryCloudBackend {
  constructor() {
    this.name = 'memory';
    this.map = new Map();
    this.now = () => Date.now();
  }

  _entry(key) {
    const entry = this.map.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== null && entry.expiresAt <= this.now()) {
      this.map.delete(key);
      return null;
    }
    return entry;
  }

  async get(key) {
    const e = this._entry(key);
    return e ? e.value : null;
  }

  async setNX(key, value, { ttlSeconds } = {}) {
    if (this._entry(key)) return false;
    this.map.set(key, { value, expiresAt: ttlSeconds ? this.now() + ttlSeconds * 1000 : null });
    return true;
  }

  async cas(key, expectedVersion, newValue, { ttlSeconds } = {}) {
    const e = this._entry(key);
    if (!e) return false;
    const doc = safeJsonParse(e.value, null);
    const cur = doc && typeof doc === 'object' ? Number(doc.version) || 0 : 0;
    if (cur !== Number(expectedVersion)) return false;
    this.map.set(key, { value: newValue, expiresAt: ttlSeconds ? this.now() + ttlSeconds * 1000 : null });
    return true;
  }

  async del(key) {
    this.map.delete(key);
  }

  async incrWithTtl(key, ttlSeconds) {
    const e = this._entry(key);
    const next = e ? Number(e.value) + 1 : 1;
    this.map.set(key, { value: String(next), expiresAt: this.now() + ttlSeconds * 1000 });
    return next;
  }

  sweep() {
    for (const key of Array.from(this.map.keys())) this._entry(key);
  }

  size() {
    return this.map.size;
  }
}

const CAS_SCRIPT = `
local cur = redis.call('GET', KEYS[1])
if not cur then return -1 end
local ok, doc = pcall(cjson.decode, cur)
local ver = '-1'
if ok and type(doc) == 'table' then ver = tostring(doc.version or 0) end
if ver ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2], 'EX', tonumber(ARGV[3]))
return 1
`;

/** Upstash Redis REST 後端（零依賴，使用原生 fetch；相容 Vercel KV 環境變數） */
class UpstashCloudBackend {
  /**
   * @param {{ url: string, token: string, fetchImpl?: typeof fetch }} options
   */
  constructor({ url, token, fetchImpl }) {
    if (!url || !token) throw new Error('UpstashCloudBackend 需要 url 與 token');
    this.name = 'upstash';
    this.url = String(url).replace(/\/+$/, '');
    this.token = token;
    this.fetchImpl = fetchImpl || ((...args) => fetch(...args));
  }

  async _command(args) {
    const res = await this.fetchImpl(this.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(args.map((a) => (typeof a === 'number' ? String(a) : a))),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) {
      throw new Error(`Upstash Redis 錯誤：${data.error || `HTTP ${res.status}`}`);
    }
    return data.result;
  }

  async get(key) {
    const result = await this._command(['GET', key]);
    return result === null || result === undefined ? null : String(result);
  }

  async setNX(key, value, { ttlSeconds } = {}) {
    const args = ['SET', key, value, 'NX'];
    if (ttlSeconds) args.push('EX', ttlSeconds);
    const result = await this._command(args);
    return result === 'OK';
  }

  async cas(key, expectedVersion, newValue, { ttlSeconds } = {}) {
    const result = await this._command([
      'EVAL',
      CAS_SCRIPT,
      '1',
      key,
      String(expectedVersion),
      newValue,
      String(ttlSeconds || CLOUD_TTL_SECONDS),
    ]);
    return Number(result) === 1;
  }

  async del(key) {
    await this._command(['DEL', key]);
  }

  async incrWithTtl(key, ttlSeconds) {
    const res = await this.fetchImpl(`${this.url}/pipeline`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify([
        ['INCR', key],
        ['EXPIRE', key, String(ttlSeconds)],
      ]),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !Array.isArray(data) || data[0] && data[0].error) {
      throw new Error('Upstash Redis 速率限制指令失敗');
    }
    return Number(data[0] && data[0].result) || 0;
  }

  sweep() {
    // TTL 由 Redis 原生處理
  }
}

class CloudStore {
  /**
   * @param {{ backend: MemoryCloudBackend|UpstashCloudBackend, ttlSeconds?: number, keyPrefix?: string }} options
   */
  constructor({ backend, ttlSeconds = CLOUD_TTL_SECONDS, keyPrefix = ROOM_KEY_PREFIX }) {
    this.mode = 'cloud';
    this.backend = backend;
    this.backendName = backend.name || 'custom';
    this.ttlSeconds = ttlSeconds;
    this.keyPrefix = keyPrefix;
  }

  init() {
    return this;
  }

  _key(roomId) {
    return `${this.keyPrefix}${roomId}`;
  }

  _isExpired(doc, nowIso) {
    return Boolean(doc && doc.expiresAt && doc.expiresAt <= nowIso);
  }

  async createRoom(state) {
    const doc = { ...state, version: 1 };
    const ok = await this.backend.setNX(this._key(state.roomId), JSON.stringify(doc), { ttlSeconds: this.ttlSeconds });
    return Boolean(ok);
  }

  async getRoom(roomId, nowIso = new Date().toISOString()) {
    const raw = await this.backend.get(this._key(roomId));
    if (!raw) return null;
    const doc = safeJsonParse(raw, null);
    if (!doc || typeof doc !== 'object') return null;
    if (this._isExpired(doc, nowIso)) {
      await this.backend.del(this._key(roomId));
      return null;
    }
    return doc;
  }

  async transact(roomId, fn, options = {}) {
    // 派對情境下多位玩家同時標記／搶 BINGO 會在同一份房間文件上競爭；
    // 每次重試約為一次 Upstash 往返，25 次可吸收數十人同時送出的突發流量。
    const maxAttempts = options.maxAttempts || 25;
    const key = this._key(roomId);
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const raw = await this.backend.get(key);
      if (!raw) return null;
      const doc = safeJsonParse(raw, null);
      if (!doc || typeof doc !== 'object') return null;
      const nowIso = options.nowIso || new Date().toISOString();
      if (this._isExpired(doc, nowIso)) {
        await this.backend.del(key);
        return null;
      }
      const expectedVersion = Number(doc.version) || 0;
      const result = fn(doc);
      if (result && result.ok === false) return result;
      doc.version = expectedVersion + 1;
      const ok = await this.backend.cas(key, expectedVersion, JSON.stringify(doc), { ttlSeconds: this.ttlSeconds });
      if (ok) return result;
      // 版本衝突：重新載入最新狀態再試（fn 會在新鮮 state 上重跑）
    }
    throw new GameError('STORE_BUSY', '伺服器忙碌中，請再試一次', 503);
  }

  async deleteRoom(roomId) {
    await this.backend.del(this._key(roomId));
  }

  /** 記憶體後端主動清理過期房間；Upstash 由 TTL 自動過期 */
  async pruneExpired() {
    if (typeof this.backend.sweep === 'function') this.backend.sweep();
    return 0;
  }

  close() {}
}

// ===========================================================================
// 工廠
// ===========================================================================

function resolveUpstashConfig(env = process.env) {
  const url = env.UPSTASH_REDIS_REST_URL || env.KV_REST_API_URL || '';
  const token = env.UPSTASH_REDIS_REST_TOKEN || env.KV_REST_API_TOKEN || '';
  if (url && token) return { url, token };
  return null;
}

/**
 * 依執行模式建立 store。
 * @param {{ mode?: string, dbPath?: string, ttlSeconds?: number, upstash?: {url:string, token:string}, env?: object, logger?: Console }} options
 */
function createStore(options = {}) {
  const env = options.env || process.env;
  const mode = options.mode || env.APP_MODE || 'home';
  const logger = options.logger || console;

  if (mode === 'cloud') {
    const upstash = options.upstash || resolveUpstashConfig(env);
    const ttlSeconds = options.ttlSeconds || CLOUD_TTL_SECONDS;
    if (upstash) {
      return new CloudStore({ backend: new UpstashCloudBackend(upstash), ttlSeconds });
    }
    logger.warn('[store] 未設定 UPSTASH_REDIS_REST_URL / TOKEN（或 KV_REST_API_URL / TOKEN），雲端模式改用記憶體後端（僅限單一實例／本機開發）。');
    return new CloudStore({ backend: new MemoryCloudBackend(), ttlSeconds });
  }

  const dbPath = options.dbPath || env.DB_PATH || path.join(__dirname, 'data', 'bingo.db');
  return new HomeSqliteStore({ dbPath });
}

module.exports = {
  CLOUD_TTL_SECONDS,
  ROOM_KEY_PREFIX,
  HomeSqliteStore,
  MemoryCloudBackend,
  UpstashCloudBackend,
  CloudStore,
  CAS_SCRIPT,
  createStore,
  resolveUpstashConfig,
};
