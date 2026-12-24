/* common.js — 前端共用工具：API、音效、彩帶、WebSocket / 短輪詢傳輸、設定摘要與警告 */
(() => {
  'use strict';

  // -------------------------------------------------------------------------
  // 基本工具
  // -------------------------------------------------------------------------

  function $(id) {
    return document.getElementById(id);
  }

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === null || v === undefined || v === false) continue;
        if (k === 'class') node.className = v;
        else if (k === 'text') node.textContent = v;
        else if (k === 'dataset') Object.assign(node.dataset, v);
        else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
        else if (v === true) node.setAttribute(k, '');
        else node.setAttribute(k, String(v));
      }
    }
    if (children !== undefined && children !== null) {
      for (const child of Array.isArray(children) ? children : [children]) {
        if (child === null || child === undefined || child === false) continue;
        node.appendChild(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child);
      }
    }
    return node;
  }

  function escapeHtml(s) {
    return String(s === null || s === undefined ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function uid(prefix = 'id') {
    try {
      if (window.crypto && typeof window.crypto.randomUUID === 'function') {
        return `${prefix}_${window.crypto.randomUUID()}`;
      }
    } catch (_) { /* ignore */ }
    const rand = Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 10);
    return `${prefix}_${Date.now().toString(36)}_${rand}`;
  }

  function formatClock(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  function formatDateTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard && window.isSecureContext !== false) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (_) { /* fall through */ }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch (_) {
      return false;
    }
  }

  // -------------------------------------------------------------------------
  // Toast
  // -------------------------------------------------------------------------

  let toastTimer = null;
  function toast(msg, { type = 'info', duration = 3000 } = {}) {
    let node = $('toast');
    if (!node) {
      node = el('div', { id: 'toast', class: 'toast hidden' });
      document.body.appendChild(node);
    }
    node.textContent = msg;
    node.className = `toast toast-${type}`;
    node.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => node.classList.add('hidden'), duration);
  }

  // -------------------------------------------------------------------------
  // API helper
  // -------------------------------------------------------------------------

  async function api(method, url, { body, headers = {}, raw = false } = {}) {
    const opts = { method, cache: 'no-store', headers: { ...headers } };
    if (body !== undefined && body !== null) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = typeof body === 'string' ? body : JSON.stringify(body);
    }
    let res;
    try {
      res = await fetch(url, opts);
    } catch (networkErr) {
      const err = new Error('無法連線到伺服器，請檢查網路');
      err.code = 'NETWORK';
      err.status = 0;
      throw err;
    }
    if (raw) {
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        const err = new Error(data.error || `請求失敗 (${res.status})`);
        err.code = data.code || 'HTTP_ERROR';
        err.status = res.status;
        throw err;
      }
      return res;
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `請求失敗 (${res.status})`);
      err.code = data.code || 'HTTP_ERROR';
      err.status = res.status;
      throw err;
    }
    return data;
  }

  // -------------------------------------------------------------------------
  // 音效（Web Audio，100% 離線）
  // -------------------------------------------------------------------------

  const Sound = (() => {
    let enabled = true;
    try {
      enabled = localStorage.getItem('bingo_sound') !== 'off';
    } catch (_) { /* ignore */ }
    let ctx = null;

    function ensure() {
      if (!enabled) return null;
      if (!ctx) {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (Ctx) ctx = new Ctx();
      }
      if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {});
      return ctx;
    }

    function tone(freq, startOffset, duration, { type = 'sine', gainPeak = 0.07, endFreq = null } = {}) {
      const c = ensure();
      if (!c) return;
      const now = c.currentTime + startOffset;
      const osc = c.createOscillator();
      const gain = c.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, now);
      if (endFreq) osc.frequency.exponentialRampToValueAtTime(endFreq, now + duration * 0.9);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.linearRampToValueAtTime(gainPeak, now + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
      osc.connect(gain);
      gain.connect(c.destination);
      osc.start(now);
      osc.stop(now + duration + 0.02);
    }

    return {
      isEnabled: () => enabled,
      setEnabled(v) {
        enabled = Boolean(v);
        try { localStorage.setItem('bingo_sound', enabled ? 'on' : 'off'); } catch (_) { /* ignore */ }
        if (enabled) ensure();
      },
      unlock() { ensure(); },
      click() {
        tone(440, 0, 0.05, { type: 'sine', gainPeak: 0.04, endFreq: 320 });
      },
      tick() {
        tone(520, 0, 0.045, { type: 'sine', gainPeak: 0.045, endFreq: 340 });
      },
      reveal() {
        const freqs = [523.25, 659.25, 783.99, 1046.5];
        freqs.forEach((f, i) => tone(f, i * 0.055, 0.5, { type: 'triangle', gainPeak: 0.075 }));
      },
      listen() {
        tone(783.99, 0, 0.18, { type: 'triangle', gainPeak: 0.07 });
        tone(987.77, 0.13, 0.28, { type: 'triangle', gainPeak: 0.07 });
      },
      error() {
        tone(196, 0, 0.18, { type: 'sawtooth', gainPeak: 0.035 });
        tone(155, 0.12, 0.22, { type: 'sawtooth', gainPeak: 0.035 });
      },
      bingo() {
        const melody = [523.25, 659.25, 783.99, 1046.5, 1318.51, 1046.5, 1318.51, 1567.98];
        melody.forEach((f, i) => {
          tone(f, i * 0.11, 0.42, { type: 'triangle', gainPeak: 0.085 });
          tone(f / 2, i * 0.11, 0.42, { type: 'sine', gainPeak: 0.035 });
        });
        tone(523.25, 0.9, 1.1, { type: 'triangle', gainPeak: 0.06 });
        tone(659.25, 0.9, 1.1, { type: 'triangle', gainPeak: 0.05 });
        tone(783.99, 0.9, 1.1, { type: 'triangle', gainPeak: 0.05 });
      },
    };
  })();

  // -------------------------------------------------------------------------
  // Canvas 彩帶
  // -------------------------------------------------------------------------

  const Confetti = {
    particles: [],
    rafId: null,
    canvas: null,
    ctx: null,
    launch(opts = {}) {
      const canvas = $('confetti-canvas');
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      this.canvas = canvas;
      this.ctx = ctx;
      canvas.width = window.innerWidth;
      canvas.height = window.innerHeight;

      const count = opts.count || 80;
      const colors = ['#eed59e', '#e5c17b', '#ffffff', '#f5d07a', '#93c5fd', '#fca5a5'];
      const originX = canvas.width * (opts.originX || 0.5);
      const originY = canvas.height * (opts.originY || 0.42);

      for (let i = 0; i < count; i++) {
        const angle = -Math.PI / 2 + (Math.random() - 0.5) * (opts.spread || 2.4);
        const speed = 5 + Math.random() * 10;
        this.particles.push({
          x: originX + (Math.random() - 0.5) * 140,
          y: originY + (Math.random() - 0.5) * 40,
          vx: Math.cos(angle) * speed,
          vy: Math.sin(angle) * speed - 2,
          size: 4 + Math.random() * 6,
          color: colors[i % colors.length],
          alpha: 1,
          rot: Math.random() * Math.PI * 2,
          vRot: (Math.random() - 0.5) * 0.24,
        });
      }

      if (!this.rafId) {
        const tick = () => {
          const c = this.ctx;
          const cv = this.canvas;
          c.clearRect(0, 0, cv.width, cv.height);
          this.particles = this.particles.filter((p) => p.alpha > 0.02 && p.y < cv.height + 30);
          for (const p of this.particles) {
            p.x += p.vx;
            p.y += p.vy;
            p.vy += 0.24;
            p.vx *= 0.992;
            p.rot += p.vRot;
            p.alpha *= 0.986;
            c.save();
            c.globalAlpha = p.alpha;
            c.translate(p.x, p.y);
            c.rotate(p.rot);
            c.fillStyle = p.color;
            c.fillRect(-p.size / 2, -p.size / 4, p.size, p.size / 2);
            c.restore();
          }
          if (this.particles.length > 0) {
            this.rafId = requestAnimationFrame(tick);
          } else {
            c.clearRect(0, 0, cv.width, cv.height);
            this.rafId = null;
          }
        };
        this.rafId = requestAnimationFrame(tick);
      }
    },
  };

  // -------------------------------------------------------------------------
  // 設定摘要 / 防呆警告（與後端 bingo-engine 相同規則的前端版本，僅供即時顯示）
  // -------------------------------------------------------------------------

  function conditionLabel(settings) {
    if (!settings) return '';
    if (settings.winCondition === 'full_house') return settings.gridSize === 5 ? '全滿（25/25 含 FREE）' : '全滿（9/9）';
    return `${settings.targetLines} 線`;
  }

  function settingsSummary(settings) {
    if (!settings) return '';
    return `${settings.gridSize}×${settings.gridSize} · 1-${settings.numberRange} · ${conditionLabel(settings)}`;
  }

  function settingsWarnings(settings, participants) {
    const warnings = [];
    if (!settings) return warnings;
    const n = Number.isFinite(participants) ? participants : Number(settings.maxPlayers) || 0;
    const { gridSize, numberRange, winCondition, targetLines } = settings;
    if (n >= 50 && gridSize === 3 && winCondition === 'lines' && Number(targetLines) === 1) {
      warnings.push('參加人數達 50 人以上時，3×3 搭配 1 線容易同時多人中獎；建議改用 5×5 或提高線數。');
    }
    if (gridSize === 5 && Number(numberRange) === 25) {
      warnings.push('5×5 搭配 1-25 數字範圍過小，容易同時多人中獎，甚至幾乎全員同時全滿；建議改用 1-50 或 1-75。');
    }
    return warnings;
  }

  function recommendationFor(participants, list) {
    const n = Number(participants) || 0;
    if (!Array.isArray(list) || list.length === 0) return null;
    if (n <= 10) return { index: 0, ...list[0] };
    if (n <= 30) return { index: 1, ...list[1] };
    if (n <= 100) return { index: 2, ...list[2] };
    return { index: 3, ...list[3] };
  }

  /** 送出設定表單前檢核（回傳錯誤字串；空字串代表通過） */
  function validateSettings(settings) {
    const mp = Number(settings.maxPlayers);
    const mw = Number(settings.maxWinners);
    if (!Number.isInteger(mp) || mp < 2 || mp > 300) return '參加人數上限需為 2–300 的整數';
    if (!Number.isInteger(mw) || mw < 1 || mw > 50) return '中獎名額需為 1–50 的整數';
    if (![3, 5].includes(Number(settings.gridSize))) return '盤面大小僅支援 3×3 或 5×5';
    if (![25, 50, 75].includes(Number(settings.numberRange))) return '數字範圍僅支援 1-25、1-50 或 1-75';
    if (settings.winCondition === 'lines' && ![1, 2, 3].includes(Number(settings.targetLines))) return '勝出線數僅支援 1、2、3 線';
    return '';
  }

  // -------------------------------------------------------------------------
  // 傳輸層：共用事件分派
  // -------------------------------------------------------------------------

  class BaseTransport {
    constructor(config, handlers = {}) {
      this.config = config || {};
      this.handlers = handlers || {};
      this.lastSeq = 0;
      this.status = 'idle';
      this.closed = false;
    }

    _emit(name, ...args) {
      const fn = this.handlers[name];
      if (typeof fn === 'function') {
        try {
          fn(...args);
        } catch (err) {
          console.error(`[transport] handler ${name} 發生錯誤`, err);
        }
      }
    }

    _setStatus(status, detail = '') {
      if (this.status === status) return;
      this.status = status;
      this._emit('onStatus', status, detail);
    }

    _trackSeq(seq) {
      const n = Number(seq);
      if (Number.isFinite(n) && n > this.lastSeq) this.lastSeq = n;
    }

    _dispatch(msg) {
      if (!msg || typeof msg.type !== 'string') return;
      switch (msg.type) {
        case 'room:snapshot':
          this._trackSeq(msg.seq);
          this._emit('onSnapshot', msg.payload, { seq: msg.seq });
          break;
        case 'number:drawn':
          this._trackSeq(msg.seq);
          this._emit('onNumberDrawn', msg.payload, { seq: msg.seq });
          break;
        case 'feed:event':
          this._trackSeq(msg.seq);
          this._emit('onFeed', msg.payload, { seq: msg.seq });
          break;
        case 'player:state':
          this._trackSeq(msg.seq);
          this._emit('onPlayerState', msg.payload, { seq: msg.seq });
          break;
        case 'bingo:eligible':
          this._trackSeq(msg.seq);
          this._emit('onBingoEligible', msg.payload, { seq: msg.seq });
          break;
        case 'game:ended':
          this._trackSeq(msg.seq);
          this._emit('onGameEnded', msg.payload, { seq: msg.seq });
          break;
        case 'error':
          this._emit('onError', msg.payload || {}, { requestType: msg.payload && msg.payload.requestType });
          break;
        default:
          break;
      }
    }

    connect() {}
    close() {}

    async updateSettings() {
      throw new Error('Not implemented');
    }
    async startGame() {
      throw new Error('Not implemented');
    }
    async draw() {
      throw new Error('Not implemented');
    }
    async endGame() {
      throw new Error('Not implemented');
    }
    async resetGame() {
      throw new Error('Not implemented');
    }
    async mark() {
      throw new Error('Not implemented');
    }
    async claimBingo() {
      throw new Error('Not implemented');
    }
    async playerJoin() {
      throw new Error('Not implemented');
    }
  }

  // -------------------------------------------------------------------------
  // 家用版：WebSocket 傳輸（自動重連、lastSeq 補齊）
  // -------------------------------------------------------------------------

  class WsTransport extends BaseTransport {
    constructor(config, handlers) {
      super(config, handlers);
      this.ws = null;
      this.attempts = 0;
      this.hostAuthedOnce = false;
      this.stageAuthedOnce = false;
      this.retryTimer = null;
      this.joinedWithCreds = Boolean(config && config.playerId && config.playerSecret);
    }

    connect() {
      this.closed = false;
      this._open();
    }

    close() {
      this.closed = true;
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
      if (this.ws) {
        try { this.ws.close(); } catch (_) { /* ignore */ }
        this.ws = null;
      }
      this._setStatus('closed');
    }

    _open() {
      if (this.closed) return;
      this._setStatus(this.attempts > 0 ? 'reconnecting' : 'connecting');
      const wsPath = this.config.wsPath || '/ws';
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      let ws;
      try {
        ws = new WebSocket(`${proto}//${window.location.host}${wsPath}`);
      } catch (_) {
        this._scheduleReconnect();
        return;
      }
      this.ws = ws;
      ws.onopen = () => {
        if (this.ws !== ws) return;
        this.attempts = 0;
        this._setStatus('online');
        this._auth();
      };
      ws.onmessage = (ev) => {
        if (this.ws !== ws) return;
        let msg;
        try {
          msg = JSON.parse(ev.data);
        } catch (_) {
          return;
        }
        this._onServerMessage(msg);
      };
      ws.onerror = () => { /* close 會接手 */ };
      ws.onclose = (ev) => {
        if (this.ws !== ws) return;
        this.ws = null;
        if (this.closed) {
          this._setStatus('closed');
          return;
        }
        if (ev.code === 4001) {
          this.closed = true;
          this._setStatus('closed', 'replaced');
          this._emit('onError', { code: 'SESSION_REPLACED', message: '你已在其他裝置重新連線', requestType: null });
          return;
        }
        if (ev.code === 4004) {
          this.closed = true;
          this._setStatus('closed', 'auth_revoked');
          this._emit('onError', {
            code: 'BAD_STAGE_PIN',
            message: '舞台 PIN 碼已更新，請重新輸入',
            requestType: 'stage:auth',
          });
          return;
        }
        if (ev.code === 4008) {
          this.closed = true;
          this._setStatus('closed', 'auth_timeout');
          return;
        }
        this._scheduleReconnect();
      };
    }

    _scheduleReconnect() {
      if (this.closed) return;
      this.attempts += 1;
      this._setStatus('reconnecting');
      const delay = Math.min(6000, 700 * Math.pow(1.6, Math.min(this.attempts, 6)));
      clearTimeout(this.retryTimer);
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        if (!this.closed) this._open();
      }, delay);
    }

    _rawSend(type, payload) {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        const err = new Error('連線尚未就緒，請稍後再試');
        err.code = 'OFFLINE';
        throw err;
      }
      this.ws.send(JSON.stringify({ type, roomId: this.config.roomId, seq: this.lastSeq || 0, payload: payload || {} }));
    }

    _auth() {
      const c = this.config;
      if (c.role === 'host') {
        const payload = { hostToken: c.hostToken };
        if (this.hostAuthedOnce) payload.lastSeq = this.lastSeq;
        this.hostAuthedOnce = true;
        this._rawSend('host:auth', payload);
        return;
      }
      if (c.role === 'stage') {
        const payload = { pin: c.stagePin };
        if (this.stageAuthedOnce) payload.lastSeq = this.lastSeq;
        this.stageAuthedOnce = true;
        this._rawSend('stage:auth', payload);
        return;
      }
      // 玩家
      const payload = {};
      if (c.playerId && c.playerSecret) {
        payload.playerId = c.playerId;
        payload.playerSecret = c.playerSecret;
        payload.lastSeq = this.joinedWithCreds ? this.lastSeq : 0;
        this.joinedWithCreds = true;
      } else if (c.nickname) {
        payload.nickname = c.nickname;
      } else {
        // 尚未加入（等使用者填寫暱稱）
        return;
      }
      this._rawSend('player:join', payload);
    }

    _onServerMessage(msg) {
      if (msg.type === 'room:snapshot' && msg.payload && msg.payload.credentials) {
        const cred = msg.payload.credentials;
        this.config.playerId = cred.playerId;
        this.config.playerSecret = cred.playerSecret;
        this.joinedWithCreds = true;
        this._emit('onCredentials', cred);
        delete msg.payload.credentials;
      }
      if (
        msg.type === 'error' &&
        msg.payload &&
        (msg.payload.requestType === 'host:auth' || msg.payload.requestType === 'stage:auth')
      ) {
        this.closed = true;
        if (this.ws) {
          try { this.ws.close(); } catch (_) { /* ignore */ }
          this.ws = null;
        }
        this._setStatus('closed', 'auth_failed');
        this._emit('onError', msg.payload);
        return;
      }
      this._dispatch(msg);
    }

    _requireOpen() {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        const err = new Error('連線尚未就緒，請稍後再試');
        err.code = 'OFFLINE';
        throw err;
      }
    }

    // ---- 主持操作 ----
    async updateSettings(settings) {
      this._requireOpen();
      this._rawSend('settings:update', { settings });
      return { ok: true };
    }

    async startGame() {
      this._requireOpen();
      this._rawSend('game:start', {});
      return { ok: true };
    }

    async draw(drawId) {
      this._requireOpen();
      this._rawSend('game:draw', { drawId });
      return { ok: true };
    }

    async endGame() {
      this._requireOpen();
      this._rawSend('game:end', {});
      return { ok: true };
    }

    async resetGame() {
      this._requireOpen();
      this._rawSend('game:reset', {});
      return { ok: true };
    }

    // ---- 玩家操作 ----
    async playerJoin({ nickname, playerId, playerSecret } = {}) {
      this._requireOpen();
      const c = this.config;
      if (playerId && playerSecret) {
        c.playerId = playerId;
        c.playerSecret = playerSecret;
        c.nickname = null;
        this.joinedWithCreds = true;
        this.lastSeq = 0;
        this._rawSend('player:join', { playerId, playerSecret, lastSeq: 0 });
      } else {
        c.playerId = null;
        c.playerSecret = null;
        c.nickname = nickname;
        this.joinedWithCreds = false;
        this.lastSeq = 0;
        this._rawSend('player:join', { nickname });
      }
      return { ok: true };
    }

    async mark(number) {
      this._requireOpen();
      this._rawSend('card:mark', { number });
      return { ok: true };
    }

    async claimBingo(claimId) {
      this._requireOpen();
      this._rawSend('player:claim_bingo', { claimId });
      return { ok: true };
    }
  }

  // -------------------------------------------------------------------------
  // 雲端版：短輪詢傳輸（lastSeq 增量、動作後立即輪詢）
  // -------------------------------------------------------------------------

  class PollTransport extends BaseTransport {
    constructor(config, handlers) {
      super(config, handlers);
      this.intervalMs = (config && config.pollIntervalMs) || 1200;
      this.timer = null;
      this.inFlight = false;
      this.pendingKick = false;
      this.failCount = 0;
      this.running = false;
      this._visibilityBound = false;
      this._onVisibility = () => {
        if (!this.running) return;
        if (typeof document !== 'undefined' && document.hidden) return;
        // 分頁重新可見時立刻補一次輪詢（不等待既有計時器）
        this.kick();
      };
    }

    _bindVisibility() {
      if (this._visibilityBound || typeof document === 'undefined' || !document.addEventListener) return;
      document.addEventListener('visibilitychange', this._onVisibility);
      this._visibilityBound = true;
    }

    _unbindVisibility() {
      if (!this._visibilityBound || typeof document === 'undefined' || !document.removeEventListener) return;
      document.removeEventListener('visibilitychange', this._onVisibility);
      this._visibilityBound = false;
    }

    connect() {
      this.closed = false;
      this.running = true;
      this._bindVisibility();
      this._setStatus('online');
      if (this._canPoll()) this._schedule(0);
    }

    close() {
      this.closed = true;
      this.running = false;
      clearTimeout(this.timer);
      this.timer = null;
      this._unbindVisibility();
      this._setStatus('closed');
    }

    _canPoll() {
      const c = this.config;
      if (c.role === 'host') return Boolean(c.hostToken);
      if (c.role === 'stage') return Boolean(c.stagePin);
      return Boolean(c.playerId && c.playerSecret);
    }

    _schedule(delay) {
      // 分頁在背景時暫停輪詢（省 Serverless 呼叫與 Redis 讀取）；回到前景由 visibilitychange 立即補一次
      if (typeof document !== 'undefined' && document.hidden) return;
      clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        this.timer = null;
        this._poll();
      }, Math.max(0, delay));
    }

    _pollUrl() {
      const c = this.config;
      const qs = new URLSearchParams();
      qs.set('lastSeq', String(this.lastSeq || 0));
      return `/api/rooms/${encodeURIComponent(c.roomId)}/poll?${qs.toString()}`;
    }

    /** 憑證放 HTTP 標頭，不放在 URL（避免寫進 access log／瀏覽器歷史） */
    _pollHeaders() {
      const c = this.config;
      if (c.role === 'host') return { 'X-Host-Token': c.hostToken || '' };
      if (c.role === 'stage') return { 'X-Stage-Pin': c.stagePin || '' };
      return { 'X-Player-Id': c.playerId || '', 'X-Player-Secret': c.playerSecret || '' };
    }

    async _poll() {
      if (!this.running || this.inFlight) return;
      // 分頁在背景時不送出輪詢；回到前景由 visibilitychange 觸發 kick()
      if (typeof document !== 'undefined' && document.hidden) return;
      if (!this._canPoll()) {
        this._schedule(this.intervalMs);
        return;
      }
      this.inFlight = true;
      let nextDelay = this.intervalMs;
      try {
        const data = await api('GET', this._pollUrl(), { headers: this._pollHeaders() });
        this.failCount = 0;
        this._setStatus('online');
        this._handlePollData(data);
      } catch (err) {
        if (
          ['ROOM_NOT_FOUND', 'STALE_SESSION', 'BAD_CREDENTIALS', 'BAD_HOST_TOKEN', 'BAD_STAGE_PIN', 'FORBIDDEN', 'NOT_AUTHENTICATED'].includes(err.code) ||
          err.status === 401 ||
          err.status === 403
        ) {
          this.running = false;
          this._setStatus('closed', err.code);
          const requestType = this.config.role === 'host'
            ? 'host:poll'
            : this.config.role === 'stage'
              ? 'stage:poll'
              : 'player:poll';
          this._emit('onError', {
            code: err.code,
            message: err.message,
            requestType,
          });
          nextDelay = null;
        } else {
          this.failCount += 1;
          this._setStatus('reconnecting');
          nextDelay = Math.min(5000, this.intervalMs + this.failCount * 600);
        }
      } finally {
        this.inFlight = false;
        if (this.running && nextDelay !== null) {
          const delay = this.pendingKick ? 0 : nextDelay;
          this.pendingKick = false;
          this._schedule(delay);
        }
      }
    }

    _handlePollData(data) {
      if (!data || typeof data !== 'object') return;
      const events = Array.isArray(data.events) ? data.events : [];
      for (const ev of events) {
        if (!ev || typeof ev.type !== 'string') continue;
        this._dispatch({ type: ev.type, seq: ev.seq, payload: ev.payload });
      }
      if (data.snapshot) {
        this._dispatch({ type: 'room:snapshot', seq: data.seq, payload: data.snapshot });
      } else {
        this._trackSeq(data.seq);
      }
    }

    /** 動作完成後立刻輪詢一次（不用等 interval） */
    kick() {
      if (!this.running) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      if (this.inFlight) {
        this.pendingKick = true;
        return;
      }
      if (!this._canPoll()) return;
      this._schedule(0);
    }

    _hostHeaders() {
      return { 'X-Host-Token': this.config.hostToken || '' };
    }

    _baseRoom() {
      return `/api/rooms/${encodeURIComponent(this.config.roomId)}`;
    }

    _applyHostResult(out) {
      if (out && out.snapshot) {
        this._dispatch({ type: 'room:snapshot', seq: out.snapshot.seq, payload: out.snapshot });
      }
      this.kick();
      return out;
    }

    // ---- 主持操作 ----
    async updateSettings(settings) {
      const out = await api('PATCH', `${this._baseRoom()}/settings`, { headers: this._hostHeaders(), body: { settings } });
      return this._applyHostResult(out);
    }

    async startGame() {
      const out = await api('POST', `${this._baseRoom()}/start`, { headers: this._hostHeaders(), body: {} });
      return this._applyHostResult(out);
    }

    async draw(drawId) {
      const out = await api('POST', `${this._baseRoom()}/draw`, { headers: this._hostHeaders(), body: { drawId } });
      // 抽號回應已附帶 pendingDraw 快照：立即套用以對齊揭曉時間，不必等下一個輪詢
      if (out && out.snapshot) {
        this._dispatch({ type: 'room:snapshot', seq: out.snapshot.seq, payload: out.snapshot });
      }
      this.kick();
      return out;
    }

    async endGame() {
      const out = await api('POST', `${this._baseRoom()}/end`, { headers: this._hostHeaders(), body: {} });
      return this._applyHostResult(out);
    }

    async resetGame() {
      const out = await api('POST', `${this._baseRoom()}/reset`, { headers: this._hostHeaders(), body: {} });
      return this._applyHostResult(out);
    }

    // ---- 玩家操作 ----
    async playerJoin({ nickname, playerId, playerSecret } = {}) {
      const c = this.config;
      const body = {};
      if (playerId && playerSecret) {
        body.playerId = playerId;
        body.playerSecret = playerSecret;
      } else {
        body.nickname = nickname;
      }
      const out = await api('POST', `${this._baseRoom()}/join`, { body });
      if (out.playerId && out.playerSecret) {
        c.playerId = out.playerId;
        c.playerSecret = out.playerSecret;
        c.nickname = null;
        this._emit('onCredentials', { playerId: out.playerId, playerSecret: out.playerSecret });
      } else if (playerId && playerSecret) {
        c.playerId = playerId;
        c.playerSecret = playerSecret;
      }
      if (!this.running) {
        this.running = true;
        this.closed = false;
        this._setStatus('online');
      }
      if (out.snapshot) {
        this.lastSeq = Number(out.snapshot.seq) || 0;
        this._dispatch({ type: 'room:snapshot', seq: out.snapshot.seq, payload: out.snapshot });
      }
      this.kick();
      return out;
    }

    async mark(number) {
      const c = this.config;
      const out = await api('POST', `${this._baseRoom()}/mark`, {
        body: { playerId: c.playerId, playerSecret: c.playerSecret, number },
      });
      if (out.snapshot) {
        this._dispatch({ type: 'room:snapshot', seq: out.snapshot.seq, payload: out.snapshot });
      }
      if (out.eligible && out.player && out.player.status !== 'bingo') {
        this._emit('onBingoEligible', {
          you: out.player,
          linesCompleted: out.player.linesCompleted,
          targetLines: out.player.targetLines,
          winCondition: out.player.winCondition,
          message: '已達成 BINGO 條件！快按下 BINGO 按鈕！',
        });
      }
      this.kick();
      return out;
    }

    async claimBingo(claimId) {
      const c = this.config;
      const out = await api('POST', `${this._baseRoom()}/claim`, {
        body: { playerId: c.playerId, playerSecret: c.playerSecret, claimId },
      });
      if (out.snapshot) {
        this._dispatch({ type: 'room:snapshot', seq: out.snapshot.seq, payload: out.snapshot });
      }
      this.kick();
      return out;
    }
  }

  function createTransport(config, handlers) {
    if (config.realtime === 'poll') return new PollTransport(config, handlers);
    return new WsTransport(config, handlers);
  }

  // -------------------------------------------------------------------------
  // 匯出 Excel 下載
  // -------------------------------------------------------------------------

  async function downloadExport(roomId, hostToken) {
    // 憑證只放標頭，不放在 URL query
    const qs = new URLSearchParams({ roomId: roomId || '' });
    const res = await fetch(`/api/export/results?${qs.toString()}`, {
      cache: 'no-store',
      headers: hostToken ? { 'X-Host-Token': hostToken } : {},
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      const err = new Error(data.error || `匯出失敗 (${res.status})`);
      err.code = data.code || 'EXPORT_FAILED';
      err.status = res.status;
      throw err;
    }
    const blob = await res.blob();
    let fileName = `bingo-results-${roomId || 'ROOM'}.xlsx`;
    const cd = res.headers.get('Content-Disposition') || '';
    const star = /filename\*=UTF-8''([^;]+)/i.exec(cd);
    const plain = /filename="([^"]+)"/i.exec(cd);
    if (star) {
      try { fileName = decodeURIComponent(star[1]); } catch (_) { /* ignore */ }
    } else if (plain) {
      fileName = plain[1];
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    return fileName;
  }

  // -------------------------------------------------------------------------
  // 匯出
  // -------------------------------------------------------------------------

  window.Bingo = {
    $,
    el,
    escapeHtml,
    uid,
    formatClock,
    formatDateTime,
    sleep,
    copyText,
    toast,
    api,
    Sound,
    Confetti,
    conditionLabel,
    settingsSummary,
    settingsWarnings,
    recommendationFor,
    validateSettings,
    WsTransport,
    PollTransport,
    createTransport,
    downloadExport,
  };
})();
