'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const engine = require('../bingo-engine');

function seededRng(seed = 12345) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

test('預設設定：5×5 / 1-75 / 1 線 / FREE 置中', () => {
  assert.deepEqual(
    { ...engine.DEFAULT_SETTINGS },
    { maxPlayers: 50, maxWinners: 5, gridSize: 5, freeCenter: true, numberRange: 75, winCondition: 'lines', targetLines: 1 }
  );
  const r = engine.normalizeSettings(engine.DEFAULT_SETTINGS);
  assert.equal(r.ok, true);
  assert.deepEqual(r.settings, { ...engine.DEFAULT_SETTINGS });
});

test('設定檢核：僅接受 3×3 / 5×5、1-25 / 1-50 / 1-75、1/2/3 線或全滿', () => {
  for (const bad of [4, 6, 7, 2, 0, 'x']) {
    const r = engine.normalizeSettings({ gridSize: bad });
    assert.equal(r.ok, false, `gridSize=${bad} 應被拒絕`);
  }
  for (const bad of [30, 10, 90]) {
    assert.equal(engine.normalizeSettings({ numberRange: bad }).ok, false);
  }
  for (const bad of [0, 4, 5]) {
    assert.equal(engine.normalizeSettings({ targetLines: bad }).ok, false);
  }
  assert.equal(engine.normalizeSettings({ winCondition: 'diagonal' }).ok, false);
  assert.equal(engine.normalizeSettings({ maxPlayers: 1 }).ok, false);
  assert.equal(engine.normalizeSettings({ maxWinners: 0 }).ok, false);

  const three = engine.normalizeSettings({ gridSize: 3, numberRange: 25, targetLines: 2 });
  assert.equal(three.ok, true);
  assert.equal(three.settings.freeCenter, false);
  assert.equal(three.settings.targetLines, 2);

  const five = engine.normalizeSettings({ gridSize: 5, freeCenter: false, numberRange: 50 });
  assert.equal(five.ok, true);
  assert.equal(five.settings.freeCenter, true, '5×5 的 FREE 固定開啟');
});

test('全滿模式：targetLines 正規化為 null；3×3 與 5×5 皆可', () => {
  const r = engine.normalizeSettings({ gridSize: 5, winCondition: 'full_house', targetLines: 3 });
  assert.equal(r.ok, true);
  assert.equal(r.settings.winCondition, 'full_house');
  assert.equal(r.settings.targetLines, null);
  const r3 = engine.normalizeSettings({ gridSize: 3, winCondition: 'full_house' });
  assert.equal(r3.ok, true);
  assert.equal(r3.settings.targetLines, null);
});

test('防呆提示：50 人以上 3×3 + 1 線、5×5 配 1-25', () => {
  const w1 = engine.getSettingsWarnings({ gridSize: 3, numberRange: 25, winCondition: 'lines', targetLines: 1, maxPlayers: 50 }, 50);
  assert.equal(w1.length, 1);
  assert.equal(w1[0].code, 'MANY_PLAYERS_3X3_1LINE');
  assert.equal(engine.getSettingsWarnings({ gridSize: 3, numberRange: 25, winCondition: 'lines', targetLines: 1 }, 49).length, 0);
  const w2 = engine.getSettingsWarnings({ gridSize: 5, numberRange: 25, winCondition: 'lines', targetLines: 2 }, 10);
  assert.equal(w2.length, 1);
  assert.equal(w2[0].code, 'RANGE_TOO_SMALL_FOR_5X5');
  assert.equal(engine.getSettingsWarnings({ gridSize: 5, numberRange: 75, winCondition: 'lines', targetLines: 1 }, 200).length, 0);
  // 預設值以 maxPlayers 當參加人數：3×3+1線 且 maxPlayers=50 → 警告
  assert.equal(engine.getSettingsWarnings({ gridSize: 3, numberRange: 50, winCondition: 'lines', targetLines: 1, maxPlayers: 60 }).length, 1);
});

test('generateCard：3×3 無 FREE、5×5 中央 FREE，數字不重複且在範圍內', () => {
  const rng = seededRng(7);
  const c3 = engine.generateCard({ gridSize: 3, numberRange: 25 }, rng);
  assert.equal(c3.length, 3);
  assert.ok(c3.every((row) => row.length === 3));
  const flat3 = engine.flattenCard(c3);
  assert.equal(new Set(flat3).size, 9);
  assert.ok(flat3.every((n) => Number.isInteger(n) && n >= 1 && n <= 25));

  const c5 = engine.generateCard({ gridSize: 5, numberRange: 75 }, rng);
  assert.equal(c5.length, 5);
  assert.equal(c5[2][2], 'FREE');
  const nums5 = engine.getCardNumbers(c5);
  assert.equal(nums5.length, 24);
  assert.equal(new Set(nums5).size, 24);
  assert.ok(nums5.every((n) => n >= 1 && n <= 75));

  // 邊界：rng 回傳 1 不應越界
  const c5b = engine.generateCard({ gridSize: 5, numberRange: 50 }, () => 1);
  assert.equal(engine.getCardNumbers(c5b).length, 24);
  // 1-25 配 5×5 也能產生 24 個不重複數字
  const c5c = engine.generateCard({ gridSize: 5, numberRange: 25 }, rng);
  assert.equal(new Set(engine.getCardNumbers(c5c)).size, 24);
});

test('getLines：3×3 共 8 條、5×5 共 12 條，每條長度等於盤面大小', () => {
  assert.equal(engine.getLines(3).length, 8);
  assert.equal(engine.getLines(5).length, 12);
  for (const size of [3, 5]) {
    for (const line of engine.getLines(size)) {
      assert.equal(line.length, size);
      assert.equal(new Set(line).size, size);
    }
  }
  assert.equal(engine.getFreeIndex(5), 12);
  assert.equal(engine.getFreeIndex(3), -1);
});

test('evaluateCard：3×3 橫列 / 直行 / 對角線、1 線 / 2 線 / 全滿', () => {
  const card = [
    [1, 2, 3],
    [4, 5, 6],
    [7, 8, 9],
  ];
  const s1 = { gridSize: 3, numberRange: 25, winCondition: 'lines', targetLines: 1 };
  const s2 = { ...s1, targetLines: 2 };
  const sf = { ...s1, winCondition: 'full_house', targetLines: null };

  // 一列
  let r = engine.evaluateCard(card, [1, 2, 3], [], s1);
  assert.equal(r.eligible, true);
  assert.equal(r.linesCompleted, 1);
  assert.equal(r.listen, false);
  assert.equal(r.markedCount, 3);
  assert.equal(engine.evaluateCard(card, [1, 2, 3], [], s2).eligible, false);

  // 一直行
  r = engine.evaluateCard(card, [3, 6, 9], [], s1);
  assert.equal(r.eligible, true);
  assert.equal(r.linesCompleted, 1);

  // 對角線
  r = engine.evaluateCard(card, [1, 5, 9], [], s1);
  assert.equal(r.eligible, true);
  r = engine.evaluateCard(card, [3, 5, 7], [], s1);
  assert.equal(r.eligible, true);

  // 2 線：已有 1 線，且第 2 條線只差 1 格（第一列 1,2,3 + 第一行 1,4,7）
  r = engine.evaluateCard(card, [1, 2, 3, 4, 7], [], s2);
  assert.equal(r.eligible, true);
  assert.equal(r.linesCompleted, 2);

  // 全滿 3×3：9/9
  r = engine.evaluateCard(card, [1, 2, 3, 4, 5, 6, 7, 8], [], sf);
  assert.equal(r.eligible, false);
  assert.equal(r.listen, true, '只差 1 格 → 聽牌');
  assert.deepEqual(r.listenCells, [9]);
  r = engine.evaluateCard(card, [1, 2, 3, 4, 5, 6, 7, 8, 9], [], sf);
  assert.equal(r.eligible, true);
  assert.equal(r.markedCount, 9);
  assert.equal(r.neededCells, 0);
});

test('evaluateCard：5×5 FREE 預設已標記；全滿 25/25 含 FREE', () => {
  const card = [
    [1, 2, 3, 4, 5],
    [6, 7, 8, 9, 10],
    [11, 12, 'FREE', 14, 15],
    [16, 17, 18, 19, 20],
    [21, 22, 23, 24, 25],
  ];
  const s1 = { gridSize: 5, numberRange: 75, winCondition: 'lines', targetLines: 1 };
  const s3 = { ...s1, targetLines: 3 };
  const sf = { ...s1, winCondition: 'full_house', targetLines: null };

  // 中央橫列：11, 12, FREE, 14, 15 → 只需標 4 個
  let r = engine.evaluateCard(card, [11, 12, 14, 15], [], s1);
  assert.equal(r.eligible, true);
  assert.equal(r.linesCompleted, 1);
  assert.equal(r.markedCount, 5, 'FREE 計入已標記');

  // 兩條對角線經過 FREE：各只需 4 個 → 2 條線
  r = engine.evaluateCard(card, [1, 7, 19, 25, 5, 9, 17, 21], [], s3);
  assert.equal(r.linesCompleted, 2);
  assert.equal(r.eligible, false, '只有 2 線，未達 3 線');
  assert.equal(r.listen, false, '其他線都還差 3 格以上');
  // 補上中央橫列 11,12,14,15 → 3 條線
  r = engine.evaluateCard(card, [1, 7, 19, 25, 5, 9, 17, 21, 11, 12, 14, 15], [], s3);
  assert.equal(r.linesCompleted, 3);
  assert.equal(r.eligible, true);

  // 全滿：24 個數字 + FREE = 25/25
  const all = engine.getCardNumbers(card);
  r = engine.evaluateCard(card, all.slice(0, 23), [], sf);
  assert.equal(r.eligible, false);
  assert.equal(r.listen, true);
  assert.deepEqual(r.listenCells, [all[23]]);
  r = engine.evaluateCard(card, all, [], sf);
  assert.equal(r.eligible, true);
  assert.equal(r.markedCount, 25);
  assert.equal(r.neededCells, 0);
  // 沒有 FREE 的格子才算 markable：24 個全標後 markableCells 為 0
  assert.equal(r.markableCells, 0);
});

test('LISTEN：尚未中獎但補 1 格可達標；同時 completion 多線的格子也算聽牌', () => {
  const card = [
    [1, 2, 3],
    [4, 5, 6],
    [7, 8, 9],
  ];
  const s1 = { gridSize: 3, numberRange: 25, winCondition: 'lines', targetLines: 1 };
  const s2 = { ...s1, targetLines: 2 };

  // 只差一格完成一列
  let r = engine.evaluateCard(card, [1, 2], [], s1);
  assert.equal(r.eligible, false);
  assert.equal(r.listen, true);
  assert.deepEqual(r.listenCells, [3]);
  assert.equal(r.neededCells, 7);

  // 完全沒機會：只有 [5] → 每條線都差 2 格以上
  r = engine.evaluateCard(card, [5], [], s1);
  assert.equal(r.listen, false);
  assert.equal(r.eligible, false);
  assert.deepEqual(r.listenCells, []);

  // 2 線：已有 1 線，且第 2 條線只差 1 格
  r = engine.evaluateCard(card, [1, 2, 3, 4, 5], [], s2);
  assert.equal(r.linesCompleted, 1);
  assert.equal(r.listen, true);
  // 補 6 完成第二列；補 7/8? 主對角 1,5,9 → 補 9 也完成第 2 條線
  assert.ok(r.listenCells.includes(6));
  assert.ok(r.listenCells.includes(9));
  r = engine.evaluateCard(card, [1, 2, 3, 4, 5, 9], [], s2);
  assert.equal(r.linesCompleted, 2);
  assert.equal(r.eligible, true);

  // 交叉點：第二列與第三行皆只差中央格 (1,1)=5 → 補 5 同時完成 2 線
  r = engine.evaluateCard(card, [4, 6, 2, 8], [], s2);
  assert.equal(r.linesCompleted, 0);
  assert.equal(r.listen, true);
  assert.ok(r.listenCells.includes(5));
});

test('evaluateCard：eligible 只看 marked，不會因 drawn 自行生效', () => {
  const card = [
    [1, 2, 3],
    [4, 5, 6],
    [7, 8, 9],
  ];
  const s1 = { gridSize: 3, numberRange: 25, winCondition: 'lines', targetLines: 1 };
  const r = engine.evaluateCard(card, [1, 2], [1, 2, 3], s1);
  assert.equal(r.eligible, false, '3 已被抽出但玩家未按下標記 → 不算');
  assert.equal(r.listen, true);
});

test('drawNextNumber：不重複、抽完回傳 null', () => {
  const rng = seededRng(99);
  const drawn = [];
  for (let i = 0; i < 25; i++) {
    const n = engine.drawNextNumber(drawn, 25, rng);
    assert.ok(Number.isInteger(n) && n >= 1 && n <= 25);
    assert.ok(!drawn.includes(n));
    drawn.push(n);
  }
  assert.equal(engine.drawNextNumber(drawn, 25, rng), null);
  assert.equal(engine.drawNextNumber([1, 2, 3], 3, rng), null);
  assert.equal(engine.drawNextNumber([], 25, () => 1), 25, 'rng 回傳 1 時取最後一個，不越界');
});

test('validateMark：不在卡上 / 尚未抽出 / 重複標記 / 格式錯誤', () => {
  const card = [
    [1, 2, 3],
    [4, 5, 6],
    [7, 8, 9],
  ];
  assert.equal(engine.validateMark(card, [], [], 1).code, 'NOT_DRAWN');
  assert.equal(engine.validateMark(card, [10], [], 10).code, 'NOT_ON_CARD');
  assert.equal(engine.validateMark(card, [1], [1], 1).code, 'ALREADY_MARKED');
  assert.equal(engine.validateMark(card, [1], [], 'abc').code, 'BAD_NUMBER');
  assert.equal(engine.validateMark(card, [1], [], 1.5).code, 'BAD_NUMBER');
  assert.deepEqual(engine.validateMark(card, [1, 2], [], 2), { ok: true, number: 2 });
});

test('normalizeNickname：去空白、控制字元、長度限制', () => {
  assert.deepEqual(engine.normalizeNickname('  陳大文  '), { ok: true, value: '陳大文', error: '' });
  assert.deepEqual(engine.normalizeNickname('A   B\tC'), { ok: true, value: 'A B C', error: '' });
  assert.equal(engine.normalizeNickname('').ok, false);
  assert.equal(engine.normalizeNickname('   ').ok, false);
  assert.equal(engine.normalizeNickname(null).ok, false);
  assert.equal(engine.normalizeNickname('12345678901234567').ok, false);
  assert.equal(engine.normalizeNickname('1234567890123456').ok, true);
  assert.equal(engine.normalizeNickname('😀😀😀').value, '😀😀😀', 'emoji 以字元計算');
});

test('describeSettings / conditionLabel / getRecommendation', () => {
  const d = engine.describeSettings({ gridSize: 5, numberRange: 75, winCondition: 'lines', targetLines: 1 });
  assert.equal(d.summary, '5×5 · 1-75 · 1 線');
  assert.equal(engine.describeSettings({ gridSize: 5, numberRange: 50, winCondition: 'full_house', targetLines: null }).win, '全滿（25/25 含 FREE）');
  assert.equal(engine.describeSettings({ gridSize: 3, numberRange: 25, winCondition: 'full_house', targetLines: null }).win, '全滿（9/9）');
  assert.equal(engine.conditionLabel({ winCondition: 'lines', targetLines: 2 }), '2 線');
  assert.equal(engine.getRecommendation(8).gridSize, '3×3');
  assert.equal(engine.getRecommendation(20).index, 1);
  assert.equal(engine.getRecommendation(80).index, 2);
  assert.equal(engine.getRecommendation(150).index, 3);
  assert.equal(engine.RECOMMENDATIONS.length, 4);
});
