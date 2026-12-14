'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const config = require('./config.json');
// 車両諸元（社番→所属営業所・年式・メーカー・型式）。出典：都営バス資料館（toeibus.com）の車庫別配置表をもとに作成
let FLEET = {};
try { FLEET = JSON.parse(fs.readFileSync(path.join(__dirname, 'fleet-full.json'), 'utf8')); } catch (e) { FLEET = {}; }
const { GtfsData, fetchBuffer } = require('./gtfs');
const { RtFeed } = require('./rt');

const gtfs = new GtfsData(config.stops.map((s) => s.parentStopId));
const rt = new RtFeed(config.rtFeedUrl);
let gtfsLoading = null;

async function loadGtfs() {
  if (gtfsLoading) return gtfsLoading;
  gtfsLoading = (async () => {
    // GTFS_ZIP_PATH が設定されている場合はローカルzipを読む（検証用。本番では未設定）
    const buf = process.env.GTFS_ZIP_PATH
      ? fs.readFileSync(process.env.GTFS_ZIP_PATH)
      : await fetchBuffer(config.gtfsZipUrl);
    await gtfs.loadFromZipBuffer(buf);
    console.log(`[gtfs] loaded at ${gtfs.loadedAt.toISOString()} stats=${JSON.stringify(gtfs.stats)}`);
  })().catch((e) => {
    console.error('[gtfs] load failed:', e.message);
  }).finally(() => { gtfsLoading = null; });
  return gtfsLoading;
}

// JSTのサービス日（3時始まり）を返す。
// 戻り値は「サービス日をUTCの日付として持つDate」（サーバーのTZに依存しない）。
function serviceDateJst(now = new Date()) {
  const jst = new Date(now.getTime() + 9 * 3600 * 1000);
  const d = new Date(Date.UTC(jst.getUTCFullYear(), jst.getUTCMonth(), jst.getUTCDate()));
  if (jst.getUTCHours() < 3) d.setUTCDate(d.getUTCDate() - 1);
  return d;
}

function baseMsOf(serviceDate) {
  return Date.UTC(serviceDate.getUTCFullYear(), serviceDate.getUTCMonth(), serviceDate.getUTCDate()) - 9 * 3600 * 1000;
}

// 今日の曜日種別（時刻表タブの初期表示用）。
// 祝日は calendar_dates の例外（平日ダイヤ運休＋休日ダイヤ運行）から判定する。
function todayDayType(serviceDate = serviceDateJst()) {
  const dow = serviceDate.getUTCDay();
  if (dow === 6) return 'saturday';
  if (dow === 0) return 'holiday';
  const y = serviceDate.getUTCFullYear();
  const m = String(serviceDate.getUTCMonth() + 1).padStart(2, '0');
  const d = String(serviceDate.getUTCDate()).padStart(2, '0');
  const yyyymmdd = `${y}${m}${d}`;
  let weekdayOff = 0;
  let holidayOn = 0;
  for (const [key, ex] of gtfs.calendarDates) {
    const [serviceId, date] = key.split('|');
    if (date !== yyyymmdd) continue;
    const suffix = serviceId.split('-').pop();
    if (suffix === '170' && ex === 2) weekdayOff++;
    if (suffix === '100' && ex === 1) holidayOn++;
  }
  if (weekdayOff >= 5 && holidayOn >= 5) return 'holiday';
  return 'weekday';
}

function formatSec(sec) {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

// 停留所指定（主要80停留所のslug、親停留所ID、子のりばID）を解決する
const configStopBySlug = new Map(config.stops.map((s) => [s.slug, s]));
const configStopByParent = new Map(config.stops.map((s) => [s.parentStopId, s]));
function resolveStop(value) {
  const v = String(value || '').trim();
  if (!v) return null;
  const bySlug = configStopBySlug.get(v);
  if (bySlug) {
    return {
      key: bySlug.slug, slug: bySlug.slug, parentStopId: bySlug.parentStopId,
      name: bySlug.name, note: bySlug.note || '', area: bySlug.area || '',
      routes: bySlug.routes || null,
    };
  }
  const parentId = gtfs.parentStopById.has(v) ? v : (gtfs.parentOf.get(v) || null);
  if (parentId && gtfs.parentStopById.has(parentId)) {
    const parent = gtfs.parentStopById.get(parentId);
    const cfg = configStopByParent.get(parentId);
    return {
      key: cfg ? cfg.slug : parentId,
      slug: cfg ? cfg.slug : null,
      parentStopId: parentId,
      name: cfg ? cfg.name : parent.name,
      note: cfg ? (cfg.note || '') : '都営バス',
      area: cfg ? (cfg.area || '') : '',
      routes: cfg ? (cfg.routes || null) : null,
    };
  }
  return null;
}
function stopSummary(stop) {
  return {
    slug: stop.key, name: stop.name, parentStopId: stop.parentStopId,
    note: stop.note, area: stop.area,
  };
}

// 車両位置とダイヤのズレから遅延を推定する（都営バスRTには遅延情報がないため推定値）
// 戻り値: 2分以上の遅れが見込まれる場合のみ分数、それ以外は null
function estimateDelayMin(dep, baseMs) {
  const raw = rawDelayMin(dep.tripId, baseMs);
  if (raw === null) return null;
  const delayMin = Math.round(raw);
  return delayMin >= 2 ? delayMin : null;
}

// 1便分の遅れ推定（分、小数）。推定できない場合は null。
function rawDelayMin(tripId, baseMs) {
  const v = rt.vehiclesByTrip.get(tripId);
  if (!v || !v.seq) return null;
  const stops = gtfs.tripStopsList(tripId);
  if (!stops || stops.length === 0) return null;
  // 基準時刻: 停車中はその停留所の到着予定、走行中は直前停留所の発車予定と
  // 次停留所の到着予定の中間（区間走行時間を遅れに数えないため）
  let refSec = null;
  if (v.status === 1) {
    const cur = stops.find((s) => s.seq === v.seq) || null;
    if (cur) refSec = cur.arrSec;
  } else {
    const prev = stops.find((s) => s.seq === v.seq - 1) || null;
    const next = stops.find((s) => s.seq === v.seq) || null;
    if (prev && next) refSec = (prev.depSec + next.arrSec) / 2;
    else if (prev) refSec = prev.depSec;
  }
  if (refSec === null) return null;
  const delay = (Date.now() - (baseMs + refSec * 1000)) / 60000;
  if (delay < -15 || delay > 90) return null; // 異常値は推定から除外
  return delay;
}

// 系統ごとの遅れ推定サマリ（中央値）。RT更新ごとに再計算してキャッシュする。
let delaySummaryCache = { rtUpdatedAt: null, map: new Map() };
function routeDelaySummaries() {
  const rtKey = rt.updatedAt ? rt.updatedAt.getTime() : null;
  if (delaySummaryCache.rtUpdatedAt === rtKey && rtKey !== null) return delaySummaryCache.map;
  const baseMs = baseMsOf(serviceDateJst());
  const byRoute = new Map();
  for (const tripId of rt.vehiclesByTrip.keys()) {
    const trip = gtfs.trips.get(tripId);
    if (!trip) continue;
    const route = gtfs.routes.get(trip.routeId);
    if (!route) continue;
    const delay = rawDelayMin(tripId, baseMs);
    if (delay === null) continue;
    if (!byRoute.has(route.shortName)) byRoute.set(route.shortName, []);
    byRoute.get(route.shortName).push(delay);
  }
  const map = new Map();
  for (const [routeName, delays] of byRoute) {
    if (delays.length < 3) continue; // データ不足の系統は表示しない
    delays.sort((a, b) => a - b);
    const mid = Math.floor(delays.length / 2);
    const median = delays.length % 2 ? delays[mid] : (delays[mid - 1] + delays[mid]) / 2;
    map.set(routeName, { medianMin: Math.round(median * 10) / 10, count: delays.length });
  }
  delaySummaryCache = { rtUpdatedAt: rtKey, map };
  return map;
}
function delayBadgeMin(routeName) {
  const s = routeDelaySummaries().get(routeName);
  if (!s || s.medianMin < 2) return null;
  return Math.round(s.medianMin);
}

function routeShortNameOfTrip(tripId) {
  const trip = gtfs.trips.get(tripId);
  if (!trip) return null;
  const route = gtfs.routes.get(trip.routeId);
  return route ? route.shortName : null;
}

// 折り返し推定：この停留所（親）に到着する便の車両が、そのまま発車便に充当される可能性。
// 確定情報ではないので、表示側では「推定」と明示すること。
function turnaroundCandidates(parentStopId, svc) {
  const out = [];
  for (const [tripId, v] of rt.vehiclesByTrip) {
    if (!v.vehicleId) continue;
    const end = gtfs.tripEnd(tripId, svc);
    if (end && end.parentId === parentStopId) {
      out.push({ vehicleId: v.vehicleId, arrMs: end.arrMs, route: routeShortNameOfTrip(tripId) });
    }
  }
  return out;
}
// 推定候補が発車便の系統に対して妥当か：同一系統の折り返しのみ可（2026-12-13 ユーザー決定）。
function turnaroundEligible(candidate, depRoute) {
  if (!depRoute) return false;
  return !!(candidate.route && candidate.route === depRoute);
}
function pickTurnaround(candidates, depMs, used, depRoute) {
  const now = Date.now();
  let best = null;
  for (const c of candidates) {
    if (used && used.has(c.vehicleId)) continue;
    if (!turnaroundEligible(c, depRoute)) continue;
    if (c.arrMs > depMs) continue;
    if (depMs - c.arrMs > 45 * 60000) continue;
    if (c.arrMs < now - 15 * 60000) continue;
    if (!best || c.arrMs > best.arrMs) best = c;
  }
  return best ? best.vehicleId : null;
}

function buildDepartures(stopCfg) {
  const now = Date.now();
  const svc = serviceDateJst();
  const baseMs = baseMsOf(svc);
  const routeFilter = stopCfg.routes || null;
  const turnCands = turnaroundCandidates(stopCfg.parentStopId, svc);
  const usedEst = new Set();
  const deps = gtfs.departuresFor(stopCfg.parentStopId, svc, routeFilter);
  const groupKeyOf = (route, headsign, stopId) => `${route}|${headsign}|${stopId}`;
  const todayGroups = new Map();
  for (const dep of deps) {
    const key = groupKeyOf(dep.route, dep.headsign, dep.stopId);
    let g = todayGroups.get(key);
    if (!g) {
      g = {
        route: dep.route, routeColor: dep.routeColor || null, routeTextColor: dep.routeTextColor || null,
        headsign: dep.headsign, platform: dep.stopId, platformCode: dep.platformCode || null,
        lastDepMs: 0, lastTripId: null, hasRemaining: false,
      };
      todayGroups.set(key, g);
    }
    if (dep.depMs >= g.lastDepMs) { g.lastDepMs = dep.depMs; g.lastTripId = dep.tripId; }
    if (dep.depMs >= now - 3 * 60 * 1000) {
      const st = rt.statusFor(dep);
      if (!(st && st.kind === 'departed')) g.hasRemaining = true;
    }
  }
  const horizon = now + 3 * 3600 * 1000;
  const result = [];
  for (const dep of deps) {
    const st = rt.statusFor(dep);
    if (st && st.kind === 'departed') continue;
    if (dep.depMs < now - 3 * 60 * 1000) continue;
    if (dep.depMs > horizon) break;
    const veh = rt.vehiclesByTrip.get(dep.tripId);
    const estId = !(veh && veh.vehicleId) ? pickTurnaround(turnCands, dep.depMs, usedEst, dep.route) : null;
    if (estId) usedEst.add(estId);
    result.push({
      time: new Date(dep.depMs).toISOString(),
      minutes: Math.max(0, Math.round((dep.depMs - now) / 60000)),
      route: dep.route,
      routeColor: dep.routeColor || null,
      routeTextColor: dep.routeTextColor || null,
      headsign: dep.headsign,
      platform: dep.stopId,
      platformCode: dep.platformCode || null,
      tripId: dep.tripId,
      stopId: dep.stopId,
      vehicleId: veh && veh.vehicleId ? veh.vehicleId : null,
      vehicleInfo: veh && veh.vehicleId ? (FLEET[veh.vehicleId] || null) : null,
      vehicleEstimateId: estId,
      vehicleEstimateInfo: estId ? (FLEET[estId] || null) : null,
      status: st ? st.label : null,
      statusKind: st ? st.kind : null,
      delayMin: estimateDelayMin(dep, baseMs),
      isLast: todayGroups.get(groupKeyOf(dep.route, dep.headsign, dep.stopId)).lastTripId === dep.tripId,
    });
    if (result.length >= 60) break;
  }
  const endedGroups = [];
  const lastGroups = [];
  for (const g of todayGroups.values()) {
    lastGroups.push({
      route: g.route, routeColor: g.routeColor, routeTextColor: g.routeTextColor,
      headsign: g.headsign, platform: g.platform, platformCode: g.platformCode || null,
      lastTime: new Date(g.lastDepMs).toISOString(),
      minutesUntil: Math.round((g.lastDepMs - now) / 60000),
      ended: !g.hasRemaining,
    });
    if (g.hasRemaining) continue;
    endedGroups.push({
      route: g.route, routeColor: g.routeColor, routeTextColor: g.routeTextColor,
      headsign: g.headsign, platform: g.platform, platformCode: g.platformCode || null,
      lastTime: new Date(g.lastDepMs).toISOString(),
    });
  }
  endedGroups.sort((a, b) => b.lastTime.localeCompare(a.lastTime));
  lastGroups.sort((a, b) => a.lastTime.localeCompare(b.lastTime));
  const suspendedGroups = gtfs.stopGroups(stopCfg.parentStopId)
    .filter((g) => !routeFilter || routeFilter.includes(g.route))
    .filter((g) => !todayGroups.has(groupKeyOf(g.route, g.headsign, g.stopId)))
    .map((g) => ({
      route: g.route, routeColor: g.routeColor, routeTextColor: g.routeTextColor,
      headsign: g.headsign, platform: g.stopId, platformCode: g.platformCode || null,
    }));
  suspendedGroups.sort((a, b) => a.route.localeCompare(b.route, 'ja') || a.headsign.localeCompare(b.headsign, 'ja'));
  return { departures: result, endedGroups, suspendedGroups, lastGroups };
}

// 系統・行先ごとに、次の5本の発車時刻をまとめる
function groupDepartures(flat) {
  const groups = new Map();
  for (const dep of flat) {
    const key = `${dep.route}|${dep.headsign}|${dep.platform}`;
    if (!groups.has(key)) {
      groups.set(key, {
        route: dep.route, routeColor: dep.routeColor || null, routeTextColor: dep.routeTextColor || null,
        headsign: dep.headsign, platform: dep.platform, platformCode: dep.platformCode || null,
        delayMin: delayBadgeMin(dep.route),
        departures: [],
      });
    }
    const g = groups.get(key);
    if (g.departures.length < 5) g.departures.push(dep);
  }
  return [...groups.values()].sort((a, b) => a.departures[0].time.localeCompare(b.departures[0].time));
}

// depSec の配列を「時ごとの分」形式に変換する（時刻表表示用）
function hoursOf(depSecs, extraOf) {
  const sorted = [...depSecs].sort((a, b) => a - b);
  const last = sorted.length ? sorted[sorted.length - 1] : null;
  const byHour = new Map();
  for (const sec of sorted) {
    const hour = Math.floor(sec / 3600);
    if (!byHour.has(hour)) byHour.set(hour, []);
    byHour.get(hour).push({
      minute: Math.floor((sec % 3600) / 60),
      time: formatSec(sec),
      isLast: sec === last,
      ...(extraOf ? extraOf(sec) : {}),
    });
  }
  return [...byHour.entries()].sort((a, b) => a[0] - b[0])
    .map(([hour, minutes]) => ({ hour, minutes }));
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json; charset=utf-8' };

function baseUrl(req) {
  if (config.siteUrl) return config.siteUrl.replace(/\/+$/, '');
  const proto = req.headers['x-forwarded-proto'] || 'http';
  return `${proto}://${req.headers.host}`;
}

function xmlEsc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

// 全系統の一覧（系統名・公式カラー・担当営業所・主要80停留所のうち通るもの）
function buildRoutesList() {
  const stopByParent = new Map(config.stops.map((s) => [s.parentStopId, s]));
  const serving = gtfs.routesServingStops(config.stops.map((s) => s.parentStopId));
  const out = [];
  for (const r of gtfs.allRoutes()) {
    const entry = serving.get(r.route);
    const stops = entry
      ? [...entry.stops]
        .map((pid) => stopByParent.get(pid))
        .filter(Boolean)
        .map((s) => ({ slug: s.slug, name: s.name, area: s.area || '' }))
      : [];
    stops.sort((a, b) => config.stops.findIndex((s) => s.slug === a.slug) - config.stops.findIndex((s) => s.slug === b.slug));
    out.push({
      route: r.route,
      routeColor: r.routeColor,
      routeTextColor: r.routeTextColor,
      stops,
      offices: r.offices.length ? r.offices : [{ id: '', name: 'その他' }],
    });
  }
  return out;
}

// 系統運行状況（バス位置情報）
function buildRoutePositions(routeName) {
  const patterns = gtfs.routePatterns(routeName);
  if (!patterns.length) return null;
  let routeColor = null;
  let routeTextColor = null;
  const routeIds = new Set(gtfs.routeIdsByShortName.get(routeName) || []);
  for (const routeId of routeIds) {
    const r = gtfs.routes.get(routeId);
    if (r && routeColor === null) { routeColor = r.color; routeTextColor = r.textColor; }
  }
  const dirs = patterns.map((p) => ({
    direction: p.direction,
    headsign: p.headsign,
    stops: p.stops,
    shape: p.shape || [],
    indexByStopId: new Map(p.stops.map((s, i) => [s.stopId, i])),
    vehicles: [],
  }));
  const dirByKey = new Map(dirs.map((d) => [d.direction, d]));
  for (const [tripId, v] of rt.vehiclesByTrip) {
    if (!v.vehicleId) continue;
    const trip = gtfs.trips.get(tripId);
    if (!trip || !routeIds.has(trip.routeId)) continue;
    const dir = dirByKey.get(trip.direction || '');
    if (!dir) continue;
    const stops = gtfs.tripStopsList(tripId);
    if (!stops || stops.length === 0) continue;
    let target = null;
    if (v.stopId) {
      const i = stops.findIndex((s) => s.stopId === v.stopId);
      if (i >= 0) target = { index: i, stopId: v.stopId };
    }
    if (!target && v.seq) {
      const s = stops[v.seq - 1];
      if (s) target = { index: v.seq - 1, stopId: s.stopId };
    }
    if (!target) continue;
    const repIndex = dir.indexByStopId.get(target.stopId);
    if (repIndex === undefined) continue;
    const base = {
      vehicleId: v.vehicleId,
      vehicleInfo: FLEET[v.vehicleId] || null,
      tripId,
      headsign: trip.headsign,
      lat: typeof v.lat === 'number' ? v.lat : null,
      lon: typeof v.lon === 'number' ? v.lon : null,
    };
    if (v.status === 1) {
      dir.vehicles.push({
        ...base, state: 'stopped',
        atIndex: repIndex, afterIndex: null, nextIndex: null,
        atStopName: dir.stops[repIndex].name, nextStopName: null,
      });
    } else {
      const prev = stops[target.index - 1] || null;
      const prevRep = prev ? dir.indexByStopId.get(prev.stopId) : undefined;
      dir.vehicles.push({
        ...base, state: 'moving',
        atIndex: null,
        afterIndex: prevRep !== undefined ? prevRep : null,
        nextIndex: repIndex,
        atStopName: null, nextStopName: dir.stops[repIndex].name,
      });
    }
  }
  for (const d of dirs) {
    d.vehicles.sort((a, b) => {
      const pa = a.state === 'stopped' ? a.atIndex : (a.afterIndex !== null ? a.afterIndex + 0.5 : a.nextIndex - 0.5);
      const pb = b.state === 'stopped' ? b.atIndex : (b.afterIndex !== null ? b.afterIndex + 0.5 : b.nextIndex - 0.5);
      return pa - pb;
    });
    delete d.indexByStopId;
  }
  return {
    route: routeName, routeColor, routeTextColor, directions: dirs,
    delaySummary: routeDelaySummaries().get(routeName) || null,
  };
}

// ===== 車両検索 =====
function normalizeVehicleId(raw) {
  let s = String(raw || '').trim();
  s = s.replace(/[Ａ-Ｚａ-ｚ０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
  s = s.toUpperCase().replace(/[\s　]/g, '');
  const m = s.match(/^[A-Z]-([A-Z][0-9]{3})$/);
  if (m) s = m[1];
  return s;
}

function runningInfoOf(vehicleId) {
  for (const [tripId, v] of rt.vehiclesByTrip) {
    if (!v.vehicleId || v.vehicleId !== vehicleId) continue;
    const trip = gtfs.trips.get(tripId);
    const route = trip ? gtfs.routes.get(trip.routeId) : null;
    let atStopName = null;
    let nextStopName = null;
    const stops = gtfs.tripStopsList(tripId);
    if (stops && stops.length) {
      let target = null;
      if (v.stopId) target = stops.find((s) => s.stopId === v.stopId) || null;
      if (!target && v.seq) target = stops[v.seq - 1] || null;
      if (target) {
        const name = gtfs.stopNames.get(target.stopId) || target.stopId;
        if (v.status === 1) atStopName = name; else nextStopName = name;
      }
    }
    return {
      tripId,
      route: route ? route.shortName : null,
      routeColor: route ? route.color : null,
      routeTextColor: route ? route.textColor : null,
      headsign: trip ? trip.headsign : null,
      state: v.status === 1 ? 'stopped' : 'moving',
      atStopName,
      nextStopName,
      lat: typeof v.lat === 'number' ? v.lat : null,
      lon: typeof v.lon === 'number' ? v.lon : null,
      updatedAt: v.ts ? new Date(v.ts).toISOString() : null,
    };
  }
  return null;
}

// 運行中車両の索引（vehicleId -> runningInfo）。車両運用ビュー用にRT更新ごとに作る。
let runningIndexCache = { rtUpdatedAt: null, map: new Map() };
function runningIndex() {
  const rtKey = rt.updatedAt ? rt.updatedAt.getTime() : null;
  if (runningIndexCache.rtUpdatedAt === rtKey && rtKey !== null) return runningIndexCache.map;
  const map = new Map();
  for (const v of rt.vehiclesByTrip.values()) {
    if (v.vehicleId && !map.has(v.vehicleId)) map.set(v.vehicleId, null);
  }
  for (const vehicleId of map.keys()) map.set(vehicleId, runningInfoOf(vehicleId));
  runningIndexCache = { rtUpdatedAt: rtKey, map };
  return map;
}

// ===== 過去の運行記録（Supabase、環境変数が設定されている場合のみ） =====
// SUPABASE_URL / SUPABASE_SERVICE_KEY が未設定なら完全なno-op。
// テーブル vehicle_history のDDL案は DEPLOY.md を参照。
const supabaseUrl = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const supabaseKey = process.env.SUPABASE_SERVICE_KEY || '';
const historyEnabled = !!(supabaseUrl && supabaseKey);
const historyState = new Map(); // vehicleId -> { rowId, tripId, routeName, headsign }
let historyErrorLogged = false;

async function supabaseRequest(method, pathAndQuery, body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(`${supabaseUrl}/rest/v1/${pathAndQuery}`, {
      method,
      headers: {
        apikey: supabaseKey,
        Authorization: `Bearer ${supabaseKey}`,
        'Content-Type': 'application/json',
        Prefer: 'return=representation',
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`Supabase HTTP ${res.status}`);
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  } finally {
    clearTimeout(timer);
  }
}

async function recordHistory() {
  if (!historyEnabled || !gtfs.loadedAt) return;
  try {
    const nowIso = new Date().toISOString();
    const current = new Map(); // vehicleId -> { tripId, routeName, headsign }
    for (const [tripId, v] of rt.vehiclesByTrip) {
      if (!v.vehicleId) continue;
      const trip = gtfs.trips.get(tripId);
      const route = trip ? gtfs.routes.get(trip.routeId) : null;
      current.set(v.vehicleId, {
        tripId,
        routeName: route ? route.shortName : null,
        headsign: trip ? trip.headsign : null,
      });
    }
    // 終了・変化した充当を閉じる（id の in 条件で一括更新）
    const closeIds = [];
    for (const [vehicleId, prev] of [...historyState.entries()]) {
      const cur = current.get(vehicleId);
      if (cur && cur.tripId === prev.tripId) continue;
      historyState.delete(vehicleId);
      if (prev.rowId) closeIds.push(prev.rowId);
    }
    if (closeIds.length) {
      await supabaseRequest('PATCH', `vehicle_history?id=in.(${closeIds.join(',')})`, { last_seen: nowIso });
    }
    // 新しい充当を記録する（配列POSTで一括挿入。初回は運行中全車両分になるため）
    const newEntries = [...current.entries()].filter(([vehicleId]) => !historyState.has(vehicleId));
    if (newEntries.length) {
      const rows = await supabaseRequest('POST', 'vehicle_history', newEntries.map(([vehicleId, cur]) => ({
        vehicle_id: vehicleId,
        route_name: cur.routeName,
        headsign: cur.headsign,
        trip_id: cur.tripId,
        first_seen: nowIso,
        last_seen: nowIso,
      })));
      const rowByVehicle = new Map((rows || []).map((r) => [r.vehicle_id, r.id]));
      for (const [vehicleId, cur] of newEntries) {
        historyState.set(vehicleId, { rowId: rowByVehicle.get(vehicleId) || null, ...cur });
      }
    }
  } catch (e) {
    if (!historyErrorLogged) {
      console.error('[history] record failed:', e.message);
      historyErrorLogged = true;
    }
  }
}

async function fetchVehicleHistory(vehicleId) {
  if (!historyEnabled) return [];
  try {
    const rows = await supabaseRequest(
      'GET',
      `vehicle_history?vehicle_id=eq.${encodeURIComponent(vehicleId)}`
      + '&select=route_name,headsign,trip_id,first_seen,last_seen&order=first_seen.desc&limit=20',
    );
    return Array.isArray(rows) ? rows : [];
  } catch (e) {
    if (!historyErrorLogged) {
      console.error('[history] fetch failed:', e.message);
      historyErrorLogged = true;
    }
    return [];
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/robots.txt') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`User-agent: *\nAllow: /\nSitemap: ${baseUrl(req)}/sitemap.xml\n`);
      return;
    }
    if (url.pathname === '/sitemap.xml') {
      const base = baseUrl(req);
      const urls = [
        `${base}/`, `${base}/about.html`, `${base}/positions.html`, `${base}/vehicle.html`,
        `${base}/timetable.html`, `${base}/my.html`, `${base}/fleet.html`, `${base}/transfer.html`,
        ...config.stops.map((s) => `${base}/board?stop=${encodeURIComponent(s.slug)}`),
      ];
      const body = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n`
        + urls.map((u) => `  <url><loc>${xmlEsc(u)}</loc></url>`).join('\n') + '\n</urlset>\n';
      res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8' });
      res.end(body);
      return;
    }
    if (url.pathname === '/health') {
      sendJson(res, 200, {
        ok: true,
        gtfsLoaded: !!gtfs.loadedAt,
        gtfsStats: gtfs.stats,
        rtUpdatedAt: rt.updatedAt ? rt.updatedAt.toISOString() : null,
        rssMB: Math.round(process.memoryUsage().rss / 1048576),
        historyEnabled,
      });
      return;
    }
    if (url.pathname === '/api/stops') {
      sendJson(res, 200, { siteName: config.siteName, stops: config.stops, adsenseClient: config.adsenseClient, adsenseSlot: config.adsenseSlot });
      return;
    }

    // ここから先のAPIはGTFS読み込みが必要
    if (url.pathname.startsWith('/api/')) {
      if (!gtfs.loadedAt) await loadGtfs();
    }

    if (url.pathname === '/api/routes') {
      sendJson(res, 200, {
        generatedAt: new Date().toISOString(),
        routes: gtfs.loadedAt ? buildRoutesList() : [],
        gtfsLoaded: !!gtfs.loadedAt,
      });
      return;
    }
    if (url.pathname === '/api/search') {
      const q = url.searchParams.get('q') || '';
      const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit')) || 20));
      const found = gtfs.loadedAt ? gtfs.search(q, limit) : { stops: [], routes: [] };
      sendJson(res, 200, {
        query: q,
        stops: found.stops.map((s) => ({
          ...s,
          slug: configStopByParent.has(s.id) ? configStopByParent.get(s.id).slug : null,
        })),
        routes: found.routes,
      });
      return;
    }
    if (url.pathname === '/api/route-stops') {
      const routeName = url.searchParams.get('route') || '';
      if (!gtfs.routeIdsByShortName.has(routeName)) {
        sendJson(res, 404, { error: 'unknown route' });
        return;
      }
      const route = gtfs.routes.get(gtfs.routeIdsByShortName.get(routeName)[0]);
      sendJson(res, 200, {
        route: routeName,
        routeColor: route ? route.color : null,
        routeTextColor: route ? route.textColor : null,
        stops: gtfs.routeStops(routeName).map((s) => ({
          ...s,
          slug: configStopByParent.has(s.id) ? configStopByParent.get(s.id).slug : null,
        })),
      });
      return;
    }
    if (url.pathname === '/api/route') {
      const routeName = url.searchParams.get('route') || '';
      if (!gtfs.routeIdsByShortName.has(routeName)) {
        sendJson(res, 404, { error: 'unknown route' });
        return;
      }
      const today = todayDayType();
      const dayParam = url.searchParams.get('day');
      const day = ['weekday', 'saturday', 'holiday'].includes(dayParam) ? dayParam : today;
      const route = gtfs.routes.get(gtfs.routeIdsByShortName.get(routeName)[0]);
      const directions = gtfs.routePatterns(routeName).map((d) => ({
        direction: d.direction,
        headsign: d.headsign,
        stops: d.stops.map((s) => ({
          stopId: s.stopId,
          parentId: s.parentId,
          slug: configStopByParent.has(s.parentId) ? configStopByParent.get(s.parentId).slug : null,
          name: s.name,
          platformCode: s.platformCode,
          lat: s.lat,
          lon: s.lon,
        })),
      }));
      const timetable = gtfs.routeTimetable(routeName, day).map((g) => ({
        direction: g.direction,
        headsign: g.headsign,
        fromStopName: g.fromStopName,
        platformCode: g.platformCode,
        hours: hoursOf(g.depSecs),
      }));
      const routeIds = new Set(gtfs.routeIdsByShortName.get(routeName));
      const vehicles = [];
      for (const [tripId, v] of rt.vehiclesByTrip) {
        if (!v.vehicleId) continue;
        const trip = gtfs.trips.get(tripId);
        if (!trip || !routeIds.has(trip.routeId)) continue;
        const run = runningInfoOf(v.vehicleId);
        vehicles.push({
          vehicleId: v.vehicleId,
          vehicleInfo: FLEET[v.vehicleId] || null,
          headsign: trip.headsign,
          state: run ? run.state : (v.status === 1 ? 'stopped' : 'moving'),
          atStopName: run ? run.atStopName : null,
          nextStopName: run ? run.nextStopName : null,
          lat: typeof v.lat === 'number' ? v.lat : null,
          lon: typeof v.lon === 'number' ? v.lon : null,
        });
      }
      vehicles.sort((a, b) => a.vehicleId.localeCompare(b.vehicleId));
      sendJson(res, 200, {
        route: routeName,
        routeColor: route ? route.color : null,
        routeTextColor: route ? route.textColor : null,
        offices: gtfs.officesForRoute(routeName),
        todayDayType: today,
        day,
        delaySummary: routeDelaySummaries().get(routeName) || null,
        directions,
        timetable,
        vehicles,
        generatedAt: new Date().toISOString(),
        rtUpdatedAt: rt.updatedAt ? rt.updatedAt.toISOString() : null,
      });
      return;
    }
    if (url.pathname === '/api/route-positions') {
      const routeName = url.searchParams.get('route') || '';
      const built = gtfs.loadedAt ? buildRoutePositions(routeName) : null;
      if (!built) {
        sendJson(res, 404, { error: 'unknown route' });
        return;
      }
      sendJson(res, 200, {
        ...built,
        generatedAt: new Date().toISOString(),
        rtUpdatedAt: rt.updatedAt ? rt.updatedAt.toISOString() : null,
        gtfsLoaded: !!gtfs.loadedAt,
      });
      return;
    }
    if (url.pathname === '/api/vehicle') {
      const id = normalizeVehicleId(url.searchParams.get('id') || '');
      const info = FLEET[id] || null;
      const running = id ? runningInfoOf(id) : null;
      if (!info && !running) {
        sendJson(res, 404, { error: 'unknown vehicle', id });
        return;
      }
      sendJson(res, 200, {
        id,
        info,
        running,
        historyEnabled,
        history: await fetchVehicleHistory(id),
        generatedAt: new Date().toISOString(),
        rtUpdatedAt: rt.updatedAt ? rt.updatedAt.toISOString() : null,
      });
      return;
    }
    if (url.pathname === '/api/wrapped') {
      const vehicles = Object.keys(FLEET)
        .filter((id) => FLEET[id] && FLEET[id].wrap)
        .sort()
        .map((id) => {
          const run = runningInfoOf(id);
          return {
            id,
            info: FLEET[id],
            running: run
              ? { route: run.route, routeColor: run.routeColor, routeTextColor: run.routeTextColor, headsign: run.headsign, state: run.state, atStopName: run.atStopName, nextStopName: run.nextStopName }
              : null,
          };
        });
      sendJson(res, 200, {
        vehicles,
        generatedAt: new Date().toISOString(),
        rtUpdatedAt: rt.updatedAt ? rt.updatedAt.toISOString() : null,
      });
      return;
    }
    if (url.pathname === '/api/special') {
      const running = runningIndex();
      const cats = {
        eruhai: (info) => (info.model || '').includes('QQG-'),
        scania: (info) => (info.model || '').includes('NB4X2'),
        ev: (info) => (info.model || '').includes('ZAC-'),
        hydrogen: (info) => (info.model || '').includes('MUM') || (info.model || '').includes('YV828') || (info.model || '').includes('ZBC-LV828'),
        newcar: (info) => info.year === 2026,
        wrapping: (info) => !!info.wrap && !info.wrap.includes('燃料電池') && info.wrap !== 'EVバス',
        genV: (info, id) => id[0] === 'V',
        genW: (info, id) => id[0] === 'W',
        genX: (info, id) => id[0] === 'X',
        genY: (info, id) => id[0] === 'Y',
        genZ: (info, id) => id[0] === 'Z',
        genA: (info, id) => id[0] === 'A',
        custom: (info) => !!info.note,
      };
      const categories = {};
      for (const [key, match] of Object.entries(cats)) {
        categories[key] = Object.keys(FLEET)
          .filter((id) => FLEET[id] && match(FLEET[id], id))
          .sort()
          .map((id) => {
            const run = running.get(id) || null;
            return {
              id,
              info: FLEET[id],
              running: run
                ? { route: run.route, routeColor: run.routeColor, routeTextColor: run.routeTextColor, headsign: run.headsign, state: run.state, atStopName: run.atStopName, nextStopName: run.nextStopName }
                : null,
            };
          });
      }
      sendJson(res, 200, {
        categories,
        generatedAt: new Date().toISOString(),
        rtUpdatedAt: rt.updatedAt ? rt.updatedAt.toISOString() : null,
      });
      return;
    }
    if (url.pathname === '/api/fleet') {
      const depotParam = (url.searchParams.get('depot') || '').replace(/(営業所|支所)$/, '');
      const running = runningIndex();
      if (!depotParam) {
        const byDepot = new Map();
        for (const [id, info] of Object.entries(FLEET)) {
          if (!info || !info.depot) continue;
          let d = byDepot.get(info.depot);
          if (!d) { d = { depot: info.depot, symbol: info.symbol || '', count: 0, runningCount: 0 }; byDepot.set(info.depot, d); }
          d.count++;
          if (running.has(id)) d.runningCount++;
        }
        const depots = [...byDepot.values()].sort((a, b) => a.depot.localeCompare(b.depot, 'ja'));
        sendJson(res, 200, {
          depots,
          generatedAt: new Date().toISOString(),
          rtUpdatedAt: rt.updatedAt ? rt.updatedAt.toISOString() : null,
        });
        return;
      }
      const vehicles = Object.keys(FLEET)
        .filter((id) => FLEET[id] && FLEET[id].depot === depotParam)
        .sort()
        .map((id) => {
          const run = running.get(id) || null;
          return {
            id,
            info: FLEET[id],
            running: run
              ? { route: run.route, routeColor: run.routeColor, routeTextColor: run.routeTextColor, headsign: run.headsign, state: run.state, atStopName: run.atStopName, nextStopName: run.nextStopName }
              : null,
          };
        });
      if (!vehicles.length) {
        sendJson(res, 404, { error: 'unknown depot' });
        return;
      }
      sendJson(res, 200, {
        depot: depotParam,
        symbol: vehicles[0].info.symbol || '',
        vehicles,
        generatedAt: new Date().toISOString(),
        rtUpdatedAt: rt.updatedAt ? rt.updatedAt.toISOString() : null,
      });
      return;
    }
    if (url.pathname === '/api/departures') {
      const stop = resolveStop(url.searchParams.get('stop') || '');
      if (!stop) {
        sendJson(res, 404, { error: 'unknown stop' });
        return;
      }
      const built = gtfs.loadedAt
        ? buildDepartures(stop)
        : { departures: [], endedGroups: [], suspendedGroups: [], lastGroups: [] };
      sendJson(res, 200, {
        stop: stopSummary(stop),
        generatedAt: new Date().toISOString(),
        rtUpdatedAt: rt.updatedAt ? rt.updatedAt.toISOString() : null,
        departures: built.departures,
        groups: groupDepartures(built.departures),
        endedGroups: built.endedGroups,
        suspendedGroups: built.suspendedGroups,
        lastGroups: built.lastGroups,
        gtfsLoaded: !!gtfs.loadedAt,
      });
      return;
    }
    if (url.pathname === '/api/timetable') {
      const stop = resolveStop(url.searchParams.get('stop') || '');
      if (!stop) {
        sendJson(res, 404, { error: 'unknown stop' });
        return;
      }
      const today = todayDayType();
      const dayParam = url.searchParams.get('day');
      const day = ['weekday', 'saturday', 'holiday'].includes(dayParam) ? dayParam : today;
      const deps = gtfs.loadedAt ? gtfs.departuresForDayType(stop.parentStopId, day, stop.routes) : [];
      // 当日の時刻表には車両充当（確定／折り返し推定）を付ける
      const vehByTrip = new Map();
      if (day === today && gtfs.loadedAt) {
        for (const d of buildDepartures(stop).departures) {
          if (d.tripId) vehByTrip.set(d.tripId, d);
        }
      }
      const groupsMap = new Map();
      for (const dep of deps) {
        const key = `${dep.route}|${dep.headsign}|${dep.stopId}`;
        let g = groupsMap.get(key);
        if (!g) {
          g = {
            route: dep.route, routeColor: dep.routeColor, routeTextColor: dep.routeTextColor,
            headsign: dep.headsign, platform: dep.stopId, platformCode: dep.platformCode,
            entries: [],
          };
          groupsMap.set(key, g);
        }
        g.entries.push(dep);
      }
      const groups = [...groupsMap.values()]
        .sort((a, b) => a.route.localeCompare(b.route, 'ja') || a.headsign.localeCompare(b.headsign, 'ja'))
        .map((g) => {
          const bySec = new Map(g.entries.map((e) => [e.depSec, e]));
          return {
            route: g.route, routeColor: g.routeColor, routeTextColor: g.routeTextColor,
            headsign: g.headsign, platform: g.platform, platformCode: g.platformCode,
            hours: hoursOf(g.entries.map((e) => e.depSec), (sec) => {
              const e = bySec.get(sec);
              const entry = { tripId: e.tripId, stopId: e.stopId };
              const d = vehByTrip.get(e.tripId);
              if (d && d.vehicleId) {
                entry.vehicleId = d.vehicleId;
                entry.vehicleInfo = d.vehicleInfo;
              } else if (d && d.vehicleEstimateId) {
                entry.vehicleEstimateId = d.vehicleEstimateId;
                entry.vehicleEstimateInfo = d.vehicleEstimateInfo;
              } else {
                const veh = rt.vehiclesByTrip.get(e.tripId);
                if (veh && veh.vehicleId) {
                  entry.vehicleId = veh.vehicleId;
                  entry.vehicleInfo = FLEET[veh.vehicleId] || null;
                }
              }
              return entry;
            }),
          };
        });
      sendJson(res, 200, {
        stop: stopSummary(stop),
        day,
        todayDayType: today,
        generatedAt: new Date().toISOString(),
        groups,
      });
      return;
    }
    if (url.pathname === '/api/my-board') {
      const values = (url.searchParams.get('stops') || '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 20);
      const boards = [];
      const unknown = [];
      for (const value of values) {
        const stop = resolveStop(value);
        if (!stop) { unknown.push(value); continue; }
        const built = gtfs.loadedAt
          ? buildDepartures(stop)
          : { departures: [], endedGroups: [], suspendedGroups: [] };
        boards.push({
          stop: stopSummary(stop),
          groups: groupDepartures(built.departures).map((g) => ({
            ...g,
            departures: g.departures.slice(0, 3),
          })),
          endedCount: built.endedGroups.length,
          suspendedCount: built.suspendedGroups.length,
        });
      }
      sendJson(res, 200, {
        boards,
        unknown,
        generatedAt: new Date().toISOString(),
        rtUpdatedAt: rt.updatedAt ? rt.updatedAt.toISOString() : null,
      });
      return;
    }
    if (url.pathname === '/api/transfer') {
      const from = resolveStop(url.searchParams.get('from') || '');
      const to = resolveStop(url.searchParams.get('to') || '');
      if (!from || !to) {
        sendJson(res, 404, { error: 'unknown stop' });
        return;
      }
      if (from.parentStopId === to.parentStopId) {
        sendJson(res, 400, { error: 'same stop' });
        return;
      }
      const svc = serviceDateJst();
      const baseMs = baseMsOf(svc);
      let departAfterSec;
      const timeParam = url.searchParams.get('time') || '';
      const timeMatch = timeParam.match(/^(\d{1,2}):(\d{2})$/);
      if (timeMatch) {
        departAfterSec = Number(timeMatch[1]) * 3600 + Number(timeMatch[2]) * 60;
        if (departAfterSec < 3 * 3600) departAfterSec += 24 * 3600; // 深夜帯はサービス日内の25時扱い
      } else {
        departAfterSec = Math.max(0, Math.floor((Date.now() - baseMs) / 1000));
      }
      const started = Date.now();
      const found = gtfs.loadedAt
        ? gtfs.planTransfer(from.parentStopId, to.parentStopId, svc, departAfterSec, 10)
        : [];
      const itineraries = found.map((r) => ({
        departureTime: formatSec(r.depSec),
        arrivalTime: formatSec(r.arrSec),
        durationMin: Math.round((r.arrSec - r.depSec) / 60),
        transferCount: r.legs.length - 1,
        waitMin: r.legs.length > 1 ? Math.round(r.waitSec / 60) : null,
        legs: r.legs.map((l) => ({
          route: l.route,
          routeColor: l.routeColor,
          routeTextColor: l.routeTextColor,
          headsign: l.headsign,
          fromStop: { id: l.fromParentId, name: l.fromName, platformCode: l.platformCode },
          toStop: { id: l.toParentId, name: l.toName },
          departureTime: formatSec(l.depSec),
          arrivalTime: formatSec(l.arrSec),
          tripId: l.tripId,
        })),
      }));
      sendJson(res, 200, {
        from: { id: from.parentStopId, slug: from.slug, name: from.name },
        to: { id: to.parentStopId, slug: to.slug, name: to.name },
        departAfter: formatSec(departAfterSec),
        generatedAt: new Date().toISOString(),
        elapsedMs: Date.now() - started,
        itineraries,
      });
      return;
    }
    if (url.pathname === '/api/trip') {
      const tripId = url.searchParams.get('tripId') || '';
      const detail = gtfs.loadedAt ? gtfs.tripDetail(tripId, serviceDateJst()) : null;
      if (!detail) {
        sendJson(res, 404, { error: 'unknown trip' });
        return;
      }
      const veh = rt.vehiclesByTrip.get(tripId);
      let estId = null;
      const fromStopId = url.searchParams.get('stopId') || '';
      if (!(veh && veh.vehicleId)) {
        const parent = gtfs.parentOf.get(fromStopId) || null;
        const depStop = detail.stops.find((s) => s.stopId === fromStopId);
        if (parent && depStop) estId = pickTurnaround(turnaroundCandidates(parent, serviceDateJst()), depStop.depMs, null, detail.route);
      }
      let isLast = false;
      {
        const parent = gtfs.parentOf.get(fromStopId) || null;
        if (parent) {
          const dayDeps = gtfs.departuresFor(parent, serviceDateJst());
          const mine = dayDeps.find((d) => d.tripId === tripId && d.stopId === fromStopId);
          if (mine) {
            const groupDeps = dayDeps.filter((d) => d.route === mine.route && d.headsign === mine.headsign && d.stopId === mine.stopId);
            isLast = groupDeps.length > 0 && groupDeps[groupDeps.length - 1].tripId === tripId;
          }
        }
      }
      sendJson(res, 200, {
        tripId: detail.tripId,
        route: detail.route,
        routeColor: detail.routeColor,
        routeTextColor: detail.routeTextColor,
        headsign: detail.headsign,
        isLast,
        vehicleId: veh && veh.vehicleId ? veh.vehicleId : null,
        vehicleInfo: veh && veh.vehicleId ? (FLEET[veh.vehicleId] || null) : null,
        vehicleEstimateId: estId,
        vehicleEstimateInfo: estId ? (FLEET[estId] || null) : null,
        stops: detail.stops.map((s) => ({
          seq: s.seq,
          stopId: s.stopId,
          parentId: s.parentId,
          name: s.name,
          arr: new Date(s.arrMs).toISOString(),
          dep: new Date(s.depMs).toISOString(),
        })),
      });
      return;
    }
    if (url.pathname.startsWith('/api/')) {
      sendJson(res, 404, { error: 'unknown api' });
      return;
    }

    // 静的ファイル
    let filePath = url.pathname === '/' ? '/index.html' : url.pathname;
    if (filePath === '/board') filePath = '/board.html';
    if (filePath === '/positions') filePath = '/positions.html';
    if (filePath === '/vehicle') filePath = '/vehicle.html';
    if (filePath === '/timetable') filePath = '/timetable.html';
    if (filePath === '/my') filePath = '/my.html';
    if (filePath === '/fleet') filePath = '/fleet.html';
    if (filePath === '/transfer') filePath = '/transfer.html';
    if (filePath === '/route') filePath = '/route.html';
    const full = path.join(__dirname, path.normalize(filePath).replace(/^([/\\])+/, ''));
    if (!full.startsWith(__dirname) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    // 発車標ページは停留所ごとのタイトル・説明・OGP・canonicalを差し込む
    if (filePath === '/board.html') {
      const stop = resolveStop(url.searchParams.get('stop') || '');
      let html = fs.readFileSync(full, 'utf8');
      if (stop) {
        const pageUrl = `${baseUrl(req)}/board?stop=${encodeURIComponent(stop.key)}`;
        const title = `${stop.name} 発車標（都営バス）| リアルタイム接近表示`;
        const desc = `${stop.name}の都営バス発車時刻をリアルタイム表示。系統・行先ごとに次の5本までの時刻と、バスの接近情報（あと◯つ前／バス到着）が分かります。`;
        html = html
          .replace('<title>発車標 | 都営バス発車標</title>', `<title>${xmlEsc(title)}</title>`)
          .replace('content="都営バスの発車時刻とバスの接近情報をリアルタイム表示する発車標です。"', `content="${xmlEsc(desc)}"`)
          .replace('<meta property="og:title" content="都営バス発車標">', `<meta property="og:title" content="${xmlEsc(title)}">`)
          .replace('<meta property="og:description" content="都営バスの発車時刻・接近情報をリアルタイム表示">', `<meta property="og:description" content="${xmlEsc(desc)}">`)
          .replace('</head>', `<link rel="canonical" href="${xmlEsc(pageUrl)}">\n<meta property="og:url" content="${xmlEsc(pageUrl)}">\n</head>`);
      }
      res.writeHead(200, { 'Content-Type': MIME['.html'] });
      res.end(html);
      return;
    }
    const headers = { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' };
    if (filePath === '/sw.js') headers['Cache-Control'] = 'no-cache';
    res.writeHead(200, headers);
    fs.createReadStream(full).pipe(res);
  } catch (e) {
    console.error('[server] request failed:', e);
    if (!res.headersSent) sendJson(res, 500, { error: 'internal error' });
    else res.end();
  }
});

async function main() {
  await loadGtfs();
  await rt.poll();
  await recordHistory();
  setInterval(async () => {
    await rt.poll();
    await recordHistory();
  }, (config.rtPollSeconds || 30) * 1000);
  // 静的GTFSは毎日更新されるため、6時間ごとに再取得
  setInterval(() => { loadGtfs(); }, 6 * 3600 * 1000);
  const port = process.env.PORT || config.port || 8080;
  server.listen(port, () => console.log(`[server] listening on :${port}`));
}

main();
