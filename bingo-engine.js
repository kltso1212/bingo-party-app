'use strict';

/**
 * bingo-engine.js — 共用純邏輯核心（零 I/O、零外部依賴）
 *
 * 負責：卡片生成、FREE 格處理、連線 / LISTEN / BINGO 判定、設定檢核與防呆提示。
 * 家用版（SQLite）與雲端版（Serverless）皆共用此模組，確保判定結果一致。
 */

const GRID_SIZES = Object.freeze([3, 5]);
const NUMBER_RANGES = Object.freeze([25, 50, 75]);
const TARGET_LINES = Object.freeze([1, 2, 3]);
const WIN_CONDITIONS = Object.freeze(['lines', 'full_house']);

const LIMITS = Object.freeze({
  maxPlayers: Object.freeze({ min: 2, max: 300 }),
  maxWinners: Object.freeze({ min: 1, max: 50 }),
  nicknameLength: Object.freeze({ min: 1, max: 16 }),
  roomIdLength: Object.freeze({ min: 4, max: 12 }),
});

const DEFAULT_SETTINGS = Object.freeze({
  maxPlayers: 50,
  maxWinners: 5,
  gridSize: 5,
  freeCenter: true,
  numberRange: 75,
  winCondition: 'lines',
  targetLines: 1,
});

/** 選擇建議（PLAN 3.2），由 /api/meta 提供給前端顯示 */
const RECOMMENDATIONS = Object.freeze([
  Object.freeze({
    players: '2–10 人',
    scenario: '小型派對',
    gridSize: '3×3',
    numberRange: '1-25',
    winCondition: '1 線',
    tempo: '節奏輕快，幾分鐘內分出勝負',
  }),
  Object.freeze({
    players: '10–30 人',
    scenario: '小聚／部門',
    gridSize: '3×3 或 5×5',
    numberRange: '1-25 / 1-50',
    winCondition: '1 線',
    tempo: '想延長互動感可選 5×5',
  }),
  Object.freeze({
    players: '30–100 人',
    scenario: '中型晚宴',
    gridSize: '5×5',
    numberRange: '1-75',
    winCondition: '1 線（普獎）/ 2 線（大獎）',
    tempo: '兼顧熱鬧與控場，減少太早秒中',
  }),
  Object.freeze({
    players: '100–200 人',
    scenario: '大型晚宴',
    gridSize: '5×5',
    numberRange: '1-75',
    winCondition: '2 線 / 3 線 / 全滿',
    tempo: '拉長懸念，降低同時爆出大量贏家機率',
  }),
]);

const RULE_NOTES = Object.freeze([
  '只有已被抽出的號碼才能點擊標記；沒有按下 BINGO 按鈕不算中獎。',
  '5×5 中央格固定為 FREE，開局即已標記；3×3 沒有 FREE 格。',
  '聽牌（LISTEN）：尚未中獎，但再補標任意 1 格即可達成勝出條件；達標但尚未按下 BINGO 時仍算聽牌。',
  '中獎名額額滿、所有號碼抽完、所有玩家皆已中獎，或主持人手動結束時，本局結束。',
]);

// ---------------------------------------------------------------------------
// 基本工具
// ---------------------------------------------------------------------------

function toInt(value, fallback = NaN) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value.trim());
    if (Number.isFinite(n)) return Math.trunc(n);
  }
  return fallback;
}

function clampUnit(rng) {
  const v = typeof rng === 'function' ? Number(rng()) : Math.random();
  if (!Number.isFinite(v) || v <= 0) return 0;
  if (v >= 1) return 0.999999999999;
  return v;
}

function flattenCard(card) {
  if (!Array.isArray(card)) return [];
  const out = [];
  for (const row of card) {
    if (!Array.isArray(row)) continue;
    for (const cell of row) out.push(cell);
  }
  return out;
}

function isFreeCell(cell) {
  return cell === 'FREE' || cell === null || cell === undefined;
}

// ---------------------------------------------------------------------------
// 設定：合併、檢核、防呆提示
// ---------------------------------------------------------------------------

/**
 * 將 patch 合併進 base 並做型別正規化（不驗證合法性，交由 validateSettings 檢核）。
 * freeCenter 由 gridSize 決定：5×5 固定 true、3×3 固定 false。
 */
function mergeSettings(base, patch) {
  const src = base && typeof base === 'object' ? base : DEFAULT_SETTINGS;
  const p = patch && typeof patch === 'object' ? patch : {};

  const merged = {
    maxPlayers: 'maxPlayers' in p ? toInt(p.maxPlayers, p.maxPlayers) : toInt(src.maxPlayers, DEFAULT_SETTINGS.maxPlayers),
    maxWinners: 'maxWinners' in p ? toInt(p.maxWinners, p.maxWinners) : toInt(src.maxWinners, DEFAULT_SETTINGS.maxWinners),
    gridSize: 'gridSize' in p ? toInt(p.gridSize, p.gridSize) : toInt(src.gridSize, DEFAULT_SETTINGS.gridSize),
    numberRange: 'numberRange' in p ? toInt(p.numberRange, p.numberRange) : toInt(src.numberRange, DEFAULT_SETTINGS.numberRange),
    winCondition: 'winCondition' in p ? p.winCondition : src.winCondition,
    targetLines: 'targetLines' in p ? toInt(p.targetLines, p.targetLines) : toInt(src.targetLines, DEFAULT_SETTINGS.targetLines),
  };

  // 若只切換到 full_house 而沒帶 targetLines，沿用 base 的 targetLines 沒有意義，統一設為 null
  if (merged.winCondition === 'full_house') {
    merged.targetLines = null;
  } else if (merged.winCondition === 'lines' && merged.targetLines === null) {
    merged.targetLines = toInt(src.targetLines, DEFAULT_SETTINGS.targetLines);
  }

  merged.freeCenter = merged.gridSize === 5;
  return merged;
}

/**
 * 檢核設定是否合法。回傳 { ok, errors: string[] }。
 */
function validateSettings(settings) {
  const errors = [];
  if (!settings || typeof settings !== 'object') {
    return { ok: false, errors: ['設定格式錯誤'] };
  }

  const { maxPlayers, maxWinners, gridSize, numberRange, winCondition, targetLines } = settings;

  if (!Number.isInteger(maxPlayers) || maxPlayers < LIMITS.maxPlayers.min || maxPlayers > LIMITS.maxPlayers.max) {
    errors.push(`人數上限（maxPlayers）需為 ${LIMITS.maxPlayers.min}–${LIMITS.maxPlayers.max} 的整數`);
  }
  if (!Number.isInteger(maxWinners) || maxWinners < LIMITS.maxWinners.min || maxWinners > LIMITS.maxWinners.max) {
    errors.push(`中獎名額上限（maxWinners）需為 ${LIMITS.maxWinners.min}–${LIMITS.maxWinners.max} 的整數`);
  }
  if (!GRID_SIZES.includes(gridSize)) {
    errors.push('盤面格子（gridSize）僅支援 3×3 或 5×5');
  }
  if (!NUMBER_RANGES.includes(numberRange)) {
    errors.push('數字範圍（numberRange）僅支援 25（1-25）、50（1-50）或 75（1-75）');
  }
  if (!WIN_CONDITIONS.includes(winCondition)) {
    errors.push('勝出條件（winCondition）僅支援 lines 或 full_house');
  } else if (winCondition === 'lines') {
    if (!TARGET_LINES.includes(targetLines)) {
      errors.push('線數（targetLines）僅支援 1、2 或 3 線');
    }
  }

  return { ok: errors.length === 0, errors };
}

/**
 * 驗證並回傳正規化設定：{ ok, settings, errors }。
 */
function normalizeSettings(input, base = DEFAULT_SETTINGS) {
  const settings = mergeSettings(base, input);
  const check = validateSettings(settings);
  if (!check.ok) {
    return { ok: false, settings: null, errors: check.errors };
  }
  // 只保留必要欄位，避免前端塞入額外資料
  const canonical = {
    maxPlayers: settings.maxPlayers,
    maxWinners: settings.maxWinners,
    gridSize: settings.gridSize,
    freeCenter: settings.gridSize === 5,
    numberRange: settings.numberRange,
    winCondition: settings.winCondition,
    targetLines: settings.winCondition === 'lines' ? settings.targetLines : null,
  };
  return { ok: true, settings: canonical, errors: [] };
}

/**
 * 防呆提示（UI 層警告，不阻止建立房間）。
 * @param {object} settings
 * @param {number} [playerCount] 預估或目前參加人數（預設使用 maxPlayers）
 * @returns {{code:string, message:string}[]}
 */
function getSettingsWarnings(settings, playerCount) {
  const warnings = [];
  if (!settings || typeof settings !== 'object') return warnings;
  const participants = Number.isFinite(playerCount) ? playerCount : toInt(settings.maxPlayers, 0);
  const { gridSize, numberRange, winCondition, targetLines } = settings;

  if (participants >= 50 && gridSize === 3 && winCondition === 'lines' && targetLines === 1) {
    warnings.push({
      code: 'MANY_PLAYERS_3X3_1LINE',
      message: '參加人數達 50 人以上時，3×3 搭配 1 線容易同時多人中獎；建議改用 5×5 或提高線數。',
    });
  }
  if (gridSize === 5 && numberRange === 25) {
    warnings.push({
      code: 'RANGE_TOO_SMALL_FOR_5X5',
      message: '5×5 搭配 1-25 數字範圍過小，容易同時多人中獎，甚至幾乎全員同時全滿；建議改用 1-50 或 1-75。',
    });
  }
  return warnings;
}

// ---------------------------------------------------------------------------
// 盤面與連線
// ---------------------------------------------------------------------------

const lineCache = new Map();

/**
 * 回傳所有連線（每條線為扁平索引陣列）。3×3 共 8 條；5×5 共 12 條。
 */
function getLines(gridSize) {
  if (lineCache.has(gridSize)) return lineCache.get(gridSize);
  const lines = [];
  // 橫列
  for (let r = 0; r < gridSize; r++) {
    const line = [];
    for (let c = 0; c < gridSize; c++) line.push(r * gridSize + c);
    lines.push(line);
  }
  // 直行
  for (let c = 0; c < gridSize; c++) {
    const line = [];
    for (let r = 0; r < gridSize; r++) line.push(r * gridSize + c);
    lines.push(line);
  }
  // 兩條對角線
  const diag1 = [];
  const diag2 = [];
  for (let i = 0; i < gridSize; i++) {
    diag1.push(i * gridSize + i);
    diag2.push(i * gridSize + (gridSize - 1 - i));
  }
  lines.push(diag1, diag2);
  lineCache.set(gridSize, lines);
  return lines;
}

/** 5×5 的 FREE 格扁平索引（中央 (2,2) = 12）；3×3 無 FREE 回傳 -1 */
function getFreeIndex(gridSize) {
  return gridSize === 5 ? Math.floor(gridSize / 2) * gridSize + Math.floor(gridSize / 2) : -1;
}

/** 從 1..numberRange 不重複抽樣產生卡片（2D 陣列；5×5 中央為 'FREE'） */
function generateCard(settings, rng = Math.random) {
  const size = settings.gridSize;
  const range = settings.numberRange;
  if (!GRID_SIZES.includes(size)) throw new Error('不支援的盤面大小');
  if (!NUMBER_RANGES.includes(range)) throw new Error('不支援的數字範圍');

  const need = size === 5 ? 24 : 9; // range 最小 25，必定足夠
  const pool = [];
  for (let n = 1; n <= range; n++) pool.push(n);

  const picked = [];
  for (let i = 0; i < need; i++) {
    const j = i + Math.floor(clampUnit(rng) * (pool.length - i));
    const tmp = pool[i];
    pool[i] = pool[j];
    pool[j] = tmp;
    picked.push(pool[i]);
  }

  const card = [];
  let k = 0;
  for (let r = 0; r < size; r++) {
    const row = [];
    for (let c = 0; c < size; c++) {
      if (size === 5 && r === 2 && c === 2) row.push('FREE');
      else row.push(picked[k++]);
    }
    card.push(row);
  }
  return card;
}

/** 卡片上的所有數字（不含 FREE） */
function getCardNumbers(card) {
  return flattenCard(card).filter((cell) => !isFreeCell(cell));
}

function toNumberSet(marked) {
  const set = new Set();
  if (marked instanceof Set) {
    for (const v of marked) set.add(Number(v));
  } else if (Array.isArray(marked)) {
    for (const v of marked) set.add(Number(v));
  }
  return set;
}

// ---------------------------------------------------------------------------
// 判定：連線 / 勝出 / 聽牌
// ---------------------------------------------------------------------------

function isCellMarked(cell, markedSet) {
  return isFreeCell(cell) || markedSet.has(Number(cell));
}

/**
 * 依「已標記集合 marked」評估卡片狀態（權威判定）。
 * 注意：eligible 只看 marked（伺服器端已保證 marked ⊆ drawn），不信任前端。
 *
 * @returns {{
 *   size:number, eligible:boolean, listen:boolean,
 *   linesCompleted:number, targetLines:(number|null), totalLines:number,
 *   winCondition:string, markedCount:number, markableCells:number,
 *   totalCells:number, neededCells:number, listenCells:number[],
 *   completedLineIndices:number[]
 * }}
 */
function evaluateCard(card, marked, drawn, settings) {
  const size = Array.isArray(card) ? card.length : 0;
  const flat = flattenCard(card);
  const markedSet = toNumberSet(marked);
  const lines = getLines(size);
  const freeIdx = getFreeIndex(size);

  // 未標記且非 FREE 的索引
  const unmarkedIdx = [];
  let markedCount = 0;
  for (let i = 0; i < flat.length; i++) {
    if (isCellMarked(flat[i], markedSet)) markedCount++;
    else unmarkedIdx.push(i);
  }

  const completedLineIndices = [];
  const missingByLine = [];
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    let missing = 0;
    for (const idx of line) {
      if (!isCellMarked(flat[idx], markedSet)) missing++;
    }
    missingByLine.push(missing);
    if (missing === 0) completedLineIndices.push(li);
  }

  const targetLines = settings.winCondition === 'lines' ? settings.targetLines : null;
  const eligible =
    settings.winCondition === 'full_house'
      ? unmarkedIdx.length === 0
      : completedLineIndices.length >= targetLines;

  // LISTEN：尚未中獎，但補標任意 1 格即可達標
  const listenCells = [];
  if (!eligible) {
    if (settings.winCondition === 'full_house') {
      if (unmarkedIdx.length === 1) listenCells.push(flat[unmarkedIdx[0]]);
    } else {
      const need = targetLines - completedLineIndices.length;
      for (const idx of unmarkedIdx) {
        if (isFreeCell(flat[idx])) continue;
        let gained = 0;
        for (let li = 0; li < lines.length; li++) {
          if (missingByLine[li] === 1 && lines[li].includes(idx)) gained++;
        }
        if (gained >= need) listenCells.push(flat[idx]);
      }
    }
  }

  const totalCells = flat.length;
  return {
    size,
    eligible,
    listen: !eligible && listenCells.length > 0,
    linesCompleted: completedLineIndices.length,
    targetLines,
    totalLines: lines.length,
    winCondition: settings.winCondition,
    markedCount,
    totalCells,
    markableCells: totalCells - markedCount,
    neededCells: unmarkedIdx.length,
    listenCells,
    completedLineIndices,
    freeIndex: freeIdx,
  };
}

/**
 * 從未抽出池隨機抽 1 號；若全部抽完回傳 null。
 */
function drawNextNumber(drawn, numberRange, rng = Math.random) {
  const drawnSet = toNumberSet(drawn);
  const pool = [];
  for (let n = 1; n <= numberRange; n++) {
    if (!drawnSet.has(n)) pool.push(n);
  }
  if (pool.length === 0) return null;
  const idx = Math.floor(clampUnit(rng) * pool.length);
  return pool[idx];
}

/** 驗證玩家手動標記：{ ok, code?, error? } */
function validateMark(card, drawn, marked, number) {
  // 僅接受整數或純整數字串（拒絕 1.5 之類的小數）
  let num;
  if (typeof number === 'number') {
    if (!Number.isInteger(number)) return { ok: false, code: 'BAD_NUMBER', error: '號碼格式錯誤' };
    num = number;
  } else if (typeof number === 'string' && /^-?\d+$/.test(number.trim())) {
    num = Number(number.trim());
  } else {
    return { ok: false, code: 'BAD_NUMBER', error: '號碼格式錯誤' };
  }
  if (!Number.isSafeInteger(num) || num < 1) {
    return { ok: false, code: 'BAD_NUMBER', error: '號碼格式錯誤' };
  }
  const numbers = getCardNumbers(card);
  if (!numbers.includes(num)) {
    return { ok: false, code: 'NOT_ON_CARD', error: '這不是你卡片上的號碼' };
  }
  if (!toNumberSet(drawn).has(num)) {
    return { ok: false, code: 'NOT_DRAWN', error: '這個號碼還沒被抽出' };
  }
  if (toNumberSet(marked).has(num)) {
    return { ok: false, code: 'ALREADY_MARKED', error: '這一格已經標記過了' };
  }
  return { ok: true, number: num };
}

// ---------------------------------------------------------------------------
// 暱稱、標籤、建議
// ---------------------------------------------------------------------------

/** 暱稱正規化：{ ok, value, error } */
function normalizeNickname(raw) {
  if (typeof raw !== 'string' && typeof raw !== 'number') {
    return { ok: false, value: '', error: '請輸入暱稱' };
  }
  // 去除控制字元、合併空白
  const cleaned = String(raw)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(cleaned);
  if (chars.length < LIMITS.nicknameLength.min) {
    return { ok: false, value: '', error: '請輸入暱稱' };
  }
  if (chars.length > LIMITS.nicknameLength.max) {
    return { ok: false, value: '', error: `暱稱最多 ${LIMITS.nicknameLength.max} 個字` };
  }
  return { ok: true, value: cleaned, error: '' };
}

/** 勝出條件短標籤：'1 線' / '全滿' */
function conditionLabel(settings) {
  if (settings.winCondition === 'full_house') return '全滿';
  return `${settings.targetLines} 線`;
}

/** 勝出條件完整說明 */
function conditionDetail(settings) {
  if (settings.winCondition === 'full_house') {
    return settings.gridSize === 5 ? '全滿（25/25 含 FREE）' : '全滿（9/9）';
  }
  return `${settings.targetLines} 線`;
}

/** 設定的人類可讀描述（供 U I 與 Excel 匯出使用） */
function describeSettings(settings) {
  const grid = `${settings.gridSize}×${settings.gridSize}`;
  const range = `1-${settings.numberRange}`;
  const win = conditionDetail(settings);
  return {
    grid,
    range,
    win,
    winShort: conditionLabel(settings),
    summary: `${grid} · ${range} · ${win}`,
  };
}

/** 依人數回傳建議（PLAN 3.2 表格） */
function getRecommendation(playerCount) {
  const n = toInt(playerCount, 0);
  if (n <= 10) return { index: 0, ...RECOMMENDATIONS[0] };
  if (n <= 30) return { index: 1, ...RECOMMENDATIONS[1] };
  if (n <= 100) return { index: 2, ...RECOMMENDATIONS[2] };
  return { index: 3, ...RECOMMENDATIONS[3] };
}

module.exports = {
  GRID_SIZES,
  NUMBER_RANGES,
  TARGET_LINES,
  WIN_CONDITIONS,
  LIMITS,
  DEFAULT_SETTINGS,
  RECOMMENDATIONS,
  RULE_NOTES,
  mergeSettings,
  validateSettings,
  normalizeSettings,
  getSettingsWarnings,
  getLines,
  getFreeIndex,
  generateCard,
  getCardNumbers,
  flattenCard,
  evaluateCard,
  drawNextNumber,
  validateMark,
  normalizeNickname,
  conditionLabel,
  conditionDetail,
  describeSettings,
  getRecommendation,
};
