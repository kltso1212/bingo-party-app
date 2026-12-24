/* home.js — 入口頁：依模式顯示主持／加入／舞台投影入口 */
(() => {
  'use strict';
  const { $, api, toast } = window.Bingo;

  async function init() {
    const modePill = $('mode-pill');
    const cardHost = $('card-host');
    const cardPlayer = $('card-player');
    const cardStage = $('card-stage');
    const joinForm = $('join-form');
    const btnGoPlay = $('btn-go-play');
    const inputCode = $('input-room-code');

    let config;
    try {
      config = await api('GET', '/api/config');
    } catch (err) {
      modePill.textContent = '無法連線';
      modePill.className = 'pill pill-danger';
      $('hero-desc').textContent = `無法載入伺服器設定：${err.message}`;
      cardHost.classList.remove('hidden');
      cardPlayer.classList.remove('hidden');
      cardStage.classList.remove('hidden');
      return;
    }

    const isCloud = config.mode === 'cloud';
    cardHost.classList.remove('hidden');
    cardPlayer.classList.remove('hidden');
    cardStage.classList.remove('hidden');

    if (isCloud) {
      modePill.textContent = '網頁版';
      modePill.className = 'pill pill-gold';
      $('brand-tag').textContent = '網頁版';
      $('hero-desc').textContent = '建立專屬房間，分享房號或連結給親友加入；房間與遊戲紀錄於建立後 24 小時自動刪除。';
      $('host-desc').textContent = '建立新房間並自訂盤面大小、數字範圍、勝出條件與中獎名額；主持畫面會產生 QR Code 與房號供賓客加入。';
      $('btn-go-host').textContent = '建立新房間';
      $('player-desc').textContent = '輸入 6 碼房號加入現有房間（或直接開啟主持人分享的連結），填寫暱稱後即可加入大廳。';
      $('stage-desc').textContent = '輸入主持畫面的 6 碼房號與 4 位舞台 PIN，即可在另一螢幕同步觀看抽號動畫、號碼盤與中獎名單（唯讀，不能操作遊戲）。';
      $('btn-go-stage').textContent = '開啟舞台投影';
      joinForm.classList.remove('hidden');
      btnGoPlay.classList.add('hidden');
      $('home-footer').textContent = '房間與遊戲紀錄將於建立後 24 小時自動刪除，如需留存請自行匯出 Excel。';
      joinForm.addEventListener('submit', (e) => {
        e.preventDefault();
        const code = inputCode.value.trim().toUpperCase();
        if (!/^[A-Z0-9]{4,12}$/.test(code)) {
          toast('請輸入正確的房間代碼', { type: 'error' });
          inputCode.focus();
          return;
        }
        window.location.href = `/play?room=${encodeURIComponent(code)}`;
      });
    } else {
      modePill.textContent = '家用版';
      modePill.className = 'pill pill-success';
      $('brand-tag').textContent = '家用版 · 區網連線';
      $('hero-desc').textContent = '主持人用電腦或投影機開啟主持畫面，賓客手機連同一個 Wi-Fi 後掃描 QR Code 即可加入 HOME 房。';
      $('host-desc').textContent = '開啟主持畫面，投影房間代碼與 QR Code 讓賓客加入；所有遊戲紀錄自動存在本機 SQLite，不會自動刪除。';
      $('btn-go-host').textContent = '開啟主持畫面';
      $('player-desc').textContent = '填寫暱稱加入 HOME 房；也可以直接掃描主持畫面投影的 QR Code 開啟本頁。';
      $('stage-desc').textContent = '開啟舞台頁面並輸入房號 HOME 與主持畫面顯示的 4 位舞台 PIN，即可在另一螢幕同步觀看抽號投影（唯讀，不能操作遊戲）。';
      $('btn-go-stage').textContent = '開啟 HOME 舞台投影';
      $('btn-go-stage').href = '/stage?room=HOME';
      btnGoPlay.href = '/play?room=HOME';
      btnGoPlay.textContent = '加入 HOME 房';
      joinForm.classList.add('hidden');
      $('home-footer').textContent = '';
    }

    // 若網址帶 ?room=CODE 且是玩家分享連結，直接導向玩家頁
    const params = new URLSearchParams(window.location.search);
    const roomParam = params.get('room');
    if (roomParam) window.location.replace(`/play?room=${encodeURIComponent(roomParam)}`);
  }

  init();
})();
