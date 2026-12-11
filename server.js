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
    const buf = await fetchBuffer(config.gtfsZipUrl);
    await gtfs.loadFromZipBuffer(buf);
    routeOfficesCache.clear(); // GTFS再読み込み時は系統→営業所のキャッシュも作り直す
    console.log(`[gtfs] loaded at ${gtfs.loadedAt.toISOString()}`);
  })().catch((e) => {
    console.error('[gtfs] load failed:', e.message);
  }).finally(() => { gtfsLoading = null; });
  return gtfsLoading;
}

// JSTのサービス日（3時始まり）を返す。
// 戻り値は「サービス日をUTCの日付として持つDate」（サーバーのTZに依存しない）。
// JST 0時のエポックミリ秒は getTime() - 9時間 で得られる。
function serviceDateJst(now = new Date()) {
  const jst = new Date(now.getTime() + 9 * 3600 * 1000);
  const d = new Date(Date.UTC(jst.getUTCFullYear(), jst.getUTCMonth(), jst.getUTCDate()));
  if (jst.getUTCHours() < 3) d.setUTCDate(d.getUTCDate() - 1);
  return d;
}

// 車両位置とダイヤのズレから遅延を推定する（都営バスRTには遅延情報がないため推定値）
// 戻り値: 2分以上の遅れが見込まれる場合のみ分数、それ以外は null
function estimateDelayMin(dep, baseMs) {
  const v = rt.vehiclesByTrip.get(dep.tripId);
  if (!v || !v.seq) return null;
  const stops = gtfs.tripStops.get(dep.tripId);
  if (!stops || stops.length === 0) return null;
  let ref = null;
  if (v.status === 1) {
    // STOPPED_AT: 現在停車中の停留所の発車予定時刻が基準
    ref = stops.find((s) => s.seq === v.seq) || null;
    if (ref) ref = { sec: ref.depSec };
  } else {
    // IN_TRANSIT_TO 等: 直前に発車した停留所の発車予定時刻が基準
    ref = stops.find((s) => s.seq === v.seq - 1) || null;
    if (ref) ref = { sec: ref.depSec };
  }
  if (!ref) return null;
  const delayMin = Math.round((Date.now() - (baseMs + ref.sec * 1000)) / 60000);
  return delayMin >= 2 ? delayMin : null;
}

function routeShortNameOfTrip(tripId) {
  const trip = gtfs.trips.get(tripId);
  if (!trip) return null;
  const route = gtfs.routes.get(trip.routeId);
  return route ? route.shortName : null;
}

// 営業所名（GTFSの office_jp.txt 由来。例：深川営業所・港南支所）を、
// 車両データ（fleet-full.json）の depot 表記に合わせた基名（深川・港南）に正規化する。
function officeBaseName(name) {
  return String(name || '').replace(/(営業所|支所)$/, '');
}

// 系統（route_short_name）→ 担当営業所の基名集合。
// 静的GTFS（trips.txt の jp_office_id → office_jp.txt、利用者確認の上書きを含む）から算出する。
const routeOfficesCache = new Map(); // routeShortName -> Set<基名>
function routeOfficeBases(routeShortName) {
  let set = routeOfficesCache.get(routeShortName);
  if (set) return set;
  set = new Set(
    gtfs.officesForRoute(routeShortName).map((o) => officeBaseName(o.name)).filter(Boolean)
  );
  routeOfficesCache.set(routeShortName, set);
  return set;
}

// 折り返し推定：この停留所（親）に到着する便の車両が、そのまま発車便に充当される可能性。
// 確定情報ではないので、表示側では「推定」と明示すること。
// 候補は「発車便の系統を運行する営業所の車両」だけに絞る（営業所違いの車両を推定しない）。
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
// 特殊車種かどうか：スカニア（型式に NB を含む）・燃料電池SORA（MUM を含む）・
// 中型車（LR を含む）。これらは担当営業所内でも入る系統が限られるため、
// 所属営業所ルールだけでは不十分で、同一系統からの折り返しに限る必要がある。
function isSpecialVehicle(vehicleId) {
  const info = FLEET[vehicleId];
  if (!info || !info.model) return false;
  const m = String(info.model);
  return m.includes('NB') || m.includes('MUM') || m.includes('LR');
}
// 推定候補が発車便の系統に対して妥当か：
// - 特殊車種（スカニア・SORA・中型車）は、到着便が発車便と同一系統の場合のみ可。
// - 通常車種は、到着便が発車便と同一系統なら可。そうでなくても、到着車両の
//   所属営業所（fleet-full.json の depot）が「発車便の系統の担当営業所集合」に含まれれば可。
// - 車両の所属が引けない場合、または系統の担当営業所が引けない場合は、同一系統の到着車両のみ可。
function turnaroundEligible(candidate, depRoute) {
  if (!depRoute) return false;
  const sameRoute = !!(candidate.route && candidate.route === depRoute);
  if (isSpecialVehicle(candidate.vehicleId)) return sameRoute;
  if (sameRoute) return true;
  const offices = routeOfficeBases(depRoute);
  if (!offices || offices.size === 0) return false;
  const info = FLEET[candidate.vehicleId];
  if (!info || !info.depot) return false;
  return offices.has(info.depot);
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
  const baseMs = svc.getTime() - 9 * 3600 * 1000; // JST 0時のエポックミリ秒
  const routeFilter = stopCfg.routes || null;
  const turnCands = turnaroundCandidates(stopCfg.parentStopId, svc);
  const usedEst = new Set(); // 推定に使った車両は他の便に重複して割り当てない
  let deps = gtfs.departuresFor(stopCfg.parentStopId, svc, routeFilter);
  // 今日の全発車（時刻順）から、グループ（系統＋行き先＋のりば）ごとに
  // 「最終便」と「まだ発車が残っているか」を判定する（最終バス表示・運行終了表示用）
  const groupKeyOf = (route, headsign, stopId) => `${route}|${headsign}|${stopId}`;
  const todayGroups = new Map(); // key -> { route, routeColor, routeTextColor, headsign, platform, lastDepMs, lastTripId, hasRemaining }
  for (const dep of deps) {
    const key = groupKeyOf(dep.route, dep.headsign, dep.stopId);
    let g = todayGroups.get(key);
    if (!g) {
      g = {
        route: dep.route, routeColor: dep.routeColor || null, routeTextColor: dep.routeTextColor || null,
        headsign: dep.headsign, platform: dep.stopId, lastDepMs: 0, lastTripId: null, hasRemaining: false,
      };
      todayGroups.set(key, g);
    }
    if (dep.depMs >= g.lastDepMs) { g.lastDepMs = dep.depMs; g.lastTripId = dep.tripId; }
    if (dep.depMs >= now - 3 * 60 * 1000) {
      const st = rt.statusFor(dep);
      if (!(st && st.kind === 'departed')) g.hasRemaining = true;
    }
  }
  // 深夜帯は翌サービス日の早朝便も少し先まで見せる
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
  // 運行終了：今日は発車があった（予定されていた）が、もう残っていないグループ
  const endedGroups = [];
  for (const g of todayGroups.values()) {
    if (g.hasRemaining) continue;
    endedGroups.push({
      route: g.route, routeColor: g.routeColor, routeTextColor: g.routeTextColor,
      headsign: g.headsign, platform: g.platform, lastTime: new Date(g.lastDepMs).toISOString(),
    });
  }
  endedGroups.sort((a, b) => b.lastTime.localeCompare(a.lastTime));
  // 本日運休：その停留所を通るグループのうち、今日は発車が1本もないグループ
  const suspendedGroups = gtfs.stopGroups(stopCfg.parentStopId)
    .filter((g) => !routeFilter || routeFilter.includes(g.route))
    .filter((g) => !todayGroups.has(groupKeyOf(g.route, g.headsign, g.stopId)))
    .map((g) => ({
      route: g.route, routeColor: g.routeColor, routeTextColor: g.routeTextColor,
      headsign: g.headsign, platform: g.stopId,
    }));
  suspendedGroups.sort((a, b) => a.route.localeCompare(b.route, 'ja') || a.headsign.localeCompare(b.headsign, 'ja'));
  return { departures: result, endedGroups, suspendedGroups };
}

// 系統・行先ごとに、次の5本の発車時刻をまとめる（始発停留所向けの表示）
function groupDepartures(flat) {
  const groups = new Map();
  for (const dep of flat) {
    const key = `${dep.route}|${dep.headsign}|${dep.platform}`;
    if (!groups.has(key)) {
      groups.set(key, { route: dep.route, routeColor: dep.routeColor || null, routeTextColor: dep.routeTextColor || null, headsign: dep.headsign, platform: dep.platform, departures: [] });
    }
    const g = groups.get(key);
    if (g.departures.length < 5) g.departures.push(dep);
  }
  return [...groups.values()].sort((a, b) => a.departures[0].time.localeCompare(b.departures[0].time));
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml' };

function baseUrl(req) {
  if (config.siteUrl) return config.siteUrl.replace(/\/+$/, '');
  const proto = req.headers['x-forwarded-proto'] || 'http';
  return `${proto}://${req.headers.host}`;
}

function xmlEsc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// 公開中停留所を通る全系統の一覧（系統名・公式カラー・通る公開停留所・担当営業所）をGTFSから算出する
function buildRoutesList() {
  const stopByParent = new Map(config.stops.map((s) => [s.parentStopId, s]));
  const byRoute = gtfs.routesServingStops(config.stops.map((s) => s.parentStopId));
  const out = [];
  for (const r of byRoute.values()) {
    const stops = [...r.stops]
      .map((pid) => stopByParent.get(pid))
      .filter(Boolean)
      .map((s) => ({ slug: s.slug, name: s.name, area: s.area || '' }));
    stops.sort((a, b) => config.stops.findIndex((s) => s.slug === a.slug) - config.stops.findIndex((s) => s.slug === b.slug));
    // 担当営業所は静的GTFS（trips.txt の jp_office_id → office_jp.txt）から算出する。
    // 引けない系統は「その他」として扱えるよう、id 空文字のエントリを入れる。
    const offices = gtfs.officesForRoute(r.shortName);
    out.push({
      route: r.shortName,
      routeColor: r.color,
      routeTextColor: r.textColor,
      stops,
      offices: offices.length ? offices : [{ id: '', name: 'その他' }],
    });
  }
  out.sort((a, b) => a.route.localeCompare(b.route, 'ja'));
  return out;
}

// 系統運行状況（バス位置情報）：系統の方向ごとの代表停留所列と、
// GTFS-RTで追跡できる運行中車両の位置を返す。位置はRTの実データからのみ算出し、推測では作らない。
function buildRoutePositions(routeName) {
  const patterns = gtfs.routePatterns(routeName);
  if (!patterns.length) return null;
  let routeColor = null;
  let routeTextColor = null;
  const routeIds = new Set();
  for (const [routeId, r] of gtfs.routes) {
    if (r.shortName === routeName) {
      routeIds.add(routeId);
      if (routeColor === null) { routeColor = r.color; routeTextColor = r.textColor; }
    }
  }
  // 方向ごとの代表列と stopId -> index の対応
  const dirs = patterns.map((p) => ({
    direction: p.direction,
    headsign: p.headsign,
    stops: p.stops,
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
    const stops = gtfs.tripStops.get(tripId);
    if (!stops || stops.length === 0) continue;
    // RTの対象停留所：stopId が便の停留所列にあればそれを、無ければ currentStopSequence から特定する
    let target = null; // { index（便の列内）, stopId }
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
    if (repIndex === undefined) continue; // 代表列に無い停留所（区間便等）は位置を推測せず載せない
    const base = {
      vehicleId: v.vehicleId,
      vehicleInfo: FLEET[v.vehicleId] || null,
      tripId,
      headsign: trip.headsign,
    };
    if (v.status === 1) {
      // STOPPED_AT：その停留所に停車中
      dir.vehicles.push({
        ...base, state: 'stopped',
        atIndex: repIndex, afterIndex: null, nextIndex: null,
        atStopName: dir.stops[repIndex].name, nextStopName: null,
      });
    } else {
      // INCOMING_AT / IN_TRANSIT_TO：次の停留所へ走行中（または接近中）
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
  return { route: routeName, routeColor, routeTextColor, directions: dirs };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/robots.txt') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(`User-agent: *\nAllow: /\nSitemap: ${baseUrl(req)}/sitemap.xml\n`);
    return;
  }
  if (url.pathname === '/sitemap.xml') {
    const base = baseUrl(req);
    const urls = [`${base}/`, `${base}/about.html`, `${base}/positions.html`, ...config.stops.map((s) => `${base}/board?stop=${encodeURIComponent(s.slug)}`)];
    const body = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
      urls.map((u) => `  <url><loc>${xmlEsc(u)}</loc></url>`).join('\n') + '\n</urlset>\n';
    res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8' });
    res.end(body);
    return;
  }
  if (url.pathname === '/api/routes') {
    if (!gtfs.loadedAt) await loadGtfs();
    const body = {
      generatedAt: new Date().toISOString(),
      routes: gtfs.loadedAt ? buildRoutesList() : [],
      gtfsLoaded: !!gtfs.loadedAt,
    };
    res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
    return;
  }
  if (url.pathname === '/api/route-positions') {
    const routeName = url.searchParams.get('route') || '';
    if (!gtfs.loadedAt) await loadGtfs();
    const built = gtfs.loadedAt ? buildRoutePositions(routeName) : null;
    if (!built) {
      res.writeHead(404, { 'Content-Type': MIME['.json'] });
      res.end(JSON.stringify({ error: 'unknown route' }));
      return;
    }
    const body = {
      ...built,
      generatedAt: new Date().toISOString(),
      rtUpdatedAt: rt.updatedAt ? rt.updatedAt.toISOString() : null,
      gtfsLoaded: !!gtfs.loadedAt,
    };
    res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
    return;
  }
  if (url.pathname === '/api/departures') {
    const slug = url.searchParams.get('stop') || '';
    const stopCfg = config.stops.find((s) => s.slug === slug);
    if (!stopCfg) {
      res.writeHead(404, { 'Content-Type': MIME['.json'] });
      res.end(JSON.stringify({ error: 'unknown stop' }));
      return;
    }
    if (!gtfs.loadedAt) await loadGtfs();
    const built = gtfs.loadedAt ? buildDepartures(stopCfg) : { departures: [], endedGroups: [], suspendedGroups: [] };
    const flat = built.departures;
    const body = {
      stop: { slug: stopCfg.slug, name: stopCfg.name, note: stopCfg.note || '' },
      generatedAt: new Date().toISOString(),
      rtUpdatedAt: rt.updatedAt ? rt.updatedAt.toISOString() : null,
      departures: flat,
      groups: groupDepartures(flat),
      endedGroups: built.endedGroups,
      suspendedGroups: built.suspendedGroups,
      gtfsLoaded: !!gtfs.loadedAt,
    };
    res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
    return;
  }
  if (url.pathname === '/api/trip') {
    const tripId = url.searchParams.get('tripId') || '';
    if (!gtfs.loadedAt) await loadGtfs();
    const detail = gtfs.loadedAt ? gtfs.tripDetail(tripId, serviceDateJst()) : null;
    if (!detail) {
      res.writeHead(404, { 'Content-Type': MIME['.json'] });
      res.end(JSON.stringify({ error: 'unknown trip' }));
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
    // この便が、乗車停留所のグループ（系統＋行き先＋のりば）における今日の最終便かどうか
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
    const body = {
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
        name: s.name,
        arr: new Date(s.arrMs).toISOString(),
        dep: new Date(s.depMs).toISOString(),
      })),
    };
    res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
    return;
  }
  if (url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': MIME['.json'] });
    res.end(JSON.stringify({ ok: true, gtfsLoaded: !!gtfs.loadedAt, rtUpdatedAt: rt.updatedAt ? rt.updatedAt.toISOString() : null }));
    return;
  }
  if (url.pathname === '/api/stops') {
    res.writeHead(200, { 'Content-Type': MIME['.json'] });
    res.end(JSON.stringify({ siteName: config.siteName, stops: config.stops, adsenseClient: config.adsenseClient, adsenseSlot: config.adsenseSlot }));
    return;
  }
  // 静的ファイル
  let filePath = url.pathname === '/' ? '/index.html' : url.pathname;
  if (filePath === '/board') filePath = '/board.html';
  if (filePath === '/positions') filePath = '/positions.html';
  const full = path.join(__dirname, path.normalize(filePath).replace(/^([/\\])+/, ''));
  if (!full.startsWith(__dirname) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }
  // 発車標ページは停留所ごとのタイトル・説明・OGP・canonicalを差し込む（SNSシェアと検索対策）
  if (filePath === '/board.html') {
    const slug = url.searchParams.get('stop') || '';
    const stopCfg = config.stops.find((s) => s.slug === slug);
    let html = fs.readFileSync(full, 'utf8');
    if (stopCfg) {
      const pageUrl = `${baseUrl(req)}/board?stop=${encodeURIComponent(stopCfg.slug)}`;
      const title = `${stopCfg.name} 発車標（都営バス）| リアルタイム接近表示`;
      const desc = `${stopCfg.name}の都営バス発車時刻をリアルタイム表示。系統・行先ごとに次の5本までの時刻と、バスの接近情報（あと◯つ前／バス到着）が分かります。`;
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
  res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' });
  fs.createReadStream(full).pipe(res);
});

async function main() {
  await loadGtfs();
  await rt.poll();
  setInterval(async () => { await rt.poll(); }, (config.rtPollSeconds || 30) * 1000);
  // 静的GTFSは毎日更新されるため、6時間ごとに再取得
  setInterval(() => { loadGtfs(); }, 6 * 3600 * 1000);
  const port = process.env.PORT || config.port || 8080;
  server.listen(port, () => console.log(`[server] listening on :${port}`));
}

main();
