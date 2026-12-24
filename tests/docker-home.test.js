'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  resolvePort,
  normalizeOrigin,
  resolveDockerLanOrigin,
  buildComposeInvocation,
} = require('../scripts/docker-home');

test('Docker 輔助：PORT 解析與 LAN_ORIGIN 正規化', () => {
  assert.equal(resolvePort({}), 3000);
  assert.equal(resolvePort({ PORT: '8080' }), 8080);
  assert.equal(resolvePort({ PORT: 'abc' }), 3000);
  assert.equal(resolvePort({ PORT: '70000' }), 3000);
  assert.equal(resolvePort({ PORT: '0' }), 3000);
  assert.equal(normalizeOrigin(' http://192.168.1.20:3000/// '), 'http://192.168.1.20:3000');
  assert.equal(normalizeOrigin(''), '');
  assert.equal(normalizeOrigin(null), '');
});

test('Docker 輔助：未設定 LAN_ORIGIN 時自動採用主機區網網址', () => {
  const env = { PORT: '9000', LAN_ORIGIN: '' };
  const out = buildComposeInvocation(env, {
    lanUrls: ['http://192.168.50.20:9000/', 'http://10.0.0.8:9000'],
  });
  assert.equal(out.port, 9000);
  assert.equal(out.lanOrigin, 'http://192.168.50.20:9000');
  assert.equal(out.env.PORT, '9000');
  assert.equal(out.env.LAN_ORIGIN, 'http://192.168.50.20:9000');

  const none = buildComposeInvocation(env, { lanUrls: [] });
  assert.equal(none.lanOrigin, null);
  assert.equal(Object.hasOwn(none.env, 'LAN_ORIGIN'), false);
  assert.equal(resolveDockerLanOrigin({ env, port: 3000, lanUrls: [] }), null);
});

test('Docker 輔助：LAN_ORIGIN 覆寫優先，compose 環境同步主機映射埠', () => {
  const env = {
    PORT: '8080',
    LAN_ORIGIN: ' http://192.168.1.20:8080/ ',
    APP_MODE: 'cloud',
  };
  const out = buildComposeInvocation(env, { lanUrls: ['http://10.0.0.9:8080'] });
  assert.equal(out.port, 8080);
  assert.equal(out.lanOrigin, 'http://192.168.1.20:8080');
  assert.equal(out.env.LAN_ORIGIN, 'http://192.168.1.20:8080');
  assert.equal(out.env.APP_MODE, 'cloud');
  // 不改動呼叫端傳入的環境物件
  assert.equal(env.LAN_ORIGIN, ' http://192.168.1.20:8080/ ');
});
