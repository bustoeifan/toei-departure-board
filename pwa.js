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

// ===== 左サイドメニュー（全ページ共通） =====
// 左側でページ・セクションの選択と文字サイズ切替ができるようにする。
// 広い画面では常時表示、狭い画面では左上のボタンから開くドロワー。
(function () {
  var ITEMS = [
    { label: 'トップページ', href: '/', match: ['/', '/index.html'] },
    { label: '系統から探す（営業所）', href: '/#depotSection', section: 'depotSection' },
    { label: 'エリアから探す', href: '/#areaSection', section: 'areaSection' },
    { label: 'マイ発車標', href: '/my.html', match: ['/my.html'] },
    { label: '乗り換え案内', href: '/transfer.html', match: ['/transfer.html'] },
    { label: '車両運用ビュー', href: '/fleet.html', match: ['/fleet.html'] },
    { label: 'バス位置情報', href: '/positions.html', match: ['/positions.html'] },
    { label: '車両検索・ラッピング', href: '/vehicle.html', match: ['/vehicle.html'] },
    { label: '要望・不具合報告', href: '/feedback.html', match: ['/feedback.html'] },
    { label: 'このサイトについて', href: '/about.html', match: ['/about.html'] },
  ];

  function tagSections() {
    // トップページのセクション見出しにアンカー用IDを付ける
    var heads = document.querySelectorAll('h2.area-title');
    heads.forEach(function (h) {
      var t = (h.textContent || '').trim();
      if (t === '系統から探す' && !h.id) h.id = 'depotSection';
    });
    var groups = document.getElementById('stopGroups');
    if (groups && !groups.id) groups.id = 'areaSection';
    if (groups) groups.id = 'areaSection';
  }

  function scrollToSection(id) {
    var el = document.getElementById(id);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function build() {
    if (document.getElementById('sideMenu')) return;
    tagSections();

    var btn = document.createElement('button');
    btn.id = 'sideMenuBtn';
    btn.type = 'button';
    btn.setAttribute('aria-label', 'メニューを開く');
    btn.textContent = '☰';
    document.body.appendChild(btn);

    var overlay = document.createElement('div');
    overlay.id = 'sideMenuOverlay';
    document.body.appendChild(overlay);

    var nav = document.createElement('nav');
    nav.id = 'sideMenu';
    nav.setAttribute('aria-label', 'サイトメニュー');

    var title = document.createElement('div');
    title.className = 'sm-title led glow-amber';
    title.textContent = '都営バス発車標';
    nav.appendChild(title);

    var path = location.pathname;
    ITEMS.forEach(function (item) {
      var a = document.createElement('a');
      a.className = 'sm-item';
      a.href = item.href;
      a.textContent = item.label;
      if (item.match && item.match.indexOf(path) >= 0) a.classList.add('is-current');
      a.addEventListener('click', function (e) {
        close();
        if (item.section && (path === '/' || path === '/index.html')) {
          e.preventDefault();
          history.replaceState(null, '', '#' + item.section);
          scrollToSection(item.section);
        }
      });
      nav.appendChild(a);
    });

    // 文字サイズ切替
    var fsWrap = document.createElement('div');
    fsWrap.className = 'sm-font';
    var fsLabel = document.createElement('div');
    fsLabel.className = 'sm-font-label';
    fsLabel.textContent = '文字サイズ';
    fsWrap.appendChild(fsLabel);
    var fsBtns = document.createElement('div');
    fsBtns.className = 'sm-font-btns';
    [['standard', '標準'], ['large', '大きめ'], ['xlarge', '特大']].forEach(function (pair) {
      var b = document.createElement('button');
      b.type = 'button';
      b.textContent = pair[1];
      b.setAttribute('data-font-size-value', pair[0]);
      b.addEventListener('click', function () {
        if (window.FontSettings) window.FontSettings.set(pair[0]);
        syncFont();
      });
      fsBtns.appendChild(b);
    });
    fsWrap.appendChild(fsBtns);
    nav.appendChild(fsWrap);

    document.body.appendChild(nav);
    document.body.classList.add('has-side-menu');

    function syncFont() {
      var v = window.FontSettings ? window.FontSettings.get() : 'standard';
      fsBtns.querySelectorAll('button').forEach(function (b) {
        b.classList.toggle('is-active', b.getAttribute('data-font-size-value') === v);
      });
    }
    syncFont();
    window.addEventListener('fontSizeChange', syncFont);

    function open() {
      document.body.classList.add('side-menu-open');
      btn.setAttribute('aria-label', 'メニューを閉じる');
    }
    function close() {
      document.body.classList.remove('side-menu-open');
      btn.setAttribute('aria-label', 'メニューを開く');
    }
    btn.addEventListener('click', function () {
      if (document.body.classList.contains('side-menu-open')) close(); else open();
    });
    overlay.addEventListener('click', close);
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape') close(); });

    // 他ページから /#depotSection 等で来た場合に該当セクションへスクロール
    if ((path === '/' || path === '/index.html') && location.hash) {
      var id = location.hash.slice(1);
      if (id === 'depotSection' || id === 'areaSection') {
        setTimeout(function () { scrollToSection(id); }, 350);
      }
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', build);
  } else {
    build();
  }
})();
