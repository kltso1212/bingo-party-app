'use strict';

/**
 * rate-limit.js — 簡易固定視窗速率限制器
 *  - 預設使用記憶體（單一實例有效）
 *  - 若提供具 incrWithTtl() 的後端（Upstash Redis REST / MemoryCloudBackend），
 *    則在多實例 Serverless 環境也能共享計數。
 */

class RateLimiter {
  /**
   * @param {{ backend?: { incrWithTtl?: Function } | null, now?: () => number }} [options]
   */
  constructor(options = {}) {
    this.backend = options.backend && typeof options.backend.incrWithTtl === 'function' ? options.backend : null;
    this.now = options.now || (() => Date.now());
    this.mem = new Map();
  }

  /**
   * 記錄一次請求。
   * @returns {Promise<{ allowed: boolean, count: number, limit: number, retryAfterSeconds: number }>}
   */
  async hit(key, limit, windowSeconds) {
    const windowMs = Math.max(1, windowSeconds) * 1000;
    const bucket = Math.floor(this.now() / windowMs);
    const fullKey = `bingo:rl:${key}:${bucket}`;
    let count = 0;

    if (this.backend) {
      try {
        count = Number(await this.backend.incrWithTtl(fullKey, windowSeconds)) || 0;
      } catch (_) {
        // 後端失敗時退回記憶體計數，避免整個 API 中斷
        count = this._hitMemory(fullKey, windowMs);
      }
    } else {
      count = this._hitMemory(fullKey, windowMs);
    }

    if (this.mem.size > 5000) this._sweepMemory();
    const retryAfterSeconds = Math.max(1, Math.ceil(((bucket + 1) * windowMs - this.now()) / 1000));
    return { allowed: count <= limit, count, limit, retryAfterSeconds };
  }

  _hitMemory(key, windowMs) {
    const now = this.now();
    const entry = this.mem.get(key);
    if (entry && entry.expiresAt > now) {
      entry.count += 1;
      return entry.count;
    }
    // 新視窗：舊 bucket 直接覆蓋
    this.mem.set(key, { count: 1, expiresAt: now + windowMs });
    return 1;
  }

  _sweepMemory() {
    const now = this.now();
    for (const [k, v] of this.mem) {
      if (v.expiresAt <= now) this.mem.delete(k);
    }
  }
}

module.exports = { RateLimiter };
