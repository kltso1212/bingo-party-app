'use strict';

/**
 * results-export.js — 將 RoomService.getExportData() 的結果組成 .xlsx Buffer（純記憶體，不寫暫存檔）。
 * 家用版（server.js）與雲端版（api/export.js）共用；底層使用既有 xlsx-lite.js 的 buildXlsxBuffer()。
 */

const engine = require('./bingo-engine');
const { buildXlsxBuffer } = require('./xlsx-lite');

const EXPORT_TIME_ZONE = 'Asia/Hong_Kong';

const hktFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: EXPORT_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

/** 將 ISO 時間格式化為 YYYY-MM-DD HH:mm:ss（香港時間，與台灣相同 UTC+8） */
function formatTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const parts = {};
  for (const part of hktFormatter.formatToParts(d)) parts[part.type] = part.value;
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
}

function settingsLabels(settings) {
  const s = settings || engine.DEFAULT_SETTINGS;
  return {
    grid: `${s.gridSize}×${s.gridSize}`,
    range: `1-${s.numberRange}`,
    win: engine.conditionDetail(s),
  };
}

/**
 * @param {object} data 由 RoomService.getExportData() 取得
 * @param {{ generatedAt?: string }} [options]
 * @returns {{ buffer: Buffer, fileName: string, stats: { winnerRows: number, drawnRows: number, rounds: number } }}
 */
function buildResultsXlsx(data, options = {}) {
  const current = data.current || {};
  const history = Array.isArray(data.history) ? data.history.slice() : [];
  history.sort((a, b) => a.roundNo - b.roundNo);

  const winnerRows = [];
  const rounds = [...history, current];

  for (const round of rounds) {
    const labels = settingsLabels(round.settings);
    const winners = Array.isArray(round.winners) ? round.winners : [];
    for (const w of winners) {
      winnerRows.push({
        局數: `第 ${round.roundNo} 局`,
        盤面大小: labels.grid,
        數字範圍: labels.range,
        勝出條件: labels.win,
        中獎順序: w.bingoOrder,
        暱稱: w.nickname,
        中獎時間: formatTime(w.bingoAt),
      });
    }
  }

  if (winnerRows.length === 0) {
    const labels = settingsLabels(current.settings);
    winnerRows.push({
      局數: `第 ${current.roundNo} 局`,
      盤面大小: labels.grid,
      數字範圍: labels.range,
      勝出條件: labels.win,
      中獎順序: '',
      暱稱: '（尚無中獎者）',
      中獎時間: '',
    });
  }

  const drawn = Array.isArray(current.drawnNumbers) ? current.drawnNumbers : [];
  const drawnRows = drawn.map((n, idx) => ({
    抽號順序: idx + 1,
    號碼: n,
  }));
  if (drawnRows.length === 0) {
    drawnRows.push({ 抽號順序: '', 號碼: '（尚未抽出任何號碼）' });
  }

  const sheet1Name = '中獎名單';
  const sheet2Name = '已抽號碼';

  const buffer = buildXlsxBuffer([
    {
      name: sheet1Name,
      rows: winnerRows,
      colWidths: [12, 10, 10, 20, 10, 20, 22],
    },
    {
      name: sheet2Name,
      rows: drawnRows,
      colWidths: [12, 12],
    },
  ]);

  const roomId = data.roomId || 'ROOM';
  const roundNo = current.roundNo || data.roundNo || 1;
  const fileName = `bingo-results-${roomId}-R${roundNo}.xlsx`;

  return {
    buffer,
    fileName,
    stats: {
      winnerRows: winnerRows.filter((r) => r.暱稱 !== '（尚無中獎者）').length,
      drawnRows: drawn.length,
      rounds: rounds.length,
    },
  };
}

module.exports = {
  EXPORT_TIME_ZONE,
  formatTime,
  buildResultsXlsx,
};
