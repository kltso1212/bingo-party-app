'use strict';

/**
 * scripts/docker-home.js — 家用版 Docker 啟動輔助
 *
 * 用法：
 *   node scripts/docker-home.js up     # 自動偵測主機區網 IP，帶入 LAN_ORIGIN 後執行 docker compose up -d --build
 *   node scripts/docker-home.js logs   # 跟隨容器日誌
 *   node scripts/docker-home.js down   # 停止並移除容器（保留 bingo-data volume）
 *
 * 會先讀取專案根目錄的 .env（若存在）；shell 環境變數優先於 .env。
 */

const path = require('path');
const { spawnSync } = require('child_process');
const { getLanUrls, loadEnvFile } = require('../server');

const ROOT_DIR = path.resolve(__dirname, '..');
const ENV_FILE = path.join(ROOT_DIR, '.env');

function resolvePort(env = process.env) {
  const port = Number(env && env.PORT);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : 3000;
}

function normalizeOrigin(value) {
  return String(value || '').trim().replace(/\/+$/, '');
}

/**
 * 決定容器內 QR Code 要使用的區網網址：
 * 1. 明確設定 LAN_ORIGIN 時優先使用（去除尾端斜線）
 * 2. 否則用主機端偵測到的第一個區網網址（容器內無法偵測主機區網 IP，因此由啟動輔助代勞）
 */
function resolveDockerLanOrigin({ env = process.env, port = resolvePort(env), lanUrls } = {}) {
  const override = normalizeOrigin(env && env.LAN_ORIGIN);
  if (override) return override;
  const urls = Array.isArray(lanUrls) ? lanUrls : getLanUrls(port);
  for (const url of urls) {
    const normalized = normalizeOrigin(url);
    if (normalized) return normalized;
  }
  return null;
}

/**
 * 產生傳給 docker compose 的環境變數：固定 PORT（主機映射埠）並帶入換算後的 LAN_ORIGIN。
 */
function buildComposeInvocation(env = process.env, options = {}) {
  const port = resolvePort(env);
  const lanOrigin = resolveDockerLanOrigin({ env, port, lanUrls: options.lanUrls });
  const childEnv = { ...env, PORT: String(port) };
  if (lanOrigin) childEnv.LAN_ORIGIN = lanOrigin;
  else delete childEnv.LAN_ORIGIN;
  return { port, lanOrigin, env: childEnv };
}

function runDockerCompose(args, options = {}) {
  const {
    env = process.env,
    cwd = ROOT_DIR,
    stdio = 'inherit',
    dockerCommand = 'docker',
  } = options;
  const result = spawnSync(dockerCommand, ['compose', ...args], {
    cwd,
    env,
    stdio,
    shell: false,
  });
  if (result.error) {
    if (result.error.code === 'ENOENT') {
      const err = new Error('找不到 docker 指令，請先安裝 Docker Desktop 或 Docker Engine。');
      err.code = 'DOCKER_NOT_FOUND';
      throw err;
    }
    throw result.error;
  }
  return result.status == null ? 1 : result.status;
}

function main(argv = process.argv.slice(2)) {
  loadEnvFile(ENV_FILE);
  const action = String(argv[0] || 'up').toLowerCase();

  if (action === 'down') return runDockerCompose(['down']);
  if (action === 'logs') return runDockerCompose(['logs', '-f', '--tail=100', 'bingo']);
  if (action !== 'up') {
    console.error('用法：node scripts/docker-home.js [up|down|logs]');
    return 1;
  }

  const { port, lanOrigin, env } = buildComposeInvocation(process.env);
  const status = runDockerCompose(['up', '-d', '--build'], { env });
  if (status !== 0) return status;

  console.log('');
  console.log('  ✦ BINGO PARTY · 家用版 Docker 已啟動 ✦');
  console.log(`  主持畫面（本機）：http://localhost:${port}/host`);
  if (lanOrigin) {
    console.log(`  主持畫面（區網）：${lanOrigin}/host`);
    console.log(`  玩家加入：${lanOrigin}/play?room=HOME`);
  } else {
    console.warn('  ⚠ 未偵測到主機區網 IP，QR Code 可能指向容器內部位址。');
    console.warn(`    請在 .env 設定 LAN_ORIGIN=http://<主機區網IP>:${port} 後重新執行。`);
  }
  console.log('  查看日誌：npm run docker:logs');
  console.log('  停止服務：npm run docker:down（保留資料 volume）');
  console.log('');
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (err) {
    console.error(`[docker-home] ${err && err.message ? err.message : err}`);
    process.exitCode = 1;
  }
}

module.exports = {
  ENV_FILE,
  ROOT_DIR,
  resolvePort,
  normalizeOrigin,
  resolveDockerLanOrigin,
  buildComposeInvocation,
  runDockerCompose,
  main,
};
