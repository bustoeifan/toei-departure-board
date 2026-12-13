'use strict';
// 都営バス静的GTFSの読み込みと、対象停留所の発車データ構築
const fs = require('fs');
const path = require('path');
const https = require('https');
const unzipper = require('unzipper');

function fetchBuffer(url, redirects = 5) {
  return new Promise((resolve, reject) => {
    https.get(url, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume();
        resolve(fetchBuffer(res.headers.location, redirects - 1));
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode} for ${url}`));
        return;
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    }).on('error', reject);
  });
}

function parseCsv(text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l.length > 0);
  const header = lines[0].split(',');
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(',');
    const row = {};
    header.forEach((h, idx) => { row[h] = cols[idx] !== undefined ? cols[idx] : ''; });
    rows.push(row);
  }
  return rows;
}

// zipエントリのストリームを1行ずつ読む（stop_times.txt の全文保持を避け、ピークメモリを抑える）
async function streamLines(stream, fn) {
  let rest = '';
  for await (const chunk of stream) {
    rest += chunk.toString('utf8');
    let idx;
    while ((idx = rest.indexOf('\n')) >= 0) {
      const line = rest.slice(0, idx).replace(/\r$/, '');
      rest = rest.slice(idx + 1);
      if (line.length > 0) fn(line);
    }
  }
  const last = rest.replace(/\r$/, '');
  if (last.length > 0) fn(last);
}

function timeToSeconds(t) {
  const [h, m, s] = t.split(':').map(Number);
  return h * 3600 + m * 60 + (s || 0);
}

// 系統→担当営業所の上書き（利用者確認による実態優先で、最優先）。
// 資料館（route-depot.json）・GTFSの trips 集計と実態が異なることが利用者確認で判明した系統のみ、最小限で登録する。
// キー: route_short_name、値: 営業所名の配列（この値がそのまま担当営業所になる）。
const ROUTE_OFFICE_OVERRIDES = {
  '海０１（ＫＭ０１）': ['有明営業所'], // GTFS上は品川営業所の便もあるが、実態は有明営業所のみ（利用者確認。資料館とも一致）
  '亀２１': ['有明営業所'], // GTFS上は江東営業所の便（14%）もあるが、実態は有明営業所のみ（利用者確認。資料館とも一致）
  '浜９５': ['品川営業所'], // GTFS上は港南支所の便（14%）もあるが、実態は品川営業所のみ（利用者確認。資料館とも一致）
  '橋８６': ['品川営業所'], // GTFS上は港南支所の便（10%）もあるが、実態は品川営業所のみ（利用者確認。資料館とも一致）
  '錦１１': ['江東営業所'], // GTFS上は港南支所の便（6%）もあるが、実態は江東営業所のみ（利用者確認。資料館とも一致）
  '都０４': ['港南支所', '臨海支所'], // 資料館は港南のみだが、利用者確定によりGTFS由来どおり港南支所＋臨海支所とする（以前の「港南＋有明」上書きは利用者が訂正し撤回）
  '反９６': ['港南支所'], // GTFS上は品川営業所が多数だが、資料館準拠で港南支所のみ（利用者確定）
};

class GtfsData {
  constructor(focusParentStopIds = []) {
    this.focusParents = new Set(focusParentStopIds);
    this.loadedAt = null;
    this.routes = new Map();      // route_id -> { shortName }
    this.trips = new Map();       // trip_id -> { routeId, serviceId, headsign }
    this.calendar = new Map();    // service_id -> { days:[bool x7 Mon..Sun], start, end }
    this.calendarDates = new Map(); // `${service_id}|${yyyymmdd}` -> exception_type (1=運行,2=運休)
    this.stopChildren = new Map();  // parentStopId -> [child stop_id]
    this.stopNames = new Map();     // stop_id -> stop_name
    this.stopCoords = new Map();    // stop_id -> { lat, lon }（stops.txt の stop_lat/stop_lon。地図表示用）
    this.platformCodes = new Map(); // stop_id -> platform_code（のりば番号。無い停留所は未登録）
    this.parentOf = new Map();      // stop_id -> parent_station
    this.departuresByStop = new Map(); // child stop_id -> [{ tripId, seq, depSec }]
    this.tripStops = new Map();     // trip_id -> [{ seq, stopId, arrSec, depSec }]（seq順）
    this.officeNames = new Map();   // office_id -> office_name（office_jp.txt 由来）
    this.routeOffices = new Map();  // route_short_name -> Set<office_id>（trips.txt の jp_office_id 由来）
    this.routeDepots = null;        // route_short_name -> [営業所基名]（route-depot.json 由来。未読込/読込失敗時は null）
    this.routeDepotsLoadAttempted = false; // route-depot.json の読み込みを試行済みか（GTFS読み込み時に一度だけ読む）
    this.officeByBaseCache = null;  // 営業所基名 -> { id, name }（officeNames から構築。parse時にクリア）
    this.stopGroupsCache = new Map(); // parentStopId -> stopGroups() の結果（parse時にクリア）
    this.routePatternsCache = new Map(); // route_short_name -> routePatterns() の結果（parse時にクリア）
  }

  async loadFromZipBuffer(buf) {
    const dir = await unzipper.Open.buffer(buf);
    const wanted = ['routes.txt', 'trips.txt', 'stops.txt', 'calendar.txt', 'calendar_dates.txt'];
    const optional = ['office_jp.txt']; // GTFS-JP拡張。無くても読み込みは継続する
    const texts = {};
    let hasStopTimes = false;
    for (const file of dir.files) {
      const base = path.basename(file.path);
      if (base === 'stop_times.txt') { hasStopTimes = true; continue; }
      if (wanted.includes(base) || optional.includes(base)) {
        texts[base] = (await file.buffer()).toString('utf8');
      }
    }
    for (const name of wanted) {
      if (!texts[name]) throw new Error(`GTFS zip missing ${name}`);
    }
    if (!hasStopTimes) throw new Error('GTFS zip missing stop_times.txt');
    // stop_times.txt（約84MB）は全文を文字列で保持せず、zipからストリームで1行ずつ読む。
    // パスごとにzipを開き直すことで、ピークメモリを抑える（Render無料枠512MB対策）。
    const stopTimesPass = async (fn) => {
      const dir2 = await unzipper.Open.buffer(buf);
      const entry = dir2.files.find((f) => path.basename(f.path) === 'stop_times.txt');
      let idx = null;
      await streamLines(entry.stream(), (line) => {
        const cols = line.replace(/^\uFEFF/, '').split(',');
        if (!idx) {
          idx = {
            trip: cols.indexOf('trip_id'),
            arr: cols.indexOf('arrival_time'),
            dep: cols.indexOf('departure_time'),
            stop: cols.indexOf('stop_id'),
            seq: cols.indexOf('stop_sequence'),
          };
          return;
        }
        fn(cols, idx);
      });
    };
    await this.parse(texts, stopTimesPass);
    this.loadRouteDepots();
    this.loadedAt = new Date();
  }

  // 資料館準拠の系統→担当営業所対応（route-depot.json）を一度だけ読み込む。
  // 配置場所はプロジェクト構成（lib/ の親）と配布バンドル構成（同一フォルダ）の両方に対応する。
  // ファイルが無い・壊れている場合は null のままにし、従来動作（GTFS由来）で継続する。
  loadRouteDepots() {
    if (this.routeDepotsLoadAttempted) return;
    this.routeDepotsLoadAttempted = true;
    const candidates = [
      path.join(__dirname, '..', 'route-depot.json'),
      path.join(__dirname, 'route-depot.json'),
    ];
    for (const p of candidates) {
      try {
        const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          this.routeDepots = parsed;
          return;
        }
      } catch (e) { /* 次の候補へ。無ければ routeDepots は null のまま */ }
    }
  }

  // 営業所基名（「営業所」「支所」を除いた名称）-> { id, name } の対応を office_jp.txt 由来の名称から構築する。
  officeByBase() {
    if (this.officeByBaseCache) return this.officeByBaseCache;
    const map = new Map();
    for (const [id, name] of this.officeNames) {
      const base = String(name || '').replace(/(営業所|支所)$/, '');
      if (base && !map.has(base)) map.set(base, { id, name });
    }
    this.officeByBaseCache = map;
    return map;
  }

  async parse(texts, stopTimesPass) {
    this.routes.clear(); this.trips.clear(); this.calendar.clear();
    this.calendarDates.clear(); this.stopChildren.clear(); this.departuresByStop.clear();
    this.tripStops.clear(); this.stopNames.clear(); this.parentOf.clear();
    this.stopCoords.clear(); this.platformCodes.clear();
    this.officeNames.clear(); this.routeOffices.clear(); this.stopGroupsCache.clear();
    this.routePatternsCache.clear(); this.officeByBaseCache = null;

    // stop_id / trip_id の正規インスタンス（小さいファイル由来の文字列）を使い回し、
    // stop_times.txt の巨大な文字列がスライス経由で保持され続けるのを防ぐ
    const stopCanon = new Map();
    for (const s of parseCsv(texts['stops.txt'])) {
      stopCanon.set(s.stop_id, s.stop_id);
      this.stopNames.set(s.stop_id, s.stop_name || s.stop_id);
      const lat = parseFloat(s.stop_lat);
      const lon = parseFloat(s.stop_lon);
      if (Number.isFinite(lat) && Number.isFinite(lon) && (lat !== 0 || lon !== 0)) {
        this.stopCoords.set(s.stop_id, { lat, lon });
      }
      if (s.platform_code) this.platformCodes.set(s.stop_id, s.platform_code);
      if (s.parent_station) this.parentOf.set(s.stop_id, s.parent_station);
      if (s.parent_station) {
        if (!this.stopChildren.has(s.parent_station)) this.stopChildren.set(s.parent_station, []);
        this.stopChildren.get(s.parent_station).push(s.stop_id);
      }
    }
    const tripRows = parseCsv(texts['trips.txt']);
    const tripCanon = new Map();
    for (const t of tripRows) tripCanon.set(t.trip_id, t.trip_id);

    // 対象停留所（config登録分）の のりば一覧。指定がある場合は関係する便だけを保持してメモリを節約する
    const focusStops = new Set();
    if (this.focusParents.size > 0) {
      for (const p of this.focusParents) {
        for (const child of this.stopChildren.get(p) || []) focusStops.add(child);
      }
    }
    const useFocus = focusStops.size > 0;

    // stop_times.txt は行数が非常に多いので、ストリームで1行ずつ走査する（3パス）
    const focusTrips = new Set();
    if (useFocus) {
      await stopTimesPass((c, idx) => {
        if (focusStops.has(c[idx.stop])) {
          const canon = tripCanon.get(c[idx.trip]);
          if (canon !== undefined) focusTrips.add(canon);
        }
      });
    }
    const tripMaxSeq = new Map();
    await stopTimesPass((c, idx) => {
      const tripId = tripCanon.get(c[idx.trip]);
      if (tripId === undefined) return;
      if (useFocus && !focusTrips.has(tripId)) return;
      const seq = Number(c[idx.seq]);
      if (!tripMaxSeq.has(tripId) || seq > tripMaxSeq.get(tripId)) tripMaxSeq.set(tripId, seq);
      if (!this.tripStops.has(tripId)) this.tripStops.set(tripId, []);
      this.tripStops.get(tripId).push({
        seq,
        stopId: stopCanon.get(c[idx.stop]) || c[idx.stop],
        arrSec: timeToSeconds(c[idx.arr] || c[idx.dep]),
        depSec: timeToSeconds(c[idx.dep] || c[idx.arr]),
      });
    });
    for (const arr of this.tripStops.values()) arr.sort((a, b) => a.seq - b.seq);
    await stopTimesPass((c, idx) => {
      const stopId = stopCanon.get(c[idx.stop]);
      if (stopId === undefined) return;
      if (useFocus && !focusStops.has(stopId)) return;
      const tripId = tripCanon.get(c[idx.trip]);
      if (tripId === undefined) return;
      const seq = Number(c[idx.seq]);
      // 終着停留所への到着は発車ではないので発車標には載せない
      if (seq >= (tripMaxSeq.get(tripId) || 0)) return;
      if (!this.departuresByStop.has(stopId)) this.departuresByStop.set(stopId, []);
      this.departuresByStop.get(stopId).push({
        tripId,
        seq,
        depSec: timeToSeconds(c[idx.dep] || c[idx.arr]),
      });
    });

    // 対象便に関係する trips / routes / calendar だけを保持する
    const usedRoutes = new Set();
    const usedServices = new Set();
    for (const t of tripRows) {
      const tripId = tripCanon.get(t.trip_id);
      if (useFocus && !focusTrips.has(tripId)) continue;
      this.trips.set(tripId, { routeId: t.route_id, serviceId: t.service_id, headsign: t.trip_headsign || '', direction: t.direction_id || '' });
      usedRoutes.add(t.route_id);
      usedServices.add(t.service_id);
    }
    const routeRows = parseCsv(texts['routes.txt']);
    for (const r of routeRows) {
      if (useFocus && !usedRoutes.has(r.route_id)) continue;
      this.routes.set(r.route_id, {
        shortName: r.route_short_name || r.route_long_name || r.route_id,
        color: r.route_color ? `#${r.route_color}` : null,
        textColor: r.route_text_color ? `#${r.route_text_color}` : null,
      });
    }
    // 営業所名（office_jp.txt）と、系統→担当営業所（trips.txt の jp_office_id）を静的GTFSから算出する。
    // 担当営業所は便単位で決まるため、全便を対象に route_short_name 単位で集約する（RT観測には依存しない）。
    if (texts['office_jp.txt']) {
      for (const o of parseCsv(texts['office_jp.txt'])) {
        if (o.office_id) this.officeNames.set(o.office_id.trim(), o.office_name || '');
      }
    }
    const shortNameByRouteId = new Map(routeRows.map((r) => [r.route_id, r.route_short_name || r.route_long_name || r.route_id]));
    for (const t of tripRows) {
      const officeId = (t.jp_office_id || '').trim();
      if (!officeId) continue;
      const shortName = shortNameByRouteId.get(t.route_id);
      if (!shortName) continue;
      if (!this.routeOffices.has(shortName)) this.routeOffices.set(shortName, new Set());
      this.routeOffices.get(shortName).add(officeId);
    }
    for (const c of parseCsv(texts['calendar.txt'])) {
      if (useFocus && !usedServices.has(c.service_id)) continue;
      this.calendar.set(c.service_id, {
        days: [c.monday, c.tuesday, c.wednesday, c.thursday, c.friday, c.saturday, c.sunday].map((v) => v === '1'),
        start: c.start_date, end: c.end_date,
      });
    }
    for (const cd of parseCsv(texts['calendar_dates.txt'])) {
      if (useFocus && !usedServices.has(cd.service_id)) continue;
      this.calendarDates.set(`${cd.service_id}|${cd.date}`, Number(cd.exception_type));
    }
  }

  serviceRunsOn(serviceId, yyyymmdd, weekdayMon0) {
    const ex = this.calendarDates.get(`${serviceId}|${yyyymmdd}`);
    if (ex === 1) return true;
    if (ex === 2) return false;
    const cal = this.calendar.get(serviceId);
    if (!cal) return false;
    if (yyyymmdd < cal.start || yyyymmdd > cal.end) return false;
    return cal.days[weekdayMon0];
  }

  // parentStopId 配下の全のりばについて、serviceDate（JSTのDate, 0時）基準の発車一覧を返す
  // routeFilter: 系統名（route_short_name）の配列。指定時はその系統だけを返す
  departuresFor(parentStopId, serviceDate, routeFilter = null) {
    // serviceDate は「JSTのサービス日をUTC日付として持つDate」（サーバーのTZに依存しない）
    const y = serviceDate.getUTCFullYear();
    const m = String(serviceDate.getUTCMonth() + 1).padStart(2, '0');
    const d = String(serviceDate.getUTCDate()).padStart(2, '0');
    const yyyymmdd = `${y}${m}${d}`;
    const dow = serviceDate.getUTCDay(); // 0=Sun
    const weekdayMon0 = (dow + 6) % 7;
    // JST 0時のエポックミリ秒（UTC 0時から9時間前）
    const baseMs = Date.UTC(y, serviceDate.getUTCMonth(), serviceDate.getUTCDate()) - 9 * 3600 * 1000;
    const out = [];
    const children = this.stopChildren.get(parentStopId) || [];
    for (const stopId of children) {
      const deps = this.departuresByStop.get(stopId) || [];
      for (const dep of deps) {
        const trip = this.trips.get(dep.tripId);
        if (!trip) continue;
        if (!this.serviceRunsOn(trip.serviceId, yyyymmdd, weekdayMon0)) continue;
        const route = this.routes.get(trip.routeId);
        if (routeFilter && !(route && routeFilter.includes(route.shortName))) continue;
        out.push({
          tripId: dep.tripId,
          stopId,
          platformCode: this.platformCodes.get(stopId) || null,
          seq: dep.seq,
          route: route ? route.shortName : '',
          routeColor: route ? route.color : null,
          routeTextColor: route ? route.textColor : null,
          headsign: trip.headsign,
          depMs: baseMs + dep.depSec * 1000,
        });
      }
    }
    out.sort((a, b) => a.depMs - b.depMs);
    return out;
  }

  // 指定した親停留所群について、「発車のある系統」と「その系統が発車する親停留所」の一覧を算出する。
  // 戻り値: Map<route_short_name, { shortName, color, textColor, stops: Set<parentStopId> }>
  // 発車ベース（departuresByStop）で判定するので、終着のみの停留所は含まれない。
  routesServingStops(parentStopIds) {
    const byRoute = new Map();
    for (const parentId of parentStopIds) {
      const children = this.stopChildren.get(parentId) || [];
      for (const child of children) {
        for (const dep of this.departuresByStop.get(child) || []) {
          const trip = this.trips.get(dep.tripId);
          if (!trip) continue;
          const route = this.routes.get(trip.routeId);
          if (!route) continue;
          let entry = byRoute.get(route.shortName);
          if (!entry) {
            entry = { shortName: route.shortName, color: route.color, textColor: route.textColor, stops: new Set() };
            byRoute.set(route.shortName, entry);
          }
          entry.stops.add(parentId);
        }
      }
    }
    return byRoute;
  }

  // 系統の担当営業所一覧を返す。戻り値: [{ id, name }]。
  // 優先順位: 1) 利用者確認の上書き（ROUTE_OFFICE_OVERRIDES）
  //           2) 資料館準拠の route-depot.json（営業所基名を office_jp.txt の営業所名・id に変換）
  //           3) GTFS trips（jp_office_id）由来の集計（フォールバック、office_id 昇順）
  // 営業所が引けない系統は空配列を返す（呼び出し側で「その他」として扱う）。
  officesForRoute(shortName) {
    // 1) 利用者確認による実態優先の上書き（最小限に留める）。
    // id は office_jp.txt の営業所名から逆引きし、GTFS算出の同名営業所と同一エントリにまとまるようにする。
    const override = ROUTE_OFFICE_OVERRIDES[shortName];
    if (override) {
      return override.map((name) => {
        let id = '';
        for (const [oid, oname] of this.officeNames) { if (oname === name) { id = oid; break; } }
        return { id, name };
      });
    }
    // 2) 資料館準拠の対応表。営業所基名を office_jp.txt の名称（基名で照合）に変換して返す。
    //    office_jp に無い基名（他社局など）は変換できないため除外し、1件も変換できない場合は次段へ落とす。
    this.loadRouteDepots();
    const depots = this.routeDepots && this.routeDepots[shortName];
    if (Array.isArray(depots) && depots.length > 0) {
      const byBase = this.officeByBase();
      const out = [];
      const seen = new Set();
      for (const base of depots) {
        const o = byBase.get(base);
        if (o && !seen.has(o.id)) { seen.add(o.id); out.push({ id: o.id, name: o.name }); }
      }
      if (out.length > 0) return out;
    }
    // 3) GTFS由来のフォールバック。
    const ids = this.routeOffices.get(shortName);
    if (!ids || ids.size === 0) return [];
    return [...ids]
      .sort()
      .map((id) => ({ id, name: this.officeNames.get(id) || '' }))
      .filter((o) => o.name);
  }

  // 親停留所を通る全グループ（系統＋行き先＋のりば）の一覧を返す。
  // 曜日・サービス日を問わず「ダイヤ上その停留所から発車する便が存在する」グループであり、
  // 今日の発車一覧と突き合わせて「本日運休」の判定に使う。
  // 戻り値: [{ route, routeColor, routeTextColor, headsign, stopId }]（結果はキャッシュする）
  stopGroups(parentStopId) {
    const cached = this.stopGroupsCache.get(parentStopId);
    if (cached) return cached;
    const map = new Map();
    for (const child of this.stopChildren.get(parentStopId) || []) {
      for (const dep of this.departuresByStop.get(child) || []) {
        const trip = this.trips.get(dep.tripId);
        if (!trip) continue;
        const route = this.routes.get(trip.routeId);
        if (!route) continue;
        const key = `${route.shortName}|${trip.headsign}|${child}`;
        if (!map.has(key)) {
          map.set(key, {
            route: route.shortName,
            routeColor: route.color,
            routeTextColor: route.textColor,
            headsign: trip.headsign,
            stopId: child,
            platformCode: this.platformCodes.get(child) || null,
          });
        }
      }
    }
    const out = [...map.values()];
    this.stopGroupsCache.set(parentStopId, out);
    return out;
  }

  // 系統の「方向ごとの代表停留所列」を返す。系統運行状況（バス位置情報）ページ用。
  // 保持している便（対象停留所を通る便のみ）の停留所列パターンを方向ごとに集計し、
  // 最も便数の多いパターン（同数なら停留所数の多い方）を代表列とする。
  // 戻り値: [{ direction, headsign, stops: [{ stopId, name }] }]（direction 昇順）
  // 系統が存在しない場合は空配列。結果はキャッシュする。
  routePatterns(shortName) {
    const cached = this.routePatternsCache.get(shortName);
    if (cached) return cached;
    const routeIds = new Set();
    for (const [routeId, r] of this.routes) {
      if (r.shortName === shortName) routeIds.add(routeId);
    }
    const byDir = new Map(); // direction -> { patterns: Map<key, { stops, count, headsigns: Map<headsign, count> }> }
    if (routeIds.size > 0) {
      for (const [tripId, trip] of this.trips) {
        if (!routeIds.has(trip.routeId)) continue;
        const stops = this.tripStops.get(tripId);
        if (!stops || stops.length === 0) continue;
        const dir = trip.direction || '';
        let d = byDir.get(dir);
        if (!d) { d = { patterns: new Map() }; byDir.set(dir, d); }
        const key = stops.map((s) => s.stopId).join(',');
        let p = d.patterns.get(key);
        if (!p) { p = { stops, count: 0, headsigns: new Map() }; d.patterns.set(key, p); }
        p.count++;
        p.headsigns.set(trip.headsign, (p.headsigns.get(trip.headsign) || 0) + 1);
      }
    }
    const out = [];
    for (const dir of [...byDir.keys()].sort()) {
      const d = byDir.get(dir);
      let best = null;
      for (const p of d.patterns.values()) {
        if (!best || p.count > best.count || (p.count === best.count && p.stops.length > best.stops.length)) best = p;
      }
      if (!best) continue;
      let headsign = '';
      let hsCount = -1;
      for (const [h, c] of best.headsigns) { if (c > hsCount) { hsCount = c; headsign = h; } }
      out.push({
        direction: dir,
        headsign,
        stops: best.stops.map((s) => {
          const c = this.stopCoords.get(s.stopId);
          return {
            stopId: s.stopId,
            name: this.stopNames.get(s.stopId) || s.stopId,
            lat: c ? c.lat : null,
            lon: c ? c.lon : null,
          };
        }),
      });
    }
    this.routePatternsCache.set(shortName, out);
    return out;
  }

  // 便の終点（到着時刻つき）。折り返し推定用
  tripEnd(tripId, serviceDate) {
    const stops = this.tripStops.get(tripId);
    if (!stops || stops.length === 0) return null;
    const last = stops[stops.length - 1];
    const baseMs = Date.UTC(serviceDate.getUTCFullYear(), serviceDate.getUTCMonth(), serviceDate.getUTCDate()) - 9 * 3600 * 1000;
    return { stopId: last.stopId, parentId: this.parentOf.get(last.stopId) || null, arrMs: baseMs + last.arrSec * 1000 };
  }

  // 1便分の全停留所（時刻つき）を返す。便詳細表示用
  tripDetail(tripId, serviceDate) {
    const stops = this.tripStops.get(tripId);
    if (!stops) return null;
    const baseMs = Date.UTC(serviceDate.getUTCFullYear(), serviceDate.getUTCMonth(), serviceDate.getUTCDate()) - 9 * 3600 * 1000;
    const trip = this.trips.get(tripId);
    const route = trip ? this.routes.get(trip.routeId) : null;
    return {
      tripId,
      route: route ? route.shortName : '',
      routeColor: route ? route.color : null,
      routeTextColor: route ? route.textColor : null,
      headsign: trip ? trip.headsign : '',
      stops: stops.map((s) => ({
        seq: s.seq,
        stopId: s.stopId,
        name: this.stopNames.get(s.stopId) || s.stopId,
        arrMs: baseMs + s.arrSec * 1000,
        depMs: baseMs + s.depSec * 1000,
      })),
    };
  }
}

module.exports = { GtfsData, fetchBuffer };
