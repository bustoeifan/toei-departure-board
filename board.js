'use strict';

const params = new URLSearchParams(location.search);
const currentOp = params.get('op') || 'toei';
const OPERATOR_NAMES = { toei: '都営バス', yokohama: '横浜市営バス', seibu: '西武バス', kawasaki: '川崎市バス', rinko: '川崎鶴見臨港バス', keio: '京王バス', kanto: '関東バス' };
const operatorName = OPERATOR_NAMES[currentOp] || '都営バス';
function opQuery(extra) {
  const q = new URLSearchParams(extra || {});
  if (currentOp !== 'toei') q.set('op', currentOp);
  const str = q.toString();
  return str ? `?${str}` : '';
}
function boardUrl(stop) {
  return `/board${opQuery({ stop })}`;
}
let currentStop = params.get('stop') || null;
let stops = [];
let lastGroups = [];
let lastEnded = [];
let lastSuspended = [];
let lastBusGroups = []; // /api/departures の lastGroups（本日の最終バス）
let lastStopName = '';
let routeFilterName = null;
// 方向フィルタ（フォーム要望対応）：'all' | '0'（上り） | '1'（下り）
// URLパラメータ dir を優先し、無ければ localStorage の前回選択を使う
let directionFilter = (() => {
  const d = params.get('dir');
  if (d === '0' || d === '1') return d;
  try {
    const saved = localStorage.getItem('directionFilter');
    if (saved === '0' || saved === '1') return saved;
  } catch (e) { /* localStorage不可環境では全て表示 */ }
  return 'all';
})();
// 方向不明（循環系統など direction=''）のグループは、上り/下り選択時も表示する
function directionMatch(g) {
  return directionFilter === 'all' || !g.direction || g.direction === directionFilter;
}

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

const AREA_ORDER = ['東京・新橋・品川', '湾岸（豊洲・有明・晴海）', '深川・門前仲町・錦糸町', '浅草・上野・北千住', '葛西・小岩・新小岩・金町', '渋谷・新宿・目黒', '池袋・王子・巣鴨・春日', 'その他'];
const AREA_COLORS = { '東京・新橋・品川': '#ffb000', '湾岸（豊洲・有明・晴海）': '#38e1ff', '深川・門前仲町・錦糸町': '#3dff6e', '浅草・上野・北千住': '#ff8ac2', '葛西・小岩・新小岩・金町': '#c792ff', '渋谷・新宿・目黒': '#ffa040', '池袋・王子・巣鴨・春日': '#7ee787', 'その他': '#9aa0a8' };

function renderTabs(filter = '') {
  const nav = document.getElementById('stopTabs');
  nav.innerHTML = '';
  const q = String(filter || '').trim();
  if (currentOp !== 'toei') {
    const group = document.createElement('div');
    group.className = 'tab-group';
    const label = document.createElement('div');
    label.className = 'tab-group-name';
    label.textContent = `${operatorName} 主要停留所`;
    group.appendChild(label);
    const row = document.createElement('div');
    row.className = 'tab-row';
    for (const s of stops.filter((x) => !q || x.name.includes(q))) {
      const a = document.createElement('a');
      a.href = boardUrl(s.slug);
      a.textContent = s.name;
      if (s.slug === currentStop) a.className = 'active';
      row.appendChild(a);
    }
    group.appendChild(row);
    nav.appendChild(group);
    return;
  }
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

// ハイブリッド細分：エルハイ旧(QQG/QSG-LV)／エルハイ新(2SG-LV)／ブルハイ(HU8J・HL2A・連節KX525)
function hybridBadge(model, maker) {
  if (/^(QQG|QSG)-/.test(model) && model.includes('LV')) return { cls: 'eruhai-old', label: 'HYBRID エルハイ（旧）' };
  if (model.startsWith('2SG-') && model.includes('HL2A')) {
    return maker === '日野'
      ? { cls: 'buruhai-new', label: 'HYBRID ブルハイ（新）' }
      : { cls: 'eruhai-new', label: 'HYBRID エルハイ（新）' };
  }
  if (model.startsWith('2SG-') && model.includes('LV')) return { cls: 'eruhai-new', label: 'HYBRID エルハイ（新）' };
  if (model.includes('KX525')) return { cls: 'buruhai-new', label: 'HYBRID ブルハイ（新）' };
  if (model.includes('HU8J')) return { cls: 'buruhai', label: 'HYBRID ブルハイ（旧）' };
  return null;
}
// 車両種別バッジ：ラッピング／水素（燃料電池）／EV／スカニアを明記する
function vehBadges(info) {
  if (!info) return '';
  const model = info.model || '';
  const badges = [];
  if (info.year === 2026 || info.era === 'new') badges.push(`<span class="veh-badge badge-new"${info.eraEstimated ? ' title="型式からの推定"' : ''}>✨ 新車</span>`);
  if ((info.year && info.year <= 2014) || info.era === 'veteran') badges.push(`<span class="veh-badge badge-veteran"${info.eraEstimated ? ' title="型式からの推定"' : ''}>🕰 古参車</span>`);
  if (info.note) badges.push(`<span class="veh-badge badge-note">⭐ ${esc(info.note)}</span>`);
  if (info.makusha) badges.push('<span class="veh-badge badge-makusha">▭ 幕車</span>');
  if (model.includes('LV234Q3')) badges.push('<span class="veh-badge badge-lv234q3">Q尺LV234</span>');
  if (info.hydrogen || model.includes('MUM') || model.includes('YV828') || model.includes('ZBC-LV828')) badges.push('<span class="veh-badge h2">H₂ 水素（燃料電池）</span>');
  if (info.ev || info.maker === 'BYD' || info.maker === 'アルファバス' || info.maker === 'EVモーターズ・ジャパン' || model.startsWith('ZAC-')) badges.push('<span class="veh-badge ev">⚡ EV</span>');
  if (model.includes('NB4X2')) badges.push('<span class="veh-badge scania">◆ スカニア</span>');
  const hb = hybridBadge(model, info.maker); if (hb) badges.push(`<span class="veh-badge ${hb.cls}">${hb.label}</span>`); else if (info.hybrid || model.includes('LX525')) badges.push('<span class="veh-badge hybrid-generic">HYBRID</span>');
  if (info.articulated || model.includes('KX525') || model.includes('LX525')) badges.push('<span class="veh-badge badge-articulated">連節バス</span>');
  const wrap = info.wrap || '';
  if (wrap && wrap !== 'EVバス' && wrap !== '燃料電池バス') {
    badges.push(`<span class="veh-badge wrap">🎨 ラッピング：${esc(wrap)}</span>`);
  }
  return badges.join('');
}
// 共有画像用テキスト版
function vehBadgeText(info) {
  if (!info) return '';
  const model = info.model || '';
  const parts = [];
  if (info.year === 2026 || info.era === 'new') parts.push('新車');
  if ((info.year && info.year <= 2014) || info.era === 'veteran') parts.push('古参車');
  if (info.note) parts.push(info.note);
  if (info.makusha) parts.push('幕車');
  if (model.includes('LV234Q3')) parts.push('Q尺LV234');
  if (info.hydrogen || model.includes('MUM') || model.includes('YV828') || model.includes('ZBC-LV828')) parts.push('水素');
  if (info.ev || info.maker === 'BYD' || info.maker === 'アルファバス' || info.maker === 'EVモーターズ・ジャパン' || model.startsWith('ZAC-')) parts.push('EV');
  if (model.includes('NB4X2')) parts.push('スカニア');
  const hb = hybridBadge(model, info.maker); if (hb) parts.push(hb.label); else if (info.hybrid || model.includes('LX525')) parts.push('HYBRID');
  if (info.articulated || model.includes('KX525') || model.includes('LX525')) parts.push('連節バス');
  const wrap = info.wrap || '';
  if (wrap && wrap !== 'EVバス' && wrap !== '燃料電池バス') parts.push(`ラッピング：${wrap}`);
  return parts.length ? `［${parts.join('・')}］` : '';
}

// のりば番号バッジ（GTFS platform_code がある場合のみ。公式発車案内の黄色バッジ風）
function platformBadge(code) {
  return code ? `<span class="platform-badge" title="のりば ${esc(code)}">${esc(code)}</span>` : '';
}

// 1便分の行：時刻（クリックで便詳細）＋のりばバッジ＋車両（S-M453（型式）形式、推定は明示）
// ＋最終バッジ＋接近状況。先頭便にはカウントダウン・遅れ推定も付ける。
function depRowHtml(d, isFirst, platformCode) {
  const photo = (d.vehicleInfo && d.vehicleInfo.photo) || (d.vehicleEstimateInfo && d.vehicleEstimateInfo.photo);
  const photoPost = (d.vehicleInfo && d.vehicleInfo.photoPost) || (d.vehicleEstimateInfo && d.vehicleEstimateInfo.photoPost);
  const photoHtml = photo ? `<a class="dep-photo" href="${esc(photoPost||photo)}" target="_blank" rel="noopener"><img src="${esc(photo)}" alt="車両写真" loading="lazy"></a>` : '';
  const veh = d.vehicleId
    ? `<span class="dep-veh">車両 ${esc(vehLabel(d.vehicleId, d.vehicleInfo))}${d.vehicleInfo && d.vehicleInfo.model ? `（${esc(d.vehicleInfo.model)}）` : ''}${vehBadges(d.vehicleInfo)}</span>`
    : (d.vehicleEstimateId
      ? `<span class="dep-veh est">車両 ${esc(vehLabel(d.vehicleEstimateId, d.vehicleEstimateInfo))}${d.vehicleEstimateInfo && d.vehicleEstimateInfo.model ? `（${esc(d.vehicleEstimateInfo.model)}）` : ''}（折り返し推定）${vehBadges(d.vehicleEstimateInfo)}</span>`
      : '');
  const lastBadge = d.isLast ? '<span class="last-badge sm">最終</span>' : '';
  // 接近状況は充当車両が運行中（GTFS-RTで追跡可能）な便にのみ表示する（推定車両には付けない）
  let status = '';
  if (d.vehicleId && d.status) {
    status = `<span class="dep-status${d.statusKind === 'at-stop' ? ' at-stop' : ''}">${esc(d.status)}</span>`;
  }
  let extra = '';
  if (isFirst) {
    let countdown;
    if (d.minutes <= 0) countdown = '<span class="countdown led glow-red blink">まもなく発車</span>';
    else if (d.minutes <= 2) countdown = `<span class="countdown led glow-red blink">あと${d.minutes}分</span>`;
    else countdown = `<span class="countdown led glow-cyan">あと${d.minutes}分</span>`;
    extra = countdown;
  }
  if (d.delayMin) extra += `<span class="delay led glow-orange">約${d.delayMin}分遅れ${d.delayActual ? '' : '（推定）'}</span>`;
  const expected = d.delayMin && d.expectedTime
    ? `<span class="dep-expected" title="遅延後の見込み時刻">→ ${fmtTime(d.expectedTime)}見込み</span>`
    : '';
  return `<div class="dep-row${isFirst ? ' is-first' : ''}">
    <span class="dep-time led glow-amber dep-click" data-trip="${esc(d.tripId || '')}" data-stop="${esc(d.stopId || '')}" title="停留所一覧を表示">${fmtTime(d.scheduledTime || d.time)}</span>${expected}
    ${platformBadge(platformCode)}${lastBadge}${status}${extra}
    ${veh ? `<span class="dep-veh-wrap">${photoHtml}${veh}</span>` : ''}
  </div>`;
}

// 系統＋行き先ごとのブロック（公式の停留所発車案内表示風：左に系統色の帯、
// 行き先を大きく、発車時刻を最大5本）。経由はGTFSに情報が無いため表示しない。
function lineHtml(g) {
  const deps = g.departures || [];
  if (deps.length === 0) return '';
  const color = g.routeColor || routeColor(g.route);
  const chipStyle = chipStyleFor(g.route, g.routeColor, g.routeTextColor);
  const rows = deps.map((d, i) => depRowHtml(d, i === 0, g.platformCode)).join('');
  const delayBadge = g.delayMin > 0
    ? `<span class="delay-badge">約${esc(Math.round(g.delayMin))}分遅れ${g.delayActual ? '' : '（推定）'}</span>`
    : '';
  return `<div class="led-block" style="--rc:${esc(color)}">
    <div class="block-head">
      ${routeChipHtml(g.route, chipStyle)}
      <span class="headsign led glow-white"><span class="hs-name">${esc(g.headsign)}</span><small class="hs-yuki">ゆき</small>${g.headsignEn?`<span class="hs-en">${esc(g.headsignEn)}</span>`:''}</span>
      ${delayBadge}
      ${platformBadge(g.platformCode)}
    </div>
    <div class="dep-list">${rows}</div>
  </div>`;
}

function chipStyleFor(route, routeColorValue, routeTextColorValue) {
  const color = routeColorValue || routeColor(route);
  // 横浜市営バス実物LED再現：黒地に黄色（アンバー）文字。あかいくつは赤文字。
  if (currentOp === 'yokohama') {
    return `background:#050505;border:2px solid ${color};color:${color};text-shadow:0 0 6px ${color}`;
  }
  const textColor = routeTextColorValue || '#000';
  // 都05-1 は実物のフルカラーLEDと同様に「枠線のみ」で表示する
  return route === '都０５－１'
    ? `background:transparent;border:2px solid ${color};color:${color}`
    : `background:${color};color:${textColor}`;
}

// 系統チップ（系統ページへのリンク。都営・横浜市営共通）
function routeChipHtml(route, chipStyle) {
  return `<a class="route-chip route-chip-link" style="${chipStyle}" href="/route.html${opQuery({ route })}" title="${esc(route)} 系統ページ">${esc(route)}</a>`;
}

// 運行終了グループのブロック（最終便の時刻つき、控えめな表示）
function endedHtml(g) {
  const chipStyle = chipStyleFor(g.route, g.routeColor, g.routeTextColor);
  const last = g.lastTime
    ? `（最終 ${fmtTime(g.lastTime)}${g.delayMin && g.lastExpectedTime ? ` → ${fmtTime(g.lastExpectedTime)}見込み・約${g.delayMin}分遅れ${g.delayActual ? '' : '（推定）'}` : ''}）`
    : '';
  return `<div class="led-block ended" style="--rc:${esc(g.routeColor || '#555')}">
    <div class="block-head">
      ${routeChipHtml(g.route, chipStyle)}
      <span class="headsign led"><span class="hs-name">${esc(g.headsign)}</span><small class="hs-yuki">ゆき</small>${g.headsignEn?`<span class="hs-en">${esc(g.headsignEn)}</span>`:''}</span>
      ${platformBadge(g.platformCode)}
    </div>
    <div class="ended-msg">本日の運行は終了しました${last}</div>
  </div>`;
}

// 本日運休グループのブロック
function suspendedHtml(g) {
  const chipStyle = chipStyleFor(g.route, g.routeColor, g.routeTextColor);
  return `<div class="led-block suspended" style="--rc:${esc(g.routeColor || '#555')}">
    <div class="block-head">
      ${routeChipHtml(g.route, chipStyle)}
      <span class="headsign led"><span class="hs-name">${esc(g.headsign)}</span><small class="hs-yuki">ゆき</small>${g.headsignEn?`<span class="hs-en">${esc(g.headsignEn)}</span>`:''}</span>
      ${platformBadge(g.platformCode)}
    </div>
    <div class="ended-msg">本日は運休しています</div>
  </div>`;
}

// 方向フィルタ（全て／上り／下り）。系統フィルタと併用でき、自動更新でも維持される
function renderDirectionFilter() {
  const wrap = document.getElementById('directionFilter');
  if (!wrap) return;
  wrap.innerHTML = '';
  const label = document.createElement('span');
  label.className = 'rf-label';
  label.textContent = '方向で絞る：';
  wrap.appendChild(label);
  for (const [value, text] of [['all', '全て'], ['0', '上りのみ'], ['1', '下りのみ']]) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'rf-all' + (directionFilter === value ? ' rf-active' : '');
    b.textContent = text;
    b.addEventListener('click', () => {
      directionFilter = value;
      try { localStorage.setItem('directionFilter', value); } catch (e) { /* 保存不可でも表示は切替 */ }
      const url = new URL(location.href);
      if (value === 'all') url.searchParams.delete('dir');
      else url.searchParams.set('dir', value);
      history.replaceState(null, '', url);
      renderDirectionFilter();
      renderBoard();
      renderLastBus();
    });
    wrap.appendChild(b);
  }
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
  all.addEventListener('click', () => { routeFilterName = null; renderRouteFilter(); renderBoard(); renderLastBus(); });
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
      renderLastBus();
    });
    wrap.appendChild(b);
  }
}

function renderBoard() {
  const board = document.getElementById('board');
  const match = (g) => (!routeFilterName || g.route === routeFilterName) && directionMatch(g);
  const active = lastGroups.filter(match);
  const ended = lastEnded.filter(match);
  const suspended = lastSuspended.filter(match);
  if (!active.length && !ended.length && !suspended.length) {
    board.innerHTML = (routeFilterName || directionFilter !== 'all')
      ? '<div class="empty led glow-amber">条件に合う発車はもうありません</div>'
      : '<div class="empty led glow-amber">本日の運行は終了しました</div>';
    return;
  }
  let html = '';
  if (active.length) html += '<div class="board-grid">' + active.map(lineHtml).join('') + '</div>';
  if (ended.length) html += '<div class="board-section-title">運行終了</div><div class="board-grid">' + ended.map(endedHtml).join('') + '</div>';
  if (suspended.length) html += '<div class="board-section-title">本日運休</div><div class="board-grid">' + suspended.map(suspendedHtml).join('') + '</div>';
  board.innerHTML = html;
}

// 本日の最終バス案内（lastGroups）。系統・行先ごとの最終時刻と残り時間／終了を表示する
function renderLastBus() {
  const sec = document.getElementById('lastBusSection');
  const list = document.getElementById('lastBusList');
  const count = document.getElementById('lastBusCount');
  if (!sec || !list) return;
  const filtered = lastBusGroups.filter((g) =>
    (!routeFilterName || g.route === routeFilterName) && directionMatch(g));
  if (!filtered.length) { sec.hidden = true; list.innerHTML = ''; return; }
  sec.hidden = false;
  if (count) count.textContent = `（${filtered.length}件）`;
  list.innerHTML = filtered.map((g) => {
    const chipStyle = chipStyleFor(g.route, g.routeColor, g.routeTextColor);
    const ended = !!g.ended;
    let until;
    if (ended) until = '終了';
    else if (typeof g.minutesUntil === 'number' && g.minutesUntil < 0) until = '遅れて運行中';
    else if (g.minutesUntil === 0) until = 'まもなく発車';
    else if (typeof g.minutesUntil === 'number') until = `あと${Math.round(g.minutesUntil)}分`;
    else until = '';
    return `<div class="last-bus-row${ended ? ' is-ended' : ''}">
      ${routeChipHtml(g.route, chipStyle)}
      <span class="lb-headsign">${esc(g.headsign)}<small>ゆき</small></span>
      ${platformBadge(g.platformCode)}
      <span class="lb-time led glow-amber">${g.lastTime ? fmtTime(g.lastTime) : '--:--'}</span>${g.delayMin && g.lastExpectedTime ? `<span class="dep-expected">→ ${fmtTime(g.lastExpectedTime)}見込み・約${esc(g.delayMin)}分遅れ${g.delayActual ? '' : '（推定）'}</span>` : ''}
      <span class="lb-until">${esc(until)}</span>
    </div>`;
  }).join('');
}

// ===== 停留所・系統の検索候補（/api/search、全停留所対応） =====
function initSearchSuggest(input) {
  const box = document.getElementById('searchSuggest');
  if (!input || !box) return;
  let timer = null;
  let seq = 0;
  function hide() { box.hidden = true; box.innerHTML = ''; }
  function renderSuggest(d) {
    box.innerHTML = '';
    const stopsList = (d && d.stops) || [];
    const routes = (d && d.routes) || [];
    if (!stopsList.length && !routes.length) {
      box.innerHTML = '<div class="suggest-empty">該当する停留所・系統がありません</div>';
      box.hidden = false;
      return;
    }
    if (stopsList.length) {
      const t = document.createElement('div');
      t.className = 'suggest-title';
      t.textContent = '停留所';
      box.appendChild(t);
      for (const st of stopsList) {
        const a = document.createElement('a');
        a.className = 'suggest-item';
        a.href = boardUrl(st.slug || st.id);
        const head = document.createElement('div');
        const nm = document.createElement('span');
        nm.className = 'sg-name';
        nm.textContent = st.name || '';
        head.appendChild(nm);
        if (st.kana) {
          const kana = document.createElement('span');
          kana.className = 'sg-kana';
          kana.textContent = st.kana;
          head.appendChild(kana);
        }
        a.appendChild(head);
        const routeNames = (st.routes || []).map(r => (typeof r === 'string' ? r : (r && r.route))).filter(Boolean);
        if (routeNames.length) {
          const row = document.createElement('div');
          row.className = 'sg-routes';
          for (const rn of routeNames.slice(0, 8)) {
            const tag = document.createElement('span');
            tag.className = 'sg-route-tag';
            tag.textContent = rn;
            row.appendChild(tag);
          }
          if (routeNames.length > 8) {
            const more = document.createElement('span');
            more.className = 'sg-more';
            more.textContent = `ほか${routeNames.length - 8}系統`;
            row.appendChild(more);
          }
          a.appendChild(row);
        }
        box.appendChild(a);
      }
    }
    if (routes.length) {
      const t = document.createElement('div');
      t.className = 'suggest-title';
      t.textContent = '系統';
      box.appendChild(t);
      for (const r of routes) {
        const a = document.createElement('a');
        a.className = 'suggest-item';
        a.href = `/route.html${opQuery({ route: r.route })}`;
        const chip = document.createElement('span');
        chip.className = 'route-chip';
        chip.style.cssText = chipStyleFor(r.route, r.routeColor, r.routeTextColor);
        chip.textContent = r.route;
        a.appendChild(chip);
        const offices = (r.offices || []).map(o => o && o.name).filter(Boolean)
          .map(n => (n.endsWith('営業所') ? n : `${n}営業所`));
        if (offices.length) {
          const off = document.createElement('span');
          off.className = 'sg-offices';
          off.textContent = offices.join('・');
          a.appendChild(off);
        }
        box.appendChild(a);
      }
    }
    box.hidden = false;
  }
  input.addEventListener('input', () => {
    const q = input.value.trim();
    clearTimeout(timer);
    if (!q) { seq++; hide(); return; }
    timer = setTimeout(() => {
      const mySeq = ++seq;
      fetch(`/api/search${opQuery({ q, limit: 12 })}`)
        .then(r => (r.ok ? r.json() : null))
        .then(d => { if (mySeq === seq && d) renderSuggest(d); })
        .catch(() => { if (mySeq === seq) hide(); });
    }, 200);
  });
  input.addEventListener('keydown', (e) => { if (e.key === 'Escape') hide(); });
  document.addEventListener('click', (e) => {
    if (!box.hidden && !e.target.closest('.search-wrap')) hide();
  });
}

// ===== 共有画像生成（Canvas） =====
// 表示中の groups（最大6系統・各直近3本）から発車標画像を描き、
// navigator.share（ファイル共有対応時）または PNG ダウンロードで渡す。
function roundRectPath(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

async function drawShareImage() {
  const groups = lastGroups.slice(0, 6);
  const W = 1080;
  const PAD = 48;
  const HEAD_H = 196;
  const GROUP_HEAD_H = 72;
  const DEP_H = 58;
  const FOOT_H = 150;
  let H = HEAD_H + FOOT_H;
  for (const g of groups) H += GROUP_HEAD_H + Math.min((g.departures || []).length, 3) * DEP_H + 18;
  if (!groups.length) H += 90;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  const LED = '"DotGothic16", "Hiragino Kaku Gothic ProN", sans-serif';
  const SANS = '"Hiragino Kaku Gothic ProN", "Noto Sans JP", sans-serif';
  try { await document.fonts.load(`40px "DotGothic16"`); } catch (e) { /* 使えなければ sans-serif で描く */ }

  ctx.fillStyle = '#050506';
  ctx.fillRect(0, 0, W, H);

  // ヘッダー：停留所名と現在時刻
  const now = new Date();
  const nowText = `${now.getFullYear()}/${now.getMonth() + 1}/${now.getDate()} `
    + `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#f8f8f2';
  ctx.font = `56px ${LED}`;
  ctx.fillText(lastStopName || `${operatorName}発車標`, PAD, 72, W - PAD * 2 - 300);
  ctx.fillStyle = '#ffb000';
  ctx.font = `40px ${LED}`;
  ctx.textAlign = 'right';
  ctx.fillText(nowText, W - PAD, 72);
  ctx.textAlign = 'left';
  ctx.fillStyle = '#9aa0a8';
  ctx.font = `26px ${SANS}`;
  ctx.fillText(`${operatorName} リアルタイム発車案内`, PAD, 140);
  ctx.strokeStyle = '#2c2c34';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(PAD, HEAD_H - 24);
  ctx.lineTo(W - PAD, HEAD_H - 24);
  ctx.stroke();

  let y = HEAD_H;
  if (!groups.length) {
    ctx.fillStyle = '#ffb000';
    ctx.font = `36px ${LED}`;
    ctx.fillText('本日の運行は終了しました', PAD, y + 45);
    y += 90;
  }
  for (const g of groups) {
    const color = g.routeColor || routeColor(g.route);
    const textColor = g.routeTextColor || '#000';
    // 系統色の帯
    ctx.fillStyle = color;
    ctx.fillRect(PAD, y + 6, 8, GROUP_HEAD_H - 12);
    // 系統チップ（都05-1 は枠線のみ）
    ctx.font = `bold 34px ${SANS}`;
    const chipW = Math.max(120, ctx.measureText(g.route).width + 36);
    if (g.route === '都０５－１') {
      ctx.strokeStyle = color;
      ctx.lineWidth = 3;
      roundRectPath(ctx, PAD + 24, y + 8, chipW, 52, 10);
      ctx.stroke();
      ctx.fillStyle = color;
    } else {
      ctx.fillStyle = color;
      roundRectPath(ctx, PAD + 24, y + 8, chipW, 52, 10);
      ctx.fill();
      ctx.fillStyle = textColor;
    }
    ctx.textAlign = 'center';
    ctx.fillText(g.route, PAD + 24 + chipW / 2, y + 35);
    ctx.textAlign = 'left';
    // 行き先
    ctx.fillStyle = '#f8f8f2';
    ctx.font = `42px ${LED}`;
    const hsX = PAD + 24 + chipW + 24;
    ctx.fillText(`${g.headsign} ゆき`, hsX, y + 35, W - PAD - hsX - 170);
    if (g.platformCode) {
      ctx.fillStyle = '#ffd500';
      roundRectPath(ctx, W - PAD - 120, y + 8, 120, 52, 10);
      ctx.fill();
      ctx.fillStyle = '#000';
      ctx.font = `bold 30px ${SANS}`;
      ctx.textAlign = 'center';
      ctx.fillText(`${g.platformCode} のりば`, W - PAD - 60, y + 35);
      ctx.textAlign = 'left';
    }
    y += GROUP_HEAD_H;
    for (const d of (g.departures || []).slice(0, 3)) {
      ctx.fillStyle = '#ffb000';
      ctx.font = `48px ${LED}`;
      const timeText = fmtTime(d.scheduledTime || d.time)
        + (d.delayMin && d.expectedTime ? `→${fmtTime(d.expectedTime)}` : '');
      ctx.fillText(timeText, PAD + 24, y + DEP_H / 2);
      const timeWidth = ctx.measureText(timeText).width;
      let note = '';
      if (d.minutes <= 0) note = 'まもなく発車';
      else if (typeof d.minutes === 'number') note = `あと${d.minutes}分`;
      if (d.delayMin) note += (note ? '・' : '') + `約${d.delayMin}分遅れ${d.delayActual ? '' : '（推定）'}`;
      if (d.isLast) note += (note ? '・' : '') + '最終';
      ctx.fillStyle = '#38e1ff';
      ctx.font = `28px ${SANS}`;
      ctx.fillText(note, PAD + 48 + timeWidth, y + DEP_H / 2);
      // 車両表示「S-M453（型式）」。折り返し推定は明記する
      let veh = '';
      if (d.vehicleId) veh = `車両 ${vehLabel(d.vehicleId, d.vehicleInfo)}${d.vehicleInfo && d.vehicleInfo.model ? `（${d.vehicleInfo.model}）` : ''}${vehBadgeText(d.vehicleInfo)}`;
      else if (d.vehicleEstimateId) veh = `車両 ${vehLabel(d.vehicleEstimateId, d.vehicleEstimateInfo)}${d.vehicleEstimateInfo && d.vehicleEstimateInfo.model ? `（${d.vehicleEstimateInfo.model}）` : ''}（折り返し推定）${vehBadgeText(d.vehicleEstimateInfo)}`;
      if (veh) {
        ctx.fillStyle = d.vehicleId ? '#c9e9ff' : '#ecc987';
        ctx.font = `27px ${SANS}`;
        ctx.textAlign = 'right';
        ctx.fillText(veh, W - PAD, y + DEP_H / 2, W - PAD * 2 - 430);
        ctx.textAlign = 'left';
      }
      y += DEP_H;
    }
    y += 18;
    ctx.strokeStyle = '#1d1d22';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(PAD, y - 8);
    ctx.lineTo(W - PAD, y - 8);
    ctx.stroke();
  }

  // フッター：推定の明記とサイト名・URL
  ctx.fillStyle = '#9aa0a8';
  ctx.font = `24px ${SANS}`;
  ctx.fillText('※ 遅れ・折り返し車両は推定です。実際の運行状況は公式情報をご確認ください。', PAD, H - 96, W - PAD * 2);
  ctx.fillStyle = '#f8f8f2';
  ctx.font = `30px ${LED}`;
  ctx.fillText(`${operatorName}発車標`, PAD, H - 48);
  ctx.fillStyle = '#38e1ff';
  ctx.font = `26px ${SANS}`;
  ctx.textAlign = 'right';
  ctx.fillText('https://toei-departure-board.onrender.com', W - PAD, H - 48);
  ctx.textAlign = 'left';
  return canvas;
}

async function shareBoardImage() {
  const btn = document.getElementById('shareImageBtn');
  if (btn) btn.disabled = true;
  try {
    const canvas = await drawShareImage();
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('canvas error');
    const fileName = `toei-board-${(lastStopName || 'stop').replace(/[\/:*?"<>|\s]+/g, '_')}.png`;
    const file = new File([blob], fileName, { type: 'image/png' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({
        files: [file],
        title: `${lastStopName || ''} ${operatorName}発車標`,
        text: `${lastStopName || ''}の${operatorName}発車標 https://toei-departure-board.onrender.com`,
      });
    } else {
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    }
  } catch (e) {
    if (!e || e.name !== 'AbortError') {
      const el = document.getElementById('updatedAt');
      if (el) el.textContent = '画像を作成できませんでした。';
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function refresh() {
  if (!currentStop) return;
  try {
    const res = await fetch(`/api/departures${opQuery({ stop: currentStop })}`);
    if (!res.ok) throw new Error('api error');
    const data = await res.json();
    document.getElementById('stopName').textContent = data.stop.name;
    lastStopName = data.stop.name || '';
    document.title = `${data.stop.name} 発車標 | ${operatorName}発車標`;
    const now = new Date();
    const rt = data.rtUpdatedAt ? `・接近情報 ${new Date(data.rtUpdatedAt).toLocaleTimeString('ja-JP')} 時点` : '';
    document.getElementById('updatedAt').textContent =
      `最終更新 ${now.toLocaleTimeString('ja-JP')}${rt}・20秒ごとに自動更新`;
    lastGroups = data.groups || [];
    lastEnded = data.endedGroups || [];
    lastSuspended = data.suspendedGroups || [];
    lastBusGroups = data.lastGroups || [];
    // 絞り込み中の系統が新しいデータに無くなっていたら解除する
    if (routeFilterName && ![...lastGroups, ...lastEnded, ...lastSuspended].some((g) => g.route === routeFilterName)) routeFilterName = null;
    renderDirectionFilter();
    renderRouteFilter();
    renderBoard();
    renderLastBus();
    const tt = document.getElementById('timetableLink');
    if (tt && currentStop) tt.href = `/timetable.html${opQuery({ stop: currentStop })}`;
    const shareText = encodeURIComponent(`${data.stop.name}の${operatorName}発車標（リアルタイム接近表示つき）`);
    const shareUrl = encodeURIComponent(location.href);
    document.getElementById('shareX').href = `https://x.com/intent/post?text=${shareText}&url=${shareUrl}`;
    document.getElementById('shareLine').href = `https://social-plugins.line.me/lineit/share?url=${shareUrl}`;
  } catch (e) {
    document.getElementById('updatedAt').textContent = '情報を取得できませんでした。再試行します。';
  }
}

// お気に入りボタン（localStorage。pwa.js の FavStops を使う）
function favKey() {
  return currentOp === 'toei' ? currentStop : `${currentOp}:${currentStop}`;
}
function updateFavBtn() {
  const btn = document.getElementById('favBtn');
  if (!btn || !window.FavStops || !currentStop) return;
  const on = window.FavStops.has(favKey());
  btn.textContent = on ? '★ お気に入り登録中' : '☆ お気に入り';
  btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  btn.classList.toggle('is-fav', on);
}

async function init() {
  const opLabel = document.getElementById('operatorLabel');
  if (opLabel) opLabel.textContent = `${operatorName} リアルタイム発車案内`;
  const home = document.getElementById('siteHomeLink');
  if (home && currentOp !== 'toei') { home.textContent = `${operatorName}発車標`; home.href = `/?op=${currentOp}`; }
  const src = document.getElementById('boardSource');
  if (src && currentOp === 'yokohama') {
    src.textContent = 'データ出典：横浜市交通局「横浜市営バス GTFS / GTFS-RT」（公共交通オープンデータセンター経由、公共交通オープンデータ基本ライセンス）。遅れ表示はGTFS-RTの遅延情報によります。実際の運行状況は横浜市交通局の公式情報をご確認ください。';
  } else if (src && currentOp !== 'toei') {
    src.textContent = `データ出典：${operatorName}「GTFS / GTFS-RT」（公共交通オープンデータセンター経由、公共交通オープンデータ基本ライセンス）。遅れ表示はGTFS-RTの遅延情報によります。実際の運行状況は${operatorName}の公式情報をご確認ください。`;
  }
  const tt = document.getElementById('timetableLink');
  if (tt && currentStop) tt.href = `/timetable.html${opQuery({ stop: currentStop })}`;
  const shareBtn = document.getElementById('shareImageBtn');
  if (shareBtn) shareBtn.addEventListener('click', shareBoardImage);
  const _ss = document.getElementById('stopSearch');
  if (_ss && currentOp !== 'toei') _ss.placeholder = '停留所・系統を検索';
  initSearchSuggest(_ss);
  const favBtn = document.getElementById('favBtn');
  if (favBtn) {
    favBtn.addEventListener('click', () => {
      if (!window.FavStops || !currentStop) return;
      window.FavStops.toggle(favKey());
      updateFavBtn();
    });
  }
  try {
    const res = await fetch(`/api/stops${opQuery()}`);
    const data = await res.json();
    stops = data.stops || [];
    if (!currentStop && stops.length > 0) {
      currentStop = stops[0].slug;
      history.replaceState(null, '', boardUrl(currentStop));
    }
    renderTabs();
    updateFavBtn();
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
    const res = await fetch(`/api/trip${opQuery({ tripId, stopId: fromStopId || '' })}`);
    if (!res.ok) throw new Error('api error');
    const d = await res.json();
    const color = d.routeColor || '#666';
    const textColor = d.routeTextColor || '#fff';
    const chipStyle = d.route === '都０５－１'
      ? `background:transparent;border:2px solid ${color};color:${color}`
      : `background:${color};color:${textColor}`;
    const veh = d.vehicleId
      ? `<div class="trip-vehicle">充当車両：<strong>${esc(vehLabel(d.vehicleId, d.vehicleInfo))}</strong>${d.vehicleInfo && d.vehicleInfo.model ? `（${esc(d.vehicleInfo.model)}）` : ''}${vehBadges(d.vehicleInfo)}（運行中）</div>`
      : (d.vehicleEstimateId
        ? `<div class="trip-vehicle">充当車両：<strong>${esc(vehLabel(d.vehicleEstimateId, d.vehicleEstimateInfo))}</strong>${d.vehicleEstimateInfo && d.vehicleEstimateInfo.model ? `（${esc(d.vehicleEstimateInfo.model)}）` : ''}${vehBadges(d.vehicleEstimateInfo)}（折り返し推定 ※到着した車両がそのまま発車する可能性からの推定で、確定ではありません）</div>`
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
        <span class="headsign led glow-white">${esc(d.headsign)}<small style="font-size:.6em"> ゆき</small>${d.headsignEn?`<span class="hs-en">${esc(d.headsignEn)}</span>`:''}</span>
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
