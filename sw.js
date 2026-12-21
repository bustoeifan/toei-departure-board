'use strict';
// 都営バス発車標 Service Worker
// 方針：
// - /api/ は常にネットワークから取得し、キャッシュしない（古い発車時刻を出さないため）。
// - ページ遷移（HTML）はネットワーク優先、オフライン時のみキャッシュにフォールバック。
// - 静的ファイル（CSS/JS/アイコン等）はキャッシュ優先＋裏で更新（stale-while-revalidate）。
const CACHE = 'toei-board-v83';
const PRECACHE = [
  '/',
  '/index.html',
  '/board.html',
  '/positions.html',
  '/vehicle.html',
  '/routemap.html',
  '/operations.html',
  '/routevehicles.html',
  '/delaymap.html',
  '/raretoday.html',
  '/utilization.html',
  '/fleetnews.html',
  '/firstlast.html',
  '/depots.html',
  '/stats.html',
  '/vehiclemap.html',
  '/timetablepdf.html',
  '/favorites.html',
  '/notifications.html',
  '/route.html',
  '/timetable.html',
  '/my.html',
  '/fleet.html',
  '/transfer.html',
  '/about.html',
  '/feedback.html',
  '/style.css',
  '/board.js',
  '/pwa.js',
  '/manifest.json',
  '/icon-192.png',
  '/icon-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE)
      .then((c) => c.addAll(PRECACHE))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;
  if (url.origin !== self.location.origin) return; // 外部（フォント等）は素通し

  // API と動画一覧はネットワークのみ（キャッシュしない。削除・追加を即反映するため）
  if (url.pathname.startsWith('/api/') || url.pathname === '/videos.json') {
    e.respondWith(fetch(e.request));
    return;
  }

  // ページ遷移はネットワーク優先
  if (e.request.mode === 'navigate') {
    e.respondWith(
      fetch(e.request)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
          return res;
        })
        .catch(() => caches.match(e.request).then((hit) => hit || caches.match('/index.html')))
    );
    return;
  }

  // 静的ファイルはキャッシュ優先＋裏で更新
  e.respondWith(
    caches.match(e.request).then((hit) => {
      const network = fetch(e.request)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(e.request, copy));
          }
          return res;
        })
        .catch(() => hit);
      return hit || network;
    })
  );
});
