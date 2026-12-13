'use strict';
// PWA（Service Worker 登録）、表示設定（文字サイズ）、お気に入り停留所の共通処理。
// このファイルは各ページの <head> で読み込まれる想定で、文字サイズは読み込み即時に
// html 要素へ適用して表示のちらつき（FOUC）を最小化する。
(function () {
  // ===== 表示設定：文字サイズ3段階（標準 / 大きめ / 特大） =====
  // localStorage キー: fontSize、値は 'standard' | 'large' | 'xlarge'。
  // 実際の拡大は style.css の html[data-font-size="..."] のルート font-size で行う。
  const FONT_KEY = 'fontSize';
  const FONT_VALUES = ['standard', 'large', 'xlarge'];
  function fontGet() {
    try {
      const v = localStorage.getItem(FONT_KEY);
      return FONT_VALUES.includes(v) ? v : 'standard';
    } catch (e) {
      return 'standard';
    }
  }
  function fontApply(value) {
    document.documentElement.setAttribute('data-font-size', value);
  }
  function fontSet(value) {
    const v = FONT_VALUES.includes(value) ? value : 'standard';
    try { localStorage.setItem(FONT_KEY, v); } catch (e) { /* 保存できない環境では表示のみ変更 */ }
    fontApply(v);
    try {
      window.dispatchEvent(new CustomEvent('fontSizeChange', { detail: { fontSize: v } }));
    } catch (e) { /* CustomEvent 非対応環境では何もしない */ }
    return v;
  }
  fontApply(fontGet()); // 読み込み即時に適用
  window.FontSettings = { get: fontGet, set: fontSet };

  // ===== PWA（Service Worker 登録） =====
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js').catch(() => { /* 登録できなくても通常表示は継続 */ });
    });
  }

  // ===== お気に入り停留所 =====
  // localStorage（キー: favStops）。主要停留所の slug と、全停留所対応で追加された
  // 親停留所ID（数字文字列）が混在しうる。どちらも文字列として保存する。
  const KEY = 'favStops';
  function list() {
    try {
      const v = JSON.parse(localStorage.getItem(KEY) || '[]');
      return Array.isArray(v)
        ? v.filter((x) => typeof x === 'string' || typeof x === 'number').map(String)
        : [];
    } catch (e) {
      return [];
    }
  }
  function save(arr) {
    try { localStorage.setItem(KEY, JSON.stringify(arr)); } catch (e) { /* 保存できない環境では何もしない */ }
  }
  window.FavStops = {
    list,
    has(stop) { return list().includes(String(stop)); },
    toggle(stop) {
      const key = String(stop);
      const arr = list();
      const i = arr.indexOf(key);
      if (i >= 0) arr.splice(i, 1); else arr.push(key);
      save(arr);
      return i < 0; // true = 登録した、false = 解除した
    },
  };
})();
