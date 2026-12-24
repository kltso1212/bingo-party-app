/* stage.js — 唯讀舞台投影：只接收主持快照與抽號事件，不提供任何遊戲操作 */
(() => {
  'use strict';

  const {
    $, el, formatClock, toast, api, Sound, Confetti,
    settingsSummary, createTransport,
  } = window.Bingo;

  const MIN_ROLL_MS = 950; // 舞台端收到事件時剩餘時間不足，仍至少完整播一次的滾動時間
  const DRAW_TIMEOUT_MS = 6500;
  const STAGE_POLL_MS = 600; // 舞台端縮短輪詢間隔，對齊伺服器 drawRevealMs（1600ms）的揭曉窗口
  const STAGE_QR_RETRY_MS = 3000;
  const STAGE_SESSION_KEY = 'bingo_stage_session';

  const state = {
    config: null,
    roomId: null,
    stagePin: null,
    snapshot: null,
    connecting: false,
    joinUrl: null,
    qr: null,
    qrPending: false,
    qrRetryTimer: null,
    transport: null,
    feedRoundNo: 0,
    feedMap: new Map(),
    lastStatus: null,
    lastRoundNo: 0,
    lastEndCelebratedKey: null,
  };

  const drawUI = {
    phase: 'idle', // idle | rolling | revealed
    number: null,
    drawIndex: 0,
    rollStart: 0,
    baseDrawnCount: 0,
    tickTimer: null,
    revealTimer: null,
    guardTimer: null,
    pending: null,
    revealDeadline: null,
  };

  const dom = {};

  function initDom() {
    const ids = [
      'pill-status', 'pill-players', 'pill-round', 'pill-connection', 'connection-text',
      'btn-sound', 'sound-label', 'btn-fullscreen',
      'view-login', 'stage-login-form', 'login-room', 'login-pin', 'login-error', 'btn-stage-login',
      'view-loading', 'loading-text', 'view-error', 'error-title', 'error-message', 'btn-error-reload',
      'stage-app', 'stage-side',
      'view-lobby', 'lobby-code', 'lobby-url', 'lobby-qr', 'lobby-qr-img', 'lobby-qr-text',
      'lobby-players-count', 'lobby-settings-summary', 'lobby-hint',
      'view-playing', 'draw-box', 'draw-state-label', 'draw-number', 'draw-meta',
      'stat-drawn', 'stat-remaining', 'stat-players', 'stat-winners',
      'playing-settings-summary', 'board', 'playing-winners-count', 'playing-winners', 'playing-winners-empty',
      'view-ended', 'ended-title', 'ended-summary',
      'ended-stat-drawn', 'ended-stat-total', 'ended-stat-players', 'ended-stat-winners',
      'ended-winners-count', 'ended-winners', 'ended-winners-empty', 'ended-settings-summary', 'ended-board',
      'c-players', 'c-listen', 'c-bingo', 'feed-round-pill', 'feed-list',
    ];
    for (const id of ids) dom[id] = $(id);
  }

  // ---------------------------------------------------------------------------
  // 畫面切換 / 連線狀態
  // ---------------------------------------------------------------------------

  function hideMainViews() {
    for (const id of ['view-login', 'view-loading', 'view-error', 'stage-app', 'stage-side']) {
      if (dom[id]) dom[id].classList.add('hidden');
    }
  }

  function setTopbarForRoom(visible) {
    for (const id of ['pill-status', 'pill-players', 'pill-round', 'pill-connection']) {
      dom[id].classList.toggle('hidden', !visible);
    }
  }

  function showLoading(text) {
    hideMainViews();
    setTopbarForRoom(false);
    dom['loading-text'].textContent = text || '正在連線…';
    dom['view-loading'].classList.remove('hidden');
  }

  function showFatalError(title, message) {
    if (state.transport) {
      try { state.transport.close(); } catch (_) { /* ignore */ }
      state.transport = null;
    }
    state.snapshot = null;
    hideMainViews();
    setTopbarForRoom(false);
    dom['error-title'].textContent = title;
    dom['error-message'].textContent = message || '';
    dom['view-error'].classList.remove('hidden');
  }

  // ---------------------------------------------------------------------------
  // 舞台觀眾登入（房號 + 4 位 PIN）
  // ---------------------------------------------------------------------------

  function saveStageSession(roomId, pin) {
    try { sessionStorage.setItem(STAGE_SESSION_KEY, JSON.stringify({ roomId, pin })); } catch (_) { /* ignore */ }
  }

  function loadStageSession() {
    try {
      const raw = sessionStorage.getItem(STAGE_SESSION_KEY);
      if (!raw) return null;
      const obj = JSON.parse(raw);
      if (!obj || typeof obj !== 'object') return null;
      const roomId = typeof obj.roomId === 'string' ? obj.roomId.trim().toUpperCase() : '';
      const pin = typeof obj.pin === 'string' ? obj.pin.trim() : '';
      if (!roomId || !/^\d{4}$/.test(pin)) return null;
      return { roomId, pin };
    } catch (_) {
      return null;
    }
  }

  function clearStageSession() {
    try { sessionStorage.removeItem(STAGE_SESSION_KEY); } catch (_) { /* ignore */ }
  }

  function setLoginError(message) {
    const box = dom['login-error'];
    if (!box) return;
    if (!message) {
      box.textContent = '';
      box.classList.add('hidden');
      return;
    }
    box.textContent = message;
    box.classList.remove('hidden');
  }

  /** 回到觀眾登入畫面；可帶入錯誤訊息與預填房號 */
  function showLogin({ message = '', roomId = '', focusPin = false } = {}) {
    if (state.transport) {
      try { state.transport.close(); } catch (_) { /* ignore */ }
      state.transport = null;
    }
    resetDrawUI();
    resetStageQr();
    state.connecting = false;
    state.stagePin = null;
    state.joinUrl = null;
    state.snapshot = null;
    state.lastStatus = null;
    state.lastRoundNo = 0;
    state.feedRoundNo = 0;
    state.feedMap.clear();
    state.lastEndCelebratedKey = null;
    hideMainViews();
    setTopbarForRoom(false);
    if (roomId) state.roomId = roomId;
    dom['login-room'].value = roomId || state.roomId || '';
    dom['login-pin'].value = '';
    setLoginError(message);
    dom['btn-stage-login'].disabled = false;
    dom['btn-stage-login'].textContent = '進入舞台投影';
    dom['view-login'].classList.remove('hidden');
    setTimeout(() => {
      if (focusPin && dom['login-room'].value) dom['login-pin'].focus();
      else dom['login-room'].focus();
    }, 0);
  }

  function handleLoginError(err) {
    Sound.error();
    const code = (err && err.code) || 'ERROR';
    if (code === 'BAD_STAGE_PIN') {
      return { message: 'PIN 碼錯誤或已更新，請確認主持畫面的 4 位 PIN 後再試。', focusPin: true };
    }
    if (code === 'ROOM_NOT_FOUND') {
      return { message: '找不到這個房間，請確認房號是否正確（家用版固定為 HOME）。', focusPin: false };
    }
    if (code === 'RATE_LIMITED') {
      return { message: err.message || '嘗試次數過多，請稍後再試。', focusPin: true };
    }
    return { message: (err && err.message) || '無法進入舞台投影，請稍後再試。', focusPin: false };
  }

  async function attemptStageLogin(roomInput, pinInput, { auto = false } = {}) {
    if (state.connecting) return;
    const roomId = String(roomInput || '').trim().toUpperCase();
    const pin = String(pinInput || '').trim();
    if (!roomId) {
      if (auto) showLogin({ message: '', roomId: '' });
      else { setLoginError('請輸入房間代碼'); dom['login-room'].focus(); }
      return;
    }
    if (!/^\d{4}$/.test(pin)) {
      if (auto) showLogin({ message: '', roomId });
      else { setLoginError('請輸入 4 位數字的舞台 PIN 碼'); dom['login-pin'].focus(); }
      Sound.error();
      return;
    }

    state.connecting = true;
    if (!auto) {
      dom['btn-stage-login'].disabled = true;
      dom['btn-stage-login'].textContent = '驗證中…';
      setLoginError('');
    }
    showLoading(`正在驗證房間 ${roomId} 的舞台 PIN…`);
    updateConnectionPill('connecting');

    try {
      const res = await api('GET', `/api/rooms/${encodeURIComponent(roomId)}/stage`, {
        headers: { 'X-Stage-Pin': pin },
      });
      const snapshot = res && res.snapshot;
      if (!snapshot || snapshot.role !== 'stage' || snapshot.roomId !== roomId) {
        throw Object.assign(new Error('伺服器回傳的舞台快照無效'), { code: 'BAD_RESPONSE' });
      }
      state.connecting = false;
      state.roomId = roomId;
      state.stagePin = pin;
      state.joinUrl = res.joinUrl || null;
      saveStageSession(roomId, pin);
      try {
        const next = `/stage?room=${encodeURIComponent(roomId)}`;
        if (window.location.pathname === '/stage' && `${window.location.pathname}${window.location.search}` !== next) {
          history.replaceState(null, '', next);
        }
      } catch (_) { /* ignore */ }
      startStageTransport(snapshot);
    } catch (err) {
      state.connecting = false;
      if (auto) clearStageSession();
      const info = handleLoginError(err);
      showLogin({ message: info.message, roomId, focusPin: info.focusPin });
    }
  }

  function startStageTransport(initialSnapshot) {
    if (state.transport) {
      try { state.transport.close(); } catch (_) { /* ignore */ }
      state.transport = null;
    }
    hideMainViews();
    setTopbarForRoom(true);
    updateConnectionPill('connecting');
    if (initialSnapshot) applySnapshot(initialSnapshot);
    else showLoading(`正在連線到房間 ${state.roomId} 的舞台投影…`);

    const pollMs = Math.min(state.config.pollIntervalMs || 1200, STAGE_POLL_MS);
    const transport = createTransport(
      {
        role: 'stage',
        realtime: state.config.realtime,
        roomId: state.roomId,
        stagePin: state.stagePin,
        wsPath: state.config.wsPath || '/ws',
        pollIntervalMs: pollMs,
      },
      {
        onSnapshot: (snap) => applySnapshot(snap),
        onNumberDrawn: (payload) => handleNumberDrawn(payload),
        onFeed: (payload, meta) => onFeedEvent(payload, meta),
        onError: (msg) => handleTransportError(msg),
        onStatus: (status) => updateConnectionPill(status),
      }
    );
    state.transport = transport;
    transport.connect();
  }

  function updateConnectionPill(status) {
    const dot = dom['pill-connection'].querySelector('.dot');
    dot.className = 'dot';
    if (status === 'online') {
      dom['connection-text'].textContent = state.config && state.config.realtime === 'poll' ? '已連線・即時同步' : '已連線';
    } else if (status === 'connecting' || status === 'idle') {
      dot.classList.add('reconnecting');
      dom['connection-text'].textContent = '連線中…';
    } else if (status === 'reconnecting') {
      dot.classList.add('reconnecting');
      dom['connection-text'].textContent = '重新連線中…';
    } else {
      dot.classList.add('offline');
      dom['connection-text'].textContent = '已離線';
    }
  }

  function handleTransportError(msg) {
    const code = (msg && msg.code) || 'ERROR';
    if (code === 'BAD_STAGE_PIN') {
      clearStageSession();
      state.stagePin = null;
      showLogin({
        message: (msg && msg.message) || '舞台 PIN 碼已更新或錯誤，請重新輸入。',
        roomId: state.roomId,
        focusPin: true,
      });
      return;
    }
    if (code === 'ROOM_NOT_FOUND') {
      clearStageSession();
      showLogin({
        message: '找不到房間，房間可能已過期或被刪除，請確認房號後重新輸入。',
        roomId: state.roomId,
      });
      return;
    }
    if (msg && (msg.requestType === 'stage:auth' || msg.requestType === 'stage:poll')) {
      clearStageSession();
      showLogin({
        message: msg.message || '舞台驗證失敗，請確認房號與 PIN 後重新輸入。',
        roomId: state.roomId,
        focusPin: true,
      });
      return;
    }
    toast((msg && msg.message) || '發生錯誤，請稍後再試', { type: 'error' });
  }

  // ---------------------------------------------------------------------------
  // 快照套用與畫面渲染
  // ---------------------------------------------------------------------------

  function applySnapshot(snap) {
    if (!snap || snap.role !== 'stage' || snap.roomId !== state.roomId) return;
    const prevStatus = state.lastStatus;
    const prevRoundNo = state.lastRoundNo;
    state.snapshot = snap;
    state.lastStatus = snap.status;
    state.lastRoundNo = snap.roundNo;

    if (snap.roundNo !== prevRoundNo || state.feedRoundNo !== snap.roundNo) {
      state.feedRoundNo = snap.roundNo;
      state.feedMap.clear();
      if (snap.roundNo !== prevRoundNo) state.lastEndCelebratedKey = null;
    }
    for (const ev of snap.feed || []) mergeFeed(ev);

    if (snap.status !== 'playing') {
      if (drawUI.phase === 'rolling') cancelRolling(false);
    } else {
      syncDrawFromSnapshot(snap);
    }

    hideMainViews();
    dom['stage-app'].classList.remove('hidden');
    dom['stage-side'].classList.remove('hidden');
    setTopbarForRoom(true);

    dom['view-lobby'].classList.toggle('hidden', snap.status !== 'lobby');
    dom['view-playing'].classList.toggle('hidden', snap.status !== 'playing');
    dom['view-ended'].classList.toggle('hidden', snap.status !== 'ended');

    if (snap.status === 'lobby') {
      renderLobby(snap);
    } else if (snap.status === 'playing') {
      renderPlaying(snap);
    } else {
      resetDrawUI();
      renderEnded(snap);
    }

    updateTopbar(snap);
    updateSide(snap);
    renderFeed();

    if (prevStatus === 'playing' && snap.status === 'ended') {
      celebrateEnd(snap);
    } else if (prevStatus === 'lobby' && snap.status === 'playing') {
      Sound.listen();
    }
  }

  function updateTopbar(snap) {
    const statusMap = {
      lobby: ['大廳', 'pill pill-gold'],
      playing: ['遊戲中', 'pill pill-success'],
      ended: ['已結束', 'pill pill-danger'],
    };
    const [text, cls] = statusMap[snap.status] || ['—', 'pill'];
    dom['pill-status'].textContent = text;
    dom['pill-status'].className = cls;
    dom['pill-players'].textContent = `參加 ${snap.playersCount}/${snap.maxPlayers} 人`;
    dom['pill-round'].textContent = `第 ${snap.roundNo} 局`;
  }

  function updateSide(snap) {
    dom['c-players'].textContent = String(snap.playersCount || 0);
    dom['c-listen'].textContent = String(snap.listenersCount || 0);
    dom['c-bingo'].textContent = String(snap.winnersCount || 0);
    dom['feed-round-pill'].textContent = `第 ${snap.roundNo} 局`;
  }

  // ---------------------------------------------------------------------------
  // 加入 QR Code（舞台端以 PIN 向伺服器取得；家用版 localhost 會改為區網網址）
  // ---------------------------------------------------------------------------

  function clearQrRetry() {
    if (state.qrRetryTimer) {
      clearTimeout(state.qrRetryTimer);
      state.qrRetryTimer = null;
    }
  }

  function resetStageQr() {
    clearQrRetry();
    state.qr = null;
    state.qrPending = false;
    const wrap = dom['lobby-qr'];
    const img = dom['lobby-qr-img'];
    const text = dom['lobby-qr-text'];
    if (wrap) wrap.classList.add('qr-loading');
    if (img) {
      img.classList.add('hidden');
      img.removeAttribute('src');
    }
    if (text) {
      text.textContent = 'QR Code 產生中…';
      text.classList.remove('hidden');
    }
  }

  function applyStageQr() {
    const qr = state.qr;
    if (!qr || qr.roomId !== state.roomId) return;
    if (qr.joinUrl) dom['lobby-url'].textContent = qr.joinUrl;
    const wrap = dom['lobby-qr'];
    const img = dom['lobby-qr-img'];
    const text = dom['lobby-qr-text'];
    img.src = qr.dataUrl;
    img.classList.remove('hidden');
    text.classList.add('hidden');
    wrap.classList.remove('qr-loading');
  }

  function applyStageQrFailure() {
    const wrap = dom['lobby-qr'];
    const img = dom['lobby-qr-img'];
    const text = dom['lobby-qr-text'];
    img.classList.add('hidden');
    img.removeAttribute('src');
    text.textContent = 'QR Code 產生失敗，稍後自動重試…';
    text.classList.remove('hidden');
    wrap.classList.add('qr-loading');
    const joinUrl = state.joinUrl || '';
    dom['lobby-url'].textContent = joinUrl || '—';
  }

  function scheduleQrRetry(roomId) {
    if (state.qrRetryTimer) return;
    if (state.roomId !== roomId || !state.snapshot || state.snapshot.status !== 'lobby') return;
    state.qrRetryTimer = setTimeout(() => {
      state.qrRetryTimer = null;
      if (state.roomId === roomId && state.snapshot && state.snapshot.status === 'lobby') ensureStageQr();
    }, STAGE_QR_RETRY_MS);
  }

  async function ensureStageQr() {
    const roomId = state.roomId;
    if (!roomId || !state.stagePin) return;
    if (state.qr && state.qr.roomId === roomId && state.qr.dataUrl) {
      applyStageQr();
      return;
    }
    if (state.qrPending) return;
    state.qrPending = true;
    try {
      const data = await api('GET', `/api/rooms/${encodeURIComponent(roomId)}/qr`, {
        headers: { 'X-Stage-Pin': state.stagePin || '' },
      });
      if (state.roomId !== roomId) return;
      if (!data || !data.dataUrl) throw new Error('QR_CODE_MISSING');
      const joinUrl = data.joinUrl || state.joinUrl || '';
      if (joinUrl) state.joinUrl = joinUrl;
      state.qr = { roomId, joinUrl, dataUrl: data.dataUrl };
      applyStageQr();
    } catch (_) {
      if (state.roomId !== roomId) return;
      // 失敗不永久快取，避免一次暫時錯誤就卡在「產生失敗」與 localhost fallback
      state.qr = null;
      applyStageQrFailure();
      scheduleQrRetry(roomId);
    } finally {
      if (state.roomId === roomId) state.qrPending = false;
    }
  }

  function renderLobby(snap) {
    dom['lobby-code'].textContent = snap.roomId;
    const qr = state.qr && state.qr.roomId === snap.roomId ? state.qr : null;
    const joinUrl = (qr && qr.joinUrl) || state.joinUrl || '';
    dom['lobby-url'].textContent = joinUrl || '—';
    dom['lobby-players-count'].textContent = `${snap.playersCount} / ${snap.maxPlayers} 人已加入`;
    dom['lobby-settings-summary'].textContent = snap.settingsText ? snap.settingsText.summary : settingsSummary(snap.settings);
    dom['lobby-hint'].textContent = snap.playersCount > 0
      ? `已集合 ${snap.playersCount} 位玩家，等待主持人開始遊戲…`
      : '等待玩家加入，主持人按下「開始遊戲」後展開。';
    ensureStageQr();
  }

  function renderPlaying(snap) {
    dom['playing-settings-summary'].textContent = snap.settingsText ? snap.settingsText.summary : settingsSummary(snap.settings);

    const rolling = drawUI.phase === 'rolling';
    const totalNumbers = snap.totalNumbers || snap.settings.numberRange;
    const allDrawn = snap.drawnNumbers || [];
    const visibleDrawn = rolling ? allDrawn.slice(0, Math.max(0, Math.min(drawUI.baseDrawnCount, allDrawn.length))) : allDrawn;

    dom['stat-drawn'].textContent = String(visibleDrawn.length);
    dom['stat-remaining'].textContent = String(Math.max(0, totalNumbers - visibleDrawn.length));
    dom['stat-players'].textContent = String(snap.playersCount || 0);
    dom['stat-winners'].textContent = `${snap.winnersCount || 0}/${snap.maxWinners}`;

    updateDrawBoxIdle(snap);

    const latest = drawUI.phase === 'revealed'
      ? drawUI.number
      : (visibleDrawn.length ? visibleDrawn[visibleDrawn.length - 1] : null);
    renderBoard(dom['board'], snap.totalNumbers, visibleDrawn, latest);
    renderWinners(dom['playing-winners'], snap.winners);
    dom['playing-winners-count'].textContent = `${snap.winnersCount || 0} / ${snap.maxWinners} 位`;
    dom['playing-winners-empty'].classList.toggle('hidden', (snap.winners || []).length > 0);
  }

  function renderBoard(container, total, drawnNumbers, latest) {
    if (!container) return;
    const drawn = new Set(drawnNumbers || []);
    const frag = document.createDocumentFragment();
    for (let n = 1; n <= total; n++) {
      const cls = ['num-cell'];
      if (drawn.has(n)) cls.push('is-drawn');
      if (n === latest) cls.push('is-latest');
      frag.appendChild(el('div', { class: cls.join(' '), text: String(n) }));
    }
    container.textContent = '';
    container.appendChild(frag);
  }

  function renderWinners(container, winners) {
    if (!container) return;
    container.textContent = '';
    for (const w of winners || []) {
      container.appendChild(
        el('div', { class: 'winner-item' }, [
          el('div', { class: 'winner-order', text: String(w.bingoOrder) }),
          el('div', { class: 'winner-name', text: w.nickname }),
          el('div', { class: 'winner-time', text: formatClock(w.bingoAt) }),
        ])
      );
    }
  }

  function renderDrawMeta(payload) {
    dom['draw-meta'].textContent = '';
    if (!payload) return;
    const chips = [];
    if (payload.drawIndex !== undefined) chips.push(`第 ${payload.drawIndex} 個`);
    if (payload.remaining !== undefined) chips.push(`剩餘 ${payload.remaining} 個`);
    if (payload.total) chips.push(`共 ${payload.total} 個號碼`);
    for (const text of chips) dom['draw-meta'].appendChild(el('span', { class: 'meta-chip', text }));
  }

  // ---------------------------------------------------------------------------
  // 抽號揭曉動畫（與主持畫面共用同一套伺服器時間對齊邏輯）
  // ---------------------------------------------------------------------------

  function toMs(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value) {
      const ms = Date.parse(value);
      return Number.isFinite(ms) ? ms : NaN;
    }
    return NaN;
  }

  /** 伺服器 payload 的剩餘揭曉時間（以 revealAt - serverNow 抵銷各裝置時鐘誤差） */
  function serverRemainingMs(payload) {
    const revealAt = toMs(payload && payload.revealAt);
    const serverNow = toMs(payload && payload.serverNow);
    if (Number.isFinite(revealAt) && Number.isFinite(serverNow)) {
      return Math.max(0, revealAt - serverNow);
    }
    const inMs = Number(payload && payload.revealInMs);
    if (Number.isFinite(inMs)) return Math.max(0, inMs);
    return NaN;
  }

  function revealDeadlineFor(payload) {
    const remaining = serverRemainingMs(payload);
    const now = Date.now();
    if (Number.isFinite(remaining) && remaining >= MIN_ROLL_MS) {
      return now + Math.min(remaining, DRAW_TIMEOUT_MS);
    }
    // 事件晚到、剩餘時間不足或缺少伺服器時間：由收到當下補播完整一次滾動，不可直接跳到結果
    return now + Math.min(MIN_ROLL_MS, DRAW_TIMEOUT_MS);
  }

  function clearDrawTimers() {
    if (drawUI.tickTimer) clearInterval(drawUI.tickTimer);
    if (drawUI.revealTimer) clearTimeout(drawUI.revealTimer);
    if (drawUI.guardTimer) clearTimeout(drawUI.guardTimer);
    drawUI.tickTimer = null;
    drawUI.revealTimer = null;
    drawUI.guardTimer = null;
  }

  function resetDrawUI() {
    clearDrawTimers();
    drawUI.phase = 'idle';
    drawUI.number = null;
    drawUI.drawIndex = 0;
    drawUI.pending = null;
    drawUI.baseDrawnCount = 0;
    drawUI.revealDeadline = null;
    if (!dom['draw-box']) return;
    dom['draw-box'].classList.remove('is-rolling', 'is-revealed');
    dom['draw-number'].textContent = '--';
    dom['draw-state-label'].textContent = '準備抽號';
    dom['draw-meta'].textContent = '';
  }

  function updateDrawBoxIdle(snap) {
    if (drawUI.phase === 'rolling') return;
    const drawn = snap.drawnNumbers || [];
    const last = drawn.length ? drawn[drawn.length - 1] : null;
    if (last === null) {
      if (drawUI.phase !== 'idle') resetDrawUI();
      return;
    }
    drawUI.drawIndex = Number.isFinite(Number(snap.drawnCount)) ? Number(snap.drawnCount) : drawn.length;
    if (drawUI.phase === 'revealed' && drawUI.number === last) return;
    drawUI.phase = 'revealed';
    drawUI.number = last;
    dom['draw-box'].classList.remove('is-rolling');
    dom['draw-box'].classList.add('is-revealed');
    if (dom['draw-number'].textContent !== String(last)) dom['draw-number'].textContent = String(last);
    dom['draw-state-label'].textContent = '最新號碼';
    renderDrawMeta({ drawIndex: snap.drawnCount, remaining: snap.remainingCount, total: snap.totalNumbers });
  }

  function rollPool(total, drawnNumbers) {
    const drawnSet = new Set(drawnNumbers || []);
    const pool = [];
    for (let n = 1; n <= total; n++) if (!drawnSet.has(n)) pool.push(n);
    if (pool.length === 0) for (let n = 1; n <= total; n++) pool.push(n);
    return pool;
  }

  function enterRollingUI(pool) {
    dom['draw-box'].classList.remove('is-revealed');
    dom['draw-box'].classList.add('is-rolling');
    dom['draw-state-label'].textContent = '抽號中…';
    dom['draw-meta'].textContent = '';

    let tickCount = 0;
    drawUI.tickTimer = setInterval(() => {
      if (!pool.length) return;
      const pick = pool[Math.floor(Math.random() * pool.length)];
      dom['draw-number'].textContent = String(pick);
      if (tickCount++ % 2 === 0) Sound.tick();
    }, 55);
  }

  function armReveal(payload, deadline) {
    if (!payload) return;
    if (drawUI.revealTimer) clearTimeout(drawUI.revealTimer);
    if (drawUI.guardTimer) clearTimeout(drawUI.guardTimer);
    drawUI.revealTimer = null;
    drawUI.guardTimer = null;
    drawUI.pending = payload;
    let at = Number.isFinite(deadline) ? deadline : revealDeadlineFor(payload);
    const idx = Number(payload.drawIndex);
    if (
      Number.isFinite(drawUI.revealDeadline) &&
      Number.isFinite(idx) &&
      drawUI.drawIndex &&
      idx === drawUI.drawIndex
    ) {
      at = Math.min(at, drawUI.revealDeadline);
    }
    drawUI.revealDeadline = at;
    const wait = Math.max(0, Math.min(at - Date.now(), DRAW_TIMEOUT_MS));
    drawUI.revealTimer = setTimeout(() => {
      drawUI.revealTimer = null;
      finishReveal(payload);
    }, wait);
  }

  function startRemoteRolling(payload, deadline) {
    clearDrawTimers();
    drawUI.phase = 'rolling';
    drawUI.rollStart = Date.now();
    drawUI.pending = payload;
    drawUI.number = null;
    drawUI.revealDeadline = null;

    const snap = state.snapshot;
    const total = payload.totalNumbers || (snap && (snap.totalNumbers || snap.settings.numberRange)) || 0;
    const drawn = Array.isArray(payload.drawnNumbers)
      ? payload.drawnNumbers
      : (snap && snap.drawnNumbers) || [];
    const idx = Number.isFinite(Number(payload.drawIndex)) ? Number(payload.drawIndex) : drawn.length;
    const base = Math.max(0, Math.min(idx - 1, drawn.length));
    drawUI.drawIndex = idx;
    drawUI.baseDrawnCount = base;

    enterRollingUI(rollPool(total, drawn.slice(0, base)));
    armReveal(payload, deadline);
  }

  function syncDrawFromSnapshot(snap) {
    if (!snap || snap.status !== 'playing') return;
    const pending = snap.pendingDraw;
    if (!pending || typeof pending.number !== 'number') return;
    const deadline = revealDeadlineFor(pending);
    const idx = Number.isFinite(Number(pending.drawIndex)) ? Number(pending.drawIndex) : null;
    if (drawUI.phase === 'revealed' && idx !== null && idx <= drawUI.drawIndex) return;

    if (drawUI.phase === 'rolling') {
      if (drawUI.drawIndex && idx !== null && idx < drawUI.drawIndex) return;
      if (drawUI.drawIndex && idx !== null && idx > drawUI.drawIndex) {
        startRemoteRolling(pending, deadline);
        return;
      }
      if (!drawUI.drawIndex && idx !== null) drawUI.drawIndex = idx;
      armReveal(pending, deadline);
      return;
    }
    startRemoteRolling(pending, deadline);
  }

  function handleNumberDrawn(payload) {
    if (!payload || typeof payload.number !== 'number') return;
    const snap = state.snapshot;
    if (!snap || snap.status !== 'playing') return;
    const idx = Number.isFinite(Number(payload.drawIndex)) ? Number(payload.drawIndex) : null;
    const deadline = revealDeadlineFor(payload);

    if (idx !== null && drawUI.drawIndex && idx < drawUI.drawIndex) return;
    if (drawUI.phase === 'revealed' && idx !== null && idx <= drawUI.drawIndex) return;

    if (drawUI.phase === 'rolling') {
      if (idx !== null && drawUI.drawIndex && idx > drawUI.drawIndex) {
        startRemoteRolling(payload, deadline);
        return;
      }
      if (idx !== null && !drawUI.drawIndex) drawUI.drawIndex = idx;
      armReveal(payload, deadline);
      return;
    }

    // 輪詢晚到（伺服器揭曉時間已過）仍完整播一次滾動動畫，不可直接跳到最新號碼
    startRemoteRolling(payload, deadline);
  }

  function finishReveal(payload) {
    if (drawUI.phase !== 'rolling') return;
    clearDrawTimers();
    drawUI.phase = 'revealed';
    drawUI.number = payload.number;
    drawUI.drawIndex = Number.isFinite(Number(payload.drawIndex)) ? Number(payload.drawIndex) : drawUI.drawIndex;
    drawUI.pending = null;
    drawUI.revealDeadline = null;

    dom['draw-box'].classList.remove('is-rolling');
    dom['draw-box'].classList.add('is-revealed');
    dom['draw-number'].textContent = String(payload.number);
    dom['draw-state-label'].textContent = '已抽出';
    renderDrawMeta(payload);
    Sound.reveal();
    Confetti.launch({ count: 26, spread: 1.6, originY: 0.36 });

    const total = payload.totalNumbers || (state.snapshot ? state.snapshot.totalNumbers : 0);
    renderBoard(dom['board'], total, payload.drawnNumbers || [], payload.number);
    dom['stat-drawn'].textContent = String(payload.drawIndex);
    dom['stat-remaining'].textContent = String(payload.remaining);
    renderFeed();
  }

  function cancelRolling(restore) {
    const wasRolling = drawUI.phase === 'rolling';
    clearDrawTimers();
    dom['draw-box'].classList.remove('is-rolling');
    if (!wasRolling) return false;
    drawUI.phase = 'idle';
    drawUI.pending = null;
    drawUI.number = null;
    drawUI.drawIndex = 0;
    drawUI.baseDrawnCount = 0;
    drawUI.revealDeadline = null;
    if (restore && state.snapshot && state.snapshot.status === 'playing') {
      renderPlaying(state.snapshot);
    } else if (state.snapshot && state.snapshot.status === 'playing') {
      updateDrawBoxIdle(state.snapshot);
    }
    renderFeed();
    return true;
  }

  // ---------------------------------------------------------------------------
  // 結算
  // ---------------------------------------------------------------------------

  function renderEnded(snap) {
    dom['ended-title'].textContent = '遊戲結束';
    dom['ended-summary'].textContent = `第 ${snap.roundNo} 局 · 共抽出 ${snap.drawnCount} 個號碼、${snap.winnersCount} 位中獎者。`;
    dom['ended-stat-drawn'].textContent = String(snap.drawnCount);
    dom['ended-stat-total'].textContent = String(snap.totalNumbers);
    dom['ended-stat-players'].textContent = String(snap.playersCount);
    dom['ended-stat-winners'].textContent = String(snap.winnersCount);
    dom['ended-winners-count'].textContent = `${snap.winnersCount} 位`;
    dom['ended-settings-summary'].textContent = snap.settingsText ? snap.settingsText.summary : settingsSummary(snap.settings);
    renderWinners(dom['ended-winners'], snap.winners);
    dom['ended-winners-empty'].classList.toggle('hidden', (snap.winners || []).length > 0);

    const last = snap.drawnNumbers.length ? snap.drawnNumbers[snap.drawnNumbers.length - 1] : null;
    renderBoard(dom['ended-board'], snap.totalNumbers, snap.drawnNumbers, last);
  }

  function celebrateEnd(snap) {
    const key = `${snap.roundNo}:${snap.endedAt || ''}`;
    if (state.lastEndCelebratedKey === key) return;
    state.lastEndCelebratedKey = key;
    if (snap.winnersCount > 0) {
      Sound.bingo();
      Confetti.launch({ count: 150, spread: 3.2, originY: 0.34 });
      setTimeout(() => Confetti.launch({ count: 80, spread: 2.6, originX: 0.2, originY: 0.5 }), 260);
      setTimeout(() => Confetti.launch({ count: 80, spread: 2.6, originX: 0.8, originY: 0.5 }), 480);
    } else {
      Sound.reveal();
    }
  }

  // ---------------------------------------------------------------------------
  // 即時動態
  // ---------------------------------------------------------------------------

  function mergeFeed(ev) {
    if (!ev || typeof ev.seq !== 'number') return;
    if (ev.type !== 'bingo') return;
    if (ev.roundNo !== undefined && ev.roundNo !== null && ev.roundNo !== state.feedRoundNo) return;
    state.feedMap.set(ev.seq, ev);
  }

  function onFeedEvent(payload, meta) {
    if (!payload || !state.snapshot) return;
    if (payload.roundNo !== state.feedRoundNo) return;
    const ev = payload.seq !== undefined ? payload : { ...payload, seq: meta && meta.seq };
    mergeFeed(ev);
    renderFeed();
  }

  function describeFeed(ev) {
    const p = ev.payload || {};
    return { cls: 'bingo', text: p.message || `${p.nickname || '玩家'}：BINGO!!!`, time: formatClock(ev.createdAt) };
  }

  function renderFeed() {
    const list = dom['feed-list'];
    if (!list) return;
    const events = Array.from(state.feedMap.values())
      .filter((ev) => ev.type === 'bingo')
      .sort((a, b) => a.seq - b.seq)
      .slice(-80);
    if (events.length === 0) {
      const empty = list.querySelector('.empty-text');
      if (empty && list.children.length === 1) return;
      list.textContent = '';
      list.appendChild(el('div', { class: 'empty-text', text: '目前尚無 BINGO 動態，玩家按下 BINGO 後會顯示在這裡。' }));
      return;
    }
    const empty = list.querySelector('.empty-text');
    if (empty) empty.remove();

    const wanted = new Set(events.map((ev) => String(ev.seq)));
    for (const child of Array.from(list.children)) {
      if (!wanted.has(child.dataset.seq || '')) child.remove();
    }
    const existing = new Set(Array.from(list.children).map((child) => child.dataset.seq || ''));
    const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 48;
    let added = 0;
    for (const ev of events) {
      const key = String(ev.seq);
      if (existing.has(key)) continue;
      const d = describeFeed(ev);
      list.appendChild(
        el('div', { class: `feed-item feed-${d.cls}`, dataset: { seq: key } }, [
          el('span', { class: 'feed-time', text: d.time }),
          el('span', { class: 'feed-text', text: d.text }),
        ])
      );
      existing.add(key);
      added++;
    }
    if (added > 0 && (nearBottom || list.children.length === added)) list.scrollTop = list.scrollHeight;
  }

  // ---------------------------------------------------------------------------
  // 事件綁定與啟動
  // ---------------------------------------------------------------------------

  function updateSoundButton() {
    const on = Sound.isEnabled();
    dom['btn-sound'].classList.toggle('is-active', on);
    dom['sound-label'].textContent = on ? '音效開' : '音效關';
    dom['btn-sound'].firstChild.textContent = on ? '🔊 ' : '🔇 ';
  }

  async function toggleFullscreen() {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen();
    } catch (_) { /* ignore */ }
  }

  function bindEvents() {
    dom['btn-sound'].addEventListener('click', () => {
      Sound.setEnabled(!Sound.isEnabled());
      updateSoundButton();
      if (Sound.isEnabled()) Sound.click();
    });
    dom['btn-error-reload'].addEventListener('click', () => window.location.reload());
    dom['btn-fullscreen'].addEventListener('click', toggleFullscreen);

    dom['login-room'].addEventListener('input', () => {
      const el = dom['login-room'];
      const upper = el.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (el.value !== upper) el.value = upper;
    });
    dom['login-pin'].addEventListener('input', () => {
      const el = dom['login-pin'];
      const digits = el.value.replace(/\D/g, '').slice(0, 4);
      if (el.value !== digits) el.value = digits;
    });
    dom['stage-login-form'].addEventListener('submit', (e) => {
      e.preventDefault();
      Sound.unlock();
      attemptStageLogin(dom['login-room'].value, dom['login-pin'].value);
    });

    const unlock = () => Sound.unlock();
    document.addEventListener('pointerdown', unlock);
    document.addEventListener('keydown', unlock);
  }

  function readStageParams() {
    const params = new URLSearchParams(window.location.search);
    const roomId = (params.get('room') || '').trim().toUpperCase();
    return { roomId };
  }

  async function boot() {
    initDom();
    updateSoundButton();
    bindEvents();
    showLoading('正在載入伺服器設定…');
    try {
      state.config = await api('GET', '/api/config');
    } catch (err) {
      showFatalError('無法載入伺服器設定', `${err.message}。請確認伺服器已啟動後重新整理。`);
      return;
    }

    const { roomId } = readStageParams();
    if (roomId) state.roomId = roomId;
    const saved = loadStageSession();
    const preferRoom = roomId || (saved && saved.roomId) || (state.config.mode === 'home' ? 'HOME' : '');
    state.roomId = preferRoom;

    if (saved && saved.roomId === preferRoom) {
      // 重新整理或回到同一個舞台分頁：先以 sessionStorage 內的 PIN 自動重連
      showLoading(`正在連線到房間 ${saved.roomId} 的舞台投影…`);
      await attemptStageLogin(saved.roomId, saved.pin, { auto: true });
      return;
    }

    showLogin({ roomId: preferRoom });
  }

  boot();
})();
