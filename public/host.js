/* host.js — 主持畫面：建立房間、大廳、抽號舞台、結算匯出（同時支援 WebSocket 與短輪詢） */
(() => {
  'use strict';

  const {
    $, el, uid, formatClock, formatDateTime, copyText, toast, api, Sound, Confetti,
    settingsSummary, settingsWarnings, recommendationFor, validateSettings,
    createTransport, downloadExport,
  } = window.Bingo;

  const CREDS_KEY = 'bingo_host_creds';
  const DEFAULT_DRAW_REVEAL_MS = 1600; // 與後端 DRAW_REVEAL_MS 一致；實際值優先讀 /api/config
  const DRAW_TIMEOUT_MS = 6500;        // 抽號無回應的保險時間

  const state = {
    config: null,
    meta: null,
    roomId: null,
    hostToken: null,
    stagePin: null,
    stagePinPending: false,
    snapshot: null,
    transport: null,
    forms: {},
    createDraft: null,
    settingsDraft: null,
    serverSettingsJson: '',
    settingsSaving: false,
    settingsQueued: false,
    settingsTimer: null,
    settingsDesiredJson: '',
    feedRoundNo: 0,
    feedMap: new Map(),
    lastStatus: null,
    lastRoundNo: 0,
    qr: null,
    qrPending: false,
    reissuing: false,
    errorAction: 'reload',
    locks: {},
    lastEndCelebratedKey: null,
    sessionGen: 0,
  };

  const drawUI = {
    phase: 'idle', // idle | rolling | revealed
    number: null,
    drawIndex: 0, // 已顯示（或滾動中）的抽號序號；用於忽略重連補送的舊事件
    rollStart: 0,
    baseDrawnCount: 0, // 本次抽號前已抽出的數量（滾動期間畫面維持抽號前狀態，不提前公佈）
    tickTimer: null,
    revealTimer: null,
    guardTimer: null,
    pending: null,
    revealDeadline: null, // 本地時間戳；同一抽號多次收到事件／快照時只取較早者，避免截止時間被往後延
  };

  let confirmResolver = null;

  const dom = {};

  function initDom() {
    const ids = [
      'brand-tag', 'pill-status', 'pill-players', 'pill-round', 'pill-connection', 'connection-text',
      'btn-sound', 'sound-label',
      'view-loading', 'loading-text', 'view-error', 'error-title', 'error-message', 'btn-error-reload',
      'view-create', 'create-settings', 'create-stage-pin', 'create-warnings', 'create-rec-table', 'create-rule-notes', 'btn-create',
      'host-app', 'host-side',
      'view-lobby', 'lobby-code', 'lobby-url', 'btn-copy-lobby-link', 'btn-copy-lobby-code',
      'lobby-qr', 'lobby-qr-img', 'lobby-qr-text', 'lobby-players-count', 'lobby-players', 'lobby-players-empty',
      'btn-start', 'lobby-start-hint', 'lobby-settings-summary', 'lobby-settings', 'lobby-warnings',
      'lobby-save-hint',
      'view-playing', 'draw-box', 'draw-state-label', 'draw-number', 'draw-meta',
      'btn-draw', 'btn-end', 'btn-reset',
      'stat-drawn', 'stat-remaining', 'stat-players', 'stat-winners',
      'playing-settings-summary', 'board', 'playing-winners-count', 'playing-winners', 'playing-winners-empty',
      'playing-qr', 'playing-qr-img', 'playing-qr-text', 'playing-code', 'playing-url', 'btn-copy-playing-link',
      'view-ended', 'ended-title', 'ended-summary', 'btn-export', 'btn-reset-next', 'ended-expiry-note',
      'ended-stat-drawn', 'ended-stat-total', 'ended-stat-players', 'ended-stat-winners',
      'ended-winners-count', 'ended-winners', 'ended-winners-empty', 'ended-settings-summary', 'ended-board',
      'c-players', 'c-listen', 'c-bingo', 'feed-round-pill', 'feed-list',
      'confirm-backdrop', 'confirm-modal', 'confirm-title', 'confirm-message', 'confirm-cancel', 'confirm-ok',
    ];
    for (const id of ids) dom[id] = $(id);
  }

  // ---------------------------------------------------------------------------
  // 小工具
  // ---------------------------------------------------------------------------

  function saveCreds(creds) {
    try { sessionStorage.setItem(CREDS_KEY, JSON.stringify(creds)); } catch (_) { /* ignore */ }
  }

  function loadCreds() {
    try {
      const raw = sessionStorage.getItem(CREDS_KEY);
      if (!raw) return null;
      const obj = JSON.parse(raw);
      if (!obj || typeof obj !== 'object' || !obj.roomId || !obj.hostToken) return null;
      return obj;
    } catch (_) {
      return null;
    }
  }

  function clearCreds() {
    try { sessionStorage.removeItem(CREDS_KEY); } catch (_) { /* ignore */ }
  }

  function throttled(key, ms = 900) {
    const now = Date.now();
    if (state.locks[key] && now - state.locks[key] < ms) return false;
    state.locks[key] = now;
    return true;
  }

  function setBusy(btn, busy, busyText) {
    if (!btn) return;
    if (busy) {
      if (btn.dataset.originalText === undefined) btn.dataset.originalText = btn.textContent;
      btn.disabled = true;
      if (busyText) btn.textContent = busyText;
    } else {
      btn.disabled = false;
      if (btn.dataset.originalText !== undefined) {
        btn.textContent = btn.dataset.originalText;
        delete btn.dataset.originalText;
      }
    }
  }

  function fallbackJoinUrl(roomId) {
    return `${window.location.origin}/play?room=${encodeURIComponent(roomId || '')}`;
  }

  function persistSessionCreds() {
    if (!state.roomId || !state.hostToken) return;
    saveCreds({
      roomId: state.roomId,
      hostToken: state.hostToken,
      stagePin: state.stagePin || null,
      mode: state.config ? state.config.mode : 'home',
    });
  }

  function generateStagePin() {
    return String(Math.floor(1000 + Math.random() * 9000));
  }

  function isValidStagePin(pin) {
    return /^\d{4}$/.test(String(pin || ''));
  }

  /** 同步主持畫面上所有「舞台觀眾 PIN」顯示欄位 */
  function syncStagePinUI() {
    const pin = state.stagePin || '----';
    document.querySelectorAll('.stage-pin-display').forEach((node) => {
      node.textContent = pin;
    });
    document.querySelectorAll('.stage-pin-edit').forEach((input) => {
      input.disabled = !state.roomId || Boolean(state.stagePinPending);
    });
    document.querySelectorAll('.btn-save-stage-pin').forEach((btn) => {
      btn.disabled = !state.roomId || Boolean(state.stagePinPending);
    });
  }

  /** 主持更新舞台觀眾 PIN（舊 PIN 立即失效，已連線舞台會被切斷） */
  async function updateStagePin(rawPin) {
    if (state.stagePinPending) return false;
    const pin = String(rawPin || '').trim();
    if (!isValidStagePin(pin)) {
      toast('舞台觀眾 PIN 必須是 4 位數字', { type: 'error' });
      Sound.error();
      return false;
    }
    state.stagePinPending = true;
    syncStagePinUI();
    try {
      const res = await api('POST', `/api/rooms/${encodeURIComponent(state.roomId)}/stage-pin`, {
        headers: { 'X-Host-Token': state.hostToken },
        body: { pin },
      });
      state.stagePin = (res && res.stagePin) || pin;
      persistSessionCreds();
      document.querySelectorAll('.stage-pin-edit').forEach((input) => { input.value = ''; });
      toast(`舞台觀眾 PIN 已更新為 ${state.stagePin}，舊 PIN 已失效`, { type: 'success', duration: 3600 });
      return true;
    } catch (err) {
      Sound.error();
      if (await handleAuthActionError(err)) return false;
      toast(err.message || '更新舞台 PIN 失敗，請稍後再試', { type: 'error', duration: 3600 });
      return false;
    } finally {
      state.stagePinPending = false;
      syncStagePinUI();
    }
  }

  function normalizeClientSettings(s) {
    const src = s || {};
    const gridSize = [3, 5].includes(Number(src.gridSize)) ? Number(src.gridSize) : 5;
    const winCondition = src.winCondition === 'full_house' ? 'full_house' : 'lines';
    return {
      maxPlayers: Number.isFinite(Number(src.maxPlayers)) ? Number(src.maxPlayers) : 50,
      maxWinners: Number.isFinite(Number(src.maxWinners)) ? Number(src.maxWinners) : 5,
      gridSize,
      freeCenter: gridSize === 5,
      numberRange: [25, 50, 75].includes(Number(src.numberRange)) ? Number(src.numberRange) : 75,
      winCondition,
      targetLines: winCondition === 'lines' ? Number(src.targetLines) || 1 : null,
    };
  }

  function renderWarnings(container, settings, participants) {
    if (!container) return;
    const list = settingsWarnings(settings, participants);
    container.textContent = '';
    if (list.length === 0) {
      container.classList.add('hidden');
      return;
    }
    for (const msg of list) {
      container.appendChild(el('div', { text: `⚠ ${msg}` }));
    }
    container.classList.remove('hidden');
  }

  // ---------------------------------------------------------------------------
  // 設定表單元件（建立房間 & 大廳共用）
  // ---------------------------------------------------------------------------

  class SettingsForm {
    constructor(container, prefix, { onChange } = {}) {
      this.container = container;
      this.prefix = prefix;
      this.onChange = onChange || null;
      this.values = { maxPlayers: 50, maxWinners: 5, gridSize: 5, numberRange: 75, winCondition: 'lines', targetLines: 1 };
      this._build();
    }

    _build() {
      const p = this.prefix;
      this.container.innerHTML = `
        <div class="form-grid">
          <div class="field">
            <label for="${p}-maxPlayers">參加人數上限</label>
            <input class="input" id="${p}-maxPlayers" data-key="maxPlayers" type="number" inputmode="numeric" min="2" max="300" step="1" autocomplete="off" />
            <span class="field-hint">2–300 人；房間滿了之後無法再加入</span>
          </div>
          <div class="field">
            <label for="${p}-maxWinners">中獎名額</label>
            <input class="input" id="${p}-maxWinners" data-key="maxWinners" type="number" inputmode="numeric" min="1" max="50" step="1" autocomplete="off" />
            <span class="field-hint">1–50 位；名額額滿即自動結束遊戲</span>
          </div>
          <div class="field">
            <span class="field-label">盤面大小</span>
            <div class="segmented" data-control="gridSize" role="group" aria-label="盤面大小">
              <button type="button" class="seg-btn" data-value="3">3×3</button>
              <button type="button" class="seg-btn" data-value="5">5×5</button>
            </div>
            <span class="field-hint">3×3 共 8 條線（無 FREE）；5×5 共 12 條線（中央 FREE 預先標記）</span>
          </div>
          <div class="field">
            <span class="field-label">數字範圍</span>
            <div class="segmented" data-control="numberRange" role="group" aria-label="數字範圍">
              <button type="button" class="seg-btn" data-value="25">1-25</button>
              <button type="button" class="seg-btn" data-value="50">1-50</button>
              <button type="button" class="seg-btn" data-value="75">1-75</button>
            </div>
            <span class="field-hint">抽出後不放回；全部抽完即結束遊戲</span>
          </div>
          <div class="field">
            <span class="field-label">勝出條件</span>
            <div class="segmented" data-control="winCondition" role="group" aria-label="勝出條件">
              <button type="button" class="seg-btn" data-value="lines">連線</button>
              <button type="button" class="seg-btn" data-value="full_house">全滿</button>
            </div>
            <span class="field-hint">全滿：3×3 需 9/9、5×5 需 25/25（含 FREE）</span>
          </div>
          <div class="field" data-field="targetLines">
            <span class="field-label">連線數（勝出條件為「連線」時）</span>
            <div class="segmented" data-control="targetLines" role="group" aria-label="連線數">
              <button type="button" class="seg-btn" data-value="1">1 線</button>
              <button type="button" class="seg-btn" data-value="2">2 線</button>
              <button type="button" class="seg-btn" data-value="3">3 線</button>
            </div>
            <span class="field-hint">2 線／3 線可拉長懸念，減少太早秒中</span>
          </div>
        </div>`;

      this.inputs = {
        maxPlayers: this.container.querySelector(`#${p}-maxPlayers`),
        maxWinners: this.container.querySelector(`#${p}-maxWinners`),
      };
      this.segs = {};
      this.container.querySelectorAll('.segmented[data-control]').forEach((seg) => {
        this.segs[seg.dataset.control] = seg;
      });
      this.targetField = this.container.querySelector('[data-field="targetLines"]');

      this.inputs.maxPlayers.addEventListener('input', () => {
        const raw = this.inputs.maxPlayers.value.trim();
        this.values.maxPlayers = raw === '' ? NaN : parseInt(raw, 10);
        this._changed();
      });
      this.inputs.maxWinners.addEventListener('input', () => {
        const raw = this.inputs.maxWinners.value.trim();
        this.values.maxWinners = raw === '' ? NaN : parseInt(raw, 10);
        this._changed();
      });
      for (const [control, seg] of Object.entries(this.segs)) {
        seg.addEventListener('click', (e) => {
          const btn = e.target.closest('button[data-value]');
          if (!btn || btn.disabled) return;
          this.values[control] = Number(btn.dataset.value);
          this._syncUI();
          this._changed();
        });
      }
    }

    _changed() {
      if (typeof this.onChange === 'function') this.onChange(this.get(), this);
    }

    _syncUI() {
      for (const [control, seg] of Object.entries(this.segs)) {
        const current = String(this.values[control]);
        seg.querySelectorAll('button[data-value]').forEach((btn) => {
          btn.classList.toggle('is-active', btn.dataset.value === current);
        });
      }
      const fullHouse = this.values.winCondition === 'full_house';
      if (this.targetField) {
        this.targetField.classList.toggle('is-disabled', fullHouse);
        this.targetField.querySelectorAll('button').forEach((btn) => { btn.disabled = fullHouse; });
      }
    }

    get() {
      const v = this.values;
      return {
        maxPlayers: v.maxPlayers,
        maxWinners: v.maxWinners,
        gridSize: v.gridSize,
        freeCenter: v.gridSize === 5,
        numberRange: v.numberRange,
        winCondition: v.winCondition,
        targetLines: v.winCondition === 'lines' ? v.targetLines : null,
      };
    }

    set(settings) {
      if (!settings) return;
      const s = settings;
      this.values = {
        maxPlayers: s.maxPlayers,
        maxWinners: s.maxWinners,
        gridSize: s.gridSize,
        numberRange: s.numberRange,
        winCondition: s.winCondition,
        targetLines: s.winCondition === 'lines' ? (s.targetLines || 1) : (this.values.targetLines || 1),
      };
      this.inputs.maxPlayers.value = String(s.maxPlayers);
      this.inputs.maxWinners.value = String(s.maxWinners);
      this._syncUI();
    }

    setDisabled(disabled) {
      this.inputs.maxPlayers.disabled = disabled;
      this.inputs.maxWinners.disabled = disabled;
      for (const seg of Object.values(this.segs)) {
        seg.querySelectorAll('button').forEach((btn) => { btn.disabled = disabled; });
      }
      if (!disabled) this._syncUI();
    }
  }

  // ---------------------------------------------------------------------------
  // 畫面切換 / 載入 / 錯誤
  // ---------------------------------------------------------------------------

  function hideMainViews() {
    for (const id of ['view-loading', 'view-error', 'view-create', 'host-app', 'host-side']) {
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

  function showCreateView() {
    state.snapshot = null;
    hideMainViews();
    setTopbarForRoom(false);
    dom['view-create'].classList.remove('hidden');
    refreshCreateWarnings();
  }

  function showFatalError(title, message, action) {
    if (state.transport) {
      try { state.transport.close(); } catch (_) { /* ignore */ }
      state.transport = null;
    }
    state.snapshot = null;
    state.sessionGen += 1;
    hideMainViews();
    setTopbarForRoom(false);
    state.errorAction = action || 'reload';
    dom['error-title'].textContent = title;
    dom['error-message'].textContent = message || '';
    dom['btn-error-reload'].textContent = state.errorAction === 'create' ? '建立新房間' : '重新整理';
    dom['view-error'].classList.remove('hidden');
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

  // ---------------------------------------------------------------------------
  // 建立房間（雲端）
  // ---------------------------------------------------------------------------

  function initCreateView() {
    const form = new SettingsForm(dom['create-settings'], 'create', {
      onChange: (settings) => {
        state.createDraft = settings;
        refreshCreateWarnings();
      },
    });
    state.forms.create = form;
    state.createDraft = normalizeClientSettings(state.meta && state.meta.defaults);
    form.set(state.createDraft);

    // 建立房間時預填一組隨機 4 位舞台觀眾 PIN（可自行修改）
    if (dom['create-stage-pin'] && !dom['create-stage-pin'].value) {
      dom['create-stage-pin'].value = generateStagePin();
    }

    // 建議表
    const tbody = dom['create-rec-table'].querySelector('tbody');
    tbody.textContent = '';
    const recs = (state.meta && state.meta.recommendations) || [];
    recs.forEach((r, idx) => {
      const tr = el('tr', { dataset: { rec: String(idx) } }, [
        el('td', { class: 'gold', text: r.players }),
        el('td', { text: r.scenario }),
        el('td', { text: r.gridSize }),
        el('td', { text: r.numberRange }),
        el('td', { text: r.winCondition }),
        el('td', { text: r.tempo }),
      ]);
      tbody.appendChild(tr);
    });

    // 規則提醒
    const notes = (state.meta && state.meta.ruleNotes) || [];
    dom['create-rule-notes'].textContent = '';
    for (const note of notes) dom['create-rule-notes'].appendChild(el('li', { text: note }));

    refreshCreateWarnings();
  }

  function refreshCreateWarnings() {
    if (!state.forms.create) return;
    const settings = state.forms.create.get();
    const participants = Number.isFinite(Number(settings.maxPlayers)) ? Number(settings.maxPlayers) : 0;
    renderWarnings(dom['create-warnings'], settings, participants);

    // 標示目前人數區間對應的建議列
    const recs = (state.meta && state.meta.recommendations) || [];
    const active = recommendationFor(participants, recs);
    dom['create-rec-table'].querySelectorAll('tbody tr').forEach((tr) => {
      tr.classList.toggle('is-active', Boolean(active) && Number(tr.dataset.rec) === active.index);
    });
  }

  async function createRoom() {
    if (!state.forms.create) return;
    if (!throttled('create', 1500)) return;
    const settings = state.forms.create.get();
    const err = validateSettings(settings);
    if (err) {
      toast(err, { type: 'error' });
      Sound.error();
      return;
    }
    const stagePin = (dom['create-stage-pin'] ? dom['create-stage-pin'].value : '').trim();
    if (!isValidStagePin(stagePin)) {
      toast('請設定 4 位數字的舞台觀眾 PIN', { type: 'error' });
      Sound.error();
      if (dom['create-stage-pin']) dom['create-stage-pin'].focus();
      return;
    }
    Sound.unlock();
    setBusy(dom['btn-create'], true, '建立房間中…');
    try {
      const res = await api('POST', '/api/rooms', { body: { settings, stagePin } });
      const creds = { roomId: res.roomId, hostToken: res.hostToken, stagePin: res.stagePin || stagePin, mode: 'cloud' };
      saveCreds(creds);
      try { history.replaceState(null, '', `/host?room=${encodeURIComponent(creds.roomId)}`); } catch (_) { /* ignore */ }
      showLoading('正在開啟房間…');
      startSession(creds, res.snapshot);
      toast(`房間 ${creds.roomId} 已建立，分享房號或 QR Code 給賓客吧！`, { type: 'gold', duration: 3600 });
      Sound.reveal();
    } catch (e) {
      Sound.error();
      const msg = e.code === 'RATE_LIMITED'
        ? '建立房間過於頻繁（每 10 分鐘最多 10 間），請稍後再試'
        : e.message || '建立房間失敗';
      toast(msg, { type: 'error', duration: 4500 });
    } finally {
      setBusy(dom['btn-create'], false, '');
    }
  }

  // ---------------------------------------------------------------------------
  // 連線工作階段
  // ---------------------------------------------------------------------------

  function closeTransport() {
    if (state.transport) {
      try { state.transport.close(); } catch (_) { /* ignore */ }
      state.transport = null;
    }
  }

  function startSession(creds, initialSnapshot) {
    closeTransport();
    resetDrawUI();
    state.sessionGen += 1;
    state.roomId = creds.roomId;
    state.hostToken = creds.hostToken;
    state.stagePin = creds.stagePin || null;
    state.stagePinPending = false;
    syncStagePinUI();
    state.snapshot = null;
    state.qr = null;
    state.qrPending = false;
    state.feedMap.clear();
    state.feedRoundNo = 0;
    state.serverSettingsJson = '';
    state.settingsSaving = false;
    state.settingsQueued = false;
    clearTimeout(state.settingsTimer);
    state.settingsTimer = null;
    state.settingsDesiredJson = '';
    state.lastStatus = null;
    state.lastRoundNo = 0;
    state.locks = {};
    state.lastEndCelebratedKey = null;
    state.errorAction = 'reload';

    updateConnectionPill('connecting');
    if (initialSnapshot) applySnapshot(initialSnapshot);

    const transport = createTransport(
      {
        role: 'host',
        realtime: state.config.realtime,
        roomId: state.roomId,
        hostToken: state.hostToken,
        wsPath: state.config.wsPath || '/ws',
        pollIntervalMs: state.config.pollIntervalMs || 1200,
      },
      {
        onSnapshot: (snap) => applySnapshot(snap),
        onNumberDrawn: (payload) => handleNumberDrawn(payload),
        onFeed: (payload) => onFeedEvent(payload),
        onGameEnded: () => { /* 結束狀態由 snapshot 呈現 */ },
        onError: (msg) => handleTransportError(msg),
        onStatus: (status) => updateConnectionPill(status),
      }
    );
    state.transport = transport;
    transport.connect();
    if (state.config.mode === 'cloud') ensureQr();
  }

  async function reissueHome(reason) {
    if (state.reissuing) return;
    state.reissuing = true;
    try {
      closeTransport();
      const res = await api('POST', '/api/rooms', { body: {} });
      const creds = { roomId: res.roomId, hostToken: res.hostToken, stagePin: res.stagePin || null, mode: 'home' };
      saveCreds(creds);
      toast(reason || '伺服器已重新啟動，已重新取得主持權限', { type: 'info', duration: 3600 });
      startSession(creds, res.snapshot);
    } catch (err) {
      showFatalError('無法重新取得主持權限', `${err.message}。請確認伺服器已啟動後重新整理。`, 'reload');
    } finally {
      state.reissuing = false;
    }
  }

  async function handleAuthActionError(err) {
    if (!err) return false;
    const code = err.code;
    if (state.config.mode === 'home' && (err.status === 401 || err.status === 403 || code === 'BAD_HOST_TOKEN')) {
      await reissueHome();
      return true;
    }
    if (state.config.mode === 'cloud' && (code === 'BAD_HOST_TOKEN' || code === 'FORBIDDEN')) {
      clearCreds();
      showFatalError('無法驗證主持權限', '主持憑證已失效，請建立新房間重新開始。', 'create');
      return true;
    }
    if (state.config.mode === 'cloud' && code === 'ROOM_NOT_FOUND') {
      clearCreds();
      showFatalError('房間已過期或被刪除', '雲端房間與遊戲紀錄將於建立後 24 小時自動刪除，如需留存請自行匯出 Excel。\n請建立新房間重新開始。', 'create');
      return true;
    }
    return false;
  }

  function handleTransportError(msg) {
    const code = (msg && msg.code) || 'ERROR';
    const requestType = msg && msg.requestType;
    const message = (msg && msg.message) || '發生錯誤，請再試一次';

    if (code === 'SESSION_REPLACED') return;

    if (requestType === 'host:auth') {
      if (state.config.mode === 'home') reissueHome('伺服器已重新啟動，正在重新取得主持權限…');
      else {
        clearCreds();
        showFatalError('無法驗證主持權限', '主持憑證無效或已過期，請建立新房間重新開始。', 'create');
      }
      return;
    }

    if (requestType === 'host:poll') {
      if (code === 'ROOM_NOT_FOUND') {
        clearCreds();
        showFatalError('房間已過期或被刪除', '雲端房間與遊戲紀錄將於建立後 24 小時自動刪除，如需留存請自行匯出 Excel。\n請建立新房間重新開始。', 'create');
      } else if (code === 'BAD_HOST_TOKEN' || code === 'FORBIDDEN') {
        clearCreds();
        showFatalError('無法驗證主持權限', '主持憑證無效或已失效，請建立新房間重新開始。', 'create');
      }
      return;
    }

    if (requestType === 'game:draw') {
      if (drawUI.phase === 'rolling') cancelRolling(true);
      toast(message, { type: 'error' });
      Sound.error();
      return;
    }

    if (requestType === 'settings:update') {
      state.settingsSaving = false;
      state.settingsQueued = false;
      state.settingsDesiredJson = '';
      clearTimeout(state.settingsTimer);
      state.settingsTimer = null;
      revertLobbySettingsForm();
      updateLobbySettingsUI();
      toast(message, { type: 'error', duration: 3600 });
      Sound.error();
      return;
    }

    if (requestType === 'game:start' || requestType === 'game:end' || requestType === 'game:reset') {
      toast(message, { type: 'error', duration: 3600 });
      Sound.error();
      return;
    }

    toast(message, { type: 'error' });
    Sound.error();
  }

  // ---------------------------------------------------------------------------
  // 快照套用與畫面渲染
  // ---------------------------------------------------------------------------

  function applySnapshot(snap) {
    if (!snap || snap.role !== 'host' || snap.roomId !== state.roomId) return;
    const prevStatus = state.lastStatus;
    const prevRoundNo = state.lastRoundNo;
    state.snapshot = snap;
    state.lastStatus = snap.status;
    state.lastRoundNo = snap.roundNo;

    // 新的一局：清空動態
    if (snap.roundNo !== prevRoundNo) {
      state.feedRoundNo = snap.roundNo;
      state.feedMap.clear();
      state.lastEndCelebratedKey = null;
    } else if (state.feedRoundNo !== snap.roundNo) {
      state.feedRoundNo = snap.roundNo;
      state.feedMap.clear();
    }

    // 合併 feed（以 seq 去重）
    for (const ev of snap.feed || []) mergeFeed(ev);

    // 離開大廳時取消尚未送出的設定 debounce
    if (snap.status !== 'lobby') {
      clearTimeout(state.settingsTimer);
      state.settingsTimer = null;
      state.settingsQueued = false;
    }

    // 離開 playing 時清理抽號動畫狀態；playing 時依伺服器 pendingDraw 對齊揭曉時間
    if (snap.status !== 'playing') {
      if (drawUI.phase === 'rolling') cancelRolling(false);
    } else {
      syncDrawFromSnapshot(snap);
    }

    // 切換主畫面
    hideMainViews();
    dom['host-app'].classList.remove('hidden');
    dom['host-side'].classList.remove('hidden');
    state.errorAction = 'reload';
    setTopbarForRoom(true);

    dom['view-lobby'].classList.toggle('hidden', snap.status !== 'lobby');
    dom['view-playing'].classList.toggle('hidden', snap.status !== 'playing');
    dom['view-ended'].classList.toggle('hidden', snap.status !== 'ended');

    if (snap.status === 'lobby') {
      if (prevStatus !== 'lobby') resetDrawUI();
      renderLobby(snap);
    } else if (snap.status === 'playing') {
      renderPlaying(snap);
    } else {
      resetDrawUI();
      renderEnded(snap);
    }

    updateTopbar(snap);
    updateSide(snap);
    syncStagePinUI();
    renderFeed();

    // 狀態轉換的音效／彩帶（僅即時轉換，不隨重新整理重播）
    if (prevStatus === 'playing' && snap.status === 'ended') {
      celebrateEnd(snap);
    } else if (prevStatus === 'playing' && snap.status === 'lobby') {
      toast(`已重置，準備第 ${snap.roundNo} 局`, { type: 'success' });
    } else if (prevStatus === 'lobby' && snap.status === 'playing') {
      Sound.listen();
    }

    if (state.config.mode === 'cloud') {
      ensureQr();
      const want = `/host?room=${encodeURIComponent(snap.roomId)}`;
      if (window.location.pathname === '/host' && window.location.search !== `?room=${encodeURIComponent(snap.roomId)}`) {
        try { history.replaceState(null, '', want); } catch (_) { /* ignore */ }
      }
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
    dom['c-players'].textContent = String(snap.playersCount);
    dom['c-listen'].textContent = String((snap.listeners || []).length);
    dom['c-bingo'].textContent = String(snap.winnersCount || 0);
    dom['feed-round-pill'].textContent = `第 ${snap.roundNo} 局`;
  }

  // ---------------------------------------------------------------------------
  // QR Code
  // ---------------------------------------------------------------------------

  async function ensureQr() {
    const roomId = state.roomId;
    if (!roomId || !state.hostToken || state.qrPending) return;
    if (state.qr && state.qr.roomId === roomId) return;
    const gen = state.sessionGen;
    state.qrPending = true;
    try {
      const data = await api('GET', `/api/rooms/${encodeURIComponent(roomId)}/qr`, {
        headers: { 'X-Host-Token': state.hostToken },
      });
      if (state.sessionGen !== gen || state.roomId !== roomId) return;
      state.qr = { roomId, joinUrl: data.joinUrl || fallbackJoinUrl(roomId), dataUrl: data.dataUrl || '' };
      applyQr();
    } catch (err) {
      if (state.sessionGen !== gen || state.roomId !== roomId) return;
      if (err.code === 'BAD_HOST_TOKEN' && state.config.mode === 'home') {
        reissueHome();
        return;
      }
      state.qr = { roomId, joinUrl: fallbackJoinUrl(roomId), dataUrl: '' };
      applyQr();
    } finally {
      if (state.sessionGen === gen) state.qrPending = false;
    }
  }

  function applyQr() {
    const qr = state.qr;
    if (!qr || qr.roomId !== state.roomId) return;
    const pairs = [
      ['lobby-qr', 'lobby-qr-img', 'lobby-qr-text'],
      ['playing-qr', 'playing-qr-img', 'playing-qr-text'],
    ];
    for (const [wrapId, imgId, textId] of pairs) {
      const wrap = dom[wrapId];
      const img = dom[imgId];
      const text = dom[textId];
      if (!wrap || !img || !text) continue;
      if (qr.dataUrl) {
        img.src = qr.dataUrl;
        img.classList.remove('hidden');
        text.classList.add('hidden');
        wrap.classList.remove('qr-loading');
      } else {
        img.classList.add('hidden');
        img.removeAttribute('src');
        text.textContent = 'QR 產生失敗';
        text.classList.remove('hidden');
        wrap.classList.add('qr-loading');
      }
    }
    for (const id of ['lobby-url', 'playing-url']) {
      if (dom[id]) dom[id].textContent = qr.joinUrl;
    }
  }

  function currentJoinUrl() {
    if (state.qr && state.qr.roomId === state.roomId && state.qr.joinUrl) return state.qr.joinUrl;
    return fallbackJoinUrl(state.roomId);
  }

  // ---------------------------------------------------------------------------
  // 大廳
  // ---------------------------------------------------------------------------

  function lobbySettingsError(settings) {
    const snap = state.snapshot;
    const err = validateSettings(settings);
    if (err) return err;
    if (snap && Number(settings.maxPlayers) < (snap.playersCount || 0)) {
      return `人數上限不可小於目前已加入的人數（${snap.playersCount} 人）`;
    }
    return '';
  }

  function initLobbySettingsForm() {
    const form = new SettingsForm(dom['lobby-settings'], 'lobby', {
      onChange: (settings) => onLobbySettingsChange(settings),
    });
    state.forms.lobby = form;
  }

  function onLobbySettingsChange(settings) {
    const snap = state.snapshot;
    if (!snap || snap.status !== 'lobby') return;
    state.settingsDraft = settings;
    clearTimeout(state.settingsTimer);
    state.settingsTimer = null;
    updateLobbySettingsUI();
    if (lobbySettingsError(settings)) return;
    if (JSON.stringify(normalizeClientSettings(settings)) === state.serverSettingsJson) return;
    state.settingsTimer = setTimeout(() => {
      state.settingsTimer = null;
      flushLobbySettings();
    }, 350);
  }

  function revertLobbySettingsForm() {
    const snap = state.snapshot;
    if (!snap) return;
    state.serverSettingsJson = JSON.stringify(snap.settings);
    state.settingsDraft = normalizeClientSettings(snap.settings);
    if (state.forms.lobby) state.forms.lobby.set(state.settingsDraft);
  }

  function updateLobbySettingsUI() {
    const snap = state.snapshot;
    if (!snap || snap.status !== 'lobby' || !state.forms.lobby) return;
    const draft = state.forms.lobby.get();
    const draftCount = Number.isFinite(Number(draft.maxPlayers)) ? Number(draft.maxPlayers) : 0;
    dom['lobby-settings-summary'].textContent = settingsSummary(draft);
    renderWarnings(dom['lobby-warnings'], draft, Math.max(draftCount, snap.playersCount || 0));
    const hint = dom['lobby-save-hint'];
    if (!hint) return;
    const err = lobbySettingsError(draft);
    if (state.settingsSaving) {
      hint.textContent = '正在套用設定…';
    } else if (err) {
      hint.textContent = err;
    } else if (JSON.stringify(normalizeClientSettings(draft)) === state.serverSettingsJson) {
      hint.textContent = '設定已套用；調整後會立即生效，開始遊戲後鎖定。';
    } else {
      hint.textContent = '設定變更將自動套用…';
    }
  }

  async function flushLobbySettings() {
    const snap = state.snapshot;
    if (!snap || snap.status !== 'lobby' || !state.forms.lobby) return;
    const draft = state.forms.lobby.get();
    state.settingsDraft = draft;
    if (lobbySettingsError(draft)) {
      updateLobbySettingsUI();
      return;
    }
    const desiredJson = JSON.stringify(normalizeClientSettings(draft));
    if (desiredJson === state.serverSettingsJson) {
      updateLobbySettingsUI();
      return;
    }
    if (!state.transport) {
      toast('連線尚未就緒，請稍後再試', { type: 'error' });
      updateLobbySettingsUI();
      return;
    }
    if (state.settingsSaving) {
      state.settingsQueued = true;
      updateLobbySettingsUI();
      return;
    }
    state.settingsSaving = true;
    state.settingsQueued = false;
    state.settingsDesiredJson = desiredJson;
    updateLobbySettingsUI();
    try {
      await state.transport.updateSettings(draft);
      if (state.settingsQueued) {
        state.settingsQueued = false;
        clearTimeout(state.settingsTimer);
        state.settingsTimer = setTimeout(() => {
          state.settingsTimer = null;
          flushLobbySettings();
        }, 0);
      }
      updateLobbySettingsUI();
    } catch (e) {
      state.settingsSaving = false;
      state.settingsQueued = false;
      state.settingsDesiredJson = '';
      clearTimeout(state.settingsTimer);
      state.settingsTimer = null;
      revertLobbySettingsForm();
      updateLobbySettingsUI();
      Sound.error();
      if (await handleAuthActionError(e)) return;
      toast(e.message || '套用設定失敗', { type: 'error', duration: 3600 });
    }
  }

  function waitForLobbySettingsSynced(desiredJson, timeoutMs = 3000) {
    return new Promise((resolve) => {
      const startedAt = Date.now();
      const check = () => {
        const snap = state.snapshot;
        if (!snap || snap.status !== 'lobby') return resolve(false);
        const serverJson = JSON.stringify(snap.settings);
        if (!state.settingsSaving && !state.settingsQueued && !state.settingsTimer) {
          if (serverJson === desiredJson) return resolve(true);
          const formDraft = state.forms.lobby ? normalizeClientSettings(state.forms.lobby.get()) : null;
          if (formDraft && JSON.stringify(formDraft) === serverJson) return resolve(false);
        }
        if (Date.now() - startedAt > timeoutMs) return resolve(false);
        setTimeout(check, 25);
      };
      check();
    });
  }

  /** 開始前確保最後一次設定變更已套用到伺服器（避免 debounce 未送出就被鎖定） */
  async function syncLobbySettingsBeforeStart() {
    const snap = state.snapshot;
    if (!snap || snap.status !== 'lobby' || !state.forms.lobby) return true;
    clearTimeout(state.settingsTimer);
    state.settingsTimer = null;
    state.settingsDraft = state.forms.lobby.get();
    const err = lobbySettingsError(state.settingsDraft);
    if (err) {
      updateLobbySettingsUI();
      toast(err, { type: 'error', duration: 3600 });
      Sound.error();
      return false;
    }
    const desiredJson = JSON.stringify(normalizeClientSettings(state.settingsDraft));
    if (state.settingsSaving || state.settingsQueued) {
      if (state.settingsDesiredJson !== desiredJson) state.settingsQueued = true;
      updateLobbySettingsUI();
    } else if (desiredJson !== state.serverSettingsJson) {
      await flushLobbySettings();
    }
    if (state.snapshot && state.snapshot.status !== 'lobby') return false;
    if (JSON.stringify(state.snapshot.settings) === desiredJson && !state.settingsSaving) return true;
    const ok = await waitForLobbySettingsSynced(desiredJson);
    if (!ok) {
      if (state.snapshot && state.snapshot.status === 'lobby') {
        toast('設定尚未同步完成，請確認後再按一次「開始遊戲」', { type: 'error', duration: 3600 });
      }
      return false;
    }
    return true;
  }

  function renderLobby(snap) {
    dom['lobby-code'].textContent = snap.roomId;
    dom['lobby-url'].textContent = currentJoinUrl();
    ensureQr();
    applyQr();

    // 玩家名單
    const list = dom['lobby-players'];
    list.textContent = '';
    for (const p of snap.players || []) {
      const chip = el('span', { class: `chip${chipClassFor(p)}` }, [
        el('span', { text: p.nickname }),
        el('span', { class: 'chip-tag', text: chipTagFor(p) }),
      ]);
      list.appendChild(chip);
    }
    dom['lobby-players-empty'].classList.toggle('hidden', (snap.players || []).length > 0);
    dom['lobby-players-count'].textContent = `${snap.playersCount} / ${snap.maxPlayers} 人`;

    // 開始按鈕
    const canStart = snap.playersCount >= 1;
    dom['btn-start'].disabled = !canStart;
    dom['lobby-start-hint'].textContent = canStart
      ? `已有 ${snap.playersCount} 位玩家在大廳，按「開始遊戲」後才會發卡並開放抽號。`
      : '至少需要 1 位玩家加入才能開始遊戲；請分享房號或 QR Code。';

    // 伺服器設定同步（有未送出的編輯時不覆蓋表單）
    const serverJson = JSON.stringify(snap.settings);
    if (state.serverSettingsJson !== serverJson) {
      state.serverSettingsJson = serverJson;
      if (!state.settingsSaving && !state.settingsQueued && !state.settingsTimer) {
        state.settingsDraft = normalizeClientSettings(snap.settings);
        if (state.forms.lobby) state.forms.lobby.set(state.settingsDraft);
      }
    }
    if (state.settingsSaving && state.settingsDesiredJson && serverJson === state.settingsDesiredJson) {
      state.settingsSaving = false;
      state.settingsDesiredJson = '';
      if (state.settingsQueued) {
        state.settingsQueued = false;
        clearTimeout(state.settingsTimer);
        state.settingsTimer = setTimeout(() => {
          state.settingsTimer = null;
          flushLobbySettings();
        }, 0);
      }
    }
    updateLobbySettingsUI();
  }

  function chipClassFor(p) {
    if (p.status === 'bingo') return ' chip-bingo';
    if (p.eligible) return ' chip-eligible';
    if (p.listen) return ' chip-listen';
    return '';
  }

  function chipTagFor(p) {
    if (p.status === 'bingo') return `#${p.bingoOrder} BINGO`;
    if (p.eligible) return '可 BINGO';
    if (p.listen) return '聽牌';
    return p.cardReady === false ? '已加入・等待發卡' : '已加入';
  }

  // ---------------------------------------------------------------------------
  // 遊戲中
  // ---------------------------------------------------------------------------

  function renderPlaying(snap) {
    dom['playing-settings-summary'].textContent = snap.settingsText ? snap.settingsText.summary : settingsSummary(snap.settings);
    dom['playing-code'].textContent = snap.roomId;
    dom['playing-url'].textContent = currentJoinUrl();
    if (state.config.mode === 'cloud') ensureQr();
    applyQr();

    // 滾動動畫期間維持抽號前的狀態，動畫播完才公佈新號碼
    const rolling = drawUI.phase === 'rolling';
    const totalNumbers = snap.totalNumbers || snap.settings.numberRange;
    const allDrawn = snap.drawnNumbers || [];
    const visibleDrawn = rolling ? allDrawn.slice(0, Math.max(0, Math.min(drawUI.baseDrawnCount, allDrawn.length))) : allDrawn;

    // 統計
    dom['stat-drawn'].textContent = String(visibleDrawn.length);
    dom['stat-remaining'].textContent = String(Math.max(0, totalNumbers - visibleDrawn.length));
    dom['stat-players'].textContent = String(snap.playersCount);
    dom['stat-winners'].textContent = `${snap.winnersCount}/${snap.maxWinners}`;

    // 抽號按鈕
    if (rolling) {
      dom['btn-draw'].disabled = true;
      dom['btn-draw'].textContent = '抽號中…';
    } else {
      dom['btn-draw'].disabled = snap.remainingCount <= 0;
      dom['btn-draw'].textContent = '抽號號碼';
    }

    // 抽獎盒（不覆蓋滾動中的動畫）
    updateDrawBoxIdle(snap);

    // 號碼盤
    const latest = drawUI.phase === 'revealed'
      ? drawUI.number
      : (visibleDrawn.length ? visibleDrawn[visibleDrawn.length - 1] : null);
    renderBoard(dom['board'], snap.totalNumbers, visibleDrawn, latest);

    // 中獎名單
    renderWinners(dom['playing-winners'], snap.winners);
    dom['playing-winners-count'].textContent = `${snap.winnersCount} / ${snap.maxWinners} 位`;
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

  function toMs(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value) {
      const ms = Date.parse(value);
      return Number.isFinite(ms) ? ms : NaN;
    }
    return NaN;
  }

  function drawRevealMs() {
    const configured = Number(state.config && state.config.drawRevealMs);
    return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_DRAW_REVEAL_MS;
  }

  /** 由伺服器 payload 換算本地揭曉截止時間（用伺服器時間差可避開各裝置本機時鐘誤差） */
  function revealDeadlineFor(payload) {
    const revealAt = toMs(payload && payload.revealAt);
    const serverNow = toMs(payload && payload.serverNow);
    if (Number.isFinite(revealAt) && Number.isFinite(serverNow)) {
      return Date.now() + Math.max(0, revealAt - serverNow);
    }
    const inMs = Number(payload && payload.revealInMs);
    if (Number.isFinite(inMs)) return Date.now() + Math.max(0, Math.min(inMs, DRAW_TIMEOUT_MS));
    return Date.now() + Math.min(drawRevealMs(), DRAW_TIMEOUT_MS);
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
    if (drawUI.phase === 'revealed' && drawUI.number === last) return; // 保留剛揭曉的狀態
    drawUI.phase = 'revealed';
    drawUI.number = last;
    dom['draw-box'].classList.remove('is-rolling');
    dom['draw-box'].classList.add('is-revealed');
    if (dom['draw-number'].textContent !== String(last)) dom['draw-number'].textContent = String(last);
    dom['draw-state-label'].textContent = '最新號碼';
    renderDrawMeta({ drawIndex: snap.drawnCount, remaining: snap.remainingCount, total: snap.totalNumbers });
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
    dom['btn-draw'].disabled = false;
    dom['btn-draw'].textContent = '抽號號碼';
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
    dom['btn-draw'].disabled = true;
    dom['btn-draw'].textContent = '抽號中…';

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

  function beginRolling(snap) {
    clearDrawTimers();
    drawUI.phase = 'rolling';
    drawUI.drawIndex = null; // 本機先樂觀滾動，實際抽號序號由伺服器事件／快照補上
    drawUI.rollStart = Date.now();
    drawUI.pending = null;
    drawUI.number = null;
    drawUI.revealDeadline = null;
    drawUI.baseDrawnCount = (snap.drawnNumbers || []).length;

    const total = snap.totalNumbers || snap.settings.numberRange;
    enterRollingUI(rollPool(total, snap.drawnNumbers || []));

    drawUI.guardTimer = setTimeout(() => {
      if (drawUI.phase === 'rolling') {
        cancelRolling(true);
        toast('抽號回應逾時，請再按一次抽號碼', { type: 'error' });
        Sound.error();
      }
    }, DRAW_TIMEOUT_MS);
  }

  /** 由伺服器事件／快照啟動滾動（非抽號端，或用於重新整理後對齊同一個揭曉時間） */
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

  /** 快照可能比事件晚到（或重新整理／輪詢）：仍在揭曉窗口內就對齊滾動與截止時間 */
  function syncDrawFromSnapshot(snap) {
    if (!snap || snap.status !== 'playing') return;
    const pending = snap.pendingDraw;
    if (!pending || typeof pending.number !== 'number') return;
    const deadline = revealDeadlineFor(pending);
    if (deadline <= Date.now()) return;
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

    // 重連補送或晚到的舊事件：不重播、不回退
    if (idx !== null && drawUI.drawIndex && idx < drawUI.drawIndex) return;
    if (drawUI.phase === 'revealed' && idx !== null && idx <= drawUI.drawIndex) return;

    if (drawUI.phase === 'rolling') {
      if (idx !== null && drawUI.drawIndex && idx > drawUI.drawIndex) {
        // 滾動期間又有更新的抽號：直接切到最新一次
        startRemoteRolling(payload, deadline);
        return;
      }
      if (idx !== null && !drawUI.drawIndex) drawUI.drawIndex = idx;
      armReveal(payload, deadline);
      if (deadline <= Date.now()) finishReveal(payload);
      return;
    }

    // 尚未滾動且揭曉時間已過（例如輪詢晚到）：交給 snapshot 直接呈現最新號碼
    if (deadline <= Date.now()) return;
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
    dom['btn-draw'].textContent = '抽號號碼';
    const snap = state.snapshot;
    if (snap) dom['btn-draw'].disabled = (payload.remaining || 0) <= 0;
    renderDrawMeta(payload);
    Sound.reveal();
    Confetti.launch({ count: 26, spread: 1.6, originY: 0.36 });

    // 立即反映在號碼盤與統計（snapshot 隨後抵達會再次校正）
    const total = payload.totalNumbers || (state.snapshot ? state.snapshot.totalNumbers : 0);
    renderBoard(dom['board'], total, payload.drawnNumbers || [], payload.number);
    dom['stat-drawn'].textContent = String(payload.drawIndex);
    dom['stat-remaining'].textContent = String(payload.remaining);
    renderFeed(); // 播完動畫才顯示這次抽號的即時動態
  }

  /** 取消滾動；restore=true 時依目前 snapshot 還原抽獎盒 */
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
    dom['btn-draw'].textContent = '抽號號碼';
    if (restore && state.snapshot && state.snapshot.status === 'playing') {
      renderPlaying(state.snapshot);
    } else if (state.snapshot && state.snapshot.status === 'playing') {
      updateDrawBoxIdle(state.snapshot);
    }
    renderFeed();
    return true;
  }

  async function doDraw() {
    const snap = state.snapshot;
    if (!snap || snap.status !== 'playing' || !state.transport) return;
    if (drawUI.phase === 'rolling') return;
    if (snap.remainingCount <= 0) {
      toast('所有號碼都已抽出', { type: 'info' });
      return;
    }
    if (!throttled('draw', 250)) return;
    Sound.unlock();
    beginRolling(snap);
    try {
      await state.transport.draw(uid('draw'));
      // WS：立即 resolve，結果由 number:drawn / error 事件抵達
      // 輪詢：HTTP 完成後 kick() 會立刻輪詢取得 number:drawn 與 snapshot
    } catch (err) {
      if (drawUI.phase === 'rolling') {
        cancelRolling(true);
        Sound.error();
        if (await handleAuthActionError(err)) return;
        toast(err.message || '抽號失敗，請再試一次', { type: 'error' });
      }
    }
  }

  async function doStart() {
    const snap = state.snapshot;
    if (!snap || snap.status !== 'lobby' || !state.transport) return;
    if (!throttled('start', 1200)) return;
    if (snap.playersCount < 1) {
      toast('至少需要 1 位玩家加入才能開始遊戲', { type: 'error' });
      return;
    }
    Sound.unlock();
    Sound.click();
    setBusy(dom['btn-start'], true, '同步設定…');
    try {
      if (!(await syncLobbySettingsBeforeStart())) return;
      if (!state.snapshot || state.snapshot.status !== 'lobby' || !state.transport) return;
      setBusy(dom['btn-start'], true, '開始中…');
      await state.transport.startGame();
    } catch (err) {
      Sound.error();
      if (await handleAuthActionError(err)) return;
      toast(err.message || '開始遊戲失敗', { type: 'error', duration: 3600 });
    } finally {
      setBusy(dom['btn-start'], false, '');
      if (state.snapshot && state.snapshot.status === 'lobby') {
        dom['btn-start'].disabled = state.snapshot.playersCount < 1;
      }
    }
  }

  async function doEnd() {
    const snap = state.snapshot;
    if (!snap || snap.status !== 'playing' || !state.transport) return;
    if (!throttled('end', 800)) return;
    const ok = await openConfirm({
      title: `結束第 ${snap.roundNo} 局遊戲？`,
      message: `目前已抽出 ${snap.drawnCount} 個號碼、${snap.winnersCount} 位中獎者。\n結束後將無法再抽號碼或按 BINGO，並進入結算畫面（之後仍可匯出 Excel 或重置下一局）。`,
      okLabel: '結束遊戲',
      danger: true,
    });
    if (!ok) return;
    if (drawUI.phase === 'rolling') cancelRolling(true);
    dom['btn-end'].disabled = true;
    try {
      await state.transport.endGame();
    } catch (err) {
      Sound.error();
      if (await handleAuthActionError(err)) return;
      toast(err.message || '結束遊戲失敗', { type: 'error', duration: 3600 });
    } finally {
      dom['btn-end'].disabled = false;
    }
  }

  async function doReset() {
    const snap = state.snapshot;
    if (!snap || !state.transport) return;
    if (!throttled('reset', 800)) return;
    const isLobby = snap.status === 'lobby';
    const ok = await openConfirm({
      title: '重置遊戲並準備下一局？',
      message: isLobby
        ? `目前是第 ${snap.roundNo} 局大廳（${snap.playersCount} 位玩家）。\n重置後會封存這一局、局數 +1，並清空已加入的玩家；所有玩家都必須重新加入房間。`
        : `第 ${snap.roundNo} 局（${snap.winnersCount} 位中獎者、已抽 ${snap.drawnCount} 個號碼）會封存到歷史紀錄，局數 +1 並回到大廳。\n所有玩家（包含已 BINGO 的玩家）都需要重新掃碼／重新加入房間。`,
      okLabel: '確定重置',
      danger: true,
    });
    if (!ok) return;
    if (drawUI.phase === 'rolling') cancelRolling(false);
    try {
      await state.transport.resetGame();
    } catch (err) {
      Sound.error();
      if (await handleAuthActionError(err)) return;
      toast(err.message || '重置失敗', { type: 'error', duration: 3600 });
    }
  }

  // ---------------------------------------------------------------------------
  // 已結束
  // ---------------------------------------------------------------------------

  function endTitleFor() {
    // 所有結束方式（名額額滿／號碼抽完／全員中獎／主持人結束）一律顯示「遊戲結束」
    return '遊戲結束';
  }

  function endMessageFor() {
    return '遊戲結束';
  }

  function renderEnded(snap) {
    dom['ended-title'].textContent = endTitleFor(snap.endReason);
    dom['ended-summary'].textContent = `第 ${snap.roundNo} 局 · ${endMessageFor(snap.endReason)}。共抽出 ${snap.drawnCount} 個號碼、${snap.winnersCount} 位中獎者。`;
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

    const expiryNote = dom['ended-expiry-note'];
    if (state.config.mode === 'cloud' && snap.expiresAt) {
      expiryNote.textContent = `本房間資料將於 ${formatDateTime(snap.expiresAt)} 自動刪除，如需留存請先匯出 Excel。`;
      expiryNote.classList.remove('hidden');
    } else if (state.config.mode === 'cloud') {
      expiryNote.textContent = '雲端房間與遊戲紀錄將於建立後 24 小時自動刪除，如需留存請自行匯出 Excel。';
      expiryNote.classList.remove('hidden');
    } else {
      expiryNote.textContent = '';
      expiryNote.classList.add('hidden');
    }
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

  async function doExport() {
    const snap = state.snapshot;
    if (!snap || !state.roomId || !state.hostToken) return;
    if (!throttled('export', 1200)) return;
    Sound.unlock();
    setBusy(dom['btn-export'], true, '匯出中…');
    try {
      const fileName = await downloadExport(state.roomId, state.hostToken);
      toast(`已下載 ${fileName}`, { type: 'success', duration: 3600 });
      Sound.reveal();
    } catch (err) {
      if (state.config.mode === 'home' && err.status === 401) {
        await reissueHome('主持權限已更新，請再按一次匯出');
      } else {
        Sound.error();
        toast(err.message || '匯出失敗，請再試一次', { type: 'error', duration: 4000 });
      }
    } finally {
      setBusy(dom['btn-export'], false, '');
    }
  }

  // ---------------------------------------------------------------------------
  // 即時動態
  // ---------------------------------------------------------------------------

  function mergeFeed(ev) {
    if (!ev || typeof ev.seq !== 'number') return;
    if (ev.type !== 'bingo') return; // 即時動態只顯示 BINGO 訊息
    if (ev.roundNo !== undefined && ev.roundNo !== null && ev.roundNo !== state.feedRoundNo) return;
    state.feedMap.set(ev.seq, ev);
  }

  function onFeedEvent(payload) {
    if (!payload || !state.snapshot) return;
    if (payload.roundNo !== state.feedRoundNo) return;
    mergeFeed(payload);
    renderFeed();
  }

  function describeFeed(ev) {
    const p = ev.payload || {};
    const text = p.message || `${p.nickname || '玩家'}：BINGO!!!`;
    return { cls: 'bingo', text, time: formatClock(ev.createdAt) };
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
      if (empty && list.children.length === 1) return; // 已顯示空狀態，不重繪避免閃動
      list.textContent = '';
      list.appendChild(el('div', { class: 'empty-text', text: '目前尚無 BINGO 動態，玩家按下 BINGO 後會顯示在這裡。' }));
      return;
    }
    const empty = list.querySelector('.empty-text');
    if (empty) empty.remove();

    // 依 seq 增量更新：既有項目不重建、不重播進場動畫（修正雲端輪詢每次快照造成閃動）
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
  // 確認 Modal
  // ---------------------------------------------------------------------------

  function openConfirm({ title, message, okLabel = '確定', cancelLabel = '取消', danger = false }) {
    dom['confirm-title'].textContent = title;
    dom['confirm-message'].textContent = message;
    dom['confirm-ok'].textContent = okLabel;
    dom['confirm-cancel'].textContent = cancelLabel;
    dom['confirm-ok'].className = `btn btn-sm ${danger ? 'btn-danger' : 'btn-primary'}`;
    dom['confirm-backdrop'].classList.remove('hidden');
    dom['confirm-modal'].classList.remove('hidden');
    setTimeout(() => { try { dom['confirm-ok'].focus(); } catch (_) { /* ignore */ } }, 0);
    return new Promise((resolve) => { confirmResolver = resolve; });
  }

  function closeConfirm(result) {
    dom['confirm-backdrop'].classList.add('hidden');
    dom['confirm-modal'].classList.add('hidden');
    const r = confirmResolver;
    confirmResolver = null;
    if (r) r(Boolean(result));
  }

  function isConfirmOpen() {
    return !dom['confirm-modal'].classList.contains('hidden');
  }

  // ---------------------------------------------------------------------------
  // 事件綁定
  // ---------------------------------------------------------------------------

  function updateSoundButton() {
    const on = Sound.isEnabled();
    dom['btn-sound'].classList.toggle('is-active', on);
    dom['sound-label'].textContent = on ? '音效開' : '音效關';
    dom['btn-sound'].firstChild.textContent = on ? '🔊 ' : '🔇 ';
  }

  function bindStaticEvents() {
    dom['btn-sound'].addEventListener('click', () => {
      Sound.setEnabled(!Sound.isEnabled());
      updateSoundButton();
      if (Sound.isEnabled()) Sound.click();
    });

    dom['btn-error-reload'].addEventListener('click', () => {
      if (state.errorAction === 'create') {
        clearCreds();
        window.location.href = '/host';
      } else {
        window.location.reload();
      }
    });

    dom['btn-create'].addEventListener('click', createRoom);
    dom['btn-start'].addEventListener('click', doStart);
    dom['btn-draw'].addEventListener('click', doDraw);
    dom['btn-end'].addEventListener('click', doEnd);
    dom['btn-reset'].addEventListener('click', doReset);
    dom['btn-reset-next'].addEventListener('click', doReset);
    dom['btn-export'].addEventListener('click', doExport);

    dom['btn-copy-lobby-link'].addEventListener('click', async () => {
      const ok = await copyText(currentJoinUrl());
      toast(ok ? '已複製加入連結' : '複製失敗，請手動複製連結', { type: ok ? 'success' : 'error' });
    });
    dom['btn-copy-playing-link'].addEventListener('click', async () => {
      const ok = await copyText(currentJoinUrl());
      toast(ok ? '已複製加入連結' : '複製失敗，請手動複製連結', { type: ok ? 'success' : 'error' });
    });
    dom['btn-copy-lobby-code'].addEventListener('click', async () => {
      const ok = await copyText(state.roomId || '');
      toast(ok ? `已複製房號 ${state.roomId}` : '複製失敗，請手動複製房號', { type: ok ? 'success' : 'error' });
    });

    if (dom['create-stage-pin']) {
      dom['create-stage-pin'].addEventListener('input', () => {
        const el = dom['create-stage-pin'];
        const digits = el.value.replace(/\D/g, '').slice(0, 4);
        if (el.value !== digits) el.value = digits;
      });
    }

    document.querySelectorAll('.stage-pin-edit').forEach((input) => {
      input.addEventListener('input', () => {
        const digits = input.value.replace(/\D/g, '').slice(0, 4);
        if (input.value !== digits) input.value = digits;
      });
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          updateStagePin(input.value);
        }
      });
    });
    document.querySelectorAll('.btn-save-stage-pin').forEach((btn) => {
      btn.addEventListener('click', () => {
        const row = btn.closest('.join-url-row');
        const input = row ? row.querySelector('.stage-pin-edit') : null;
        if (!input) return;
        if (!throttled('stage-pin', 900)) return;
        updateStagePin(input.value);
      });
    });

    dom['confirm-ok'].addEventListener('click', () => closeConfirm(true));
    dom['confirm-cancel'].addEventListener('click', () => closeConfirm(false));
    dom['confirm-backdrop'].addEventListener('click', () => closeConfirm(false));

    // 首次互動解鎖 Web Audio
    const unlock = () => Sound.unlock();
    document.addEventListener('pointerdown', unlock);
    document.addEventListener('keydown', unlock);

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (isConfirmOpen()) {
          e.preventDefault();
          closeConfirm(false);
        }
        return;
      }
      if (e.code === 'Space' || e.key === ' ') {
        if (isConfirmOpen()) return;
        const active = document.activeElement;
        const tag = active && active.tagName ? active.tagName : '';
        if (['INPUT', 'TEXTAREA', 'SELECT'].includes(tag) || (active && active.isContentEditable)) return;
        const snap = state.snapshot;
        if (!snap || snap.status !== 'playing' || !state.transport) return;
        e.preventDefault();
        if (e.repeat) return;
        doDraw();
      }
    });
  }

  // ---------------------------------------------------------------------------
  // 啟動
  // ---------------------------------------------------------------------------

  async function bootHome() {
    showLoading('正在連線到家用主機…');
    try {
      const res = await api('POST', '/api/rooms', { body: {} });
      const creds = { roomId: res.roomId, hostToken: res.hostToken, stagePin: res.stagePin || null, mode: 'home' };
      saveCreds(creds);
      startSession(creds, res.snapshot);
    } catch (err) {
      showFatalError('無法開啟家用主機房間', `${err.message}。請確認伺服器已啟動後重新整理。`, 'reload');
    }
  }

  function bootCloud() {
    const params = new URLSearchParams(window.location.search);
    const urlRoom = (params.get('room') || '').trim().toUpperCase();
    const creds = loadCreds();
    const hasCreds = creds && creds.mode === 'cloud' && creds.roomId && creds.hostToken;

    if (hasCreds && (!urlRoom || urlRoom === creds.roomId)) {
      showLoading(`正在恢復房間 ${creds.roomId}…`);
      startSession(creds, null);
      return;
    }

    if (hasCreds && urlRoom && urlRoom !== creds.roomId) {
      toast(`找不到房間 ${urlRoom} 的主持憑證，已回到你主持的房間 ${creds.roomId}`, { type: 'info', duration: 4200 });
      try { history.replaceState(null, '', `/host?room=${encodeURIComponent(creds.roomId)}`); } catch (_) { /* ignore */ }
      showLoading(`正在恢復房間 ${creds.roomId}…`);
      startSession(creds, null);
      return;
    }

    if (urlRoom) {
      clearCreds();
      showFatalError(
        `無法主持房間 ${urlRoom}`,
        '主持憑證只存在建立房間時的瀏覽器分頁（sessionStorage）。\n如果你是主持人，請按「建立新房間」重新開房；如果你是賓客，請開啟玩家頁面加入。',
        'create'
      );
      return;
    }

    // 無房號、無憑證 → 建立房間畫面
    state.roomId = null;
    state.hostToken = null;
    showCreateView();
  }

  async function boot() {
    initDom();
    updateSoundButton();
    bindStaticEvents();
    showLoading('正在載入設定…');
    try {
      const [config, meta] = await Promise.all([api('GET', '/api/config'), api('GET', '/api/meta')]);
      state.config = config;
      state.meta = meta;
    } catch (err) {
      showFatalError('無法載入伺服器設定', `${err.message}。請確認伺服器已啟動後重新整理。`, 'reload');
      return;
    }
    dom['brand-tag'].textContent = state.config.mode === 'cloud' ? '網頁版' : '家用版';
    initCreateView();
    initLobbySettingsForm();
    if (state.config.mode === 'cloud') bootCloud();
    else await bootHome();
  }

  boot();
})();
