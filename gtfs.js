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

function timeToSeconds(t) {
  const [h, m, s] = t.split(':').map(Number);
  return h * 3600 + m * 60 + (s || 0);
}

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
    this.parentOf = new Map();      // stop_id -> parent_station
    this.departuresByStop = new Map(); // child stop_id -> [{ tripId, seq, depSec }]
    this.tripStops = new Map();     // trip_id -> [{ seq, stopId, arrSec, depSec }]（seq順）
    this.officeNames = new Map();   // office_id -> office_name（office_jp.txt 由来）
    this.routeOffices = new Map();  // route_short_name -> Set<office_id>（trips.txt の jp_office_id 由来）
  }

  async loadFromZipBuffer(buf) {
    const dir = await unzipper.Open.buffer(buf);
    const wanted = ['routes.txt', 'trips.txt', 'stops.txt', 'stop_times.txt', 'calendar.txt', 'calendar_dates.txt'];
    const optional = ['office_jp.txt']; // GTFS-JP拡張。無くても読み込みは継続する
    const texts = {};
    for (const file of dir.files) {
      const base = path.basename(file.path);
      if (wanted.includes(base) || optional.includes(base)) {
        texts[base] = (await file.buffer()).toString('utf8');
      }
    }
    for (const name of wanted) {
      if (!texts[name]) throw new Error(`GTFS zip missing ${name}`);
    }
    this.parse(texts);
    this.loadedAt = new Date();
  }

  parse(texts) {
    this.routes.clear(); this.trips.clear(); this.calendar.clear();
    this.calendarDates.clear(); this.stopChildren.clear(); this.departuresByStop.clear();
    this.tripStops.clear(); this.stopNames.clear(); this.parentOf.clear();
    this.officeNames.clear(); this.routeOffices.clear();

    // stop_id / trip_id の正規インスタンス（小さいファイル由来の文字列）を使い回し、
    // stop_times.txt の巨大な文字列がスライス経由で保持され続けるのを防ぐ
    const stopCanon = new Map();
    for (const s of parseCsv(texts['stops.txt'])) {
      stopCanon.set(s.stop_id, s.stop_id);
      this.stopNames.set(s.stop_id, s.stop_name || s.stop_id);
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

    // stop_times.txt は行数が非常に多いので、全文を配列化せず indexOf で1行ずつ走査する（3パス）
    const text = texts['stop_times.txt'].replace(/^\uFEFF/, '');
    const nl0 = text.indexOf('\n');
    const header = text.slice(0, nl0).replace(/\r$/, '').split(',');
    const iTrip = header.indexOf('trip_id');
    const iArr = header.indexOf('arrival_time');
    const iDep = header.indexOf('departure_time');
    const iStop = header.indexOf('stop_id');
    const iSeq = header.indexOf('stop_sequence');
    const eachLine = (fn) => {
      let pos = nl0 + 1;
      while (pos < text.length) {
        let end = text.indexOf('\n', pos);
        if (end === -1) end = text.length;
        if (end > pos) fn(text.slice(pos, end).replace(/\r$/, '').split(','));
        pos = end + 1;
      }
    };
    const focusTrips = new Set();
    if (useFocus) {
      eachLine((c) => {
        if (focusStops.has(c[iStop])) {
          const canon = tripCanon.get(c[iTrip]);
          if (canon !== undefined) focusTrips.add(canon);
        }
      });
    }
    const tripMaxSeq = new Map();
    eachLine((c) => {
      const tripId = tripCanon.get(c[iTrip]);
      if (tripId === undefined) return;
      if (useFocus && !focusTrips.has(tripId)) return;
      const seq = Number(c[iSeq]);
      if (!tripMaxSeq.has(tripId) || seq > tripMaxSeq.get(tripId)) tripMaxSeq.set(tripId, seq);
      if (!this.tripStops.has(tripId)) this.tripStops.set(tripId, []);
      this.tripStops.get(tripId).push({
        seq,
        stopId: stopCanon.get(c[iStop]) || c[iStop],
        arrSec: timeToSeconds(c[iArr] || c[iDep]),
        depSec: timeToSeconds(c[iDep] || c[iArr]),
      });
    });
    for (const arr of this.tripStops.values()) arr.sort((a, b) => a.seq - b.seq);
    eachLine((c) => {
      const stopId = stopCanon.get(c[iStop]);
      if (stopId === undefined) return;
      if (useFocus && !focusStops.has(stopId)) return;
      const tripId = tripCanon.get(c[iTrip]);
      if (tripId === undefined) return;
      const seq = Number(c[iSeq]);
      // 終着停留所への到着は発車ではないので発車標には載せない
      if (seq >= (tripMaxSeq.get(tripId) || 0)) return;
      if (!this.departuresByStop.has(stopId)) this.departuresByStop.set(stopId, []);
      this.departuresByStop.get(stopId).push({
        tripId,
        seq,
        depSec: timeToSeconds(c[iDep] || c[iArr]),
      });
    });

    // 対象便に関係する trips / routes / calendar だけを保持する
    const usedRoutes = new Set();
    const usedServices = new Set();
    for (const t of tripRows) {
      const tripId = tripCanon.get(t.trip_id);
      if (useFocus && !focusTrips.has(tripId)) continue;
      this.trips.set(tripId, { routeId: t.route_id, serviceId: t.service_id, headsign: t.trip_headsign || '' });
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

  // 系統の担当営業所一覧を返す。戻り値: [{ id, name }]（office_id 昇順）。
  // 営業所が引けない系統は空配列を返す（呼び出し側で「その他」として扱う）。
  officesForRoute(shortName) {
    const ids = this.routeOffices.get(shortName);
    if (!ids || ids.size === 0) return [];
    return [...ids]
      .sort()
      .map((id) => ({ id, name: this.officeNames.get(id) || '' }))
      .filter((o) => o.name);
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
