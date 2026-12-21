'use strict';
// PWA（Service Worker 登録）、表示設定（文字サイズ）、お気に入り停留所の共通処理。
// このファイルは各ページの <head> で読み込まれる想定で、文字サイズは読み込み即時に
// html 要素へ適用して表示のちらつき（FOUC）を最小化する。
(function () {
  // ===== 表示設定：文字サイズ（スライダー、70%〜160%） =====
  // localStorage キー: fontSizePct（数値%）。旧3段階設定（fontSize）からは移行する。
  // ルート font-size を % 指定し、rem 化された主要表示が追随する。
  const FONT_KEY = 'fontSizePct';
  const FONT_MIN = 70;
  const FONT_MAX = 160;
  function fontClamp(v) {
    const n = Math.round(Number(v) / 5) * 5;
    if (!isFinite(n)) return 100;
    return Math.min(FONT_MAX, Math.max(FONT_MIN, n));
  }
  function fontGet() {
    try {
      const v = localStorage.getItem(FONT_KEY);
      if (v !== null) return fontClamp(v);
      const old = localStorage.getItem('fontSize');
      if (old === 'large') return 115;
      if (old === 'xlarge') return 125;
      return 100;
    } catch (e) {
      return 100;
    }
  }
  function fontApply(pct) {
    document.documentElement.style.fontSize = pct + '%';
    document.documentElement.setAttribute('data-font-size-pct', String(pct));
  }
  function fontSet(value) {
    const v = fontClamp(value);
    try { localStorage.setItem(FONT_KEY, String(v)); } catch (e) { /* 保存できない環境では表示のみ変更 */ }
    fontApply(v);
    try {
      window.dispatchEvent(new CustomEvent('fontSizeChange', { detail: { fontSizePct: v } }));
    } catch (e) { /* CustomEvent 非対応環境では何もしない */ }
    return v;
  }
  fontApply(fontGet()); // 読み込み即時に適用
  window.FontSettings = { get: fontGet, set: fontSet, min: FONT_MIN, max: FONT_MAX };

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
  // ===== お気に入り系統（localStorage: favRoutes、"op:系統名"） =====
  const RKEY = 'favRoutes';
  function rlist() {
    try { const v = JSON.parse(localStorage.getItem(RKEY) || '[]'); return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []; }
    catch (e) { return []; }
  }
  window.FavRoutes = {
    list: rlist,
    has(op, route) { return rlist().includes(op + ':' + route); },
    toggle(op, route) {
      const key = op + ':' + route; const arr = rlist(); const i = arr.indexOf(key);
      if (i >= 0) arr.splice(i, 1); else arr.push(key);
      try { localStorage.setItem(RKEY, JSON.stringify(arr)); } catch (e) {}
      return i < 0;
    },
  };
  // ===== 系統の検索履歴（localStorage: routeHistory、"op:系統名" 新しい順・最大20件） =====
  const HKEY = 'routeHistory';
  function hlist() {
    try { const v = JSON.parse(localStorage.getItem(HKEY) || '[]'); return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []; }
    catch (e) { return []; }
  }
  window.RouteHistory = {
    list: hlist,
    add(op, route) {
      if (!op || !route) return;
      const key = op + ':' + route;
      const arr = [key, ...hlist().filter((x) => x !== key)].slice(0, 20);
      try { localStorage.setItem(HKEY, JSON.stringify(arr)); } catch (e) {}
    },
    clear() { try { localStorage.removeItem(HKEY); } catch (e) {} },
  };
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
  var OPERATOR_NAMES = { toei: '都営バス', yokohama: '横浜市営バス', seibu: '西武バス', kawasaki: '川崎市バス', rinko: '川崎鶴見臨港バス', keio: '京王バス', kanto: '関東バス' };
  var currentOp = OPERATOR_NAMES[new URLSearchParams(location.search).get('op')] ? new URLSearchParams(location.search).get('op') : 'toei';
  var isYokohama = currentOp === 'yokohama';
  var ITEMS = currentOp !== 'toei' ? [
    { label: 'トップページ', href: '/?op=' + currentOp, match: ['/', '/index.html'] },
    { label: '系統から探す（営業所）', href: '/?op=' + currentOp + '#depotSection', section: 'depotSection' },
    { label: 'エリアから探す', href: '/?op=' + currentOp + '#areaSection', section: 'areaSection' },
    { label: 'マイ発車標', href: '/my.html', match: ['/my.html'] },
  ].concat([{ label: '路線図', href: '/routemap.html?op=' + currentOp, match: ['/routemap.html'] }, { label: '系統別運用表', href: '/operations.html?op=' + currentOp, match: ['/operations.html'] }, { label: '始発・最終一覧', href: '/firstlast.html?op=' + currentOp, match: ['/firstlast.html'] }, { label: '営業所ページ', href: '/depots.html?op=' + currentOp, match: ['/depots.html'] }, { label: '新車・廃車お知らせ', href: '/fleetnews.html?op=' + currentOp, match: ['/fleetnews.html'] }, { label: '系統別車両一覧', href: '/routevehicles.html?op=' + currentOp, match: ['/routevehicles.html'] }, { label: '遅延マップ', href: '/delaymap.html?op=' + currentOp, match: ['/delaymap.html'] }, { label: '今日の珍しい車両', href: '/raretoday.html?op=' + currentOp, match: ['/raretoday.html'] }, { label: '車両の稼働率', href: '/utilization.html?op=' + currentOp, match: ['/utilization.html'] }, { label: '車両統計グラフ', href: '/stats.html?op=' + currentOp, match: ['/stats.html'] }, { label: '車両走行中マップ', href: '/vehiclemap.html?op=' + currentOp, match: ['/vehiclemap.html'] }, { label: '系統時刻表PDF', href: '/timetablepdf.html?op=' + currentOp, match: ['/timetablepdf.html'] }, { label: 'お気に入り系統', href: '/favorites.html?op=' + currentOp, match: ['/favorites.html'] }, { label: '通知センター', href: '/notifications.html?op=' + currentOp, match: ['/notifications.html'] }, { label: '車両検索・ラッピング', href: '/vehicle.html?op=' + currentOp, match: ['/vehicle.html'] }, { label: '特別車両の運用', href: '/special.html?op=' + currentOp, match: ['/special.html'] }]).concat(currentOp === 'yokohama' ? [{ label: '走行音動画', href: '/videos.html?op=yokohama', match: ['/videos.html'] }] : []).concat([
    { label: 'バス位置情報', href: '/positions.html?op=' + currentOp, match: ['/positions.html'] },
    { label: '要望・不具合報告', href: '/feedback.html', match: ['/feedback.html'] },
    { label: 'このサイトについて', href: '/about.html', match: ['/about.html'] },
  ]) : [
    { label: 'トップページ', href: '/', match: ['/', '/index.html'] },
    { label: '系統から探す（営業所）', href: '/#depotSection', section: 'depotSection' },
    { label: 'エリアから探す', href: '/#areaSection', section: 'areaSection' },
    { label: 'マイ発車標', href: '/my.html', match: ['/my.html'] },
    { label: '乗り換え案内', href: '/transfer.html', match: ['/transfer.html'] },
    { label: '車両運用ビュー', href: '/fleet.html', match: ['/fleet.html'] },
    { label: '特別車両の運用', href: '/special.html', match: ['/special.html'] },
    { label: '走行音動画', href: '/videos.html', match: ['/videos.html'] },
    { label: 'バス位置情報', href: '/positions.html', match: ['/positions.html'] },
    { label: '路線図', href: '/routemap.html', match: ['/routemap.html'] },
    { label: '系統別運用表', href: '/operations.html', match: ['/operations.html'] },
    { label: '始発・最終一覧', href: '/firstlast.html', match: ['/firstlast.html'] },
    { label: '営業所ページ', href: '/depots.html', match: ['/depots.html'] },
    { label: '新車・廃車お知らせ', href: '/fleetnews.html', match: ['/fleetnews.html'] },
    { label: '系統別車両一覧', href: '/routevehicles.html', match: ['/routevehicles.html'] },
    { label: '遅延マップ', href: '/delaymap.html', match: ['/delaymap.html'] },
    { label: '今日の珍しい車両', href: '/raretoday.html', match: ['/raretoday.html'] },
    { label: '車両の稼働率', href: '/utilization.html', match: ['/utilization.html'] },
    { label: '車両統計グラフ', href: '/stats.html', match: ['/stats.html'] },
    { label: '車両走行中マップ', href: '/vehiclemap.html', match: ['/vehiclemap.html'] },
    { label: '系統時刻表PDF', href: '/timetablepdf.html', match: ['/timetablepdf.html'] },
    { label: 'お気に入り系統', href: '/favorites.html', match: ['/favorites.html'] },
    { label: '通知センター', href: '/notifications.html', match: ['/notifications.html'] },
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
    if (groups && !document.getElementById('areaSection')) {
      // stopGroups の id はトップページ側の描画で使うため上書きせず、直前にアンカーを置く
      var anchor = document.createElement('div');
      anchor.id = 'areaSection';
      groups.parentNode.insertBefore(anchor, groups);
    }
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
    title.textContent = OPERATOR_NAMES[currentOp] + '発車標';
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
    var fsRow = document.createElement('div');
    fsRow.className = 'sm-font-row';
    var fsSlider = document.createElement('input');
    fsSlider.type = 'range';
    fsSlider.className = 'font-slider';
    fsSlider.min = '70';
    fsSlider.max = '160';
    fsSlider.step = '5';
    fsSlider.setAttribute('aria-label', '文字サイズ');
    var fsVal = document.createElement('span');
    fsVal.className = 'sm-font-val';
    fsSlider.addEventListener('input', function () {
      if (window.FontSettings) window.FontSettings.set(Number(fsSlider.value));
    });
    fsRow.appendChild(fsSlider);
    fsRow.appendChild(fsVal);
    fsWrap.appendChild(fsRow);
    nav.appendChild(fsWrap);

    document.body.appendChild(nav);
    document.body.classList.add('has-side-menu');
    // ダイヤ改正お知らせバナー（トップページのみ、閉じたらそのお知らせは再表示しない）
    if (path === '/' || path === '/index.html') {
      fetch('/api/notices').then(function (r) { return r.json(); }).then(function (d) {
        var dismissed = [];
        try { dismissed = JSON.parse(localStorage.getItem('dismissedNotices') || '[]'); } catch (e) {}
        var list = (d.notices || []).filter(function (n) { return dismissed.indexOf(n.id) < 0; });
        if (!list.length) return;
        var main = document.querySelector('main');
        if (!main) return;
        list.slice(0, 3).forEach(function (n) {
          var card = document.createElement('div');
          card.style.cssText = 'background:#fffbeb;border:1px solid #f59e0b;border-left:5px solid #f59e0b;border-radius:8px;padding:12px 14px;margin:10px 0;color:#111;position:relative';
          var t = document.createElement('div'); t.style.fontWeight = '700'; t.textContent = '📢 ' + n.title;
          var b = document.createElement('div'); b.textContent = n.body;
          var x = document.createElement('button');
          x.type = 'button'; x.textContent = '×'; x.setAttribute('aria-label', 'お知らせを閉じる');
          x.style.cssText = 'position:absolute;top:6px;right:10px;border:none;background:none;font-size:18px;cursor:pointer;color:#111';
          x.addEventListener('click', function () {
            card.remove();
            try { dismissed.push(n.id); localStorage.setItem('dismissedNotices', JSON.stringify(dismissed.slice(-50))); } catch (e) {}
          });
          card.appendChild(t); card.appendChild(b); card.appendChild(x);
          main.insertBefore(card, main.firstChild);
        });
      }).catch(function () {});
    }

    function syncFont() {
      var v = window.FontSettings ? window.FontSettings.get() : 100;
      fsSlider.value = String(v);
      fsVal.textContent = v + '%';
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

// ===== 車両検索履歴＋通知センター =====
(function () {
  function jget(k, d) { try { var v = JSON.parse(localStorage.getItem(k) || 'null'); return v == null ? d : v; } catch (e) { return d; } }
  function jset(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
  window.VehicleHistory = {
    list: function () { var v = jget('vehicleHistory', []); return Array.isArray(v) ? v.filter(function (x) { return typeof x === 'string'; }) : []; },
    add: function (op, id) { if (!op || !id) return; var key = op + ':' + id; jset('vehicleHistory', [key].concat(this.list().filter(function (x) { return x !== key; })).slice(0, 20)); },
    clear: function () { try { localStorage.removeItem('vehicleHistory'); } catch (e) {} },
  };
  var TYPES = ['approach', 'lastbus', 'delay', 'rare', 'newcar', 'retire', 'revision'];
  window.Notify = {
    types: TYPES,
    settings: function () { var s = jget('notifSettings', {}); TYPES.forEach(function (t) { if (typeof s[t] !== 'boolean') s[t] = false; }); return s; },
    set: function (t, on) { var s = this.settings(); s[t] = !!on; jset('notifSettings', s); if (on) check(true); },
    list: function () { var v = jget('notifCenter', []); return Array.isArray(v) ? v : []; },
    unread: function () { return this.list().filter(function (n) { return !n.read; }).length; },
    markAllRead: function () { jset('notifCenter', this.list().map(function (n) { n.read = true; return n; })); },
    clear: function () { jset('notifCenter', []); },
    requestPermission: function () {
      if (!('Notification' in window)) return Promise.resolve('unsupported');
      if (Notification.permission !== 'default') return Promise.resolve(Notification.permission);
      return Notification.requestPermission();
    },
    permission: function () { return ('Notification' in window) ? Notification.permission : 'unsupported'; },
    checkNow: function () { return check(false); },
  };
  function push(type, key, title, body, href) {
    var seen = jget('notifSeen', {});
    if (seen[key]) return;
    seen[key] = Date.now();
    var keys = Object.keys(seen);
    if (keys.length > 2000) keys.sort(function (a, b) { return seen[a] - seen[b]; }).slice(0, keys.length - 2000).forEach(function (k) { delete seen[k]; });
    jset('notifSeen', seen);
    var arr = window.Notify.list();
    arr.unshift({ id: key, type: type, title: title, body: body, href: href || '/', at: new Date().toISOString(), read: false });
    jset('notifCenter', arr.slice(0, 100));
    if ('Notification' in window && Notification.permission === 'granted') {
      try {
        var n = new Notification(title, { body: body, icon: '/icon-192.png', tag: key });
        n.onclick = function () { window.focus(); location.href = href || '/'; };
      } catch (e) {}
    }
  }
  function seed(keys) { var seen = jget('notifSeen', {}); keys.forEach(function (k) { if (!seen[k]) seen[k] = Date.now(); }); jset('notifSeen', seen); }
  function seeded(flag) { var s = jget('notifSeeded', {}); if (s[flag]) return true; s[flag] = true; jset('notifSeeded', s); return false; }
  function getJson(u) { return fetch(u).then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; }); }
  var checking = false;
  function check(force) {
    var s = window.Notify.settings();
    if (!force && !TYPES.some(function (t) { return s[t]; })) return Promise.resolve();
    if (checking) return Promise.resolve();
    checking = true;
    var jobs = [];
    if (s.revision) jobs.push(getJson('/api/notices').then(function (d) {
      if (!d) return;
      var items = (d.notices || []).map(function (n) { return { key: 'revision:' + n.id, n: n }; });
      if (!seeded('revision')) { seed(items.map(function (x) { return x.key; })); return; }
      items.forEach(function (x) { push('revision', x.key, '📅 ' + x.n.title, x.n.body || '', '/notifications.html'); });
    }));
    if (s.newcar || s.retire) jobs.push(getJson('/api/fleet-news').then(function (d) {
      if (!d) return;
      var items = (d.news || []).filter(function (n) { return (n.type === 'new' && s.newcar) || (n.type === 'retire' && s.retire); })
        .map(function (n) { return { key: n.type + ':' + n.op + ':' + n.id + ':' + (n.date || n.title), n: n }; });
      if (!seeded('fleet')) { seed(items.map(function (x) { return x.key; })); return; }
      items.slice(0, 20).forEach(function (x) {
        var n = x.n;
        push(n.type === 'new' ? 'newcar' : 'retire', x.key,
          (n.type === 'new' ? '✨ 新車 ' : '🚌 廃車・離脱 ') + n.operatorName + ' ' + n.id,
          (n.info && n.info.model ? n.info.model + '　' : '') + (n.date ? '納車 ' + n.date : n.title),
          '/vehicle.html?op=' + n.op + '&id=' + encodeURIComponent(n.id));
      });
    }));
    if (s.rare) jobs.push(getJson('/api/rare-today').then(function (d) {
      if (!d) return;
      var today = new Date().toDateString();
      var items = (d.vehicles || []).map(function (v) { return { key: 'rare:' + today + ':' + v.op + ':' + v.id, v: v }; });
      if (!seeded('rare-' + today)) { seed(items.map(function (x) { return x.key; })); return; }
      items.slice(0, 10).forEach(function (x) {
        var v = x.v;
        push('rare', x.key, '⭐ 珍しい車両 ' + v.operatorName + ' ' + v.id,
          (v.tags || []).join('・') + (v.route ? '　' + v.route + (v.headsign ? ' ' + v.headsign + 'ゆき' : '') : ''),
          '/vehicle.html?op=' + v.op + '&id=' + encodeURIComponent(v.id));
      });
    }));
    if (s.approach || s.lastbus || s.delay) {
      var favs = (window.FavStops ? window.FavStops.list() : []).slice(0, 10);
      favs.forEach(function (f) {
        var parts = String(f).split(':');
        var op = parts.length > 1 ? parts[0] : 'toei';
        var stop = parts.length > 1 ? parts.slice(1).join(':') : parts[0];
        jobs.push(getJson('/api/departures?op=' + op + '&stop=' + encodeURIComponent(stop)).then(function (d) {
          if (!d) return;
          var stopName = (d.stop && d.stop.name) || stop;
          (d.departures || []).forEach(function (dep) {
            var base = op + ':' + stop + ':' + dep.route + ':' + (dep.headsign || '') + ':' + dep.time;
            if (s.approach && dep.minutes <= 5) push('approach', 'approach:' + base, '🚌 まもなく到着 ' + stopName,
              dep.route + ' ' + (dep.headsign || '') + 'ゆき あと約' + dep.minutes + '分', '/board.html?op=' + op + '&stop=' + encodeURIComponent(stop));
            if (s.lastbus && dep.isLast && dep.minutes <= 60) push('lastbus', 'lastbus:' + base, '🌙 最終バス ' + stopName,
              dep.route + ' ' + (dep.headsign || '') + 'ゆき あと約' + dep.minutes + '分', '/board.html?op=' + op + '&stop=' + encodeURIComponent(stop));
            if (s.delay && dep.delayMin >= 10) push('delay', 'delay:' + base, '⚠ 遅延 ' + stopName,
              dep.route + ' ' + (dep.headsign || '') + 'ゆき 約' + dep.delayMin + '分遅れ', '/board.html?op=' + op + '&stop=' + encodeURIComponent(stop));
          });
        }));
      });
    }
    return Promise.all(jobs).then(function () { checking = false; }, function () { checking = false; });
  }
  setTimeout(function () { check(false); }, 3000);
  setInterval(function () { if (!document.hidden) check(false); }, 60000);
})();
