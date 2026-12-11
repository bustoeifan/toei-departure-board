'use strict';

const params = new URLSearchParams(location.search);
let currentStop = params.get('stop') || null;
let stops = [];

const ROUTE_COLORS = ['#ffb000', '#3dff6e', '#38e1ff', '#ff8ac2', '#c792ff', '#ffd93d', '#8dff57', '#ffa07a', '#7dd3fc', '#fca5a5'];
function routeColor(route) {
  let h = 0;
  for (const ch of String(route)) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return ROUTE_COLORS[h % ROUTE_COLORS.length];
}

function fmtTime(iso) {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function tickClock() {
  const d = new Date();
  const el = document.getElementById('clock');
  if (el) el.textContent =
    `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}
setInterval(tickClock, 1000); tickClock();

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function renderTabs() {
  const nav = document.getElementById('stopTabs');
  nav.innerHTML = '';
  for (const s of stops) {
    const a = document.createElement('a');
    a.href = `/board?stop=${encodeURIComponent(s.slug)}`;
    a.textContent = s.name;
    if (s.slug === currentStop) a.className = 'active';
    nav.appendChild(a);
  }
}

function lineHtml(g) {
  const deps = g.departures || [];
  if (deps.length === 0) return '';
  const first = deps[0];
  // 系統カラーはGTFS公式の route_color（みんくるガイド／フルカラーLEDと統一された色）を使う
  const color = g.routeColor || routeColor(g.route);
  const textColor = g.routeTextColor || '#000';
  // 都05-1 は実物のフルカラーLEDと同様に「枠線のみ」で都05-2（ベタ塗り）と区別する
  const chipStyle = g.route === '都０５－１'
    ? `background:transparent;border:2px solid ${color};color:${color}`
    : `background:${color};color:${textColor}`;
  let status = '';
  if (first.status) {
    status = `<span class="status led glow-green">${esc(first.status)}</span>`;
  }
  let countdown;
  if (first.minutes <= 0) {
    countdown = `<span class="countdown led glow-red blink">まもなく発車</span>`;
  } else if (first.minutes <= 2) {
    countdown = `<span class="countdown led glow-red blink">あと${first.minutes}分</span>`;
  } else {
    countdown = `<span class="countdown led glow-cyan">あと${first.minutes}分</span>`;
  }
  const delay = first.delayMin ? `<span class="delay led glow-red">約${first.delayMin}分遅れ（推定）</span>` : '';
  const nexts = deps.slice(1).map(d => `<span class="led glow-amber">${fmtTime(d.time)}</span>`).join('');
  const nextRow = nexts ? `<div class="next-times"><span class="label">つぎ</span>${nexts}</div>` : '';
  const platform = g.platform ? `<span class="platform">${esc(g.platform)}</span>` : '';
  return `<div class="led-line">
    <div class="row1">
      <span class="route-chip" style="${chipStyle}">${esc(g.route)}</span>
      <span class="headsign led glow-white">${esc(g.headsign)}<small style="font-size:.6em"> ゆき</small></span>
      ${platform}
      <span class="first-time led glow-amber">${fmtTime(first.time)}</span>
    </div>
    <div class="row2">${countdown}${status}${delay}</div>
    ${nextRow}
  </div>`;
}

async function refresh() {
  if (!currentStop) return;
  try {
    const res = await fetch(`/api/departures?stop=${encodeURIComponent(currentStop)}`);
    if (!res.ok) throw new Error('api error');
    const data = await res.json();
    document.getElementById('stopName').textContent = data.stop.name;
    document.title = `${data.stop.name} 発車標 | 都営バス発車標`;
    const now = new Date();
    const rt = data.rtUpdatedAt ? `・接近情報 ${new Date(data.rtUpdatedAt).toLocaleTimeString('ja-JP')} 時点` : '';
    document.getElementById('updatedAt').textContent =
      `最終更新 ${now.toLocaleTimeString('ja-JP')}${rt}・20秒ごとに自動更新`;
    const board = document.getElementById('board');
    const groups = data.groups || [];
    board.innerHTML = groups.length
      ? groups.map(lineHtml).join('')
      : '<div class="empty led glow-amber">本日の運行は終了しました</div>';
    const shareText = encodeURIComponent(`${data.stop.name}の都営バス発車標（リアルタイム接近表示つき）`);
    const shareUrl = encodeURIComponent(location.href);
    document.getElementById('shareX').href = `https://x.com/intent/post?text=${shareText}&url=${shareUrl}`;
    document.getElementById('shareLine').href = `https://social-plugins.line.me/lineit/share?url=${shareUrl}`;
  } catch (e) {
    document.getElementById('updatedAt').textContent = '情報を取得できませんでした。再試行します。';
  }
}

async function init() {
  try {
    const res = await fetch('/api/stops');
    const data = await res.json();
    stops = data.stops || [];
    if (!currentStop && stops.length > 0) {
      currentStop = stops[0].slug;
      history.replaceState(null, '', `/board?stop=${encodeURIComponent(currentStop)}`);
    }
    renderTabs();
    if (data.adsenseClient && data.adsenseSlot) {
      const slot = document.getElementById('adSlot');
      slot.innerHTML = '';
      slot.style.border = 'none';
      const ins = document.createElement('ins');
      ins.className = 'adsbygoogle';
      ins.style.display = 'block';
      ins.setAttribute('data-ad-client', data.adsenseClient);
      ins.setAttribute('data-ad-slot', data.adsenseSlot);
      ins.setAttribute('data-ad-format', 'auto');
      ins.setAttribute('data-full-width-responsive', 'true');
      slot.appendChild(ins);
      const s = document.createElement('script');
      s.async = true;
      s.src = 'https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js';
      s.setAttribute('data-ad-client', data.adsenseClient);
      document.head.appendChild(s);
      const push = document.createElement('script');
      push.textContent = '(adsbygoogle = window.adsbygoogle || []).push({});';
      slot.appendChild(push);
    }
  } catch (e) { /* 一覧が取れなくても発車標は表示する */ }
  refresh();
  setInterval(refresh, 20000);
}

init();
