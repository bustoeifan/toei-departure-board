'use strict';
// PWA（Service Worker 登録）とお気に入り停留所の共通処理。
// お気に入りは localStorage（キー: favStops、slug の配列）に保存する。
(function () {
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js').catch(() => { /* 登録できなくても通常表示は継続 */ });
    });
  }

  const KEY = 'favStops';
  function list() {
    try {
      const v = JSON.parse(localStorage.getItem(KEY) || '[]');
      return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [];
    } catch (e) {
      return [];
    }
  }
  function save(arr) {
    try { localStorage.setItem(KEY, JSON.stringify(arr)); } catch (e) { /* 保存できない環境では何もしない */ }
  }
  window.FavStops = {
    list,
    has(slug) { return list().includes(slug); },
    toggle(slug) {
      const arr = list();
      const i = arr.indexOf(slug);
      if (i >= 0) arr.splice(i, 1); else arr.push(slug);
      save(arr);
      return i < 0; // true = 登録した、false = 解除した
    },
  };
})();
