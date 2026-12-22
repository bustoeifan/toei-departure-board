'use strict';
// 都営バス静的GTFSの読み込みと発車データ構築（Ver.5.0: 全停留所対応）
//
// メモリ設計（Render無料512MB / --max-old-space-size=320 対策）:
// stop_times.txt（約119万行）をJSオブジェクトで保持せず、TypedArrayのCSR
// （Compressed Sparse Row）索引に格納する。
//   - 便別停留所列: tripStopStart（便ごとの開始位置）+
//     tsStopIdx(Uint16) / tsSeq(Uint16) / tsArrSec(Int32) / tsDepSec(Int32)
//   - 停留所別発車列: depStart（子停留所ごとの開始位置）+ depTripPos(Uint32)
//     （便別列への位置。終着便は除外し、発車時刻順にソート済み）
//   - shapes: shapeStart + Float32Array の緯度・経度
// 便・停留所・系統のメタデータだけを通常オブジェクト/Mapで保持する。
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
  if (!lines.length) return [];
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
  if (!t) return 0;
  const c1 = t.indexOf(':');
  const c2 = t.indexOf(':', c1 + 1);
  const h = Number(t.slice(0, c1));
  const m = Number(t.slice(c1 + 1, c2 < 0 ? undefined : c2));
  const s = c2 < 0 ? 0 : Number(t.slice(c2 + 1));
  return h * 3600 + m * 60 + (s || 0);
}

// 検索用の文字列正規化（全角→半角、小文字化、カタカナ→ひらがな、空白・記号除去）
function normalizeSearchText(s) {
  let out = String(s || '');
  out = out.replace(/[Ａ-Ｚａ-ｚ０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
  out = out.replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
  out = out.toLowerCase().replace(/[\s　・\-ー－()（）]/g, '');
  return out;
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
  // focusParentStopIds は後方互換のため受け取るが、Ver.5.0 では全停留所を保持する。
  // opts.parentGrouping: 'prefix' の場合、parent_station が無いGTFS（横浜市営）向けに
  //   stop_id の "_" 前（停留所コード）で親停留所を合成する。同名で近接（500m以内）の
  //   コード同士は同一停留所として統合する（例：保土ケ谷車庫前）。
  // opts.useRouteDepots: false の場合、都営用の系統→営業所上書き・route-depot.json を使わない。
  // opts.translationsByValue: translations.txt の record_id が空で field_value=停留所名の
  //   形式（横浜市営）の場合に true。
  constructor(focusParentStopIds = [], opts = {}) {
    this.focusParents = new Set(focusParentStopIds);
    this.parentGrouping = opts.parentGrouping || null;
    this.parentSeparator = opts.parentSeparator || '_';
    this.useRouteDepots = opts.useRouteDepots !== false;
    this.translationsByValue = !!opts.translationsByValue;
    this.routeColorOverride = opts.routeColorOverride || null;
    this.loadedAt = null;
    this.stats = null;
    // メタデータ
    this.routes = new Map();        // route_id -> { shortName, color, textColor }
    this.routeIdsByShortName = new Map(); // shortName -> [route_id]
    this.trips = new Map();         // trip_id -> { index, routeId, serviceId, headsign, direction, shapeId, officeId }
    this.tripIds = [];              // index -> trip_id
    this.calendar = new Map();      // service_id -> { days:[bool x7 Mon..Sun], start, end }
    this.calendarDates = new Map(); // `${service_id}|${yyyymmdd}` -> exception_type
    this.serviceDayType = new Map(); // service_id -> 'weekday'|'saturday'|'holiday'|null
    this.stopIndexById = new Map(); // stop_id -> index
    this.stopIds = [];              // index -> stop_id
    this.stopNames = new Map();     // stop_id -> stop_name
    this.stopCoords = new Map();    // stop_id -> { lat, lon }
    this.platformCodes = new Map(); // stop_id -> platform_code
    this.parentOf = new Map();      // child stop_id -> parent stop_id
    this.stopChildren = new Map();  // parent stop_id -> [child stop_id]
    this.parentStops = [];          // [{ id, name, kana, english, lat, lon, searchText, routes:Set<shortName> }]
    this.parentStopById = new Map();
    this.officeNames = new Map();   // office_id -> office_name
    this.routeOffices = new Map();  // shortName -> Set<office_id>
    this.routeDepots = null;
    this.routeDepotsLoadAttempted = false;
    this.officeByBaseCache = null;
    // TypedArray CSR 索引
    this.tripStopStart = new Uint32Array(1);
    this.tsStopIdx = new Uint16Array(0);
    this.tsSeq = new Uint16Array(0);
    this.tsArrSec = new Int32Array(0);
    this.tsDepSec = new Int32Array(0);
    this.tsTripIdx = new Uint32Array(0); // 便別列の各位置が属する便index（発車列からの逆引き用）
    this.depStart = new Uint32Array(1);  // 子停留所indexごとの発車列開始位置
    this.depTripPos = new Uint32Array(0); // 発車列（便別列への位置、発車時刻順）
    this.stopParentIdx = new Uint16Array(0); // 子停留所index -> 親停留所index（parentStops内）
    this.shapeIndexById = new Map();
    this.shapeStart = new Uint32Array(1);
    this.shapeLat = new Float32Array(0);
    this.shapeLon = new Float32Array(0);
    // キャッシュ
    this.stopGroupsCache = new Map();
    this.routePatternsCache = new Map();
    this.routeStopsCache = new Map();
  }

  async loadFromZipBuffer(buf) {
    const dir = await unzipper.Open.buffer(buf);
    const wanted = ['routes.txt', 'trips.txt', 'stops.txt', 'calendar.txt', 'calendar_dates.txt'];
    const optional = ['office_jp.txt', 'shapes.txt'];
    const texts = {};
    let hasStopTimes = false;
    let translationsEntry = null;
    for (const file of dir.files) {
      const base = path.basename(file.path);
      if (base === 'stop_times.txt') { hasStopTimes = true; continue; }
      if (base === 'translations.txt') { translationsEntry = file; continue; }
      if (wanted.includes(base) || optional.includes(base)) {
        texts[base] = (await file.buffer()).toString('utf8');
      }
    }
    // translations.txt は巨大な事業者がある（京王約59MB）ため、停留所名の
    // 読み・英語名だけをストリームで抽出して小さなCSVに再構成する。
    if (translationsEntry) {
      const kept = [];
      let header = null;
      await streamLines(translationsEntry.stream(), (line) => {
        if (!header) { header = line.replace(/^\uFEFF/, ''); kept.push(header); return; }
        if (line.startsWith('stops,stop_name,ja-Hrkt,') || line.startsWith('stops,stop_name,en,')) kept.push(line);
      });
      if (kept.length > 1) texts['translations.txt'] = kept.join('\n');
    }
    for (const name of wanted) {
      if (!texts[name]) throw new Error(`GTFS zip missing ${name}`);
    }
    if (!hasStopTimes) throw new Error('GTFS zip missing stop_times.txt');
    // stop_times.txt（約84MB）は全文を文字列で保持せず、zipからストリームで1行ずつ読む。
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

  loadRouteDepots() {
    if (!this.useRouteDepots) return;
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
      } catch (e) { /* 次の候補へ */ }
    }
  }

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
    // ---- stops ----
    const stopRows = parseCsv(texts['stops.txt']);
    const stopIndexById = new Map();
    const stopIds = [];
    const stopNames = new Map();
    const stopCoords = new Map();
    const platformCodes = new Map();
    const parentOf = new Map();
    const stopChildren = new Map();
    const parentStops = [];
    const parentStopById = new Map();
    for (const s of stopRows) {
      const idx = stopIds.length;
      stopIndexById.set(s.stop_id, idx);
      stopIds.push(s.stop_id);
      stopNames.set(s.stop_id, s.stop_name || s.stop_id);
      const lat = parseFloat(s.stop_lat);
      const lon = parseFloat(s.stop_lon);
      if (Number.isFinite(lat) && Number.isFinite(lon) && (lat !== 0 || lon !== 0)) {
        stopCoords.set(s.stop_id, { lat, lon });
      }
      if (s.platform_code) platformCodes.set(s.stop_id, s.platform_code);
      if (s.parent_station) {
        parentOf.set(s.stop_id, s.parent_station);
        if (!stopChildren.has(s.parent_station)) stopChildren.set(s.parent_station, []);
        stopChildren.get(s.parent_station).push(s.stop_id);
      }
      if (s.location_type === '1') {
        const p = {
          id: s.stop_id,
          name: s.stop_name || s.stop_id,
          kana: '',
          english: '',
          lat: Number.isFinite(lat) ? lat : null,
          lon: Number.isFinite(lon) ? lon : null,
          routes: new Set(),
          searchText: '',
        };
        parentStops.push(p);
        parentStopById.set(p.id, p);
      }
    }
    // parent_station が無いGTFS（横浜市営）: stop_id の "_" 前のコードで親を合成する。
    // 同名かつ近接（500m以内）のコードは同一停留所として統合する。
    if (this.parentGrouping === 'prefix') {
      const byPrefix = new Map(); // prefix -> { name, latSum, lonSum, n, children: [] }
      for (const s of stopRows) {
        if (s.parent_station || s.location_type === '1') continue;
        const prefix = s.stop_id.split(this.parentSeparator)[0];
        let g = byPrefix.get(prefix);
        if (!g) { g = { name: s.stop_name || prefix, latSum: 0, lonSum: 0, n: 0, children: [] }; byPrefix.set(prefix, g); }
        const c = stopCoords.get(s.stop_id);
        if (c) { g.latSum += c.lat; g.lonSum += c.lon; g.n++; }
        g.children.push(s.stop_id);
      }
      // 同名・近接コードの統合（union-find）
      const prefixes = [...byPrefix.keys()];
      const uf = new Map(prefixes.map((p) => [p, p]));
      const find = (x) => { while (uf.get(x) !== x) { uf.set(x, uf.get(uf.get(x))); x = uf.get(x); } return x; };
      const byName = new Map();
      for (const p of prefixes) {
        const name = byPrefix.get(p).name;
        if (!byName.has(name)) byName.set(name, []);
        byName.get(name).push(p);
      }
      const center = (p) => {
        const g = byPrefix.get(p);
        return g.n ? { lat: g.latSum / g.n, lon: g.lonSum / g.n } : null;
      };
      for (const list of byName.values()) {
        for (let i = 0; i < list.length; i++) {
          for (let j = i + 1; j < list.length; j++) {
            const a = center(list[i]);
            const b = center(list[j]);
            if (!a || !b) continue;
            const distM = Math.hypot((a.lat - b.lat) * 111000, (a.lon - b.lon) * 91000);
            if (distM <= 500) uf.set(find(list[j]), find(list[i]));
          }
        }
      }
      const merged = new Map(); // root prefix -> { name, lat, lon, children }
      for (const p of prefixes) {
        const root = find(p);
        const g = byPrefix.get(p);
        let m = merged.get(root);
        if (!m) {
          const c = center(root);
          m = { name: g.name, lat: c ? c.lat : null, lon: c ? c.lon : null, children: [] };
          merged.set(root, m);
        }
        m.children.push(...g.children);
      }
      for (const [root, m] of merged) {
        if (parentStopById.has(root)) continue;
        const p = {
          id: root, name: m.name, kana: '', english: '',
          lat: m.lat, lon: m.lon, routes: new Set(), searchText: '',
        };
        parentStops.push(p);
        parentStopById.set(root, p);
        stopChildren.set(root, m.children);
        for (const childId of m.children) parentOf.set(childId, root);
      }
    }
    // 親が無い子停留所（念のため）は自分自身を親として扱えるよう登録する
    for (const s of stopRows) {
      if (s.location_type !== '1' && !s.parent_station && !parentOf.has(s.stop_id) && !parentStopById.has(s.stop_id)) {
        const c = stopCoords.get(s.stop_id);
        const p = {
          id: s.stop_id, name: s.stop_name || s.stop_id, kana: '', english: '',
          lat: c ? c.lat : null, lon: c ? c.lon : null, routes: new Set(), searchText: '',
        };
        parentStops.push(p);
        parentStopById.set(p.id, p);
        stopChildren.set(s.stop_id, [s.stop_id]);
      }
    }

    // ---- translations（停留所名の読み・英語名を親停留所へ集約） ----
    if (texts['translations.txt']) {
      if (this.translationsByValue) {
        // record_id が空で field_value=停留所名 の形式（横浜市営）
        const byName = new Map();
        for (const t of parseCsv(texts['translations.txt'])) {
          if (t.table_name !== 'stops' || t.field_name !== 'stop_name') continue;
          if (t.language !== 'ja-Hrkt' && t.language !== 'en') continue;
          if (!t.field_value) continue;
          let e = byName.get(t.field_value);
          if (!e) { e = { kana: '', english: '' }; byName.set(t.field_value, e); }
          if (t.language === 'ja-Hrkt' && !e.kana) e.kana = t.translation || '';
          if (t.language === 'en' && !e.english) e.english = t.translation || '';
        }
        for (const p of parentStops) {
          const e = byName.get(p.name);
          if (!e) continue;
          if (!p.kana) p.kana = e.kana;
          if (!p.english) p.english = e.english;
        }
      } else {
        for (const t of parseCsv(texts['translations.txt'])) {
          if (t.table_name !== 'stops' || t.field_name !== 'stop_name') continue;
          if (t.language !== 'ja-Hrkt' && t.language !== 'en') continue;
          const parentId = parentOf.get(t.record_id) || t.record_id;
          const p = parentStopById.get(parentId);
          if (!p) continue;
          if (t.language === 'ja-Hrkt' && !p.kana) p.kana = t.translation || '';
          if (t.language === 'en' && !p.english) p.english = t.translation || '';
        }
      }
    }

    // ---- routes ----
    const routes = new Map();
    const routeIdsByShortName = new Map();
    for (const r of parseCsv(texts['routes.txt'])) {
      const shortName = r.route_short_name || r.route_long_name || r.route_id;
      let color = r.route_color ? `#${r.route_color}` : null;
      let textColor = r.route_text_color ? `#${r.route_text_color}` : null;
      if (this.routeColorOverride) {
        const o = this.routeColorOverride(shortName, color, r);
        if (o) { color = o.color; textColor = o.textColor; }
      }
      routes.set(r.route_id, { shortName, color, textColor });
      if (!routeIdsByShortName.has(shortName)) routeIdsByShortName.set(shortName, []);
      routeIdsByShortName.get(shortName).push(r.route_id);
    }

    // ---- trips ----
    const tripRows = parseCsv(texts['trips.txt']);
    const trips = new Map();
    const tripIds = [];
    const routeOffices = new Map();
    for (const t of tripRows) {
      const index = tripIds.length;
      tripIds.push(t.trip_id);
      trips.set(t.trip_id, {
        index,
        routeId: t.route_id,
        serviceId: t.service_id,
        // 横浜市営は「○○ 行」形式のため、表示側の「ゆき」と重複しないよう末尾を除く
        headsign: (t.trip_headsign || '').replace(/\s+行$/, ''),
        direction: t.direction_id || '',
        shapeId: t.shape_id || '',
        officeId: (t.jp_office_id || '').trim(),
      });
      const route = routes.get(t.route_id);
      const officeId = (t.jp_office_id || '').trim();
      if (route && officeId) {
        if (!routeOffices.has(route.shortName)) routeOffices.set(route.shortName, new Set());
        routeOffices.get(route.shortName).add(officeId);
      }
    }

    // ---- calendar / calendar_dates / 曜日種別 ----
    const calendar = new Map();
    for (const c of parseCsv(texts['calendar.txt'])) {
      calendar.set(c.service_id, {
        days: [c.monday, c.tuesday, c.wednesday, c.thursday, c.friday, c.saturday, c.sunday].map((v) => v === '1'),
        start: c.start_date, end: c.end_date,
      });
    }
    const calendarDates = new Map();
    for (const cd of parseCsv(texts['calendar_dates.txt'])) {
      calendarDates.set(`${cd.service_id}|${cd.date}`, Number(cd.exception_type));
    }
    // service_id の曜日種別。calendar.txt の曜日パターンを正とし、
    // calendarに無い変則ダイヤ（calendar_dates のみで定義）は接尾辞で分類する。
    // 都営バスの接尾辞: 1xx=日曜・休日系、16x=土曜系、17x=平日系、3xx=年末年始等の特殊（分類なし）。
    const serviceDayType = new Map();
    const classifyService = (serviceId) => {
      if (serviceDayType.has(serviceId)) return serviceDayType.get(serviceId);
      let type = null;
      const cal = calendar.get(serviceId);
      if (cal) {
        const [mon, tue, wed, thu, fri, sat, sun] = cal.days;
        if (mon && tue && wed && thu && fri && !sat && !sun) type = 'weekday';
        else if (!mon && !tue && !wed && !thu && !fri && sat && !sun) type = 'saturday';
        else if (!mon && !tue && !wed && !thu && !fri && !sat && sun) type = 'holiday';
      } else {
        const suffix = Number(String(serviceId).split('-').pop());
        if (suffix >= 100 && suffix < 160) type = 'holiday';
        else if (suffix >= 160 && suffix < 170) type = 'saturday';
        else if (suffix >= 170 && suffix < 180) type = 'weekday';
      }
      serviceDayType.set(serviceId, type);
      return type;
    };
    for (const t of tripRows) classifyService(t.service_id);

    // ---- office_jp ----
    const officeNames = new Map();
    if (texts['office_jp.txt']) {
      for (const o of parseCsv(texts['office_jp.txt'])) {
        if (o.office_id) officeNames.set(o.office_id.trim(), o.office_name || '');
      }
    }

    // ---- shapes（Float32 CSR） ----
    const shapeIndexById = new Map();
    let shapeStart = new Uint32Array(1);
    let shapeLat = new Float32Array(0);
    let shapeLon = new Float32Array(0);
    if (texts['shapes.txt']) {
      const shapeRows = parseCsv(texts['shapes.txt']);
      const counts = new Map();
      for (const r of shapeRows) counts.set(r.shape_id, (counts.get(r.shape_id) || 0) + 1);
      shapeStart = new Uint32Array(counts.size + 1);
      let acc = 0;
      let si = 0;
      for (const [shapeId, n] of counts) {
        shapeIndexById.set(shapeId, si);
        shapeStart[si] = acc;
        acc += n;
        si++;
      }
      shapeStart[counts.size] = acc;
      shapeLat = new Float32Array(acc);
      shapeLon = new Float32Array(acc);
      const cursor = new Uint32Array(shapeStart.subarray(0, counts.size));
      // shape_pt_sequence 順に並ぶ前提だが、念のため shape ごとに後で確認する
      const seqCheck = new Map();
      for (const r of shapeRows) {
        const sidx = shapeIndexById.get(r.shape_id);
        const pos = cursor[sidx]++;
        shapeLat[pos] = parseFloat(r.shape_pt_lat);
        shapeLon[pos] = parseFloat(r.shape_pt_lon);
        const seq = Number(r.shape_pt_sequence);
        const prev = seqCheck.get(r.shape_id);
        if (prev !== undefined && seq < prev) seqCheck.set(r.shape_id, -1);
        else if (prev !== -1) seqCheck.set(r.shape_id, seq);
      }
      // 順序が崩れている shape は緯度経度ペアを sequence で並べ替える（通常は発生しない）
      // ※ sequence 自体は保持していないため、崩れていた場合はそのまま使う（都営GTFSは整列済み）。
    }

    // ---- stop_times: 1パス目で便ごとの件数を数える ----
    const tripCounts = new Uint32Array(tripIds.length);
    let totalStopTimes = 0;
    await stopTimesPass((c, idx) => {
      const trip = trips.get(c[idx.trip]);
      if (!trip) return;
      if (!stopIndexById.has(c[idx.stop])) return;
      tripCounts[trip.index]++;
      totalStopTimes++;
    });
    const tripStopStart = new Uint32Array(tripIds.length + 1);
    for (let i = 0; i < tripIds.length; i++) {
      tripStopStart[i + 1] = tripStopStart[i] + tripCounts[i];
    }
    const tsStopIdx = new Uint16Array(totalStopTimes);
    const tsSeq = new Uint16Array(totalStopTimes);
    const tsArrSec = new Int32Array(totalStopTimes);
    const tsDepSec = new Int32Array(totalStopTimes);
    const tsTripIdx = new Uint32Array(totalStopTimes);
    const fillCursor = new Uint32Array(tripStopStart.subarray(0, tripIds.length));
    // ---- stop_times: 2パス目でCSRへ格納 ----
    await stopTimesPass((c, idx) => {
      const trip = trips.get(c[idx.trip]);
      if (!trip) return;
      const stopIdx = stopIndexById.get(c[idx.stop]);
      if (stopIdx === undefined) return;
      const pos = fillCursor[trip.index]++;
      tsStopIdx[pos] = stopIdx;
      tsSeq[pos] = Number(c[idx.seq]) || 0;
      tsArrSec[pos] = timeToSeconds(c[idx.arr] || c[idx.dep]);
      tsDepSec[pos] = timeToSeconds(c[idx.dep] || c[idx.arr]);
      tsTripIdx[pos] = trip.index;
    });
    // 便ごとに seq 昇順へ整列（整列済みなら何もしない）
    for (let ti = 0; ti < tripIds.length; ti++) {
      const start = tripStopStart[ti];
      const end = tripStopStart[ti + 1];
      let sorted = true;
      for (let p = start + 1; p < end; p++) {
        if (tsSeq[p] < tsSeq[p - 1]) { sorted = false; break; }
      }
      if (sorted || end - start < 2) continue;
      const order = [];
      for (let p = start; p < end; p++) order.push(p);
      order.sort((a, b) => tsSeq[a] - tsSeq[b]);
      const tmpStop = order.map((p) => tsStopIdx[p]);
      const tmpSeq = order.map((p) => tsSeq[p]);
      const tmpArr = order.map((p) => tsArrSec[p]);
      const tmpDep = order.map((p) => tsDepSec[p]);
      for (let i = 0; i < order.length; i++) {
        const p = start + i;
        tsStopIdx[p] = tmpStop[i];
        tsSeq[p] = tmpSeq[i];
        tsArrSec[p] = tmpArr[i];
        tsDepSec[p] = tmpDep[i];
      }
    }

    // ---- 停留所別発車列（終着を除く）を構築し、発車時刻順にソート ----
    const depCounts = new Uint32Array(stopIds.length);
    for (let ti = 0; ti < tripIds.length; ti++) {
      const start = tripStopStart[ti];
      const end = tripStopStart[ti + 1];
      for (let p = start; p < end - 1; p++) depCounts[tsStopIdx[p]]++;
    }
    const depStart = new Uint32Array(stopIds.length + 1);
    for (let i = 0; i < stopIds.length; i++) depStart[i + 1] = depStart[i] + depCounts[i];
    const depTripPos = new Uint32Array(depStart[stopIds.length]);
    const depCursor = new Uint32Array(depStart.subarray(0, stopIds.length));
    for (let ti = 0; ti < tripIds.length; ti++) {
      const start = tripStopStart[ti];
      const end = tripStopStart[ti + 1];
      for (let p = start; p < end - 1; p++) {
        depTripPos[depCursor[tsStopIdx[p]]++] = p;
      }
    }
    // 子停留所ごとに発車時刻順ソート。キー（depSec×2^21+pos）をFloat64に詰めて高速に並べ替える。
    for (let si = 0; si < stopIds.length; si++) {
      const start = depStart[si];
      const end = depStart[si + 1];
      if (end - start < 2) continue;
      const keys = new Float64Array(end - start);
      for (let i = start; i < end; i++) {
        const p = depTripPos[i];
        keys[i - start] = tsDepSec[p] * 2097152 + p;
      }
      keys.sort();
      for (let i = start; i < end; i++) {
        depTripPos[i] = keys[i - start] % 2097152;
      }
    }

    // ---- direction_id が無い便の方向推定（横浜市営は全便空、都営も一部空） ----
    // 系統ごとに起終点（親停留所）から2つのターミナルを特定し、
    // 始発がターミナルAの便を '0'（上り）、Bの便を '1'（下り）とする。
    // 途中始発の便は終着ターミナルで判定（B終着='0'、A終着='1'）。
    // 循環系統（始発=終着が過半数）と判定できない便は ''（方向不明）のまま。
    {
      const parentAt = (pos) => {
        const childId = stopIds[tsStopIdx[pos]];
        return parentOf.get(childId) || childId;
      };
      const byRoute = new Map();
      for (let ti = 0; ti < tripIds.length; ti++) {
        const trip = trips.get(tripIds[ti]);
        const start = tripStopStart[ti];
        const end = tripStopStart[ti + 1];
        if (end - start < 2) continue;
        const first = parentAt(start);
        const last = parentAt(end - 1);
        let r = byRoute.get(trip.routeId);
        if (!r) { r = { origins: new Map(), loop: 0, total: 0, list: [] }; byRoute.set(trip.routeId, r); }
        r.total++;
        if (first === last) r.loop++;
        r.origins.set(first, (r.origins.get(first) || 0) + 1);
        r.list.push({ trip, first, last });
      }
      for (const r of byRoute.values()) {
        if (r.loop * 2 > r.total) continue; // 循環系統は方向不明のまま
        const terminals = [...r.origins.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2).map(([id]) => id);
        if (terminals.length < 2) continue;
        const [termA, termB] = terminals;
        for (const { trip, first, last } of r.list) {
          if (trip.direction) continue; // GTFSのdirection_idを優先
          if (first === termA) trip.direction = '0';
          else if (first === termB) trip.direction = '1';
          else if (last === termB) trip.direction = '0';
          else if (last === termA) trip.direction = '1';
        }
      }
    }

    // ---- 行先表示が空の便（京王バス等）は終着停留所名を行先にする ----
    for (let ti = 0; ti < tripIds.length; ti++) {
      const trip = trips.get(tripIds[ti]);
      if (trip.headsign) continue;
      const end = tripStopStart[ti + 1];
      if (end - tripStopStart[ti] < 1) continue;
      const lastId = stopIds[tsStopIdx[end - 1]];
      trip.headsign = stopNames.get(lastId) || '';
    }

    // ---- 親停留所→通る系統（検索・一覧用） ----
    for (let ti = 0; ti < tripIds.length; ti++) {
      const trip = trips.get(tripIds[ti]);
      const route = routes.get(trip.routeId);
      if (!route) continue;
      const start = tripStopStart[ti];
      const end = tripStopStart[ti + 1];
      let lastParent = null;
      for (let p = start; p < end - 1; p++) {
        const childId = stopIds[tsStopIdx[p]];
        const parentId = parentOf.get(childId) || childId;
        if (parentId === lastParent) continue;
        lastParent = parentId;
        const parent = parentStopById.get(parentId);
        if (parent) parent.routes.add(route.shortName);
      }
    }
    const parentIndexById = new Map(parentStops.map((p, i) => [p.id, i]));
    const stopParentIdx = new Uint16Array(stopIds.length);
    for (let i = 0; i < stopIds.length; i++) {
      const parentId = parentOf.get(stopIds[i]) || stopIds[i];
      stopParentIdx[i] = parentIndexById.get(parentId) ?? 0;
    }
    for (const p of parentStops) {
      p.searchText = normalizeSearchText(`${p.name} ${p.kana} ${p.english} ${[...p.routes].join(' ')}`);
    }

    // ---- 一括で差し替え（再読み込み時の旧データとの共存を最小化） ----
    this.routes = routes;
    this.routeIdsByShortName = routeIdsByShortName;
    this.trips = trips;
    this.tripIds = tripIds;
    this.calendar = calendar;
    this.calendarDates = calendarDates;
    this.serviceDayType = serviceDayType;
    this.stopIndexById = stopIndexById;
    this.stopIds = stopIds;
    this.stopNames = stopNames;
    this.stopCoords = stopCoords;
    this.platformCodes = platformCodes;
    this.parentOf = parentOf;
    this.stopChildren = stopChildren;
    this.parentStops = parentStops;
    this.parentStopById = parentStopById;
    this.officeNames = officeNames;
    this.routeOffices = routeOffices;
    this.tripStopStart = tripStopStart;
    this.tsStopIdx = tsStopIdx;
    this.tsSeq = tsSeq;
    this.tsArrSec = tsArrSec;
    this.tsDepSec = tsDepSec;
    this.tsTripIdx = tsTripIdx;
    this.depStart = depStart;
    this.depTripPos = depTripPos;
    this.stopParentIdx = stopParentIdx;
    this.shapeIndexById = shapeIndexById;
    this.shapeStart = shapeStart;
    this.shapeLat = shapeLat;
    this.shapeLon = shapeLon;
    this.stopGroupsCache = new Map();
    this.routePatternsCache = new Map();
    this.routeStopsCache = new Map();
    this.officeByBaseCache = null;
    this.stats = {
      routes: routes.size,
      trips: tripIds.length,
      stops: stopIds.length,
      parentStops: parentStops.length,
      stopTimes: totalStopTimes,
      departures: depTripPos.length,
      shapes: shapeIndexById.size,
      shapePoints: shapeLat.length,
    };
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

  // 便の停留所列（オブジェクト配列を都度生成。便詳細・位置判定用）
  tripStopsList(tripId) {
    const trip = this.trips.get(tripId);
    if (!trip) return null;
    const start = this.tripStopStart[trip.index];
    const end = this.tripStopStart[trip.index + 1];
    const out = [];
    for (let p = start; p < end; p++) {
      out.push({
        seq: this.tsSeq[p],
        stopId: this.stopIds[this.tsStopIdx[p]],
        arrSec: this.tsArrSec[p],
        depSec: this.tsDepSec[p],
        pos: p,
      });
    }
    return out;
  }

  // 便の中で seq または stopId に一致する停留所位置を返す（無ければ null）
  tripStopAt(tripId, { seq = null, stopId = null } = {}) {
    const trip = this.trips.get(tripId);
    if (!trip) return null;
    const start = this.tripStopStart[trip.index];
    const end = this.tripStopStart[trip.index + 1];
    for (let p = start; p < end; p++) {
      const sid = this.stopIds[this.tsStopIdx[p]];
      if (stopId && sid === stopId) {
        return { pos: p, index: p - start, seq: this.tsSeq[p], stopId: sid, arrSec: this.tsArrSec[p], depSec: this.tsDepSec[p] };
      }
      if (seq && this.tsSeq[p] === seq) {
        return { pos: p, index: p - start, seq: this.tsSeq[p], stopId: sid, arrSec: this.tsArrSec[p], depSec: this.tsDepSec[p] };
      }
    }
    return null;
  }

  // 親停留所の発車一覧を生成する共通処理。
  // filterTrip(trip) が true の便だけを対象にする。
  departuresWhere(parentStopId, filterTrip, routeFilter = null) {
    const out = [];
    const children = this.stopChildren.get(parentStopId) || [];
    for (const childId of children) {
      const childIdx = this.stopIndexById.get(childId);
      if (childIdx === undefined) continue;
      const start = this.depStart[childIdx];
      const end = this.depStart[childIdx + 1];
      for (let i = start; i < end; i++) {
        const p = this.depTripPos[i];
        const tripId = this.tripIds[this.tsTripIdx[p]];
        const trip = this.trips.get(tripId);
        if (!trip || !filterTrip(trip)) continue;
        const route = this.routes.get(trip.routeId);
        if (routeFilter && !(route && routeFilter.includes(route.shortName))) continue;
        out.push({
          tripId,
          stopId: childId,
          platformCode: this.platformCodes.get(childId) || null,
          seq: this.tsSeq[p],
          route: route ? route.shortName : '',
          routeColor: route ? route.color : null,
          routeTextColor: route ? route.textColor : null,
          headsign: trip.headsign,
          direction: trip.direction || '',
          depSec: this.tsDepSec[p],
          arrSec: this.tsArrSec[p],
        });
      }
    }
    out.sort((a, b) => a.depSec - b.depSec);
    return out;
  }

  // parentStopId 配下の全のりばについて、serviceDate（JSTサービス日をUTC日付で持つDate）基準の発車一覧
  departuresFor(parentStopId, serviceDate, routeFilter = null) {
    const y = serviceDate.getUTCFullYear();
    const m = String(serviceDate.getUTCMonth() + 1).padStart(2, '0');
    const d = String(serviceDate.getUTCDate()).padStart(2, '0');
    const yyyymmdd = `${y}${m}${d}`;
    const weekdayMon0 = (serviceDate.getUTCDay() + 6) % 7;
    const baseMs = Date.UTC(y, serviceDate.getUTCMonth(), serviceDate.getUTCDate()) - 9 * 3600 * 1000;
    const deps = this.departuresWhere(
      parentStopId,
      (trip) => this.serviceRunsOn(trip.serviceId, yyyymmdd, weekdayMon0),
      routeFilter,
    );
    for (const dep of deps) dep.depMs = baseMs + dep.depSec * 1000;
    return deps;
  }

  // 曜日種別（weekday/saturday/holiday）の時刻表用発車一覧（depSec 基準）。
  // 基本ダイヤ（calendar.txt 定義の -170/-160/-100）を正とし、変則ダイヤ
  // （calendar_dates のみで定義される特定日ダイヤ）は基本ダイヤが無い場合のみ使う。
  // 両方を混ぜると同じ系統の便が二重に並んでしまうため。
  departuresForDayType(parentStopId, dayType, routeFilter = null) {
    const primary = this.departuresWhere(
      parentStopId,
      (trip) => this.calendar.has(trip.serviceId)
        && this.serviceDayType.get(trip.serviceId) === dayType,
      routeFilter,
    );
    if (primary.length > 0) return primary;
    return this.departuresWhere(
      parentStopId,
      (trip) => this.serviceDayType.get(trip.serviceId) === dayType,
      routeFilter,
    );
  }

  // 時間窓内の発車一覧（乗り換え探索用。発車列が時刻順ソート済みであることを利用する）
  departuresInWindow(parentStopId, serviceDate, fromSec, toSec) {
    const y = serviceDate.getUTCFullYear();
    const m = String(serviceDate.getUTCMonth() + 1).padStart(2, '0');
    const d = String(serviceDate.getUTCDate()).padStart(2, '0');
    const yyyymmdd = `${y}${m}${d}`;
    const weekdayMon0 = (serviceDate.getUTCDay() + 6) % 7;
    const out = [];
    for (const childId of this.stopChildren.get(parentStopId) || []) {
      const childIdx = this.stopIndexById.get(childId);
      if (childIdx === undefined) continue;
      const start = this.depStart[childIdx];
      const end = this.depStart[childIdx + 1];
      // depSec についての二分探索（列は発車時刻順）
      let lo = start;
      let hi = end;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (this.tsDepSec[this.depTripPos[mid]] < fromSec) lo = mid + 1;
        else hi = mid;
      }
      for (let i = lo; i < end; i++) {
        const p = this.depTripPos[i];
        if (this.tsDepSec[p] > toSec) break;
        const tripId = this.tripIds[this.tsTripIdx[p]];
        const trip = this.trips.get(tripId);
        if (!trip || !this.serviceRunsOn(trip.serviceId, yyyymmdd, weekdayMon0)) continue;
        const route = this.routes.get(trip.routeId);
        out.push({
          tripId,
          stopId: childId,
          platformCode: this.platformCodes.get(childId) || null,
          seq: this.tsSeq[p],
          route: route ? route.shortName : '',
          routeColor: route ? route.color : null,
          routeTextColor: route ? route.textColor : null,
          headsign: trip.headsign,
          depSec: this.tsDepSec[p],
          arrSec: this.tsArrSec[p],
        });
      }
    }
    out.sort((a, b) => a.depSec - b.depSec);
    return out;
  }

  // 指定した親停留所群について「発車のある系統」と「その系統が発車する親停留所」を算出する。
  routesServingStops(parentStopIds) {
    const wanted = new Set(parentStopIds);
    const byRoute = new Map();
    for (const parent of this.parentStops) {
      if (!wanted.has(parent.id)) continue;
      for (const shortName of parent.routes) {
        let entry = byRoute.get(shortName);
        if (!entry) {
          const routeId = (this.routeIdsByShortName.get(shortName) || [])[0];
          const route = routeId ? this.routes.get(routeId) : null;
          entry = {
            shortName,
            color: route ? route.color : null,
            textColor: route ? route.textColor : null,
            stops: new Set(),
          };
          byRoute.set(shortName, entry);
        }
        entry.stops.add(parent.id);
      }
    }
    return byRoute;
  }

  // 全系統の一覧（系統名・公式カラー・担当営業所・発車する親停留所数）
  allRoutes() {
    const out = [];
    for (const [shortName, routeIds] of this.routeIdsByShortName) {
      const route = this.routes.get(routeIds[0]);
      out.push({
        route: shortName,
        routeColor: route ? route.color : null,
        routeTextColor: route ? route.textColor : null,
        offices: this.officesForRoute(shortName),
      });
    }
    out.sort((a, b) => a.route.localeCompare(b.route, 'ja'));
    return out;
  }

  // 系統の担当営業所一覧。優先順位: 上書き → route-depot.json → GTFS jp_office_id 集計
  officesForRoute(shortName) {
    const override = this.useRouteDepots ? ROUTE_OFFICE_OVERRIDES[shortName] : null;
    if (override) {
      return override.map((name) => {
        let id = '';
        for (const [oid, oname] of this.officeNames) { if (oname === name) { id = oid; break; } }
        return { id, name };
      });
    }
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
    const ids = this.routeOffices.get(shortName);
    if (!ids || ids.size === 0) return [];
    return [...ids]
      .sort()
      .map((id) => ({ id, name: this.officeNames.get(id) || '' }))
      .filter((o) => o.name);
  }

  // 親停留所を通る全グループ（系統＋行き先＋のりば）。本日運休判定用。
  stopGroups(parentStopId) {
    const cached = this.stopGroupsCache.get(parentStopId);
    if (cached) return cached;
    const map = new Map();
    const children = this.stopChildren.get(parentStopId) || [];
    for (const childId of children) {
      const childIdx = this.stopIndexById.get(childId);
      if (childIdx === undefined) continue;
      const start = this.depStart[childIdx];
      const end = this.depStart[childIdx + 1];
      for (let i = start; i < end; i++) {
        const p = this.depTripPos[i];
        const trip = this.trips.get(this.tripIds[this.tsTripIdx[p]]);
        if (!trip) continue;
        const route = this.routes.get(trip.routeId);
        if (!route) continue;
        const key = `${route.shortName}|${trip.headsign}|${childId}`;
        if (!map.has(key)) {
          map.set(key, {
            route: route.shortName,
            routeColor: route.color,
            routeTextColor: route.textColor,
            headsign: trip.headsign,
            direction: trip.direction || '',
            stopId: childId,
            platformCode: this.platformCodes.get(childId) || null,
          });
        }
      }
    }
    const out = [...map.values()];
    this.stopGroupsCache.set(parentStopId, out);
    return out;
  }

  // 系統の便index一覧（route_id 群に属する便）
  tripIndexesOfRoute(shortName) {
    const routeIds = new Set(this.routeIdsByShortName.get(shortName) || []);
    const out = [];
    if (!routeIds.size) return out;
    for (let ti = 0; ti < this.tripIds.length; ti++) {
      const trip = this.trips.get(this.tripIds[ti]);
      if (trip && routeIds.has(trip.routeId)) out.push(ti);
    }
    return out;
  }

  // 経由違いの注記（東16月島四丁目経由のみ。便の停留所列の親停留所で判定）
  variantNote(shortName, start, end) {
    if (!String(shortName).includes('東１６')) return '';
    for (let p = start; p < end; p++) {
      const stopId = this.stopIds[this.tsStopIdx[p]];
      if ((this.parentOf.get(stopId) || stopId) === '0938') return '（月島四丁目経由）';
    }
    return '';
  }

  // 系統の方向ごとの代表停留所列＋代表shape。
  // 停留所列パターンを方向ごとに集計し、最も便数の多いパターン（同数なら停留所数の多い方）を代表とする。
  routePatterns(shortName) {
    const cached = this.routePatternsCache.get(shortName);
    if (cached) return cached;
    const byDir = new Map();
    for (const ti of this.tripIndexesOfRoute(shortName)) {
      const trip = this.trips.get(this.tripIds[ti]);
      const start = this.tripStopStart[ti];
      const end = this.tripStopStart[ti + 1];
      if (end - start === 0) continue;
      // パターンのハッシュ（停留所列）。衝突時は実列比較で区別する。
      let hash = 2166136261 >>> 0;
      for (let p = start; p < end; p++) {
        hash ^= this.tsStopIdx[p] + 1;
        hash = Math.imul(hash, 16777619) >>> 0;
      }
      const dir = trip.direction || '';
      let d = byDir.get(dir);
      if (!d) { d = { patterns: [] }; byDir.set(dir, d); }
      let pat = null;
      for (const cand of d.patterns) {
        if (cand.hash !== hash || cand.length !== end - start) continue;
        let same = true;
        for (let i = 0; i < cand.length; i++) {
          if (this.tsStopIdx[cand.start + i] !== this.tsStopIdx[start + i]) { same = false; break; }
        }
        if (same) { pat = cand; break; }
      }
      if (!pat) {
        pat = { hash, start, length: end - start, count: 0, headsigns: new Map(), shapeIds: new Map() };
        d.patterns.push(pat);
      }
      pat.count++;
      pat.headsigns.set(trip.headsign, (pat.headsigns.get(trip.headsign) || 0) + 1);
      if (trip.shapeId) pat.shapeIds.set(trip.shapeId, (pat.shapeIds.get(trip.shapeId) || 0) + 1);
    }
    const out = [];
    for (const dir of [...byDir.keys()].sort()) {
      const d = byDir.get(dir);
      // 行き先ごとに代表パターンを選ぶ（王40丙の赤羽駅東口ゆき等、直通・区間便も方向として出す）
      const totalDir = d.patterns.reduce((a, p) => a + p.count, 0);
      const bestByHeadsign = new Map();
      for (const p of d.patterns) {
        let h = ''; let hc = -1;
        for (const [hh, c] of p.headsigns) { if (c > hc) { hc = c; h = hh; } }
        // 経由違い（東16月島四丁目経由）は別方向として代表パターンを選ぶ
        h = h + this.variantNote(shortName, p.start, p.start + p.length);
        const cur = bestByHeadsign.get(h);
        if (!cur || p.count > cur.count || (p.count === cur.count && p.length > cur.length)) bestByHeadsign.set(h, p);
      }
      const chosen = [...bestByHeadsign.entries()]
        .sort((a, b) => b[1].count - a[1].count);
      if (!chosen.length) continue;
      for (const [headsign, best] of chosen) {
      let shapeId = '';
      let shapeCount = -1;
      for (const [s, c] of best.shapeIds) { if (c > shapeCount) { shapeCount = c; shapeId = s; } }
      const stops = [];
      for (let i = 0; i < best.length; i++) {
        const p = best.start + i;
        const stopId = this.stopIds[this.tsStopIdx[p]];
        const c = this.stopCoords.get(stopId);
        stops.push({
          stopId,
          parentId: this.parentOf.get(stopId) || stopId,
          name: this.stopNames.get(stopId) || stopId,
          platformCode: this.platformCodes.get(stopId) || null,
          lat: c ? c.lat : null,
          lon: c ? c.lon : null,
        });
      }
      out.push({ direction: dir, headsign, stops, shape: this.shapePoints(shapeId) });
      }
    }
    this.routePatternsCache.set(shortName, out);
    return out;
  }

  // shape のポリライン [[lat,lon],...]。点数が多い場合は間引く（最大約600点）。
  shapePoints(shapeId, maxPoints = 600) {
    if (!shapeId) return [];
    const si = this.shapeIndexById.get(shapeId);
    if (si === undefined) return [];
    const start = this.shapeStart[si];
    const end = this.shapeStart[si + 1];
    const n = end - start;
    if (n === 0) return [];
    const step = Math.max(1, Math.ceil(n / maxPoints));
    const out = [];
    for (let i = start; i < end; i += step) {
      out.push([Number(this.shapeLat[i].toFixed(6)), Number(this.shapeLon[i].toFixed(6))]);
    }
    if ((end - 1 - start) % step !== 0) {
      out.push([Number(this.shapeLat[end - 1].toFixed(6)), Number(this.shapeLon[end - 1].toFixed(6))]);
    }
    return out;
  }

  // 系統が発車する全親停留所（代表列の順序を優先し、残りは名前順）
  routeStops(shortName) {
    const cached = this.routeStopsCache.get(shortName);
    if (cached) return cached;
    const order = new Map();
    for (const dir of this.routePatterns(shortName)) {
      for (const s of dir.stops) {
        if (!order.has(s.parentId)) order.set(s.parentId, order.size);
      }
    }
    const out = [];
    for (const parent of this.parentStops) {
      if (!parent.routes.has(shortName)) continue;
      const platformCodes = [...new Set(
        (this.stopChildren.get(parent.id) || [])
          .map((cid) => this.platformCodes.get(cid))
          .filter(Boolean),
      )];
      out.push({
        id: parent.id,
        name: parent.name,
        kana: parent.kana,
        english: parent.english,
        platformCodes,
        order: order.has(parent.id) ? order.get(parent.id) : Number.MAX_SAFE_INTEGER,
      });
    }
    out.sort((a, b) => (a.order - b.order) || a.name.localeCompare(b.name, 'ja'));
    for (const s of out) delete s.order;
    this.routeStopsCache.set(shortName, out);
    return out;
  }

  // 系統の始発停留所基準時刻表（方向・行き先別、曜日種別）
  routeTimetable(shortName, dayType) {
    const routeIds = new Set(this.routeIdsByShortName.get(shortName) || []);
    const groups = new Map();
    const tripIndexes = this.tripIndexesOfRoute(shortName);
    const hasPrimary = tripIndexes.some((ti) => {
      const trip = this.trips.get(this.tripIds[ti]);
      return trip && this.calendar.has(trip.serviceId)
        && this.serviceDayType.get(trip.serviceId) === dayType;
    });
    for (const ti of tripIndexes) {
      const trip = this.trips.get(this.tripIds[ti]);
      if (!trip || !routeIds.has(trip.routeId)) continue;
      if (this.serviceDayType.get(trip.serviceId) !== dayType) continue;
      if (hasPrimary && !this.calendar.has(trip.serviceId)) continue;
      const start = this.tripStopStart[ti];
      const end = this.tripStopStart[ti + 1];
      if (end - start < 2) continue;
      const firstStopId = this.stopIds[this.tsStopIdx[start]];
      const dispHeadsign = trip.headsign + this.variantNote(shortName, start, end);
      const key = `${trip.direction}|${dispHeadsign}|${firstStopId}`;
      let g = groups.get(key);
      if (!g) {
        g = {
          direction: trip.direction || '',
          headsign: dispHeadsign,
          baseHeadsign: trip.headsign,
          fromStopId: firstStopId,
          fromStopName: this.stopNames.get(firstStopId) || firstStopId,
          platformCode: this.platformCodes.get(firstStopId) || null,
          depSecs: [],
        };
        groups.set(key, g);
      }
      g.depSecs.push(this.tsDepSec[start]);
    }
    const out = [...groups.values()];
    for (const g of out) g.depSecs.sort((a, b) => a - b);
    out.sort((a, b) => a.direction.localeCompare(b.direction)
      || (b.depSecs.length - a.depSecs.length)
      || a.headsign.localeCompare(b.headsign, 'ja'));
    return out;
  }

  // 停留所・系統検索（名前・ひらがな読み・英語名・系統名）
  search(query, limit = 20) {
    const q = normalizeSearchText(query);
    if (!q) return { stops: [], routes: [] };
    const stopHits = [];
    for (const parent of this.parentStops) {
      const nameN = normalizeSearchText(parent.name);
      const kanaN = normalizeSearchText(parent.kana);
      const enN = normalizeSearchText(parent.english);
      let score = -1;
      if (parent.id === String(query).trim()) score = 0;
      else if (nameN === q || kanaN === q || enN === q) score = 0;
      else if (nameN.startsWith(q) || kanaN.startsWith(q) || enN.startsWith(q)) score = 1;
      else if (nameN.includes(q) || kanaN.includes(q) || enN.includes(q)) score = 2;
      else if (parent.searchText.includes(q)) score = 3;
      if (score >= 0) stopHits.push({ score, parent });
    }
    stopHits.sort((a, b) => (a.score - b.score)
      || (b.parent.routes.size - a.parent.routes.size)
      || a.parent.name.localeCompare(b.parent.name, 'ja'));
    const routeHits = [];
    for (const [shortName, routeIds] of this.routeIdsByShortName) {
      const nameN = normalizeSearchText(shortName);
      let score = -1;
      if (nameN === q) score = 0;
      else if (nameN.startsWith(q)) score = 1;
      else if (nameN.includes(q)) score = 2;
      if (score >= 0) {
        const route = this.routes.get(routeIds[0]);
        routeHits.push({
          score,
          route: shortName,
          routeColor: route ? route.color : null,
          routeTextColor: route ? route.textColor : null,
          offices: this.officesForRoute(shortName),
        });
      }
    }
    routeHits.sort((a, b) => (a.score - b.score) || a.route.localeCompare(b.route, 'ja'));
    return {
      stops: stopHits.slice(0, limit).map(({ parent }) => ({
        id: parent.id,
        name: parent.name,
        kana: parent.kana,
        english: parent.english,
        routes: [...parent.routes].sort((a, b) => a.localeCompare(b, 'ja')),
      })),
      routes: routeHits.slice(0, limit).map(({ score, ...rest }) => rest),
    };
  }

  // 便の終点（到着時刻つき）。折り返し推定用
  tripEnd(tripId, serviceDate) {
    const trip = this.trips.get(tripId);
    if (!trip) return null;
    const start = this.tripStopStart[trip.index];
    const end = this.tripStopStart[trip.index + 1];
    if (end - start === 0) return null;
    const p = end - 1;
    const stopId = this.stopIds[this.tsStopIdx[p]];
    const baseMs = Date.UTC(serviceDate.getUTCFullYear(), serviceDate.getUTCMonth(), serviceDate.getUTCDate()) - 9 * 3600 * 1000;
    return { stopId, parentId: this.parentOf.get(stopId) || stopId, arrMs: baseMs + this.tsArrSec[p] * 1000 };
  }

  // 1便分の全停留所（時刻つき）。便詳細表示用
  tripDetail(tripId, serviceDate) {
    const trip = this.trips.get(tripId);
    if (!trip) return null;
    const baseMs = Date.UTC(serviceDate.getUTCFullYear(), serviceDate.getUTCMonth(), serviceDate.getUTCDate()) - 9 * 3600 * 1000;
    const route = this.routes.get(trip.routeId);
    const stops = this.tripStopsList(tripId).map((s) => ({
      seq: s.seq,
      stopId: s.stopId,
      parentId: this.parentOf.get(s.stopId) || s.stopId,
      name: this.stopNames.get(s.stopId) || s.stopId,
      arrMs: baseMs + s.arrSec * 1000,
      depMs: baseMs + s.depSec * 1000,
    }));
    return {
      tripId,
      route: route ? route.shortName : '',
      routeColor: route ? route.color : null,
      routeTextColor: route ? route.textColor : null,
      headsign: trip.headsign,
      stops,
    };
  }

  // 乗り換え案内: 直通＋1回乗り換え。
  // serviceDate のダイヤで、departAfterSec（サービス日0時からの秒）以降に出発する経路を探す。
  // 探索制限: 出発は departAfterSec から3時間以内、乗り換え待ちは1〜60分。
  // 戻り値: [{ legs: [{tripId, route, routeColor, routeTextColor, headsign,
  //   fromParentId, fromStopId, fromName, platformCode, depSec,
  //   toParentId, toStopId, toName, arrSec}], depSec, arrSec, waitSec }]
  planTransfer(fromParentId, toParentId, serviceDate, departAfterSec, limit = 10) {
    const horizonSec = departAfterSec + 3 * 3600;
    const parentIndexById = new Map(this.parentStops.map((p, i) => [p.id, i]));
    const toParentIdx = parentIndexById.get(toParentId);
    if (toParentIdx === undefined) return [];

    const legOf = (trip, fromPos, toPos) => {
      const route = this.routes.get(trip.routeId);
      const fromStopId = this.stopIds[this.tsStopIdx[fromPos]];
      const toStopId = this.stopIds[this.tsStopIdx[toPos]];
      return {
        tripId: this.tripIds[trip.index],
        route: route ? route.shortName : '',
        routeColor: route ? route.color : null,
        routeTextColor: route ? route.textColor : null,
        headsign: trip.headsign,
        fromParentId: this.parentOf.get(fromStopId) || fromStopId,
        fromStopId,
        fromName: this.stopNames.get(fromStopId) || fromStopId,
        platformCode: this.platformCodes.get(fromStopId) || null,
        depSec: this.tsDepSec[fromPos],
        toParentId: this.parentOf.get(toStopId) || toStopId,
        toStopId,
        toName: this.stopNames.get(toStopId) || toStopId,
        arrSec: this.tsArrSec[toPos],
      };
    };
    const boardPosOf = (trip, dep) => {
      const start = this.tripStopStart[trip.index];
      const end = this.tripStopStart[trip.index + 1];
      for (let p = start; p < end - 1; p++) {
        if (this.stopIds[this.tsStopIdx[p]] === dep.stopId && this.tsSeq[p] === dep.seq) return p;
      }
      return -1;
    };
    // 便の中で乗車位置より先に到着停留所があればその位置を返す
    const alightPosOf = (trip, boardPos) => {
      const end = this.tripStopStart[trip.index + 1];
      for (let p = boardPos + 1; p < end; p++) {
        if (this.stopParentIdx[this.tsStopIdx[p]] === toParentIdx) return p;
      }
      return -1;
    };

    // 到着停留所に停車する便と、それらの便が通る親停留所（乗り換え候補地）を先に求める
    const destTripIdx = new Set();
    for (let p = 0; p < this.tsStopIdx.length; p++) {
      if (this.stopParentIdx[this.tsStopIdx[p]] === toParentIdx) destTripIdx.add(this.tsTripIdx[p]);
    }
    const viaParentIdx = new Set();
    for (const ti of destTripIdx) {
      const start = this.tripStopStart[ti];
      const end = this.tripStopStart[ti + 1];
      for (let p = start; p < end - 1; p++) viaParentIdx.add(this.stopParentIdx[this.tsStopIdx[p]]);
    }

    const results = [];
    const seenResult = new Set();
    const pushResult = (legs, waitSec) => {
      const key = legs.map((l) => `${l.tripId}@${l.fromStopId}>${l.toStopId}`).join('|');
      if (seenResult.has(key)) return;
      seenResult.add(key);
      results.push({
        legs,
        depSec: legs[0].depSec,
        arrSec: legs[legs.length - 1].arrSec,
        waitSec: waitSec || 0,
      });
    };

    // 出発停留所からの候補便。同一系統・行き先・のりばは早い順に最大4便まで。
    const fromDepsAll = this.departuresInWindow(fromParentId, serviceDate, departAfterSec, horizonSec);
    const perRouteCount = new Map();
    const firstLegs = [];
    for (const dep of fromDepsAll) {
      const trip = this.trips.get(dep.tripId);
      if (!trip) continue;
      const boardPos = boardPosOf(trip, dep);
      if (boardPos < 0) continue;
      const alightPos = alightPosOf(trip, boardPos);
      if (alightPos >= 0) {
        pushResult([legOf(trip, boardPos, alightPos)], 0);
        continue;
      }
      const key = `${dep.route}|${dep.headsign}|${dep.stopId}`;
      const n = perRouteCount.get(key) || 0;
      if (n >= 4) continue;
      perRouteCount.set(key, n + 1);
      firstLegs.push({ trip, boardPos });
      if (firstLegs.length >= 160) break;
    }

    // 乗り換え地から到着停留所への最良便（到着が最も早いもの）
    const secondLegCache = new Map();
    const bestSecondLeg = (viaParentId, earliestSec) => {
      const cacheKey = `${viaParentId}|${Math.floor(earliestSec / 60)}`;
      if (secondLegCache.has(cacheKey)) return secondLegCache.get(cacheKey);
      let best = null;
      const deps = this.departuresInWindow(viaParentId, serviceDate, earliestSec, earliestSec + 3600);
      for (const dep of deps) {
        const trip = this.trips.get(dep.tripId);
        if (!trip || !destTripIdx.has(trip.index)) continue;
        const boardPos = boardPosOf(trip, dep);
        if (boardPos < 0) continue;
        const alightPos = alightPosOf(trip, boardPos);
        if (alightPos < 0) continue;
        const leg = legOf(trip, boardPos, alightPos);
        if (!best || leg.arrSec < best.arrSec
          || (leg.arrSec === best.arrSec && leg.depSec > best.depSec)) {
          best = leg;
        }
        if (best && dep.depSec > best.arrSec) break;
      }
      secondLegCache.set(cacheKey, best);
      return best;
    };

    for (const { trip, boardPos } of firstLegs) {
      const end = this.tripStopStart[trip.index + 1];
      const seenVia = new Set();
      for (let p = boardPos + 1; p < end; p++) {
        const viaIdx = this.stopParentIdx[this.tsStopIdx[p]];
        if (!viaParentIdx.has(viaIdx) || seenVia.has(viaIdx)) continue;
        seenVia.add(viaIdx);
        const viaParent = this.parentStops[viaIdx];
        if (!viaParent || viaParent.id === fromParentId || viaParent.id === toParentId) continue;
        const arrSec = this.tsArrSec[p];
        const second = bestSecondLeg(viaParent.id, arrSec + 60); // 乗り換え最低1分
        if (!second || second.tripId === this.tripIds[trip.index]) continue;
        pushResult([legOf(trip, boardPos, p), second], second.depSec - arrSec);
      }
    }

    // 支配される経路（より遅く出て・より早く着き・乗り換えも少ない経路がある）を除く
    const pareto = results.filter((r, i) => !results.some((o, j) => j !== i
      && o.depSec >= r.depSec && o.arrSec <= r.arrSec && o.legs.length <= r.legs.length
      && (o.depSec > r.depSec || o.arrSec < r.arrSec || o.legs.length < r.legs.length)));
    pareto.sort((a, b) => (a.depSec - b.depSec) || (a.arrSec - b.arrSec));
    // 同じ系統の組み合わせ・同じ乗り換え地の経路は最大2件まで（多様性確保）
    const pruned = [];
    const signatureCount = new Map();
    for (const r of pareto) {
      const sig = r.legs.map((l) => `${l.route}@${l.toParentId}`).join('|');
      const n = signatureCount.get(sig) || 0;
      if (n >= (r.legs.length === 1 ? 5 : 2)) continue;
      signatureCount.set(sig, n + 1);
      pruned.push(r);
      if (pruned.length >= limit) break;
    }
    return pruned;
  }
}

module.exports = { GtfsData, fetchBuffer, normalizeSearchText };
