'use strict';

/**
 * cloud-adapter.js — 將 Vercel Node.js Serverless Function 的 (req, res) 接到 cloud-router.handleApi()
 * 單例 service 於同一個 warm lambda 內重用以節省連線；CloudStore 以每間房 24h TTL 保存狀態。
 */

const { createStore } = require('./store');
const { RoomService } = require('./room-service');
const { RateLimiter } = require('./rate-limit');
const { handleApi } = require('./cloud-router');

let cached = null;

function getCloudContext() {
  if (!cached) {
    const store = createStore({ mode: 'cloud' });
    store.init();
    if (store.backendName !== 'upstash' && process.env.VERCEL) {
      console.error(
        '[cloud-adapter] 偵測到 Vercel 環境但未設定 UPSTASH_REDIS_REST_URL/TOKEN（或 KV_REST_API_URL/TOKEN）：' +
          '目前使用記憶體後端，房間資料無法跨實例共享且會遺失。請在 Vercel 專案設定 Upstash Redis／Vercel KV 環境變數後重新部署。'
      );
    }
    const service = new RoomService({ store, mode: 'cloud' });
    // 僅在 Upstash/KV 後端時共享計數；記憶體後端由 RateLimiter 自己的 Map 計數
    const rateLimiter = new RateLimiter({ backend: store.backendName === 'upstash' ? store.backend : null });
    cached = { store, service, rateLimiter };
  }
  return cached;
}

function buildQuery(req, url) {
  const query = {};
  for (const [k, v] of url.searchParams.entries()) query[k] = v;
  if (req.query && typeof req.query === 'object') {
    for (const [k, v] of Object.entries(req.query)) {
      if (query[k] === undefined) query[k] = Array.isArray(v) ? String(v[0]) : String(v);
    }
  }
  return query;
}

function getIp(req) {
  const xff = req.headers && req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim();
  if (Array.isArray(xff) && xff.length) return String(xff[0]).split(',')[0].trim();
  const real = req.headers && req.headers['x-real-ip'];
  if (real) return String(real);
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

/**
 * @param {import('http').IncomingMessage} req
 * @param {import('http').ServerResponse} res
 * @param {{ pathOverride?: string }} [options]
 */
async function runVercel(req, res, options = {}) {
  const { service, rateLimiter } = getCloudContext();
  let url;
  try {
    url = new URL(req.url || '/', 'http://localhost');
  } catch (_) {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ ok: false, code: 'BAD_REQUEST', error: 'Bad Request' }));
    return;
  }

  const query = buildQuery(req, url);
  let resolvedPath = options.pathOverride || url.pathname;
  if (!options.pathOverride && query.__path) {
    if (resolvedPath === '/api/index') {
      resolvedPath = String(query.__path);
    }
    delete query.__path;
  }

  const result = await handleApi({
    method: req.method,
    path: resolvedPath,
    query,
    headers: req.headers || {},
    body: req.body,
    ip: getIp(req),
    service,
    rateLimiter,
    logger: console,
  });

  res.statusCode = result.status;
  for (const [k, v] of Object.entries(result.headers || {})) {
    res.setHeader(k, v);
  }
  if (Buffer.isBuffer(result.body)) {
    res.end(result.body);
  } else {
    res.end(JSON.stringify(result.body));
  }
}

module.exports = { runVercel, getCloudContext };
