'use strict';

const params = new URLSearchParams(location.search);
let currentStop = params.get('stop') || null;
let stops = [];
let lastGroups = [];
let lastEnded = [];
let lastSuspended = [];
let routeFilterName = null;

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

const AREA_ORDER = ['東京・新橋・品川', '湾岸（豊洲・有明・晴海）', '深川・門前仲町・錦糸町', '浅草', '葛西・臨海・船堀', '渋谷・池袋・王子・巣鴨', 'その他'];
const AREA_COLORS = { '東京・新橋・品川': '#ffb000', '湾岸（豊洲・有明・晴海）': '#38e1ff', '深川・門前仲町・錦糸町': '#3dff6e', '浅草': '#ff8ac2', '葛西・臨海・船堀': '#c792ff', '渋谷・池袋・王子・巣鴨': '#ffa040', 'その他': '#9aa0a8' };

function renderTabs(filter = '') {
  const nav = document.getElementById('stopTabs');
  nav.innerHTML = '';
  const q = String(filter || '').trim();
  for (const area of AREA_ORDER) {
    const inArea = stops.filter((s) => (s.area || 'その他') === area && (!q || s.name.includes(q)));
    if (inArea.length === 0) continue;
    const group = document.createElement('div');
    group.className = 'tab-group';
    const label = document.createElement('div');
    label.className = 'tab-group-name';
    label.style.setProperty('--ac', AREA_COLORS[area] || AREA_COLORS['その他']);
    label.textContent = area;
    group.appendChild(label);
    const row = document.createElement('div');
    row.className = 'tab-row';
    for (const s of inArea) {
      const a = document.createElement('a');
      a.href = `/board?stop=${encodeURIComponent(s.slug)}`;
      a.textContent = s.name;
      if (s.slug === currentStop) a.className = 'active';
      row.appendChild(a);
    }
    group.appendChild(row);
    nav.appendChild(group);
  }
  if (!nav.children.length) {
    nav.innerHTML = '<div class="tab-none">該当する停留所がありません</div>';
  }
}

// 車両表示ラベル：営業所記号があれば「S-M453」形式、無ければ車番のみ
function vehLabel(id, info) {
  return info && info.symbol ? `${info.symbol}-${id}` : id;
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
    status = `<span class="status led glow-cyan">${esc(first.status)}</span>`;
  }
  let countdown;
  if (first.minutes <= 0) {
    countdown = `<span class="countdown led glow-red blink">まもなく発車</span>`;
  } else if (first.minutes <= 2) {
    countdown = `<span class="countdown led glow-red blink">あと${first.minutes}分</span>`;
  } else {
    countdown = `<span class="countdown led glow-cyan">あと${first.minutes}分</span>`;
  }
  const delay = first.delayMin ? `<span class="delay led glow-orange">約${first.delayMin}分遅れ（推定）</span>` : '';
  const lastBadge = first.isLast ? '<span class="last-badge">最終</span>' : '';
  const veh = first.vehicleId
    ? `<span class="vehicle">車両 ${esc(vehLabel(first.vehicleId, first.vehicleInfo))}${first.vehicleInfo ? `（${esc(first.vehicleInfo.model)}）` : ''}</span>`
    : (first.vehicleEstimateId ? `<span class="vehicle-est">車両 ${esc(vehLabel(first.vehicleEstimateId, first.vehicleEstimateInfo))}${first.vehicleEstimateInfo ? `（${esc(first.vehicleEstimateInfo.model)}）` : ''}（折り返し推定）</span>` : '');
  const nexts = deps.slice(1).map(d => {
    const v = d.vehicleId
      ? `<span class="nv">${esc(vehLabel(d.vehicleId, d.vehicleInfo))}</span>`
      : (d.vehicleEstimateId ? `<span class="nv est">${esc(vehLabel(d.vehicleEstimateId, d.vehicleEstimateInfo))} 推定</span>` : '');
    const lb = d.isLast ? '<span class="last-badge sm">最終</span>' : '';
    // 充当車両が運行中（GTFS-RTで追跡可能）な便には「あと○つ前／バス到着」を常時表示する。
    // 推定車両の便には付けない（実車両の位置と誤認させないため）。未運行の便は status 自体が無い。
    const st = (d.vehicleId && d.status)
      ? `<span class="nst${d.statusKind === 'at-stop' ? ' at-stop' : ''}">${esc(d.status)}</span>`
      : '';
    return `<span class="next-item dep-click" data-trip="${esc(d.tripId || '')}" data-stop="${esc(d.stopId || '')}" title="停留所一覧を表示"><span class="led glow-amber">${fmtTime(d.time)}</span>${lb}${st}${v}</span>`;
  }).join('');
  const nextRow = nexts ? `<div class="next-times"><span class="label">つぎ</span>${nexts}</div>` : '';
  const platform = g.platform ? `<span class="platform">${esc(g.platform)}</span>` : '';
  return `<div class="led-line">
    <div class="row1">
      <span class="route-chip" style="${chipStyle}">${esc(g.route)}</span>
      <span class="headsign led glow-white"><span class="hs-name">${esc(g.headsign)}</span><small class="hs-yuki">ゆき</small></span>
      ${platform}
    </div>
    <div class="row2"><span class="first-time led glow-amber dep-click" data-trip="${esc(first.tripId || '')}" data-stop="${esc(first.stopId || '')}" title="停留所一覧を表示">${fmtTime(first.time)}</span>${lastBadge}${countdown}${status}${delay}</div>
    ${veh ? `<div class="row-veh">${veh}</div>` : ''}
    ${nextRow}
  </div>`;
}

function chipStyleFor(route, routeColorValue, routeTextColorValue) {
  const color = routeColorValue || routeColor(route);
  const textColor = routeTextColorValue || '#000';
  // 都05-1 は実物のフルカラーLEDと同様に「枠線のみ」で表示する
  return route === '都０５－１'
    ? `background:transparent;border:2px solid ${color};color:${color}`
    : `background:${color};color:${textColor}`;
}

// 運行終了グループの行（最終便の時刻つき、控えめな表示）
function endedHtml(g) {
  const chipStyle = chipStyleFor(g.route, g.routeColor, g.routeTextColor);
  const platform = g.platform ? `<span class="platform">${esc(g.platform)}</span>` : '';
  const last = g.lastTime ? `（最終 ${fmtTime(g.lastTime)}）` : '';
  return `<div class="led-line ended">
    <div class="row1">
      <span class="route-chip" style="${chipStyle}">${esc(g.route)}</span>
      <span class="headsign led"><span class="hs-name">${esc(g.headsign)}</span><small class="hs-yuki">ゆき</small></span>
      ${platform}
    </div>
    <div class="ended-msg">本日の運行は終了しました${last}</div>
  </div>`;
}

// 本日運休グループの行
function suspendedHtml(g) {
  const chipStyle = chipStyleFor(g.route, g.routeColor, g.routeTextColor);
  const platform = g.platform ? `<span class="platform">${esc(g.platform)}</span>` : '';
  return `<div class="led-line suspended">
    <div class="row1">
      <span class="route-chip" style="${chipStyle}">${esc(g.route)}</span>
      <span class="headsign led"><span class="hs-name">${esc(g.headsign)}</span><small class="hs-yuki">ゆき</small></span>
      ${platform}
    </div>
    <div class="ended-msg">本日は運休しています</div>
  </div>`;
}

// 系統フィルタチップ行（「すべて」＋この停留所を通る系統）。取得済みデータに対して絞り込む
function renderRouteFilter() {
  const wrap = document.getElementById('routeFilter');
  if (!wrap) return;
  wrap.innerHTML = '';
  // 運行中・運行終了・本日運休のすべてを対象に系統を集める
  const allGroupsList = [...lastGroups, ...lastEnded, ...lastSuspended];
  if (new Set(allGroupsList.map((g) => g.route)).size <= 1) return; // 1系統しかなければ絞り込みは不要
  const label = document.createElement('span');
  label.className = 'rf-label';
  label.textContent = '系統で絞る：';
  wrap.appendChild(label);
  const all = document.createElement('button');
  all.type = 'button';
  all.className = 'rf-all' + (routeFilterName ? '' : ' rf-active');
  all.textContent = 'すべて';
  all.addEventListener('click', () => { routeFilterName = null; renderRouteFilter(); renderBoard(); });
  wrap.appendChild(all);
  const seen = new Set();
  for (const g of allGroupsList) {
    if (seen.has(g.route)) continue;
    seen.add(g.route);
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'route-chip rf-chip' + (routeFilterName === g.route ? ' rf-active' : '');
    b.style.cssText = chipStyleFor(g.route, g.routeColor, g.routeTextColor);
    b.textContent = g.route;
    b.addEventListener('click', () => {
      routeFilterName = routeFilterName === g.route ? null : g.route;
      renderRouteFilter();
      renderBoard();
    });
    wrap.appendChild(b);
  }
}

function renderBoard() {
  const board = document.getElementById('board');
  const match = (g) => !routeFilterName || g.route === routeFilterName;
  const active = lastGroups.filter(match);
  const ended = lastEnded.filter(match);
  const suspended = lastSuspended.filter(match);
  if (!active.length && !ended.length && !suspended.length) {
    board.innerHTML = routeFilterName
      ? '<div class="empty led glow-amber">この系統の発車はもうありません</div>'
      : '<div class="empty led glow-amber">本日の運行は終了しました</div>';
    return;
  }
  let html = active.map(lineHtml).join('');
  if (ended.length) html += '<div class="board-section-title">運行終了</div>' + ended.map(endedHtml).join('');
  if (suspended.length) html += '<div class="board-section-title">本日運休</div>' + suspended.map(suspendedHtml).join('');
  board.innerHTML = html;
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
    lastGroups = data.groups || [];
    lastEnded = data.endedGroups || [];
    lastSuspended = data.suspendedGroups || [];
    // 絞り込み中の系統が新しいデータに無くなっていたら解除する
    if (routeFilterName && ![...lastGroups, ...lastEnded, ...lastSuspended].some((g) => g.route === routeFilterName)) routeFilterName = null;
    renderRouteFilter();
    renderBoard();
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
    const search = document.getElementById('stopSearch');
    if (search) search.addEventListener('input', () => renderTabs(search.value));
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

// ===== 便詳細（停車停留所・到着予定・充当車両） =====
function ensureTripModal() {
  let m = document.getElementById('tripModal');
  if (m) return m;
  m = document.createElement('div');
  m.id = 'tripModal';
  m.className = 'trip-modal';
  m.innerHTML = '<div class="trip-panel"><button class="trip-close" aria-label="閉じる">×</button><div class="trip-body"></div></div>';
  m.addEventListener('click', (e) => { if (e.target === m) m.classList.remove('open'); });
  m.querySelector('.trip-close').addEventListener('click', () => m.classList.remove('open'));
  document.body.appendChild(m);
  return m;
}

async function showTrip(tripId, fromStopId) {
  if (!tripId) return;
  const m = ensureTripModal();
  const body = m.querySelector('.trip-body');
  body.innerHTML = '<div class="trip-loading">読み込み中…</div>';
  m.classList.add('open');
  try {
    const res = await fetch(`/api/trip?tripId=${encodeURIComponent(tripId)}&stopId=${encodeURIComponent(fromStopId || '')}`);
    if (!res.ok) throw new Error('api error');
    const d = await res.json();
    const color = d.routeColor || '#666';
    const textColor = d.routeTextColor || '#fff';
    const chipStyle = d.route === '都０５－１'
      ? `background:transparent;border:2px solid ${color};color:${color}`
      : `background:${color};color:${textColor}`;
    const veh = d.vehicleId
      ? `<div class="trip-vehicle">充当車両：<strong>${esc(vehLabel(d.vehicleId, d.vehicleInfo))}</strong>${d.vehicleInfo ? `（${esc(d.vehicleInfo.model)}）` : ''}（運行中）</div>`
      : (d.vehicleEstimateId
        ? `<div class="trip-vehicle">充当車両：<strong>${esc(vehLabel(d.vehicleEstimateId, d.vehicleEstimateInfo))}</strong>${d.vehicleEstimateInfo ? `（${esc(d.vehicleEstimateInfo.model)}）` : ''}（折り返し推定 ※到着した車両がそのまま発車する可能性からの推定で、確定ではありません）</div>`
        : '<div class="trip-vehicle">充当車両：運行開始後に分かります</div>');
    let startIdx = 0;
    if (fromStopId) {
      const i = d.stops.findIndex((s) => s.stopId === fromStopId);
      if (i >= 0) startIdx = i;
    }
    const rows = d.stops.slice(startIdx).map((s, i, arr) => {
      const last = i === arr.length - 1;
      const t = last ? s.arr : s.dep;
      const mark = i === 0 ? '<span class="trip-mark here">この停留所</span>' : (last ? '<span class="trip-mark">終点</span>' : '');
      return `<div class="trip-row${i === 0 ? ' is-here' : ''}"><span class="trip-time led glow-amber">${fmtTime(t)}</span><span class="trip-name">${esc(s.name)}</span>${mark}</div>`;
    }).join('');
    body.innerHTML = `
      <div class="trip-head">
        <span class="route-chip" style="${chipStyle}">${esc(d.route)}</span>
        <span class="headsign led glow-white">${esc(d.headsign)}<small style="font-size:.6em"> ゆき</small></span>
      </div>
      ${veh}
      ${d.isLast ? '<div class="trip-last">この便は本日の最終バスです</div>' : ''}
      <div class="trip-list">${rows}</div>
      <div class="trip-note">時刻は時刻表上の予定です（遅れは反映されません）。</div>`;
  } catch (e) {
    body.innerHTML = '<div class="trip-loading">情報を取得できませんでした。</div>';
  }
}

document.addEventListener('click', (e) => {
  const t = e.target.closest('.dep-click');
  if (t) showTrip(t.getAttribute('data-trip'), t.getAttribute('data-stop'));
});

init();
