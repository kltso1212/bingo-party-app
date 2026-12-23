'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const engine = require('../bingo-engine');
const { HomeSqliteStore } = require('../store');
const { RoomService } = require('../room-service');
const { buildResultsXlsx, formatTime } = require('../results-export');
const { readXlsxFirstSheetFromBuffer } = require('../xlsx-lite');

const HOST = 'host-export';

/** 極簡 ZIP 讀取器：解析中央目錄，支援 stored(0) / deflate(8) */
function unzip(buffer) {
  const entries = new Map();
  let eocd = -1;
  for (let i = buffer.length - 22; i >= 0; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  assert.ok(eocd >= 0, '應找到 ZIP 中央目錄結束記錄');
  const count = buffer.readUInt16LE(eocd + 10);
  let ptr = buffer.readUInt32LE(eocd + 16);
  for (let i = 0; i < count; i++) {
    assert.equal(buffer.readUInt32LE(ptr), 0x02014b50);
    const method = buffer.readUInt16LE(ptr + 10);
    const compSize = buffer.readUInt32LE(ptr + 20);
    const nameLen = buffer.readUInt16LE(ptr + 28);
    const extraLen = buffer.readUInt16LE(ptr + 30);
    const commentLen = buffer.readUInt16LE(ptr + 32);
    const localOffset = buffer.readUInt32LE(ptr + 42);
    const name = buffer.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    const lNameLen = buffer.readUInt16LE(localOffset + 26);
    const lExtraLen = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const raw = buffer.subarray(dataStart, dataStart + compSize);
    entries.set(name, method === 0 ? raw : zlib.inflateRawSync(raw));
    ptr += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/** 從工作表 XML 取出所有列（每列為 cell 字串陣列） */
function sheetRows(xml, sharedStrings) {
  const rows = [];
  const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
  let rm;
  while ((rm = rowRe.exec(xml)) !== null) {
    const cells = [];
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cm;
    while ((cm = cellRe.exec(rm[1])) !== null) {
      const attrs = cm[1];
      const body = cm[2] || '';
      const ref = (attrs.match(/\br="([A-Z]+)\d+"/) || [])[1] || '';
      let col = 0;
      for (const ch of ref) col = col * 26 + (ch.charCodeAt(0) - 64);
      col = Math.max(0, col - 1);
      let value = '';
      if (/t="inlineStr"/.test(attrs)) {
        const tRe = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
        let tm;
        while ((tm = tRe.exec(body)) !== null) value += tm[1];
      } else {
        const v = (body.match(/<v>([\s\S]*?)<\/v>/) || [])[1] || '';
        value = /t="s"/.test(attrs) ? sharedStrings[Number(v)] || '' : v;
      }
      cells[col] = value;
    }
    rows.push(cells);
  }
  return rows;
}

function sharedStringsOf(entries) {
  const buf = entries.get('xl/sharedStrings.xml');
  if (!buf) return [];
  const xml = buf.toString('utf8');
  const out = [];
  const siRe = /<si>([\s\S]*?)<\/si>/g;
  let m;
  while ((m = siRe.exec(xml)) !== null) {
    let text = '';
    const tRe = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
    let tm;
    while ((tm = tRe.exec(m[1])) !== null) text += tm[1];
    out.push(text);
  }
  return out;
}

test('formatTime：以 Asia/Hong_Kong 格式化', () => {
  assert.equal(formatTime('2026-01-01T00:00:00.000Z'), '2026-01-01 08:00:00');
  assert.equal(formatTime('2026-12-31T15:59:59.000Z'), '2026-12-31 23:59:59');
  assert.equal(formatTime(''), '');
});

test('buildResultsXlsx：空局仍產生兩個工作表與提示列（記憶體 Buffer）', () => {
  const data = {
    roomId: 'HOME',
    roundNo: 1,
    current: {
      roundNo: 1,
      settings: { ...engine.DEFAULT_SETTINGS },
      winners: [],
      drawnNumbers: [],
    },
    history: [],
  };
  const res = buildResultsXlsx(data);
  assert.ok(Buffer.isBuffer(res.buffer));
  assert.equal(res.fileName, 'bingo-results-HOME-R1.xlsx');
  assert.deepEqual(res.stats, { winnerRows: 0, drawnRows: 0, rounds: 1 });
  assert.equal(res.buffer.subarray(0, 2).toString('utf8'), 'PK');

  const sheet1 = readXlsxFirstSheetFromBuffer(res.buffer);
  assert.equal(sheet1.length, 1);
  assert.equal(sheet1[0]['暱稱'], '（尚無中獎者）');
  assert.equal(sheet1[0]['局數'], '第 1 局');
  assert.equal(sheet1[0]['盤面大小'], '5×5');
  assert.equal(sheet1[0]['數字範圍'], '1-75');
  assert.equal(sheet1[0]['勝出條件'], '1 線');

  const entries = unzip(res.buffer);
  assert.ok(entries.has('xl/worksheets/sheet1.xml'));
  assert.ok(entries.has('xl/worksheets/sheet2.xml'));
  const workbook = entries.get('xl/workbook.xml').toString('utf8');
  assert.ok(workbook.includes('中獎名單'));
  assert.ok(workbook.includes('已抽號碼'));
  const shared = sharedStringsOf(entries);
  const rows2 = sheetRows(entries.get('xl/worksheets/sheet2.xml').toString('utf8'), shared);
  assert.deepEqual(rows2[0], ['抽號順序', '號碼']);
  assert.deepEqual(rows2[1], ['', '（尚未抽出任何號碼）']);
});

test('buildResultsXlsx：含歷史局與當前局中獎者、已抽號碼工作表內容正確', async () => {
  const store = new HomeSqliteStore({ dbPath: ':memory:' });
  store.init();
  let tick = 0;
  const baseTime = Date.parse('2026-03-01T10:00:00.000Z');
  const service = new RoomService({
    store,
    mode: 'home',
    now: () => new Date(baseTime + (tick++) * 1000),
    rng: () => 0,
  });
  await service.createRoom({ roomId: 'HOME', hostToken: HOST, settings: { ...engine.DEFAULT_SETTINGS, gridSize: 3, numberRange: 25, maxWinners: 2, targetLines: 1, winCondition: 'lines' }, ttlSeconds: null });
  const p1 = await service.join('HOME', { nickname: '陳大文' });
  const started1 = await service.startGame('HOME', HOST);
  const card = started1.state.players[p1.playerId].card;
  await service.draw('HOME', HOST, 'd1');
  await service.resetRoom('HOME', HOST);

  const p2 = await service.join('HOME', { nickname: '王小明' });
  const started2 = await service.startGame('HOME', HOST);
  const card2 = started2.state.players[p2.playerId].card;
  await service.draw('HOME', HOST, 'd2');
  const data = await service.getExportData('HOME', HOST);
  assert.equal(data.current.roundNo, 2);
  assert.equal(data.history.length, 1);
  assert.equal(data.current.winners.length, 0);

  const res = buildResultsXlsx(data);
  // 第一個工作表可由既有 xlsx-lite 讀回；無中獎者時仍有 placeholder
  const sheet1 = readXlsxFirstSheetFromBuffer(res.buffer);
  assert.equal(sheet1.length, 1);
  assert.equal(sheet1[0]['暱稱'], '（尚無中獎者）');
  assert.equal(sheet1[0]['局數'], '第 2 局');
  assert.equal(sheet1[0]['盤面大小'], '3×3');
  assert.equal(sheet1[0]['數字範圍'], '1-25');

  // 第二工作表含當前局抽出的 1 個號碼
  const entries = unzip(res.buffer);
  const shared = sharedStringsOf(entries);
  const rows2 = sheetRows(entries.get('xl/worksheets/sheet2.xml').toString('utf8'), shared);
  assert.deepEqual(rows2[0], ['抽號順序', '號碼']);
  assert.equal(rows2.length, 2);
  assert.equal(rows2[1][0], '1');
  assert.equal(Number(rows2[1][1]), data.current.drawnNumbers[0]);
  assert.ok(card && card2);
  store.close();
});

test('buildResultsXlsx：中獎者欄位與排序、檔名帶房號與局數', () => {
  const data = {
    roomId: 'ABC234',
    roundNo: 4,
    current: {
      roundNo: 4,
      settings: { gridSize: 3, numberRange: 50, winCondition: 'full_house', targetLines: null, freeCenter: false },
      winners: [
        { nickname: '甲', bingoOrder: 1, bingoAt: '2026-03-01T10:00:00.000Z', playerId: 'p1' },
        { nickname: '乙', bingoOrder: 2, bingoAt: '2026-03-01T10:01:00.000Z', playerId: 'p2' },
      ],
      drawnNumbers: [5, 12, 3],
    },
    history: [
      {
        roundNo: 3,
        settings: { gridSize: 5, numberRange: 75, winCondition: 'lines', targetLines: 2, freeCenter: true },
        winners: [{ nickname: '丙', bingoOrder: 1, bingoAt: '2026-03-01T09:00:00.000Z', playerId: 'p3' }],
        drawnNumbers: [1, 2],
      },
    ],
  };
  const res = buildResultsXlsx(data);
  assert.equal(res.fileName, 'bingo-results-ABC234-R4.xlsx');
  assert.deepEqual(res.stats, { winnerRows: 3, drawnRows: 3, rounds: 2 });

  const sheet1 = readXlsxFirstSheetFromBuffer(res.buffer);
  assert.equal(sheet1.length, 3);
  // 歷史局（第 3 局）在前，當前局（第 4 局）在後
  assert.equal(sheet1[0]['局數'], '第 3 局');
  assert.equal(sheet1[0]['暱稱'], '丙');
  assert.equal(sheet1[0]['盤面大小'], '5×5');
  assert.equal(sheet1[0]['勝出條件'], '2 線');
  assert.equal(sheet1[0]['中獎時間'], '2026-03-01 17:00:00');
  assert.equal(sheet1[1]['局數'], '第 4 局');
  assert.equal(sheet1[1]['暱稱'], '甲');
  assert.equal(sheet1[1]['中獎順序'], '1');
  assert.equal(sheet1[1]['勝出條件'], '全滿（9/9）');
  assert.equal(sheet1[2]['暱稱'], '乙');
  assert.equal(sheet1[2]['中獎順序'], '2');
});
