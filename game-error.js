'use strict';

/** 遊戲領域錯誤：帶有機器可讀 code 與 HTTP status，供 REST / WS 統一轉譯 */
class GameError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'GameError';
    this.code = code;
    this.status = status;
  }
}

module.exports = { GameError };
