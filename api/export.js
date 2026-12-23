'use strict';

// Vercel 匯出端點：GET /api/export/results?roomId=...（vercel.json 將 /api/export/results 改寫到此檔）
// 直接使用既有 xlsx-lite.js（透過 results-export.js）在記憶體產生 .xlsx Buffer 並串流回傳，不寫暫存檔。
const { runVercel } = require('../cloud-adapter');

module.exports = async function handler(req, res) {
  return runVercel(req, res, { pathOverride: '/api/export/results' });
};
