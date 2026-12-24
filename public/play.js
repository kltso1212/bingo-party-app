/* play.js — 玩家加入：掃碼／輸入房號加入、手動標記、聽牌提示、BINGO 搶位（支援 WebSocket 與短輪詢） */
(() => {
  'use strict';

  const {
    $, el, uid, formatClock, toast, api, Sound, Confetti,
    conditionLabel, createTransport,
  } = window.Bingo;

  const CRED_PREFIX = 'bingo_player_creds:';
  const SESSION_CODES = ['STALE_SESSION', 'BAD_CREDENTIALS', 'NOT_AUTHENTICATED'];
  const CLAIM_DEFINITIVE_CODES = ['NOT_ELIGIBLE', 'WINNERS_FULL', 'GAME_ENDED', 'ALREADY_BINGO', 'NOT_PLAYING', 'STALE_SESSION', 'BAD_CREDENTIALS', 'NOT_AUTHENTICATED'];
  const MARK_SESSION_CODES = ['STALE_SESSION', 'BAD_CREDENTIALS', 'NOT_AUTHENTICATED', 'ALREADY_BINGO', 'GAME_ENDED', 'NOT_PLAYING'];

  const state = {
    config: null,
    roomId: null,
    playerId: null,
    playerSecret: null,
    nickname: null,
    snapshot: null,
    publicInfo: null,
    drawnSet: new Set(),
    transport: null,
    sessionGen: 0,
    view: 'loading', // loading | error | join | game
    joinNotice: '',
    joining: false,
    pendingNickname: null,
    claimId: null,
    claiming: false,
    markPending: new Set(),
    pendingDraws: new Map(), // number -> { payload, timer }：等待主持畫面動畫播完才亮起的號碼
    bingoCelebrated: null,
    joinPollTimer: null,
    errorRoomEntry: false,
  };

  const dom = {};

  function initDom() {
    const ids = [
      'brand-tag', 'play-conn-pill', 'play-conn-text', 'play-sound', 'play-sound-label',
      'view-loading', 'loading-text', 'view-error', 'error-title', 'error-message',
      'room-code-form', 'error-room-code', 'btn-error-reload',
      'view-join', 'join-title', 'join-expiry', 'join-status', 'join-grid', 'join-win', 'join-players',
      'join-form', 'input-nickname', 'join-notice', 'btn-join',
      'view-game', 'play-nick', 'play-room-pill', 'play-round-pill', 'play-score-pill',
      'status-banner', 'status-badge', 'status-text', 'ended-box',
      'meta-progress-text', 'meta-lines-text', 'progress-fill',
      'card-panel', 'card-settings', 'card-status-text', 'card-grid', 'card-waiting', 'feed-line',
      'bingo-dock', 'bingo-btn', 'bingo-main', 'bingo-sub',
    ];
    for (const id of ids) dom[id] = $(id);
  }

  // ---------------------------------------------------------------------------
  // 憑證（localStorage，依房號分開存放）
  // ---------------------------------------------------------------------------

  function credKey(roomId) {
    return `${CRED_PREFIX}${roomId}`;
  }

  function loadCreds(roomId) {
    if (!roomId) return null;
    try {
      const raw = localStorage.getItem(credKey(roomId));
      if (!raw) return null;
      const obj = JSON.parse(raw);
      if (!obj || typeof obj !== 'object' || !obj.playerId || !obj.playerSecret) return null;
      return obj;
    } catch (_) {
      return null;
    }
  }

  function saveCreds(roomId, creds) {
    if (!roomId) return;
    try {
      localStorage.setItem(credKey(roomId), JSON.stringify({
        playerId: creds.playerId,
        playerSecret: creds.playerSecret,
        nickname: creds.nickname || '',
        roomId,
      }));
    } catch (_) { /* ignore */ }
  }

  function clearCreds(roomId) {
    if (!roomId) return;
    try { localStorage.removeItem(credKey(roomId)); } catch (_) { /* ignore */ }
  }

  function vibrate(pattern) {
    if (navigator.vibrate) {
      try { navigator.vibrate(pattern); } catch (_) { /* ignore */ }
    }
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

  // ---------------------------------------------------------------------------
  // 畫面切換
  // ---------------------------------------------------------------------------

  function showOnly(viewId) {
    for (const id of ['view-loading', 'view-error', 'view-join', 'view-game']) {
      dom[id].classList.toggle('hidden', id !== viewId);
    }
    if (viewId !== 'game') dom['bingo-dock'].classList.add('hidden');
  }

  function showLoading(text) {
    showOnly('view-loading');
    dom['loading-text'].textContent = text || '正在連線…';
  }

  function updateConnPill(status) {
    const pill = dom['play-conn-pill'];
    const dot = pill.querySelector('.dot');
    pill.classList.remove('hidden');
    dot.className = 'dot';
    const realtime = state.config && state.config.realtime === 'poll';
    if (status === 'online') {
      dom['play-conn-text'].textContent = realtime ? '已連線・即時同步' : '已連線';
    } else if (status === 'connecting') {
      dot.classList.add('reconnecting');
      dom['play-conn-text'].textContent = '連線中…';
    } else if (status === 'reconnecting') {
      dot.classList.add('reconnecting');
      dom['play-conn-text'].textContent = '重新連線中…';
    } else if (status === 'closed') {
      dot.classList.add('offline');
      dom['play-conn-text'].textContent = '已離線';
    } else {
      dot.classList.add('reconnecting');
      dom['play-conn-text'].textContent = '待命中';
    }
  }

  function showFatal(title, message, opts = {}) {
    stopJoinPolling();
    closeTransport();
    state.view = 'error';
    state.snapshot = null;
    state.errorRoomEntry = Boolean(opts.roomEntry);
    showOnly('view-error');
    dom['error-title'].textContent = title;
    dom['error-message'].textContent = message || '';
    dom['room-code-form'].classList.toggle('hidden', !opts.roomEntry);
    dom['btn-error-reload'].textContent = '重新整理';
    dom['play-conn-pill'].classList.add('hidden');
  }

  // ---------------------------------------------------------------------------
  // 加入房間畫面
  // ---------------------------------------------------------------------------

  function renderJoinInfo() {
    const info = state.publicInfo;
    const roomId = (info && info.roomId) || state.roomId || '—';
    dom['join-title'].textContent = `加入房間 ${roomId}`;
    if (!info) return;
    const statusMap = {
      lobby: ['大廳・等待開始', 'var(--success)'],
      playing: ['遊戲進行中', 'var(--gold-300)'],
      ended: ['本局已結束', '#fca5a5'],
    };
    const [statusText, statusColor] = statusMap[info.status] || [info.status, 'var(--text-primary)'];
    dom['join-status'].textContent = statusText;
    dom['join-status'].style.color = statusColor;
    dom['join-grid'].textContent = `${info.settingsText.grid} · ${info.settingsText.range}`;
    dom['join-win'].textContent = info.settingsText.win;
    dom['join-players'].textContent = `${info.playersCount} / ${info.maxPlayers} 人`;

    const parts = [];
    if (state.joinNotice) parts.push(state.joinNotice);
    if (info.status === 'playing') parts.push('遊戲正在進行中，暫時無法加入；請等待主持人重置下一局後再加入。');
    else if (info.status === 'ended') parts.push('本局已結束，請等待主持人重置下一局後再加入。');
    else if (info.playersCount >= info.maxPlayers) parts.push(`房間已滿（上限 ${info.maxPlayers} 人）。`);
    const noticeText = parts.join(' ');
    dom['join-notice'].textContent = noticeText;
    dom['join-notice'].classList.toggle('hidden', !noticeText);

    const canJoin = info.status === 'lobby' && info.playersCount < info.maxPlayers;
    dom['btn-join'].disabled = !canJoin || state.joining;
  }

  function startJoinPolling() {
    stopJoinPolling();
    state.joinPollTimer = setInterval(async () => {
      if (state.view !== 'join') {
        stopJoinPolling();
        return;
      }
      try {
        const res = await api('GET', `/api/rooms/${encodeURIComponent(state.roomId)}/public`);
        state.publicInfo = res.room;
        if (state.view === 'join') renderJoinInfo();
      } catch (err) {
        if (err.code === 'ROOM_NOT_FOUND') {
          showFatal('房間已過期或被刪除', '雲端房間與遊戲紀錄將於建立後 24 小時自動刪除。\n請重新掃描主持人的 QR Code。', { roomEntry: true });
        }
      }
    }, 3000);
  }

  function stopJoinPolling() {
    if (state.joinPollTimer) clearInterval(state.joinPollTimer);
    state.joinPollTimer = null;
  }

  async function refreshPublicInfo() {
    if (!state.roomId) return;
    try {
      const res = await api('GET', `/api/rooms/${encodeURIComponent(state.roomId)}/public`);
      state.publicInfo = res.room;
    } catch (err) {
      if (err.code === 'ROOM_NOT_FOUND' && state.view === 'join') {
        state.publicInfo = null;
        showFatal('房間已過期或被刪除', '雲端房間與遊戲紀錄將於建立後 24 小時自動刪除。\n請重新掃描主持人的 QR Code。', { roomEntry: true });
        return;
      }
    }
    if (state.view === 'join') {
      renderJoinInfo();
      startJoinPolling();
    }
  }

  function showJoinView(notice) {
    state.view = 'join';
    state.joinNotice = notice || '';
    state.pendingNickname = null;
    closeTransport();
    state.snapshot = null;
    state.drawnSet = new Set();
    state.claimId = null;
    state.claiming = false;
    state.markPending.clear();
    state.joining = false;
    showOnly('view-join');
    setBusy(dom['btn-join'], false, '');
    const saved = loadCreds(state.roomId);
    dom['input-nickname'].value = state.nickname || (saved && saved.nickname) || '';
    updateConnPill('idle');
    renderJoinInfo();
    startJoinPolling();
    setTimeout(() => {
      if (state.view === 'join' && !dom['btn-join'].disabled) {
        try { dom['input-nickname'].focus(); } catch (_) { /* ignore */ }
      }
    }, 80);
  }

  function closeTransport() {
    state.sessionGen += 1;
    const t = state.transport;
    state.transport = null;
    if (t) {
      try { t.close(); } catch (_) { /* ignore */ }
    }
    clearPendingDraws();
  }

  function startTransport(config) {
    closeTransport();
    const gen = state.sessionGen;
    const alive = () => gen === state.sessionGen;
    const transport = createTransport(config, {
      onCredentials: (cred) => { if (alive()) handleCredentials(cred); },
      onSnapshot: (snap) => { if (alive()) applyPlayerSnapshot(snap); },
      onPlayerState: (payload) => { if (alive()) handlePlayerState(payload); },
      onBingoEligible: (payload) => { if (alive()) handleBingoEligible(payload); },
      onNumberDrawn: (payload) => { if (alive()) handleNumberDrawn(payload); },
      onFeed: (payload) => { if (alive()) handleFeedEvent(payload); },
      onGameEnded: (payload) => { if (alive()) handleGameEnded(payload); },
      onError: (msg) => { if (alive()) handlePlayerError(msg); },
      onStatus: (status) => { if (alive()) updateConnPill(status); },
    });
    state.transport = transport;
    transport.connect();
  }

  function handleCredentials(cred) {
    if (!cred || !cred.playerId || !cred.playerSecret) return;
    state.playerId = cred.playerId;
    state.playerSecret = cred.playerSecret;
    state.joining = false;
    saveCreds(state.roomId, {
      playerId: cred.playerId,
      playerSecret: cred.playerSecret,
      nickname: state.pendingNickname || state.nickname || '',
    });
  }

  async function submitJoin(e) {
    if (e) e.preventDefault();
    if (state.joining || state.view !== 'join' || !state.config) return;
    const nickname = dom['input-nickname'].value.trim();
    if (!nickname) {
      toast('請輸入暱稱', { type: 'error' });
      dom['input-nickname'].focus();
      return;
    }
    if ([...nickname].length > 16) {
      toast('暱稱最多 16 個字', { type: 'error' });
      dom['input-nickname'].focus();
      return;
    }
    if (state.publicInfo && state.publicInfo.status !== 'lobby') {
      toast(state.publicInfo.status === 'playing' ? '遊戲正在進行中，請等待下一局再加入' : '本局已結束，請等待主持人重置下一局', { type: 'error' });
      return;
    }
    Sound.unlock();
    Sound.click();
    state.joining = true;
    state.joinNotice = '';
    state.pendingNickname = nickname;
    state.nickname = nickname;
    stopJoinPolling();
    setBusy(dom['btn-join'], true, '加入中…');

    if (state.config.realtime === 'poll') {
      // 雲端版：直接 POST /api/rooms/:id/join
      startTransport({
        role: 'player',
        realtime: 'poll',
        roomId: state.roomId,
        pollIntervalMs: state.config.pollIntervalMs || 1200,
        playerId: null,
        playerSecret: null,
      });
      const transport = state.transport;
      try {
        await transport.playerJoin({ nickname });
        state.joining = false;
      } catch (err) {
        state.joining = false;
        setBusy(dom['btn-join'], false, '');
        if (err.code === 'ROOM_NOT_FOUND') {
          showFatal('房間已過期或被刪除', '雲端房間與遊戲紀錄將於建立後 24 小時自動刪除。\n請重新掃描主持人的 QR Code。', { roomEntry: true });
          return;
        }
        state.joinNotice = err.message || '加入失敗，請再試一次';
        toast(state.joinNotice, { type: 'error', duration: 3600 });
        Sound.error();
        closeTransport();
        updateConnPill('idle');
        renderJoinInfo();
        refreshPublicInfo();
      }
      return;
    }

    // 家用版：透過 WebSocket 送 player:join（連線開啟後由 transport 自動送出）
    startTransport({
      role: 'player',
      realtime: 'ws',
      roomId: state.roomId,
      wsPath: state.config.wsPath || '/ws',
      nickname,
      playerId: null,
      playerSecret: null,
    });
  }

  // ---------------------------------------------------------------------------
  // 套用伺服器狀態
  // ---------------------------------------------------------------------------

  function takePrev() {
    const s = state.snapshot;
    if (!s || !s.you) return null;
    return {
      status: s.status,
      roundNo: s.roundNo,
      you: {
        ...s.you,
        marked: [...(s.you.marked || [])],
        listenCells: [...(s.you.listenCells || [])],
      },
    };
  }

  function enterGameView() {
    stopJoinPolling();
    state.view = 'game';
    showOnly('view-game');
    dom['bingo-dock'].classList.remove('hidden');
    setBusy(dom['btn-join'], false, '');
    state.joining = false;
    state.joinNotice = '';
  }

  function sessionLost(notice) {
    clearCreds(state.roomId);
    state.pendingNickname = null;
    state.snapshot = null;
    state.drawnSet = new Set();
    state.claiming = false;
    state.claimId = null;
    state.markPending.clear();
    dom['feed-line'].textContent = '';
    showJoinView(notice || '請重新加入房間。');
    refreshPublicInfo();
  }

  function applyPlayerSnapshot(rawSnap) {
    if (!rawSnap || rawSnap.role !== 'player') return;
    if (rawSnap.roomId && state.roomId && rawSnap.roomId !== state.roomId) return;
    if (!rawSnap.you) {
      clearPendingDraws();
      // 不在當前局（主持人已重置，或已被移出）
      sessionLost(rawSnap.message || '本局已重新開始，請再次加入房間。');
      return;
    }
    // 結束／換局時不再保留待揭曉號碼，直接呈現伺服器最新狀態
    if (rawSnap.status !== 'playing' || (state.roundNo && rawSnap.roundNo !== state.roundNo)) clearPendingDraws();
    let snap = rawSnap;
    if (state.pendingDraws.size > 0 && Array.isArray(snap.drawnNumbers)) {
      const visible = snap.drawnNumbers.filter((n) => !state.pendingDraws.has(n));
      if (visible.length !== snap.drawnNumbers.length) {
        const total = Number(snap.totalNumbers) || snap.drawnNumbers.length;
        snap = {
          ...snap,
          drawnNumbers: visible,
          drawnCount: visible.length,
          remainingCount: Math.max(0, total - visible.length),
        };
      }
    }
    const prev = takePrev();
    state.snapshot = snap;
    state.drawnSet = new Set(snap.drawnNumbers || []);
    if (snap.roundNo !== state.roundNo) {
      state.roundNo = snap.roundNo;
      state.claimId = null;
      state.claiming = false;
      state.markPending.clear();
    }
    if (snap.settings) state.settingsDraft = snap.settings;
    commit(prev);
  }

  function handlePlayerState(payload) {
    const snap = state.snapshot;
    if (!snap || !payload || !payload.you) return;
    const prev = takePrev();
    snap.you = payload.you;
    snap.status = payload.roomStatus;
    snap.roundNo = payload.roundNo;
    if (payload.settings) snap.settings = payload.settings;
    snap.settingsText = {
      grid: `${snap.settings.gridSize}×${snap.settings.gridSize}`,
      range: `1-${snap.settings.numberRange}`,
      win: conditionLabel(snap.settings),
    };
    snap.winnersCount = payload.winnersCount;
    snap.maxWinners = payload.maxWinners;
    snap.winners = payload.winners || snap.winners || [];
    snap.needsRejoin = false;
    if (snap.roundNo !== state.roundNo) {
      state.roundNo = snap.roundNo;
      state.claimId = null;
      state.claiming = false;
      state.markPending.clear();
    }
    commit(prev);
  }

  function handleBingoEligible(payload) {
    const snap = state.snapshot;
    if (!snap || !payload || !payload.you) return;
    if (payload.you.status === 'bingo') return;
    const prev = takePrev();
    snap.you = payload.you;
    commit(prev);
  }

  function clearPendingDraws() {
    for (const entry of state.pendingDraws.values()) clearTimeout(entry.timer);
    state.pendingDraws.clear();
  }

  function applyDrawPayload(payload) {
    const snap = state.snapshot;
    if (!snap || !snap.you) return;
    const list = Array.isArray(payload.drawnNumbers)
      ? payload.drawnNumbers.slice()
      : [...(snap.drawnNumbers || []), payload.number];
    const visible = [];
    const seen = new Set();
    for (const n of [...(snap.drawnNumbers || []), ...list]) {
      if (state.pendingDraws.has(n) || seen.has(n)) continue;
      seen.add(n);
      visible.push(n);
    }
    if (!state.pendingDraws.has(payload.number) && !seen.has(payload.number)) visible.push(payload.number);
    snap.drawnNumbers = visible;
    state.drawnSet = new Set(visible);
    if (payload.totalNumbers) snap.totalNumbers = payload.totalNumbers;
    snap.drawnCount = visible.length;
    snap.remainingCount = Math.max(0, (snap.totalNumbers || visible.length) - visible.length);
    if (state.view === 'game') renderGame(snap);
  }

  function handleNumberDrawn(payload) {
    if (!payload || typeof payload.number !== 'number') return;
    const snap = state.snapshot;
    if (!snap || !snap.you) return;
    const number = payload.number;
    if (state.pendingDraws.has(number) || state.drawnSet.has(number)) return;

    // 主持畫面抽號動畫尚未播完：先不亮起／不公佈，等 revealInMs 過後才顯示
    // 上限跟伺服器 drawRevealMs 一致，避免輪詢晚到時多等一段時間
    const configured = Number(state.config && state.config.drawRevealMs);
    const maxDelay = Number.isFinite(configured) && configured > 0 ? configured : 1600;
    const delay = Math.max(0, Math.min(Number(payload.revealInMs) || 0, maxDelay));
    if (delay <= 0) {
      applyDrawPayload(payload);
      return;
    }
    const entry = { payload, timer: null };
    entry.timer = setTimeout(() => {
      if (state.pendingDraws.get(number) !== entry) return;
      state.pendingDraws.delete(number);
      applyDrawPayload(payload);
    }, delay);
    state.pendingDraws.set(number, entry);
  }

  function handleGameEnded(payload) {
    // game:ended 之後緊接 snapshot（或輪詢 snapshot），由 snapshot 呈現結算畫面
    const snap = state.snapshot;
    if (!snap || !snap.you || !payload) return;
    if (payload.roundNo && snap.roundNo && payload.roundNo !== snap.roundNo) return;
    clearPendingDraws();
    if (Array.isArray(payload.winners)) snap.winners = payload.winners;
    const prev = takePrev();
    snap.status = 'ended';
    snap.endReason = payload.reason || snap.endReason;
    snap.endedAt = payload.endedAt || snap.endedAt;
    if (Array.isArray(payload.drawnNumbers) && payload.drawnNumbers.length) {
      snap.drawnNumbers = payload.drawnNumbers.slice();
      state.drawnSet = new Set(snap.drawnNumbers);
      snap.drawnCount = payload.drawnCount || snap.drawnNumbers.length;
    }
    if (snap.you.status !== 'bingo') {
      // 若 game:ended 早於自己的 player:state 抵達，先以結束狀態呈現；snapshot 隨後校正
      commit(prev);
    }
  }

  function showFeedEvent(payload) {
    const d = describeFeedForPlayer(payload);
    if (!d) return;
    const line = dom['feed-line'];
    if (line.textContent !== d.text) line.textContent = d.text;
    if (!line.classList.contains('is-bingo')) line.classList.add('is-bingo');
  }

  function handleFeedEvent(payload) {
    if (!payload || payload.type !== 'bingo') return; // 即時動態只顯示 BINGO 訊息
    const snap = state.snapshot;
    if (snap && snap.roundNo && payload.roundNo !== undefined && payload.roundNo !== null && payload.roundNo !== snap.roundNo) return;
    showFeedEvent(payload);
  }

  function describeFeedForPlayer(ev) {
    if (!ev || ev.type !== 'bingo') return null;
    const p = ev.payload || {};
    const text = p.message || `${p.nickname || '玩家'}：BINGO!!!`;
    return { text: `📣 ${text}`, bingo: true };
  }

  function celebrateBingo(you, snap) {
    const key = `${snap.roundNo}:${you.playerId || state.playerId}`;
    if (state.bingoCelebrated === key) return;
    state.bingoCelebrated = key;
    Sound.unlock();
    Sound.bingo();
    Confetti.launch({ count: 150, spread: 3.2, originY: 0.4 });
    setTimeout(() => Confetti.launch({ count: 80, spread: 2.6, originX: 0.15, originY: 0.55 }), 220);
    setTimeout(() => Confetti.launch({ count: 80, spread: 2.6, originX: 0.85, originY: 0.55 }), 430);
    vibrate([120, 60, 120, 60, 200]);
    toast(`🎉 BINGO！你是第 ${you.bingoOrder} 位中獎者`, { type: 'gold', duration: 4500 });
  }

  function commit(prev) {
    const snap = state.snapshot;
    if (!snap || !snap.you) return;
    state.markPending.clear();
    const you = snap.you;
    state.nickname = you.nickname;
    if (state.playerId) {
      const saved = loadCreds(state.roomId);
      if (saved && saved.playerId === state.playerId && saved.nickname !== you.nickname) {
        saveCreds(state.roomId, { ...saved, nickname: you.nickname });
      }
    }

    if (state.view !== 'game') enterGameView();
    renderGame(snap);

    const prevYou = prev && prev.you;
    const hadPrevYou = Boolean(prevYou);
    const wasBingo = hadPrevYou && prevYou.status === 'bingo';
    const wasEligible = hadPrevYou && prevYou.eligible && prevYou.status !== 'bingo';
    const wasListen = hadPrevYou && prevYou.listen && !prevYou.eligible && prevYou.status !== 'bingo';
    const isBingo = you.status === 'bingo';
    const isEligible = Boolean(you.eligible) && !isBingo;
    const isListen = Boolean(you.listen) && !isEligible && !isBingo;

    if (isBingo && !wasBingo) {
      state.claiming = false;
      state.claimId = null;
      if (hadPrevYou) celebrateBingo(you, snap);
    } else if (isEligible && !wasEligible && snap.status === 'playing') {
      if (hadPrevYou) {
        Sound.reveal();
        vibrate([80, 50, 80]);
        toast('已達成 BINGO 條件！快按下 BINGO 按鈕！', { type: 'gold', duration: 3200 });
      }
    } else if (isListen && !wasListen) {
      if (hadPrevYou) {
        Sound.listen();
        vibrate([30, 50, 30]);
      }
    } else if (prev && prev.status === 'lobby' && snap.status === 'playing') {
      Sound.listen();
      vibrate(60);
    }
  }

  // ---------------------------------------------------------------------------
  // 渲染
  // ---------------------------------------------------------------------------

  function renderGame(snap) {
    const you = snap.you;
    if (!you) return;
    const settings = snap.settings || {};
    const size = settings.gridSize || (Array.isArray(you.card) ? you.card.length : 5);
    const drawnSet = state.drawnSet;
    const markedSet = new Set(you.marked || []);

    dom['play-nick'].textContent = you.nickname;
    dom['play-room-pill'].textContent = `房間 ${snap.roomId}`;
    dom['play-round-pill'].textContent = `第 ${snap.roundNo} 局`;
    dom['play-score-pill'].textContent = `中獎 ${snap.winnersCount || 0} / ${snap.maxWinners || settings.maxWinners || 0}`;

    renderStatusBanner(snap);
    renderEndedBox(snap);

    const totalCells = you.totalCells || size * size;
    const markedCount = you.markedCount !== undefined ? you.markedCount : markedSet.size;
    if (!you.card) {
      // 大廳尚未發卡：等待主持人開始遊戲
      dom['meta-progress-text'].textContent = '等待發卡';
      dom['meta-lines-text'].textContent = '主持人開始遊戲後才會發放卡片';
      dom['progress-fill'].style.width = '0%';
    } else {
      dom['meta-progress-text'].textContent = `已標記 ${markedCount} / ${totalCells} 格`;
      if (you.winCondition === 'full_house') {
        const needed = you.neededCells !== undefined ? you.neededCells : Math.max(0, totalCells - markedCount);
        dom['meta-lines-text'].textContent = `全滿勝出：尚缺 ${needed} 格`;
      } else {
        dom['meta-lines-text'].textContent = `連線進度 ${you.linesCompleted || 0} / ${you.targetLines || settings.targetLines || 1} 線`;
      }
      dom['progress-fill'].style.width = `${Math.min(100, Math.round((markedCount / Math.max(1, totalCells)) * 100))}%`;
    }

    renderCard(snap, size, drawnSet, markedSet);
    updateBingoButton(snap);
  }

  function renderStatusBanner(snap) {
    const you = snap.you;
    const banner = dom['status-banner'];
    const badge = dom['status-badge'];
    const text = dom['status-text'];
    banner.className = 'status-banner';
    if (you.status === 'bingo') {
      banner.classList.add('is-bingo');
      badge.textContent = 'BINGO';
      text.textContent = `太棒了！你是第 ${you.bingoOrder} 位中獎者！`;
    } else if (snap.status === 'ended') {
      badge.textContent = '已結束';
      text.textContent = '遊戲結束，等待主持人重置下一局。';
    } else if (snap.status === 'lobby') {
      badge.textContent = '大廳';
      text.textContent = you.card
        ? '已加入大廳！等待主持人開始遊戲。'
        : '已加入大廳！主持人按下「開始遊戲」後才會發放你的專屬卡片。';
    } else if (you.eligible) {
      banner.classList.add('is-eligible');
      badge.textContent = '可 BINGO';
      text.textContent = `已達成勝出條件（${conditionLabel(snap.settings)}）！快按下方的 BINGO 按鈕搶下名額！`;
    } else if (you.listen) {
      banner.classList.add('is-listen');
      badge.textContent = '聽牌';
      text.textContent = '聽牌中！再抽中並標記 1 個關鍵號碼（藍框）即可 BINGO。';
    } else {
      badge.textContent = '遊戲中';
      text.textContent = `已抽出 ${snap.drawnCount || 0} 個號碼；點擊亮起的號碼完成連線，再按 BINGO！`;
    }
  }

  function renderEndedBox(snap) {
    const box = dom['ended-box'];
    if (snap.status !== 'ended') {
      box.classList.add('hidden');
      box.textContent = '';
      return;
    }
    const you = snap.you;
    const isWinner = Boolean(you && you.status === 'bingo');
    box.className = `ended-box${isWinner ? ' is-winner' : ''}`;
    box.textContent = '';

    if (isWinner) {
      box.appendChild(el('div', { class: 'winner-ribbon', text: `🏆 第 ${you.bingoOrder} 位中獎者` }));
      box.appendChild(el('h2', { text: '遊戲結束' }));
      box.appendChild(el('p', { text: `恭喜得獎！你在第 ${snap.roundNo} 局成功按下 BINGO，記得向主持人領獎！` }));
    } else {
      box.appendChild(el('h2', { text: '遊戲結束' }));
      box.appendChild(el('p', { text: '這次沒有搶到中獎名額，下一局再接再厲！' }));
    }

    const winners = snap.winners || [];
    box.appendChild(el('div', { class: 'section-title', text: '本局中獎名單' }));
    if (winners.length === 0) {
      box.appendChild(el('div', { class: 'empty-text', text: '本局沒有中獎者。' }));
    } else {
      const list = el('div', { class: 'winner-list' });
      for (const w of winners) {
        list.appendChild(el('div', { class: 'winner-item' }, [
          el('div', { class: 'winner-order', text: String(w.bingoOrder) }),
          el('div', { class: 'winner-name', text: `${w.nickname}${you && w.playerId === you.playerId ? '（你）' : ''}` }),
          el('div', { class: 'winner-time', text: formatClock(w.bingoAt) }),
        ]));
      }
      box.appendChild(list);
    }
    box.classList.remove('hidden');
  }

  function renderCard(snap, size, drawnSet, markedSet) {
    const you = snap.you;
    const grid = dom['card-grid'];
    const waiting = dom['card-waiting'];
    const panel = dom['card-panel'];
    const playing = snap.status === 'playing';
    const st = snap.settingsText || {};
    const settingsLine = `${st.grid || `${size}×${size}`}${st.range ? ` · ${st.range}` : ''}${st.win ? ` · ${st.win}` : ''}`;
    dom['card-settings'].textContent = settingsLine;

    // 大廳尚未發卡：不渲染卡片，只顯示等待主持人開始的提示
    if (!you.card) {
      grid.classList.add('hidden');
      grid.textContent = '';
      if (waiting) waiting.classList.remove('hidden');
      panel.classList.add('is-readonly');
      panel.classList.remove('is-bingo');
      panel.classList.toggle('is-frozen', snap.status === 'ended');
      dom['card-status-text'].textContent = snap.status === 'lobby' ? '等待發卡' : '尚未發卡';
      return;
    }
    grid.classList.remove('hidden');
    if (waiting) waiting.classList.add('hidden');

    const frozen = you.status === 'bingo' || !playing;
    grid.style.gridTemplateColumns = `repeat(${size}, minmax(0, 1fr))`;

    panel.classList.toggle('is-readonly', frozen);
    panel.classList.toggle('is-bingo', you.status === 'bingo');
    panel.classList.toggle('is-frozen', snap.status === 'ended');

    dom['card-status-text'].textContent = you.status === 'bingo'
      ? 'BINGO・已中獎'
      : snap.status === 'lobby'
        ? '等待開始'
        : snap.status === 'ended'
          ? '遊戲結束'
          : '點擊亮起的號碼標記';

    const listenCells = new Set(you.listenCells || []);
    const frag = document.createDocumentFragment();
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        const raw = you.card && you.card[r] ? you.card[r][c] : null;
        if (raw === 'FREE' || raw === null || raw === undefined) {
          frag.appendChild(el('div', { class: 'cell is-free', text: 'FREE' }));
          continue;
        }
        const n = Number(raw);
        const isMarked = markedSet.has(n);
        const isDrawn = drawnSet.has(n);
        const cls = ['cell'];
        if (isMarked) cls.push('is-marked');
        else if (isDrawn) cls.push('is-drawn');
        if (!isMarked && listenCells.has(n) && playing && you.status !== 'bingo') cls.push('is-listen-hint');
        if (state.markPending.has(n)) cls.push('is-pending');
        const btn = el('button', {
          type: 'button',
          class: cls.join(' '),
          dataset: { number: String(n) },
          'aria-label': `號碼 ${n}${isMarked ? '（已標記）' : isDrawn ? '（已抽出，可標記）' : '（尚未抽出）'}`,
          text: String(n),
        });
        if (!isMarked && !frozen) {
          btn.addEventListener('click', () => onCellClick(n, btn));
        } else {
          btn.tabIndex = -1;
        }
        frag.appendChild(btn);
      }
    }
    grid.textContent = '';
    grid.appendChild(frag);
  }

  function updateBingoButton(snap) {
    const you = snap && snap.you;
    const btn = dom['bingo-btn'];
    btn.classList.remove('is-armed', 'is-bingo');
    btn.disabled = true;
    if (!you) return;
    if (you.status === 'bingo') {
      btn.classList.add('is-bingo');
      dom['bingo-main'].textContent = 'BINGO！';
      dom['bingo-sub'].textContent = `你是第 ${you.bingoOrder} 位中獎者 🎉`;
      return;
    }
    if (snap.status === 'ended') {
      dom['bingo-main'].textContent = 'BINGO';
      dom['bingo-sub'].textContent = '遊戲結束';
      return;
    }
    if (snap.status === 'lobby') {
      dom['bingo-main'].textContent = 'BINGO';
      dom['bingo-sub'].textContent = '等待主持人開始遊戲';
      return;
    }
    if (snap.status === 'playing' && you.eligible) {
      btn.classList.add('is-armed');
      btn.disabled = state.claiming;
      dom['bingo-main'].textContent = state.claiming ? '驗證中…' : 'BINGO！';
      dom['bingo-sub'].textContent = state.claiming ? '正在向伺服器確認中獎資格…' : '已達成條件，快按下 BINGO 按鈕！';
      return;
    }
    dom['bingo-main'].textContent = 'BINGO';
    dom['bingo-sub'].textContent = you.listen ? '聽牌中！再標記 1 格就達標' : '達成勝出條件後解鎖';
  }

  // ---------------------------------------------------------------------------
  // 玩家操作：標記 / 按下 BINGO
  // ---------------------------------------------------------------------------

  function markFailed(err) {
    state.markPending.clear();
    if (handleSessionLostError(err)) return;
    toast(err.message || '標記失敗，請再試一次', { type: 'error', duration: 2600 });
    Sound.error();
    if (state.snapshot && state.snapshot.you) renderGame(state.snapshot);
  }

  function markNumber(n) {
    const snap = state.snapshot;
    if (!snap || !snap.you) return;
    if (state.markPending.has(n)) return;
    const transport = state.transport;
    if (!transport) {
      toast('連線尚未就緒，請稍後再試', { type: 'error' });
      return;
    }
    state.markPending.add(n);
    Sound.tick();
    vibrate(12);
    renderGame(snap);
    Promise.resolve()
      .then(() => transport.mark(n))
      .then(() => {
        state.markPending.delete(n);
      })
      .catch((err) => markFailed(err));
  }

  function onCellClick(n, btn) {
    const snap = state.snapshot;
    if (!snap || !snap.you || state.view !== 'game') return;
    const you = snap.you;
    if (you.status === 'bingo') return;
    if (snap.status === 'lobby') {
      toast('遊戲尚未開始，請等待主持人開始遊戲', { type: 'info', duration: 1800 });
      return;
    }
    if (snap.status === 'ended') {
      toast('本局已結束，等待主持人重置下一局', { type: 'info', duration: 1800 });
      return;
    }
    if ((you.marked || []).includes(n)) return;
    if (!state.drawnSet.has(n)) {
      // 只有已被伺服器抽出的號碼才能標記：未抽出時不送任何請求
      toast('這個號碼還沒被抽出喔', { type: 'info', duration: 1600 });
      Sound.click();
      if (btn) {
        btn.classList.remove('is-shake');
        void btn.offsetWidth;
        btn.classList.add('is-shake');
      }
      return;
    }
    markNumber(n);
  }

  function onBingoClick() {
    const snap = state.snapshot;
    if (!snap || !snap.you) return;
    const you = snap.you;
    if (snap.status !== 'playing' || you.status === 'bingo' || !you.eligible) return;
    if (state.claiming) return;
    const transport = state.transport;
    if (!transport) {
      toast('連線尚未就緒，請稍後再試', { type: 'error' });
      return;
    }
    Sound.unlock();
    state.claiming = true;
    if (!state.claimId) state.claimId = uid('claim');
    const claimId = state.claimId;
    updateBingoButton(snap);

    // WS：送出後立即 resolve，結果由 player:state / error 事件抵達
    // 輪詢：HTTP 回應前會先派送 snapshot，再由這裡的 then 確認
    Promise.resolve()
      .then(() => transport.claimBingo(claimId))
      .then((out) => {
        if (out && out.player) {
          if (out.player.status === 'bingo' || out.duplicate) {
            state.claiming = false;
            if (state.snapshot) updateBingoButton(state.snapshot);
          }
        }
      })
      .catch((err) => {
        state.claiming = false;
        if (handleSessionLostError(err)) return;
        if (CLAIM_DEFINITIVE_CODES.includes(err.code)) state.claimId = null;
        if (state.snapshot && state.snapshot.you) updateBingoButton(state.snapshot);
        toast(err.message || 'BINGO 失敗，請再試一次', { type: 'error', duration: 3600 });
        Sound.error();
      });

    // 保險：若結果遺失，放開按鈕允許以同一 claimId 冪等重送
    setTimeout(() => {
      if (state.claiming && state.claimId === claimId) {
        state.claiming = false;
        if (state.snapshot && state.snapshot.you) updateBingoButton(state.snapshot);
      }
    }, 5000);
  }

  function sessionLostMessage(code) {
    if (code === 'STALE_SESSION') return '主持人已重置遊戲，請重新加入房間。';
    return '工作階段已失效，請重新加入房間。';
  }

  function handleSessionLostCode(code) {
    if (!SESSION_CODES.includes(code)) return false;
    sessionLost(sessionLostMessage(code));
    return true;
  }

  /** 處理 HTTP（輪詢）動作的拒絕錯誤；回傳 true 代表已轉為工作階段失效 */
  function handleSessionLostError(err) {
    if (!err) return false;
    if (err.code === 'ROOM_NOT_FOUND') {
      clearCreds(state.roomId);
      showFatal('房間已過期或被刪除', '雲端房間與遊戲紀錄將於建立後 24 小時自動刪除。\n請重新掃描主持人的 QR Code。', { roomEntry: true });
      return true;
    }
    return handleSessionLostCode(err.code);
  }

  function handlePlayerError(msg) {
    const code = (msg && msg.code) || 'ERROR';
    const message = (msg && msg.message) || '發生錯誤，請再試一次';
    const requestType = msg && msg.requestType;

    if (code === 'SESSION_REPLACED') {
      // 同一玩家在其他分頁／裝置重新連線，此頁被取代（保留 localStorage 憑證，避免影響新分頁）
      showJoinView('你已在其他分頁或裝置重新連線，此頁已離線。若要繼續使用此頁，請重新加入房間。');
      return;
    }

    if (requestType === 'player:join') {
      if (state.joining) {
        // 新加入失敗：暱稱重複、房間已滿、非大廳、暱稱格式錯誤…
        state.joining = false;
        closeTransport();
        updateConnPill('idle');
        setBusy(dom['btn-join'], false, '');
        state.joinNotice = message;
        toast(message, { type: 'error', duration: 3600 });
        Sound.error();
        renderJoinInfo();
        refreshPublicInfo();
        return;
      }
      // 以憑證重連失敗
      if (handleSessionLostCode(code)) return;
      if (code === 'ROOM_NOT_FOUND') {
        clearCreds(state.roomId);
        showFatal('房間已過期或被刪除', '雲端房間與遊戲紀錄將於建立後 24 小時自動刪除。\n請重新掃描主持人的 QR Code。', { roomEntry: true });
        return;
      }
      toast(message, { type: 'error' });
      return;
    }

    if (requestType === 'player:poll') {
      if (code === 'ROOM_NOT_FOUND') {
        clearCreds(state.roomId);
        showFatal('房間已過期或被刪除', '雲端房間與遊戲紀錄將於建立後 24 小時自動刪除。\n請重新掃描主持人的 QR Code。', { roomEntry: true });
        return;
      }
      if (handleSessionLostCode(code)) return;
      toast(message, { type: 'error' });
      return;
    }

    if (requestType === 'card:mark') {
      state.markPending.clear();
      if (handleSessionLostCode(code)) return;
      toast(message, { type: 'error', duration: 2600 });
      Sound.error();
      if (state.snapshot && state.snapshot.you) renderGame(state.snapshot);
      return;
    }

    if (requestType === 'player:claim_bingo') {
      state.claiming = false;
      if (handleSessionLostCode(code)) return;
      if (CLAIM_DEFINITIVE_CODES.includes(code)) state.claimId = null;
      if (state.snapshot && state.snapshot.you) {
        updateBingoButton(state.snapshot);
      }
      toast(message, { type: 'error', duration: 3600 });
      Sound.error();
      return;
    }

    toast(message, { type: 'error' });
  }

  // ---------------------------------------------------------------------------
  // 事件綁定
  // ---------------------------------------------------------------------------

  function updateSoundButton() {
    const on = Sound.isEnabled();
    dom['play-sound'].classList.toggle('is-active', on);
    dom['play-sound-label'].textContent = on ? '音效開' : '音效關';
    dom['play-sound'].firstChild.textContent = on ? '🔊 ' : '🔇 ';
  }

  function bindStatic() {
    dom['play-sound'].addEventListener('click', () => {
      Sound.setEnabled(!Sound.isEnabled());
      updateSoundButton();
      if (Sound.isEnabled()) Sound.click();
    });
    dom['join-form'].addEventListener('submit', submitJoin);
    dom['bingo-btn'].addEventListener('click', onBingoClick);
    dom['btn-error-reload'].addEventListener('click', () => window.location.reload());
    dom['room-code-form'].addEventListener('submit', (e) => {
      e.preventDefault();
      const code = dom['error-room-code'].value.trim().toUpperCase();
      if (!/^[A-Z0-9]{2,12}$/.test(code)) {
        toast('請輸入正確的房間代碼', { type: 'error' });
        return;
      }
      window.location.href = `/play?room=${encodeURIComponent(code)}`;
    });

    const unlock = () => Sound.unlock();
    document.addEventListener('pointerdown', unlock);
    document.addEventListener('keydown', unlock);

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && state.transport && state.config && state.config.realtime === 'poll') {
        try { state.transport.kick(); } catch (_) { /* ignore */ }
      }
    });
  }

  // ---------------------------------------------------------------------------
  // 啟動
  // ---------------------------------------------------------------------------

  async function loadRoom(room) {
    state.roomId = room;
    showLoading('正在確認房間…');
    dom['play-conn-pill'].classList.remove('hidden');
    updateConnPill('idle');
    let res;
    try {
      res = await api('GET', `/api/rooms/${encodeURIComponent(room)}/public`);
    } catch (err) {
      if (err.code === 'ROOM_NOT_FOUND') {
        showFatal('找不到房間', `找不到房間 ${room}（可能已過期、已被刪除，或房號有誤）。\n請確認房號是否正確，或重新掃描主持畫面的 QR Code。`, { roomEntry: true });
      } else {
        showFatal('無法載入房間資訊', `${err.message}。請檢查網路連線後重新整理。`, { roomEntry: false });
      }
      return;
    }
    state.publicInfo = res.room;
    state.roomId = res.room.roomId || room;
    const creds = loadCreds(state.roomId);
    if (creds) {
      state.nickname = creds.nickname || null;
      state.pendingNickname = null;
      state.joining = false;
      state.playerId = creds.playerId;
      state.playerSecret = creds.playerSecret;
      showLoading('正在恢復你的卡片…');
      startTransport({
        role: 'player',
        realtime: state.config.realtime,
        roomId: state.roomId,
        wsPath: state.config.wsPath || '/ws',
        pollIntervalMs: state.config.pollIntervalMs || 1200,
        playerId: creds.playerId,
        playerSecret: creds.playerSecret,
        nickname: null,
      });
      return;
    }
    showJoinView();
  }

  async function boot() {
    initDom();
    updateSoundButton();
    bindStatic();
    showLoading('正在連線…');
    try {
      state.config = await api('GET', '/api/config');
    } catch (err) {
      showFatal('無法連線到伺服器', `${err.message}。請確認網路連線後重新整理。`, { roomEntry: false });
      return;
    }
    dom['brand-tag'].textContent = state.config.mode === 'cloud' ? '網頁版' : '家用版';
    dom['join-expiry'].textContent = state.config.mode === 'cloud'
      ? '雲端房間與遊戲紀錄將於建立後 24 小時自動刪除，如需留存請自行匯出 Excel。'
      : '家用版（HOME）：遊戲紀錄永久保存；重新整理或關閉頁面後再開啟，會自動恢復你的卡片與標記。';

    const params = new URLSearchParams(window.location.search);
    let room = (params.get('room') || '').trim().toUpperCase();
    if (!room && state.config.mode === 'home') room = 'HOME';
    if (!room || !/^[A-Z0-9]{2,12}$/.test(room)) {
      showFatal('缺少房間代碼', '請掃描主持畫面的 QR Code，或向主持人取得房號後在下方輸入。', { roomEntry: true });
      return;
    }
    await loadRoom(room);
  }

  boot();
})();
