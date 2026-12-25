'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const config = require('./config.json');
// 車両諸元（社番→所属営業所・年式・メーカー・型式）。出典：都営バス資料館（toeibus.com）の車庫別配置表をもとに作成
let PHOTOS = {};
try { PHOTOS = JSON.parse(fs.readFileSync(path.join(__dirname, 'photos.json'), 'utf8')); } catch (e) { PHOTOS = {}; }
let FLEET = {};
try { FLEET = JSON.parse(fs.readFileSync(path.join(__dirname, 'fleet-full.json'), 'utf8')); } catch (e) { FLEET = {}; }
const { GtfsData, fetchBuffer } = require('./gtfs');
const { RtFeed } = require('./rt');

// ===== 事業者（都営バス／横浜市営バス。将来の事業者追加はここに足す） =====
// 横浜市営バスのデータはODPT経由でアクセストークン（環境変数 ODPT_KEY）が必要。
// キーはサーバー側でのみ使い、クライアント・リポジトリには含めない。
// ローカル検証用: YOKOHAMA_GTFS_ZIP_PATH（静的GTFS zip）/ ODPT_KEY_FILE（キーファイル）。
function odptKey() {
  if (process.env.ODPT_KEY) return process.env.ODPT_KEY.trim();
  if (process.env.ODPT_KEY_FILE) {
    try { return fs.readFileSync(process.env.ODPT_KEY_FILE, 'utf8').trim(); } catch (e) { return ''; }
  }
  return '';
}
function odptUrl(base) {
  const key = odptKey();
  return key ? `${base}${base.includes('?') ? '&' : '?'}acl:consumerKey=${encodeURIComponent(key)}` : null;
}

// 横浜市営バス車両諸元（局番→メーカー・型式）。出典：横浜市営バス全車両写真館
// RTの車両IDは局番末尾4桁のみのため、末尾4桁→局番の対応表を作る（実測で一意）。
let FLEET_YOKOHAMA = {};
try { FLEET_YOKOHAMA = JSON.parse(fs.readFileSync(path.join(__dirname, 'fleet-yokohama.json'), 'utf8')); } catch (e) { FLEET_YOKOHAMA = {}; }
const yokohamaByTail = new Map();
for (const [kyokuban, info] of Object.entries(FLEET_YOKOHAMA)) {
  const tail = kyokuban.split('-').pop();
  if (!yokohamaByTail.has(tail)) yokohamaByTail.set(tail, { kyokuban, info });
}

// 横浜車両は年式データが無いため、型式の排出ガス規制記号から年代を推定して
// 古参車（2014年以前）／新車（最新規制2WG=2023年以降）バッジ用フラグを付ける。
// 古参車は2014年以前と確実に言える範囲のみ：PB/BDG/PKG/PDG（〜2000年代）と
// LKG/SKG/SDG/LJG/LNG（ポスト新長期、2012年頃まで）、加えてユーザー指定の
// LV234L3・KV234L3・LV234Q3（QPG/QQG/QSG）。QDG（KV290/LV290）等、
// 2015年以降の製造も含み得て断定できない型式は古参車にしない。
// 推定であることはクライアント側で title 属性に明示する。
function yokohamaEraInfo(info) {
  if (!info || !info.model) return info;
  const m = info.model;
  let era = null;
  if (/^(PB|BDG|PKG|PDG|LKG|SKG|SDG|LJG|LNG)-/.test(m) || m.includes('LV234L3') || m.includes('KV234L3') || m.includes('LV234Q3')) era = 'veteran';
  else if (/^2WG-/.test(m)) era = 'new';
  return era ? { ...info, era, eraEstimated: true } : info;
}

// 京王・西武・関東バス車両諸元。
// 京王：KEIO BUS INFORMATION（keiobusinformation.web.fc2.com）由来。転載禁止明記のため
//   許可取得まで無効（環境変数 KEIO_FLEET_ENABLED=1 で有効化）。
// 関東：関東バス・アーカイブス「味わい」由来。2026-12-20に許可取得済み（出典明記＋トップページリンク条件）。
//   353台収録。環境変数 KANTO_FLEET_ENABLED=0 で無効化できる（Render側の設定は不要）。
// 西武：Kantetsu1931 wiki（リンクフリー明記）の事実データ＋公式発表。141台のみ（約17%）。
//   環境変数 SEIBU_FLEET_ENABLED=0 で無効化できる。
function loadFleetFile(name) {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, name), 'utf8')); } catch (e) { return {}; }
}
const FLEET_KEIO = loadFleetFile('fleet-keio.json');
const FLEET_SEIBU = loadFleetFile('fleet-seibu.json');
const FLEET_KANTO = loadFleetFile('fleet-kanto.json');
// 川崎市バス：川崎市バスWiki（出典明記で自由使用可と明記）。臨港バス：複数公開資料の事実データ。
const FLEET_KAWASAKI = loadFleetFile('fleet-kawasaki.json');
const FLEET_RINKO = loadFleetFile('fleet-rinko.json');
const KEIO_FLEET_ENABLED = process.env.KEIO_FLEET_ENABLED === '1';
const KANTO_FLEET_ENABLED = process.env.KANTO_FLEET_ENABLED !== '0';
const SEIBU_FLEET_ENABLED = process.env.SEIBU_FLEET_ENABLED !== '0';
// 西武RT車両IDは固有番号のみのため、固有番号→社番の逆引き表を作る（収録141台で重複なし）
const seibuBySerial = new Map();
for (const [number, info] of Object.entries(FLEET_SEIBU)) {
  const serial = number.split('-').pop();
  if (!seibuBySerial.has(serial)) seibuBySerial.set(serial, { number, info });
}
// 関東RT車両IDは営業所記号なし数字のみのため、数字→社番の逆引き表を作る
const kantoByDigits = new Map();
for (const [number, info] of Object.entries(FLEET_KANTO)) {
  const digits = number.replace(/^[A-Za-z]/, '');
  if (!kantoByDigits.has(digits)) kantoByDigits.set(digits, { number, info });
}
// 川崎市バスRT車両IDは局番の数字部分のみのため、数字→局番の逆引き表を作る
const kawasakiByDigits = new Map();
for (const [number, info] of Object.entries(FLEET_KAWASAKI)) {
  const digits = number.split('-').pop();
  if (!kawasakiByDigits.has(digits)) kawasakiByDigits.set(digits, { number, info });
}
// 臨港バスRT車両IDは固有番号（ゼロ埋め）のため、固有番号→社番の逆引き表を作る
const rinkoBySerial = new Map();
for (const [number, info] of Object.entries(FLEET_RINKO)) {
  if (/^20\d\d$/.test(number)) continue; // BRT連節は完全一致でのみ引く（BYD末尾衝突回避）
  const serial = number.slice(-3);
  if (!rinkoBySerial.has(serial)) rinkoBySerial.set(serial, { number, info });
}
// バッジ判定用フラグ付与と、⭐特別塗装バッジに適さない備考の整理。
// note は特別塗装等の表示用に残し、それ以外は noteText に退避する。
function withPhoto(op, id, info) { const base = info && op==='toei' && info.year && info.year<=2015 ? {...info, era:'veteran'} : info; const ph = PHOTOS[op] && PHOTOS[op][id]; return ph ? { ...(base||{}), photo: ph.url, photoPost: ph.post } : base; }
// 研修車（教習車・訓練車）判定：fleet の note / status で判定する
function isTraining(info) {
  return !!info && /教習|研修|訓練/.test(`${info.note || ''} ${info.status || ''}`);
}
function enrichFleetInfo(info) {
  if (!info) return null;
  const out = { ...info };
  const model = out.model || '';
  if (out.maker === 'BYD' || out.maker === 'アルファバス' || out.maker === 'EVモーターズ・ジャパン' || model.startsWith('ZAC-') || model.includes('WSD6105') || model.startsWith('B10A')) out.ev = true;
  if (model.includes('MUM') || model.includes('ZBC-LV828')) out.hydrogen = true;
  if (model.includes('KX525') || model.includes('LX525')) out.articulated = true;
  if (model.includes('HL2A') || model.includes('LX525')) out.hybrid = true;
  if (out.wrap && /^(復刻塗装|京王ライナー塗装)/.test(out.wrap)) {
    out.note = out.wrap;
    delete out.wrap;
  }
  if (out.note && /ハイブリッド|電気バス|^EV|燃料電池|専用車|特定|教習|訓練|研修|中乗り|SORA|要確認/.test(out.note)) {
    out.noteText = out.note;
    delete out.note;
  }
  delete out.source;
  return out;
}
// 京王の未収録車フォールバック：社番法則でメーカー・年式のみ導出（型式・営業所は出さない）
function keioDerivedInfo(rawId) {
  const s = String(rawId);
  if (!/^\d{5}$/.test(s)) return null;
  const makers = { 1: 'いすゞ', 2: '日野', 3: '三菱', 4: '日デ', 5: '三菱', 6: '日野', 8: 'いすゞ' };
  const maker = makers[s[0]];
  if (!maker) return null;
  const yy = Number(s.slice(1, 3));
  const year = yy >= 90 ? 1900 + yy : 2000 + yy;
  return { maker, year, makerSource: '社番法則', yearSource: '社番法則' };
}

// 横浜市営バスのエリア分け（停留所座標による方面区分。区境界の近似）
const YOKOHAMA_AREAS = [
  '北部（港北・都筑・青葉・緑）',
  '東部（鶴見・神奈川）',
  '中央（西・中・南・保土ケ谷）',
  '西部（旭・瀬谷・泉・戸塚）',
  '南部（港南・磯子・金沢・栄）',
];
function yokohamaAreaOf(lat, lon) {
  if (lat == null || lon == null) return YOKOHAMA_AREAS[2];
  if (lat >= 35.515) return YOKOHAMA_AREAS[0];
  if (lat < 35.425) return YOKOHAMA_AREAS[4];
  if (lon < 139.555) return YOKOHAMA_AREAS[3];
  if (lat >= 35.465 && lon >= 139.615) return YOKOHAMA_AREAS[1];
  return YOKOHAMA_AREAS[2];
}

const OPERATORS = {
  toei: {
    id: 'toei',
    name: '都営バス',
    gtfs: new GtfsData(config.stops.map((s) => s.parentStopId)),
    rt: new RtFeed(config.rtFeedUrl),
    majorStops: config.stops,
    // RT車両ID -> { displayId, info }
    vehicleDisplay(rawId) {
      const info = FLEET[rawId] ? { ...FLEET[rawId], ...(FLEET[rawId].year<=2015?{era:'veteran'}:{}) } : null;
      const ph = PHOTOS.toei && PHOTOS.toei[rawId];
      if (ph) return { displayId: rawId, info: { ...(info||{}), photo: ph.url, photoPost: ph.post } };
      return { displayId: rawId, info };
    },
    loading: null,
    async load() {
      // GTFS_ZIP_PATH が設定されている場合はローカルzipを読む（検証用。本番では未設定）
      const buf = process.env.GTFS_ZIP_PATH
        ? fs.readFileSync(process.env.GTFS_ZIP_PATH)
        : await fetchBuffer(config.gtfsZipUrl);
      await this.gtfs.loadFromZipBuffer(buf);
    },
  },
  yokohama: {
    id: 'yokohama',
    name: '横浜市営バス',
    gtfs: new GtfsData([], { parentGrouping: 'prefix', useRouteDepots: false, translationsByValue: true,
      // 横浜市営の実物LEDは一般路線が黒地に黄色（アンバー）一色表示（フルカラーLED車も同様）。
      // GTFSの route_color（ほぼ青0000ff）は実物と異なるため実物優先で上書きする。
      // あかいくつ（271系統）のみ赤系。
      routeColorOverride: (shortName) => (shortName.includes('あかいくつ') || shortName.startsWith('271'))
        ? { color: '#e60012', textColor: '#ffffff' }
        : { color: '#ffb000', textColor: '#000000' },
    }),
    rt: new RtFeed(
      () => odptUrl('https://api.odpt.org/api/v4/gtfs/realtime/YokohamaMunicipalBus_vehicle'),
      { tripUpdateUrl: () => odptUrl('https://api.odpt.org/api/v4/gtfs/realtime/YokohamaMunicipalBus_trip_update') },
    ),
    majorStops: [
      { slug: 'yokohama-ekimae', name: '横浜駅前', parentStopId: '7812', note: '横浜市営バス', area: '横浜市営バス' },
      { slug: 'yokohama-eki-nishiguchi', name: '横浜駅西口', parentStopId: '7813', note: '横浜市営バス', area: '横浜市営バス' },
      { slug: 'kamiooka-ekimae', name: '上大岡駅前', parentStopId: '1046', note: '横浜市営バス', area: '横浜市営バス' },
      { slug: 'sakuragicho-ekimae', name: '桜木町駅前', parentStopId: '2014', note: '横浜市営バス', area: '横浜市営バス' },
      { slug: 'hodogaya-shako-mae', name: '保土ケ谷車庫前', parentStopId: '5806', note: '横浜市営バス', area: '横浜市営バス' },
      { slug: 'shin-yokohama-ekimae', name: '新横浜駅前', parentStopId: '2268', note: '横浜市営バス', area: '横浜市営バス' },
    ],
    vehicleDisplay(rawId) {
      const hit = yokohamaByTail.get(String(rawId));
      if (hit) { const info = yokohamaEraInfo(hit.info); const ph = PHOTOS.yokohama && PHOTOS.yokohama[hit.kyokuban]; if (ph) { info.photo = ph.url; info.photoPost = ph.post; } return { displayId: hit.kyokuban, info }; }
      return { displayId: rawId, info: null };
    },
    loading: null,
    async load() {
      if (process.env.YOKOHAMA_GTFS_ZIP_PATH) {
        await this.gtfs.loadFromZipBuffer(fs.readFileSync(process.env.YOKOHAMA_GTFS_ZIP_PATH));
        return;
      }
      const url = odptUrl('https://api.odpt.org/api/v4/files/odpt/YokohamaMunicipal/Bus.zip?date=20261101');
      if (!url) throw new Error('ODPT_KEY not set');
      await this.gtfs.loadFromZipBuffer(await fetchBuffer(url));
    },
  },
  // 西武バス・京王バス・関東バス（ODPT GTFS静的＋GTFS-RT、基本ライセンス）。
  // 車両表は京王のみ許可取得まで無効（上記FLEET定義参照）。shapes.txt が無いため
  // 位置情報の地図は停留所座標を結ぶ折れ線になる。
  seibu: {
    id: 'seibu',
    name: '西武バス',
    gtfs: new GtfsData([], { parentGrouping: 'prefix', parentSeparator: '-', useRouteDepots: false }),
    rt: new RtFeed(
      () => odptUrl('https://api.odpt.org/api/v4/gtfs/realtime/SeibuBus_vehicle'),
      { tripUpdateUrl: () => odptUrl('https://api.odpt.org/api/v4/gtfs/realtime/SeibuBus_trip_update') },
    ),
    majorStops: [
      { slug: 'seibu-ikebukuro', name: '西武百貨店前（池袋駅）', parentStopId: '20001', note: '西武バス', area: '西武バス' },
      { slug: 'nerima-ekimae', name: '練馬駅北口', parentStopId: '20056', note: '西武バス', area: '西武バス' },
      { slug: 'narimasu-ekimae', name: '成増駅南口', parentStopId: '20104', note: '西武バス', area: '西武バス' },
      { slug: 'tokorozawa-eki-higashiguchi', name: '所沢駅東口', parentStopId: '110046', note: '西武バス', area: '西武バス' },
      { slug: 'omiya-eki-nishiguchi', name: '大宮駅西口', parentStopId: '120001', note: '西武バス', area: '西武バス' },
      { slug: 'kawagoe-eki-nishiguchi', name: '川越駅西口', parentStopId: '130065', note: '西武バス', area: '西武バス' },
      { slug: 'tachikawa-eki-kitaguchi', name: '立川駅北口', parentStopId: '70131', note: '西武バス', area: '西武バス' },
    ],
    vehicleDisplay(rawId) {
      if (!SEIBU_FLEET_ENABLED) return { displayId: rawId, info: null };
      const hit = seibuBySerial.get(String(rawId));
      if (hit) return { displayId: hit.number, info: enrichFleetInfo(hit.info) };
      return { displayId: rawId, info: null };
    },
    loading: null,
    async load() {
      if (process.env.SEIBU_GTFS_ZIP_PATH) {
        await this.gtfs.loadFromZipBuffer(fs.readFileSync(process.env.SEIBU_GTFS_ZIP_PATH));
        return;
      }
      const url = odptUrl('https://api.odpt.org/api/v4/files/SeibuBus/data/SeibuBus-GTFS.zip');
      if (!url) throw new Error('ODPT_KEY not set');
      await this.gtfs.loadFromZipBuffer(await fetchBuffer(url));
    },
  },
  keio: {
    id: 'keio',
    name: '京王バス',
    // 京王は route_color が空。実車LEDはオレンジ系単色が基本のため単色で表示する。
    gtfs: new GtfsData([], { parentGrouping: 'prefix', useRouteDepots: false, translationsByValue: true,
      routeColorOverride: () => ({ color: '#ff8c00', textColor: '#000000' }),
    }),
    rt: new RtFeed(
      () => odptUrl('https://api.odpt.org/api/v4/gtfs/realtime/odpt_KeioBus_AllLines_vehicle'),
      { tripUpdateUrl: () => odptUrl('https://api.odpt.org/api/v4/gtfs/realtime/odpt_KeioBus_AllLines_trip_update'), vehicleLabel: true },
    ),
    majorStops: [
      { slug: 'shinjuku-eki-nishiguchi', name: '新宿駅西口', parentStopId: '0572', note: '京王バス', area: '京王バス' },
      { slug: 'shibuya-eki', name: '渋谷駅', parentStopId: '0492', note: '京王バス', area: '京王バス' },
      { slug: 'chofu-eki-kitaguchi', name: '調布駅北口', parentStopId: '0787', note: '京王バス', area: '京王バス' },
      { slug: 'fuchu-eki', name: '府中駅', parentStopId: '1258', note: '京王バス', area: '京王バス' },
      { slug: 'hachioji-eki-kitaguchi', name: '八王子駅北口', parentStopId: '1107', note: '京王バス', area: '京王バス' },
      { slug: 'seiseki-sakuragaoka-eki', name: '聖蹟桜ヶ丘駅', parentStopId: '0631', note: '京王バス', area: '京王バス' },
    ],
    vehicleDisplay(rawId) {
      if (!KEIO_FLEET_ENABLED) return { displayId: rawId, info: null };
      const info = FLEET_KEIO[String(rawId)];
      if (info) {
        const enriched = enrichFleetInfo(info);
        delete enriched.symbol; // 表示は社番（D32641）そのものを使う
        return { displayId: info.number || rawId, info: enriched };
      }
      return { displayId: rawId, info: keioDerivedInfo(rawId) };
    },
    loading: null,
    async load() {
      if (process.env.KEIO_GTFS_ZIP_PATH) {
        await this.gtfs.loadFromZipBuffer(fs.readFileSync(process.env.KEIO_GTFS_ZIP_PATH));
        return;
      }
      const url = odptUrl('https://api.odpt.org/api/v4/files/odpt/KeioBus/AllLines.zip?date=current');
      if (!url) throw new Error('ODPT_KEY not set');
      await this.gtfs.loadFromZipBuffer(await fetchBuffer(url));
    },
  },
  kanto: {
    id: 'kanto',
    name: '関東バス',
    // 関東は実車LEDがオレンジ単色（フルカラーは3台のみ）のためGTFSの路線色は使わない
    gtfs: new GtfsData([], { useRouteDepots: false, translationsByValue: true,
      routeColorOverride: () => ({ color: '#ff8c00', textColor: '#000000' }),
    }),
    rt: new RtFeed(
      () => odptUrl('https://api.odpt.org/api/v4/gtfs/realtime/odpt_KantoBus_AllLines_vehicle'),
      { tripUpdateUrl: () => odptUrl('https://api.odpt.org/api/v4/gtfs/realtime/odpt_KantoBus_AllLines_trip_update') },
    ),
    majorStops: [
      { slug: 'kichijoji-eki-kitaguchi', name: '吉祥寺駅北口', parentStopId: '2101', note: '関東バス', area: '関東バス' },
      { slug: 'mitaka-eki', name: '三鷹駅', parentStopId: '2531', note: '関東バス', area: '関東バス' },
      { slug: 'nakano-eki', name: '中野駅', parentStopId: '1251', note: '関東バス', area: '関東バス' },
      { slug: 'ogikubo-eki-minamiguchi', name: '荻窪駅南口', parentStopId: '5101', note: '関東バス', area: '関東バス' },
      { slug: 'koenji-eki-minamiguchi', name: '高円寺駅南口', parentStopId: '5505', note: '関東バス', area: '関東バス' },
      { slug: 'musashi-sakai-eki', name: '武蔵境駅', parentStopId: '2533', note: '関東バス', area: '関東バス' },
    ],
    vehicleDisplay(rawId) {
      if (!KANTO_FLEET_ENABLED) return { displayId: rawId, info: null };
      const hit = kantoByDigits.get(String(rawId));
      if (hit) {
        const enriched = enrichFleetInfo(hit.info);
        delete enriched.symbol;
        return { displayId: hit.number, info: enriched };
      }
      return { displayId: rawId, info: null };
    },
    loading: null,
    async load() {
      if (process.env.KANTO_GTFS_ZIP_PATH) {
        await this.gtfs.loadFromZipBuffer(fs.readFileSync(process.env.KANTO_GTFS_ZIP_PATH));
        return;
      }
      const url = odptUrl('https://api.odpt.org/api/v4/files/odpt/KantoBus/AllLines.zip?date=current');
      if (!url) throw new Error('ODPT_KEY not set');
      await this.gtfs.loadFromZipBuffer(await fetchBuffer(url));
    },
  },
  kawasaki: {
    id: 'kawasaki',
    name: '川崎市バス',
    gtfs: new GtfsData([], { parentGrouping: 'prefix', parentSeparator: '_', useRouteDepots: false, translationsByValue: true,
      routeColorOverride: () => ({ color: '#ffb000', textColor: '#000000' }),
    }),
    rt: new RtFeed(
      () => odptUrl('https://api.odpt.org/api/v4/gtfs/realtime/odpt_TransportationBureau_CityOfKawasaki_AllLines_vehicle'),
      { tripUpdateUrl: () => odptUrl('https://api.odpt.org/api/v4/gtfs/realtime/odpt_TransportationBureau_CityOfKawasaki_AllLines_trip_update') },
    ),
    majorStops: [
      { slug: 'kawasaki-eki', name: '川崎駅', parentStopId: '94', note: '川崎市バス', area: '川崎市バス' },
      { slug: 'kawasaki-eki-nishiguchi', name: '川崎駅西口', parentStopId: '95', note: '川崎市バス', area: '川崎市バス' },
      { slug: 'mizonokuchi-eki-mae', name: '溝口駅前', parentStopId: '433', note: '川崎市バス', area: '川崎市バス' },
      { slug: 'noborito-eki', name: '登戸駅（生田緑地口）', parentStopId: '362', note: '川崎市バス', area: '川崎市バス' },
      { slug: 'miyamaedaira-eki', name: '宮前平駅', parentStopId: '461', note: '川崎市バス', area: '川崎市バス' },
    ],
    vehicleDisplay(rawId) {
      const hit = kawasakiByDigits.get(String(rawId).replace(/^0+/, '') || String(rawId)) || kawasakiByDigits.get(String(rawId));
      if (hit) return { displayId: hit.number, info: withPhoto('kawasaki', hit.number, enrichFleetInfo(hit.info)) };
      return { displayId: rawId, info: null };
    },
    loading: null,
    async load() {
      if (process.env.KAWASAKI_GTFS_ZIP_PATH) {
        await this.gtfs.loadFromZipBuffer(fs.readFileSync(process.env.KAWASAKI_GTFS_ZIP_PATH));
        return;
      }
      const url = odptUrl('https://api.odpt.org/api/v4/files/odpt/TransportationBureau_CityOfKawasaki/AllLines.zip?date=current');
      if (!url) throw new Error('ODPT_KEY not set');
      await this.gtfs.loadFromZipBuffer(await fetchBuffer(url));
    },
  },
  rinko: {
    id: 'rinko',
    name: '川崎鶴見臨港バス',
    gtfs: new GtfsData([], { parentGrouping: 'prefix', parentSeparator: '_', useRouteDepots: false, translationsByValue: true }),
    rt: new RtFeed(
      () => odptUrl('https://api.odpt.org/api/v4/gtfs/realtime/odpt_KawasakiTsurumiRinkoBus_allrinko_vehicle'),
      { tripUpdateUrl: () => odptUrl('https://api.odpt.org/api/v4/gtfs/realtime/odpt_KawasakiTsurumiRinkoBus_allrinko_trip_update') },
    ),
    majorStops: [
      { slug: 'kawasaki-eki-mae', name: '川崎駅前', parentStopId: '10', note: '川崎鶴見臨港バス', area: '川崎鶴見臨港バス' },
      { slug: 'kawasaki-eki-nishiguchi', name: '川崎駅西口', parentStopId: '1510', note: '川崎鶴見臨港バス', area: '川崎鶴見臨港バス' },
      { slug: 'tsurumi-eki-nishiguchi', name: '鶴見駅西口', parentStopId: '2510', note: '川崎鶴見臨港バス', area: '川崎鶴見臨港バス' },
      { slug: 'tsurumi-eki-higashiguchi', name: '鶴見駅東口', parentStopId: '3240', note: '川崎鶴見臨港バス', area: '川崎鶴見臨港バス' },
      { slug: 'hamakawasaki-eki-mae', name: '浜川崎駅前', parentStopId: '170', note: '川崎鶴見臨港バス', area: '川崎鶴見臨港バス' },
    ],
    vehicleDisplay(rawId) {
      const raw = String(rawId);
      if (FLEET_RINKO[raw]) return { displayId: raw, info: withPhoto('rinko', raw, enrichFleetInfo(FLEET_RINKO[raw])) };
      const serial = raw.padStart(3, '0').slice(-3);
      const hit = rinkoBySerial.get(serial);
      if (hit) return { displayId: hit.number, info: withPhoto('rinko', hit.number, enrichFleetInfo(hit.info)) };
      return { displayId: rawId, info: null };
    },
    loading: null,
    async load() {
      if (process.env.RINKO_GTFS_ZIP_PATH) {
        await this.gtfs.loadFromZipBuffer(fs.readFileSync(process.env.RINKO_GTFS_ZIP_PATH));
        return;
      }
      const url = odptUrl('https://api.odpt.org/api/v4/files/odpt/KawasakiTsurumiRinkoBus/allrinko.zip?date=current');
      if (!url) throw new Error('ODPT_KEY not set');
      await this.gtfs.loadFromZipBuffer(await fetchBuffer(url));
    },
  },
};
for (const op of Object.values(OPERATORS)) {
  op.majorBySlug = new Map(op.majorStops.map((s) => [s.slug, s]));
  op.majorByParent = new Map(op.majorStops.map((s) => [s.parentStopId, s]));
  op.delayCache = { rtUpdatedAt: null, map: new Map() };
}
// 既存の都営専用処理向けエイリアス
const gtfs = OPERATORS.toei.gtfs;
const rt = OPERATORS.toei.rt;

const PUBLIC_OPERATORS = ['toei', 'yokohama', 'seibu', 'kawasaki', 'rinko', 'kanto'];
// 非公開事業者（京王）はGTFS/RTを読み込まない（メモリ節約・Render上限対策）。関東は2026-12-20公開。
const publicOperators = () => PUBLIC_OPERATORS.map((id) => OPERATORS[id]);
function parseOperator(url) {
  const v = url.searchParams.get('op') || 'toei';
  if (!PUBLIC_OPERATORS.includes(v)) return null; // 京王は非公開
  return OPERATORS[v] || null;
}

// ===== ダイヤ改正お知らせ =====
// GTFS再取得（6時間ごと）でデータ指紋が変わったら「ダイヤ更新」として記録し、
// calendar の開始/終了日が近い場合は改正予定として自動表示する。
const revisionUpdates = []; // {id, op, operatorName, title, body, at}
const feedFingerprints = new Map();
function feedFingerprint(op) {
  const ranges = [...op.gtfs.calendar.values()].map((c) => `${c.start}-${c.end}`).sort().join(',');
  const raw = `${JSON.stringify(op.gtfs.stats)}|${ranges}|${op.gtfs.calendarDates.size}`;
  let h = 0; for (let i = 0; i < raw.length; i++) h = ((h * 31) + raw.charCodeAt(i)) >>> 0;
  return String(h);
}
function yyyymmddOf(d) { return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`; }
function fmtYmd(v) { return `${v.slice(0, 4)}年${Number(v.slice(4, 6))}月${Number(v.slice(6, 8))}日`; }
function buildNotices() {
  const today = serviceDateJst();
  const todayStr = yyyymmddOf(today);
  const limit = new Date(today.getTime() + 45 * 86400000);
  const limitStr = yyyymmddOf(limit);
  const notices = [];
  for (const op of publicOperators()) {
    if (!op.gtfs.loadedAt) continue;
    const starts = new Set(); const ends = new Set();
    for (const c of op.gtfs.calendar.values()) {
      if (c.start > todayStr && c.start <= limitStr) starts.add(c.start);
      if (c.end >= todayStr && c.end <= limitStr) ends.add(c.end);
    }
    for (const d of [...starts].sort()) notices.push({ id: `${op.id}-start-${d}`, op: op.id, operatorName: op.name, type: 'upcoming', date: d, title: `${op.name} ダイヤ改正予定`, body: `${fmtYmd(d)}から新しいダイヤが始まる予定です（公式データの有効期間より）。` });
    // 終了日は翌日開始と重なる場合が多いため、開始予定が無い場合のみ出す
    if (!starts.size) for (const d of [...ends].sort()) notices.push({ id: `${op.id}-end-${d}`, op: op.id, operatorName: op.name, type: 'upcoming', date: d, title: `${op.name} ダイヤ有効期間の終わりが近づいています`, body: `現在のダイヤデータは${fmtYmd(d)}まで有効です。改正がある場合は公式情報をご確認ください。` });
  }
  const cutoff = Date.now() - 14 * 86400000;
  for (const n of revisionUpdates) if (new Date(n.at).getTime() >= cutoff) notices.push(n);
  notices.sort((a, b) => String(a.date || a.at).localeCompare(String(b.date || b.at)));
  return notices;
}

async function loadOperator(op) {
  if (op.loading) return op.loading;
  op.loading = (async () => {
    await op.load();
    console.log(`[gtfs:${op.id}] loaded at ${op.gtfs.loadedAt.toISOString()} stats=${JSON.stringify(op.gtfs.stats)}`);
    try {
      const fp = feedFingerprint(op);
      const prev = feedFingerprints.get(op.id);
      if (prev && prev !== fp) {
        revisionUpdates.unshift({ id: `${op.id}-updated-${Date.now()}`, op: op.id, operatorName: op.name, type: 'updated', title: `${op.name} ダイヤデータを更新しました`, body: '公式GTFSデータが新しくなったため、最新のダイヤに切り替えました。', at: new Date().toISOString() });
        if (revisionUpdates.length > 50) revisionUpdates.length = 50;
      }
      feedFingerprints.set(op.id, fp);
    } catch (e) { /* お知らせ判定の失敗で読み込みを止めない */ }
  })().catch((e) => {
    console.error(`[gtfs:${op.id}] load failed:`, e.message);
  }).finally(() => { op.loading = null; });
  return op.loading;
}
async function loadGtfs() { return loadOperator(OPERATORS.toei); }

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
function todayDayType(op = OPERATORS.toei, serviceDate = serviceDateJst()) {
  const dow = serviceDate.getUTCDay();
  if (dow === 6) return 'saturday';
  if (dow === 0) return 'holiday';
  const y = serviceDate.getUTCFullYear();
  const m = String(serviceDate.getUTCMonth() + 1).padStart(2, '0');
  const d = String(serviceDate.getUTCDate()).padStart(2, '0');
  const yyyymmdd = `${y}${m}${d}`;
  let weekdayOff = 0;
  let holidayOn = 0;
  for (const [key, ex] of op.gtfs.calendarDates) {
    const [serviceId, date] = key.split('|');
    if (date !== yyyymmdd) continue;
    const type = op.gtfs.serviceDayType.get(serviceId);
    if (type === 'weekday' && ex === 2) weekdayOff++;
    if (type === 'holiday' && ex === 1) holidayOn++;
  }
  if (weekdayOff >= 3 && holidayOn >= 3) return 'holiday';
  return 'weekday';
}

function formatSec(sec) {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

// 停留所指定（主要停留所のslug、親停留所ID、子のりばID）を解決する
const configStopBySlug = new Map(config.stops.map((s) => [s.slug, s]));
const configStopByParent = new Map(config.stops.map((s) => [s.parentStopId, s]));
function resolveStop(op, value) {
  if (typeof op === 'string' || op == null) { value = op; op = OPERATORS.toei; }
  const v = String(value || '').trim();
  if (!v) return null;
  const bySlug = op.majorBySlug.get(v);
  if (bySlug) {
    return {
      key: bySlug.slug, slug: bySlug.slug, parentStopId: bySlug.parentStopId,
      name: bySlug.name, note: bySlug.note || '', area: bySlug.area || '',
      routes: bySlug.routes || null,
    };
  }
  const parentId = op.gtfs.parentStopById.has(v) ? v : (op.gtfs.parentOf.get(v) || null);
  if (parentId && op.gtfs.parentStopById.has(parentId)) {
    const parent = op.gtfs.parentStopById.get(parentId);
    const cfg = op.majorByParent.get(parentId);
    return {
      key: cfg ? cfg.slug : parentId,
      slug: cfg ? cfg.slug : null,
      parentStopId: parentId,
      name: cfg ? cfg.name : parent.name,
      note: cfg ? (cfg.note || '') : op.name,
      area: cfg ? (cfg.area || '') : '',
      routes: cfg ? (cfg.routes || null) : null,
    };
  }
  return null;
}
function stopSummary(op, stop) {
  if (typeof op === 'object' && stop === undefined) { stop = op; op = OPERATORS.toei; }
  return {
    op: op.id, operatorName: op.name,
    slug: stop.key, name: stop.name, parentStopId: stop.parentStopId,
    note: stop.note, area: stop.area,
  };
}

// 車両位置とダイヤのズレから遅延を推定する（都営バスRTには遅延情報がないため推定値）
// 戻り値: 2分以上の遅れが見込まれる場合のみ分数、それ以外は null
function estimateDelayMin(op, dep, baseMs) {
  const raw = rawDelayMin(op, dep.tripId, baseMs);
  if (raw === null) return null;
  const delayMin = Math.round(raw);
  return delayMin >= 2 ? delayMin : null;
}

// 1便分の遅れ推定（分、小数）。推定できない場合は null。
function rawDelayMin(op, tripId, baseMs) {
  // TripUpdateの実遅延があればそれを使う（横浜市営）
  const actual = op.rt.delaysByTrip.get(tripId);
  if (typeof actual === 'number') { const m = actual / 60; return (m < -15 || m > 90) ? null : m; } // 実遅延も異常値は除外
  const v = op.rt.vehiclesByTrip.get(tripId);
  if (!v || !v.seq) return null;
  const stops = op.gtfs.tripStopsList(tripId);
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
function routeDelaySummaries(op = OPERATORS.toei) {
  const rtKey = op.rt.updatedAt ? op.rt.updatedAt.getTime() : null;
  if (op.delayCache.rtUpdatedAt === rtKey && rtKey !== null) return op.delayCache.map;
  const baseMs = baseMsOf(serviceDateJst());
  const byRoute = new Map();
  for (const tripId of op.rt.vehiclesByTrip.keys()) {
    const trip = op.gtfs.trips.get(tripId);
    if (!trip) continue;
    const route = op.gtfs.routes.get(trip.routeId);
    if (!route) continue;
    const delay = rawDelayMin(op, tripId, baseMs);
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
  op.delayCache = { rtUpdatedAt: rtKey, map };
  return map;
}
function delayBadgeMin(op, routeName) {
  const s = routeDelaySummaries(op).get(routeName);
  if (!s || s.medianMin < 2) return null;
  return Math.round(s.medianMin);
}

function routeShortNameOfTrip(op, tripId) {
  const trip = op.gtfs.trips.get(tripId);
  if (!trip) return null;
  const route = op.gtfs.routes.get(trip.routeId);
  return route ? route.shortName : null;
}

// 折り返し推定：この停留所（親）に到着する便の車両が、そのまま発車便に充当される可能性。
// 確定情報ではないので、表示側では「推定」と明示すること。
function turnaroundCandidates(op, parentStopId, svc) {
  const out = [];
  for (const [tripId, v] of op.rt.vehiclesByTrip) {
    if (!v.vehicleId) continue;
    if (v.vehicleId === 'A8-301') continue; // 西武総合企画の教習車（一般路線に入らない）
    const end = op.gtfs.tripEnd(tripId, svc);
    if (end && end.parentId === parentStopId) {
      out.push({ vehicleId: v.vehicleId, arrMs: end.arrMs, route: routeShortNameOfTrip(op, tripId) });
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


// 海01は台場二丁目から東京テレポートへ直通する便と、テレコムセンター経由の便がある。
// 東16は深川車庫発着のみ月島四丁目経由の便がある（通常便は新月島公園前経由）。
// 乗り場番号は停留所ごとに意味が違うため、便の停留所列で判定して行き先に付ける。
const routeNoteCache = new Map();
function routeNote(op, dep) {
  if (!dep.route || !dep.tripId) return '';
  const isKai01 = dep.route.includes('海０１');
  const isHigashi16 = dep.route.includes('東１６');
  if (!isKai01 && !isHigashi16) return '';
  const cacheKey = `${op.id}|${dep.tripId}`;
  if (routeNoteCache.has(cacheKey)) return routeNoteCache.get(cacheKey);
  let note = '';
  const stops = op.gtfs.tripStopsList(dep.tripId);
  if (stops) {
    const parents = stops.map((s) => String(s.stopId).split('-')[0]);
    if (isHigashi16) {
      if (parents.includes('0938')) note = '（月島四丁目経由）';
    } else if (parents.includes('2327')) {
      note = '（テレコムセンター経由）';
    } else {
      const i = parents.indexOf('2558');
      const adjacent = i >= 0 && (parents[i - 1] === '2326' || parents[i + 1] === '2326');
      if (adjacent && dep.headsign !== '台場二丁目') note = '（台場二丁目直通）';
    }
  }
  if (routeNoteCache.size > 5000) routeNoteCache.clear();
  routeNoteCache.set(cacheKey, note);
  return note;
}
function displayHeadsign(op, dep) {
  const note = routeNote(op, dep);
  return note && !dep.headsign.includes(note) ? dep.headsign + note : dep.headsign;
}

function buildDepartures(op, stopCfg) {
  const now = Date.now();
  const svc = serviceDateJst();
  const baseMs = baseMsOf(svc);
  const routeFilter = stopCfg.routes || null;
  const turnCands = turnaroundCandidates(op, stopCfg.parentStopId, svc);
  const usedEst = new Set();
  const deps = op.gtfs.departuresFor(stopCfg.parentStopId, svc, routeFilter);
  const groupKeyOf = (route, headsign, stopId) => `${route}|${headsign}|${stopId}`;
  // 遅延便は予定時刻を過ぎても、車両がこの停留所を発車するまで残す。
  // 予定時刻（time）はそのまま保持し、遅延を加えた見込み時刻を別に返す。
  const timingOf = (dep) => {
    const delayMin = estimateDelayMin(op, dep, baseMs);
    return {
      delayMin,
      delayActual: typeof op.rt.delaysByTrip.get(dep.tripId) === 'number',
      expectedMs: dep.depMs + (delayMin || 0) * 60000,
    };
  };
  const isStillComing = (dep, st, timing) => {
    if (st && st.kind === 'departed') return false;
    // 接近中・到着中と分かっている便は、見込み時刻を過ぎても発車確認まで消さない。
    // ただしRTが古いまま残った便が一日中残らないよう、予定から3時間で打ち切る。
    if (st && (st.kind === 'approaching' || st.kind === 'at-stop')) {
      return dep.depMs >= now - 3 * 3600 * 1000;
    }
    // 車両位置が分からない実遅延便は、見込み時刻＋従来の3分猶予まで残す。
    return timing.expectedMs >= now - 3 * 60 * 1000;
  };
  const todayGroups = new Map();
  // 最終バス判定は経由注記なしの行先基準（月島四丁目経由の最終便に最終バッジを付けない）
  const rawLastTripByKey = new Map();
  for (const dep of deps) {
    const rawKey = groupKeyOf(dep.route, dep.headsign, dep.stopId);
    const cur = rawLastTripByKey.get(rawKey);
    if (!cur || dep.depMs >= cur.depMs) rawLastTripByKey.set(rawKey, { depMs: dep.depMs, tripId: dep.tripId });
  }
  for (const dep of deps) {
    const key = groupKeyOf(dep.route, displayHeadsign(op, dep), dep.stopId);
    let g = todayGroups.get(key);
    if (!g) {
      g = {
        route: dep.route, routeColor: dep.routeColor || null, routeTextColor: dep.routeTextColor || null,
        headsign: displayHeadsign(op, dep), direction: dep.direction || '', platform: dep.stopId, platformCode: dep.platformCode || null,
        lastDepMs: 0, lastExpectedMs: 0, lastDelayMin: null, lastDelayActual: false,
        lastTripId: null, lastStillComing: false, hasRemaining: false,
      };
      todayGroups.set(key, g);
    }
    // 遅延判定は最大90分＋猶予の範囲だけ行い、全便への負荷を避ける。
    // 接近中便の保持判定のため、予定から3時間以内の便も対象にする。
    const timing = dep.depMs >= now - 3 * 3600 * 1000 ? timingOf(dep) : null;
    const stillComing = timing ? isStillComing(dep, op.rt.statusFor(dep), timing) : false;
    if (dep.depMs >= g.lastDepMs) {
      g.lastDepMs = dep.depMs;
      g.lastTripId = dep.tripId;
      g.lastStillComing = stillComing;
      // 発車済み便の現在遅延を、この停留所の見込み時刻として残さない。
      g.lastExpectedMs = timing && stillComing ? timing.expectedMs : dep.depMs;
      g.lastDelayMin = timing && stillComing ? timing.delayMin : null;
      g.lastDelayActual = timing && stillComing ? timing.delayActual : false;
    }
    if (stillComing) g.hasRemaining = true;
  }
  const horizon = now + 3 * 3600 * 1000;
  const result = [];
  const seenGroups = new Set();
  for (const dep of deps) {
    if (dep.depMs < now - 3 * 3600 * 1000) continue;
    const st = op.rt.statusFor(dep);
    if (st && st.kind === 'departed') continue;
    const timing = timingOf(dep);
    if (!isStillComing(dep, st, timing)) continue;
    const gKey = groupKeyOf(dep.route, displayHeadsign(op, dep), dep.stopId);
    const isFirstOfGroup = !seenGroups.has(gKey);
    if (dep.depMs > horizon && !isFirstOfGroup) continue;
    if (timing.expectedMs > horizon && dep.depMs >= now && !isFirstOfGroup) continue;
    seenGroups.add(gKey);
    const veh = op.rt.vehiclesByTrip.get(dep.tripId);
    const estId = !(veh && veh.vehicleId) ? pickTurnaround(turnCands, dep.depMs, usedEst, dep.route) : null;
    if (estId) usedEst.add(estId);
    const vehDisp = veh && veh.vehicleId ? op.vehicleDisplay(veh.vehicleId) : null;
    const estDisp = estId ? op.vehicleDisplay(estId) : null;
    const expectedMinutes = Math.max(0, Math.round((timing.expectedMs - now) / 60000));
    result.push({
      time: new Date(dep.depMs).toISOString(),
      scheduledTime: new Date(dep.depMs).toISOString(),
      expectedTime: timing.delayMin ? new Date(timing.expectedMs).toISOString() : null,
      // minutes は従来の利用側（カウントダウン・通知）向けに、遅延後の見込みまでの分数。
      minutes: expectedMinutes,
      scheduledMinutes: Math.max(0, Math.round((dep.depMs - now) / 60000)),
      expectedMinutes,
      route: dep.route,
      routeColor: dep.routeColor || null,
      routeTextColor: dep.routeTextColor || null,
      headsign: displayHeadsign(op, dep),
      direction: dep.direction || '',
      platform: dep.stopId,
      platformCode: dep.platformCode || null,
      tripId: dep.tripId,
      stopId: dep.stopId,
      vehicleId: vehDisp ? vehDisp.displayId : null,
      vehicleInfo: vehDisp ? vehDisp.info : null,
      vehicleEstimateId: estDisp ? estDisp.displayId : null,
      vehicleEstimateInfo: estDisp ? estDisp.info : null,
      status: st ? st.label : null,
      statusKind: st ? st.kind : null,
      delayMin: timing.delayMin,
      delayActual: timing.delayActual,
      isLast: rawLastTripByKey.get(groupKeyOf(dep.route, dep.headsign, dep.stopId)).tripId === dep.tripId,
    });
    if (result.length >= 300) break;
  }
  const endedGroups = [];
  const lastGroups = [];
  for (const g of todayGroups.values()) {
    lastGroups.push({
      route: g.route, routeColor: g.routeColor, routeTextColor: g.routeTextColor,
      headsign: g.headsign, direction: g.direction || '', platform: g.platform, platformCode: g.platformCode || null,
      lastTime: new Date(g.lastDepMs).toISOString(),
      lastExpectedTime: g.lastDelayMin ? new Date(g.lastExpectedMs).toISOString() : null,
      delayMin: g.lastDelayMin,
      delayActual: g.lastDelayActual,
      // 最終バスまでの分数も、遅延している場合は見込み時刻基準にする。
      minutesUntil: Math.round((g.lastExpectedMs - now) / 60000),
      scheduledMinutesUntil: Math.round((g.lastDepMs - now) / 60000),
      ended: !g.hasRemaining,
    });
    if (g.hasRemaining) continue;
    endedGroups.push({
      route: g.route, routeColor: g.routeColor, routeTextColor: g.routeTextColor,
      headsign: g.headsign, direction: g.direction || '', platform: g.platform, platformCode: g.platformCode || null,
      lastTime: new Date(g.lastDepMs).toISOString(),
      lastExpectedTime: g.lastDelayMin ? new Date(g.lastExpectedMs).toISOString() : null,
      delayMin: g.lastDelayMin,
      delayActual: g.lastDelayActual,
    });
  }
  endedGroups.sort((a, b) => (b.lastExpectedTime || b.lastTime).localeCompare(a.lastExpectedTime || a.lastTime));
  lastGroups.sort((a, b) => (a.lastExpectedTime || a.lastTime).localeCompare(b.lastExpectedTime || b.lastTime));
  const suspendedGroups = op.gtfs.stopGroups(stopCfg.parentStopId)
    .filter((g) => !routeFilter || routeFilter.includes(g.route))
    .filter((g) => ![...todayGroups.values()].some((t) => t.route === g.route && t.platform === g.stopId && t.headsign.startsWith(g.headsign)))
    .map((g) => ({
      route: g.route, routeColor: g.routeColor, routeTextColor: g.routeTextColor,
      headsign: g.headsign + (stopCfg.parentStopId === '2326' && g.route.includes('海０１') ? (g.platformCode == '5' ? '（台場二丁目直通）' : g.platformCode == '4' ? '（テレコムセンター経由）' : '') : ''), direction: g.direction || '', platform: g.stopId, platformCode: g.platformCode || null,
    }));
  suspendedGroups.sort((a, b) => a.route.localeCompare(b.route, 'ja') || a.headsign.localeCompare(b.headsign, 'ja'));
  return { departures: result, endedGroups, suspendedGroups, lastGroups };
}

// 系統・行先ごとに、次の5本の発車時刻をまとめる
function groupDepartures(op, flat) {
  const groups = new Map();
  for (const dep of flat) {
    const key = `${dep.route}|${dep.headsign}|${dep.platform}`;
    if (!groups.has(key)) {
      groups.set(key, {
        route: dep.route, routeColor: dep.routeColor || null, routeTextColor: dep.routeTextColor || null,
        headsign: dep.headsign, direction: dep.direction || '', platform: dep.platform, platformCode: dep.platformCode || null,
        delayMin: delayBadgeMin(op, dep.route),
        delayActual: op.rt.delaysByTrip.size > 0,
        departures: [],
      });
    }
    const g = groups.get(key);
    if (g.departures.length < 5) g.departures.push(dep);
  }
  return [...groups.values()].sort((a, b) =>
    (a.departures[0].expectedTime || a.departures[0].time)
      .localeCompare(b.departures[0].expectedTime || b.departures[0].time));
}

// depSec の配列を「時ごとの分」形式に変換する（時刻表表示用）
function hoursOf(depSecs, extraOf, lastSecOverride) {
  const sorted = [...depSecs].sort((a, b) => a - b);
  const last = lastSecOverride !== undefined ? lastSecOverride : (sorted.length ? sorted[sorted.length - 1] : null);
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

// 行き先の英語表記（GTFS translations の停留所英語名から。日本語の下に小さく表示する用）
const headsignEnCaches = new Map();
let firstLastCache = { key: null, body: null }; // 始発・最終一覧（全系統計算が重いため事業者×曜日×GTFS読込でキャッシュ）
function headsignEn(opId, headsign) {
  const op = OPERATORS[opId] || OPERATORS.toei;
  if (!op.gtfs.loadedAt || !headsign) return null;
  let cache = headsignEnCaches.get(op.id);
  if (!cache || cache.loadedAt !== op.gtfs.loadedAt) {
    const byName = new Map();
    for (const p of op.gtfs.parentStops) if (p.english && !byName.has(p.name)) byName.set(p.name, p.english);
    cache = { loadedAt: op.gtfs.loadedAt, byName, memo: new Map() };
    headsignEnCaches.set(op.id, cache);
  }
  if (cache.memo.has(headsign)) return cache.memo.get(headsign);
  const base = String(headsign).replace(/（[^）]*）/g, '').replace(/ゆき$/, '').trim();
  let en = cache.byName.get(base) || null;
  if (!en) { // 「○○駅前」等の部分一致（最長一致）
    let best = '';
    for (const [name, e] of cache.byName) if (base.includes(name) && name.length > best.length) { best = name; en = e; }
  }
  cache.memo.set(headsign, en);
  return en;
}
function enrichHeadsignEn(node, opId) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const v of node) enrichHeadsignEn(v, opId); return; }
  const curOp = PUBLIC_OPERATORS.includes(node.op) ? node.op : opId;
  if (typeof node.headsign === 'string' && node.headsign && !node.headsignEn) {
    const en = headsignEn(curOp || 'toei', node.headsign);
    if (en) node.headsignEn = en;
  }
  for (const v of Object.values(node)) enrichHeadsignEn(v, curOp);
}
// 系統の混雑目安（推定）：平均遅延・団子運転（同じ次停留所に複数台）・運行台数から算出
function congestionOf(op, entries) {
  if (!entries.length) return { level: '不明', score: 0, note: '運行中の車両が確認できません' };
  const delays = entries.map((e) => op.rt.delaysByTrip.get(e.tripId)).filter((v) => typeof v === 'number').map((v) => v / 60).filter((m) => m >= -15 && m <= 90);
  const avgDelay = delays.length ? delays.reduce((a, b) => a + b, 0) / delays.length : null;
  const nextStops = new Map();
  for (const e of entries) {
    const run = runningInfoOf(e.v.vehicleId, op);
    const key = run && (run.nextStopName || run.atStopName);
    if (key) nextStops.set(key, (nextStops.get(key) || 0) + 1);
  }
  const bunched = [...nextStops.values()].filter((n) => n >= 2).length;
  let score = 0;
  if (avgDelay !== null) score += Math.min(50, Math.max(0, avgDelay) * 8);
  score += Math.min(30, bunched * 10);
  score += Math.min(20, entries.length);
  const level = score >= 55 ? '混雑' : score >= 30 ? 'やや混雑' : '空いている';
  const parts = [];
  if (avgDelay !== null) parts.push(`平均遅延 約${Math.max(0, Math.round(avgDelay))}分`);
  if (bunched) parts.push(`団子運転 ${bunched}か所`);
  parts.push(`運行中 ${entries.length}台`);
  return { level, score: Math.round(score), avgDelayMin: avgDelay === null ? null : Math.round(avgDelay), bunched, note: parts.join('・') };
}
function sendJson(res, status, body) {
  try { enrichHeadsignEn(body, null); } catch (e) { /* 英語表記付与の失敗で応答を止めない */ }
  res.writeHead(status, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

// 全系統の一覧（系統名・公式カラー・担当営業所・主要停留所のうち通るもの）
function buildRoutesList(op = OPERATORS.toei) {
  const stopByParent = op.majorByParent;
  const serving = op.gtfs.routesServingStops(op.majorStops.map((s) => s.parentStopId));
  const out = [];
  for (const r of op.gtfs.allRoutes()) {
    const entry = serving.get(r.route);
    const stops = entry
      ? [...entry.stops]
        .map((pid) => stopByParent.get(pid))
        .filter(Boolean)
        .map((s) => ({ slug: s.slug, name: s.name, area: s.area || '' }))
      : [];
    stops.sort((a, b) => op.majorStops.findIndex((s) => s.slug === a.slug) - op.majorStops.findIndex((s) => s.slug === b.slug));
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

// 系統運行状況（バス位置情報）。都営・横浜市営共通。
function buildRoutePositions(op, routeName) {
  if (typeof op === 'string') { routeName = op; op = OPERATORS.toei; }
  const patterns = op.gtfs.routePatterns(routeName);
  if (!patterns.length) return null;
  let routeColor = null;
  let routeTextColor = null;
  const routeIds = new Set(op.gtfs.routeIdsByShortName.get(routeName) || []);
  for (const routeId of routeIds) {
    const r = op.gtfs.routes.get(routeId);
    if (r && routeColor === null) { routeColor = r.color; routeTextColor = r.textColor; }
  }
  const dirs = patterns.map((p) => ({
    direction: p.direction,
    headsign: p.headsign,
    stops: p.stops,
    shape: p.shape || [],
    indexByStopId: new Map(p.stops.map((s, i) => [s.stopId, i])),
    // 代表列と「のりば」が違う便（横浜市営等）でも親停留所で位置づけられるようにする
    indexByParentId: new Map(p.stops.map((s, i) => [s.parentId || s.stopId, i]).reverse()),
    vehicles: [],
  }));
  const dirByKey = new Map(dirs.map((d) => [d.direction + '|' + d.headsign, d]));
  for (const [tripId, v] of op.rt.vehiclesByTrip) {
    if (!v.vehicleId) continue;
    const trip = op.gtfs.trips.get(tripId);
    if (!trip || !routeIds.has(trip.routeId)) continue;
    const dispHeadsign = displayHeadsign(op, { route: routeName, tripId, headsign: trip.headsign });
    let dir = dirByKey.get((trip.direction || '') + '|' + dispHeadsign) || dirs.find((d) => d.direction === (trip.direction || '') && d.headsign === dispHeadsign);
    const stops = op.gtfs.tripStopsList(tripId);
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
    if (!dir) {
      // 方向推定できなかった便（循環・途中始発等）は、行き先が一致する方向、
      // 無ければ現在位置の親停留所を含む方向へ配置する
      const parentId = op.gtfs.parentOf.get(target.stopId) || target.stopId;
      dir = dirs.find((d) => d.headsign === dispHeadsign)
        || dirs.find((d) => d.indexByParentId.has(parentId))
        || null;
      if (!dir) continue;
    }
    let repIndex = dir.indexByStopId.get(target.stopId);
    if (repIndex === undefined) {
      const parentId = op.gtfs.parentOf.get(target.stopId) || target.stopId;
      repIndex = dir.indexByParentId.get(parentId);
    }
    if (repIndex === undefined) continue;
    const vehDisp = op.vehicleDisplay(v.vehicleId);
    const rawDelay = rawDelayMin(op, tripId, baseMsOf(serviceDateJst()));
    const delayMin = rawDelay === null ? null : Math.round(rawDelay);
    const base = {
      vehicleId: vehDisp.displayId,
      vehicleInfo: vehDisp.info,
      tripId,
      headsign: dispHeadsign,
      delayMin: delayMin !== null && delayMin >= 2 ? delayMin : null,
      delayActual: typeof op.rt.delaysByTrip.get(tripId) === 'number',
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
      let prevRep = prev ? dir.indexByStopId.get(prev.stopId) : undefined;
      if (prev && prevRep === undefined) {
        prevRep = dir.indexByParentId.get(op.gtfs.parentOf.get(prev.stopId) || prev.stopId);
      }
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
    delete d.indexByParentId;
  }
  return {
    op: op.id, operatorName: op.name,
    route: routeName, routeColor, routeTextColor, directions: dirs,
    delaySummary: routeDelaySummaries(op).get(routeName) || null,
    // 横浜市営はTripUpdateの実遅延、都営は車両位置からの推定
    delayActual: op.rt.delaysByTrip.size > 0,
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

// 全事業者車両検索：入力車番 -> { displayId, info, rawId(RT車両ID候補) }
const FLEET_BY_OP = () => ({ toei: FLEET, yokohama: FLEET_YOKOHAMA, seibu: FLEET_SEIBU, kawasaki: FLEET_KAWASAKI, rinko: FLEET_RINKO, kanto: FLEET_KANTO });
function resolveVehicle(op, rawInput) {
  let q = String(rawInput || '').trim().replace(/[Ａ-Ｚａ-ｚ０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).toUpperCase().replace(/[\s　]/g, '');
  if (!q) return null;
  const fleet = FLEET_BY_OP()[op.id] || {};
  const wrap = (displayId, info) => {
    let inf = info ? enrichFleetInfo(info) : null;
    if (op.id === 'yokohama' && inf) inf = yokohamaEraInfo(inf);
    if (op.id === 'kanto' && inf) delete inf.symbol;
    return { displayId, info: withPhoto(op.id, displayId, inf) };
  };
  if (op.id === 'toei') { const id = normalizeVehicleId(q); return FLEET[id] ? wrap(id, FLEET[id]) : { displayId: id, info: null }; }
  if (fleet[q]) return wrap(q, fleet[q]);
  // 数字のみ・末尾一致の逆引き
  const digits = q.replace(/[^0-9]/g, '');
  if (op.id === 'yokohama') { const hit = yokohamaByTail.get(digits.slice(-4)); if (hit) return wrap(hit.kyokuban, hit.info); }
  if (op.id === 'seibu') { const hit = seibuBySerial.get(digits.replace(/^0+/, '')) || seibuBySerial.get(digits); if (hit) return wrap(hit.number, hit.info); }
  if (op.id === 'kawasaki') { const hit = kawasakiByDigits.get(digits.replace(/^0+/, '')) || kawasakiByDigits.get(digits); if (hit) return wrap(hit.number, hit.info); }
  if (op.id === 'kanto') { const hit = kantoByDigits.get(digits.replace(/^0+/, '')) || kantoByDigits.get(digits); if (hit) return wrap(hit.number, hit.info); }
  if (op.id === 'rinko') { const hit = rinkoBySerial.get(digits.padStart(3, '0').slice(-3)); if (hit && digits) return wrap(hit.number, hit.info); }
  return { displayId: q, info: null };
}
// 運行中車両の索引（表示車番・生ID -> 車両ID）。RT更新ごとに1回だけ作る。
// 車両ごとにRT全件を走査すると fleet-news 等が数秒かかり発車標APIを塞ぐため。
function runningIndex(op) {
  const key = op.rt.updatedAt ? op.rt.updatedAt.getTime() : null;
  if (op._runningIndex && op._runningIndex.key === key && key !== null) return op._runningIndex.map;
  const map = new Map();
  for (const v of op.rt.vehiclesByTrip.values()) {
    if (!v.vehicleId) continue;
    map.set(String(v.vehicleId), v.vehicleId);
    const disp = op.vehicleDisplay(v.vehicleId);
    if (disp && disp.displayId) map.set(disp.displayId, v.vehicleId);
  }
  op._runningIndex = { key, map };
  return map;
}
function runningByDisplayId(op, displayId) {
  const vehicleId = runningIndex(op).get(displayId);
  return vehicleId ? runningInfoOf(vehicleId, op) : null;
}
// 過去運行記録の車両キー（都営は従来形式のまま、他事業者は op:車番 で衝突回避）
function historyVehicleKey(opId, displayId) { return opId === 'toei' ? displayId : `${opId}:${displayId}`; }

function runningInfoOf(vehicleId, op = OPERATORS.toei) {
  for (const [tripId, v] of op.rt.vehiclesByTrip) {
    if (!v.vehicleId || v.vehicleId !== vehicleId) continue;
    const trip = op.gtfs.trips.get(tripId);
    const route = trip ? op.gtfs.routes.get(trip.routeId) : null;
    let atStopName = null;
    let nextStopName = null;
    const stops = op.gtfs.tripStopsList(tripId);
    if (stops && stops.length) {
      let target = null;
      if (v.stopId) target = stops.find((s) => s.stopId === v.stopId) || null;
      if (!target && v.seq) target = stops[v.seq - 1] || null;
      if (target) {
        const name = op.gtfs.stopNames.get(target.stopId) || target.stopId;
        if (v.status === 1) atStopName = name; else nextStopName = name;
      }
    }
    const rawDelay = rawDelayMin(op, tripId, baseMsOf(serviceDateJst()));
    return {
      tripId,
      delayMin: rawDelay !== null && Math.round(rawDelay) >= 2 ? Math.round(rawDelay) : null,
      delayActual: typeof op.rt.delaysByTrip.get(tripId) === 'number',
      route: route ? route.shortName : null,
      routeColor: route ? route.color : null,
      routeTextColor: route ? route.textColor : null,
      headsign: trip ? displayHeadsign(op, { route: route ? route.shortName : '', tripId, headsign: trip.headsign }) : null,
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
let toeiRunningInfoCache = { rtUpdatedAt: null, map: new Map() };
function toeiRunningInfoIndex() {
  const rtKey = rt.updatedAt ? rt.updatedAt.getTime() : null;
  if (toeiRunningInfoCache.rtUpdatedAt === rtKey && rtKey !== null) return toeiRunningInfoCache.map;
  const map = new Map();
  for (const v of rt.vehiclesByTrip.values()) {
    if (v.vehicleId && !map.has(v.vehicleId)) map.set(v.vehicleId, null);
  }
  for (const vehicleId of map.keys()) map.set(vehicleId, runningInfoOf(vehicleId));
  toeiRunningInfoCache = { rtUpdatedAt: rtKey, map };
  return map;
}

// 横浜市営バス用：RT車両ID（局番末尾4桁）-> runningInfo の索引。RT更新ごとに作る。
let yokohamaRunningIndexCache = { rtUpdatedAt: null, map: new Map() };
function yokohamaRunningIndex() {
  const op = OPERATORS.yokohama;
  const rtKey = op.rt.updatedAt ? op.rt.updatedAt.getTime() : null;
  if (yokohamaRunningIndexCache.rtUpdatedAt === rtKey && rtKey !== null) return yokohamaRunningIndexCache.map;
  const map = new Map();
  for (const v of op.rt.vehiclesByTrip.values()) {
    if (v.vehicleId && !map.has(String(v.vehicleId))) map.set(String(v.vehicleId), null);
  }
  for (const tail of map.keys()) map.set(tail, runningInfoOf(tail, op));
  yokohamaRunningIndexCache = { rtUpdatedAt: rtKey, map };
  return map;
}

// 西武バス用：RT車両ID（固有番号）-> runningInfo の索引。RT更新ごとに作る。
let seibuRunningIndexCache = { rtUpdatedAt: null, map: new Map() };
function seibuRunningIndex() {
  const op = OPERATORS.seibu;
  const rtKey = op.rt.updatedAt ? op.rt.updatedAt.getTime() : null;
  if (seibuRunningIndexCache.rtUpdatedAt === rtKey && rtKey !== null) return seibuRunningIndexCache.map;
  const map = new Map();
  for (const v of op.rt.vehiclesByTrip.values()) {
    if (v.vehicleId && !map.has(String(v.vehicleId))) map.set(String(v.vehicleId), null);
  }
  for (const serial of map.keys()) map.set(serial, runningInfoOf(serial, op));
  seibuRunningIndexCache = { rtUpdatedAt: rtKey, map };
  return map;
}

// 汎用：RT車両ID -> runningInfo の索引（川崎市バス・臨港バス用）
const genericRunningIndexCaches = new Map();
function genericRunningIndex(op) {
  const rtKey = op.rt.updatedAt ? op.rt.updatedAt.getTime() : null;
  const cache = genericRunningIndexCaches.get(op.id);
  if (cache && cache.rtUpdatedAt === rtKey && rtKey !== null) return cache.map;
  const map = new Map();
  for (const v of op.rt.vehiclesByTrip.values()) {
    if (v.vehicleId && !map.has(String(v.vehicleId))) map.set(String(v.vehicleId), null);
  }
  for (const vid of map.keys()) map.set(vid, runningInfoOf(vid, op));
  genericRunningIndexCaches.set(op.id, { rtUpdatedAt: rtKey, map });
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
  if (!historyEnabled) return;
  try {
    const nowIso = new Date().toISOString();
    const current = new Map(); // historyKey -> { tripId, routeName, headsign, vehicleKey }
    for (const op of publicOperators()) {
      if (!op.gtfs.loadedAt) continue;
      for (const [tripId, v] of op.rt.vehiclesByTrip) {
        if (!v.vehicleId) continue;
        const trip = op.gtfs.trips.get(tripId);
        const route = trip ? op.gtfs.routes.get(trip.routeId) : null;
        const displayId = op.vehicleDisplay(v.vehicleId).displayId;
        const vehicleKey = historyVehicleKey(op.id, displayId);
        current.set(vehicleKey, {
          tripId: op.id === 'toei' ? tripId : `${op.id}:${tripId}`,
          routeName: route ? route.shortName : null,
          headsign: trip ? trip.headsign : null,
          vehicleKey,
        });
      }
    }
    if (!current.size) return;
    const closeIds = [];
    for (const [key, prev] of [...historyState.entries()]) {
      const cur = current.get(key);
      if (cur && cur.tripId === prev.tripId) continue;
      historyState.delete(key);
      if (prev.rowId) closeIds.push(prev.rowId);
    }
    for (let i = 0; i < closeIds.length; i += 500) {
      await supabaseRequest('PATCH', `vehicle_history?id=in.(${closeIds.slice(i, i + 500).join(',')})`, { last_seen: nowIso });
    }
    const newEntries = [...current.entries()].filter(([key]) => !historyState.has(key));
    for (let i = 0; i < newEntries.length; i += 500) {
      const chunk = newEntries.slice(i, i + 500);
      const rows = await supabaseRequest('POST', 'vehicle_history', chunk.map(([, cur]) => ({
        vehicle_id: cur.vehicleKey,
        route_name: cur.routeName,
        headsign: cur.headsign,
        trip_id: cur.tripId,
        first_seen: nowIso,
        last_seen: nowIso,
      })));
      const rowByVehicle = new Map((rows || []).map((r) => [r.vehicle_id, r.id]));
      for (const [key, cur] of chunk) historyState.set(key, { rowId: rowByVehicle.get(cur.vehicleKey) || null, ...cur });
    }
  } catch (e) {
    if (!historyErrorLogged) {
      console.error('[history] record failed:', e.message);
      historyErrorLogged = true;
    }
  }
}

async function fetchVehicleHistory(vehicleId, opId = 'toei') {
  vehicleId = historyVehicleKey(opId, vehicleId);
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
        `${base}/timetable.html`, `${base}/my.html`, `${base}/fleet.html`, `${base}/transfer.html`, `${base}/routemap.html`, `${base}/operations.html`, `${base}/routevehicles.html`, `${base}/delaymap.html`, `${base}/raretoday.html`, `${base}/utilization.html`, `${base}/fleetnews.html`, `${base}/firstlast.html`, `${base}/depots.html`, `${base}/notifications.html`,
        ...PUBLIC_OPERATORS.filter((id) => id !== 'toei').flatMap((id) => [`${base}/routemap.html?op=${id}`, `${base}/vehicle.html?op=${id}`]),
        ...Object.values(OPERATORS).filter((o) => o.id !== 'toei' && PUBLIC_OPERATORS.includes(o.id)).map((o) => `${base}/positions.html?op=${o.id}`),
        ...config.stops.map((s) => `${base}/board?stop=${encodeURIComponent(s.slug)}`),
        ...Object.values(OPERATORS).filter((o) => o.id !== 'toei' && PUBLIC_OPERATORS.includes(o.id))
          .flatMap((o) => o.majorStops.map((s) => `${base}/board?op=${o.id}&stop=${encodeURIComponent(s.slug)}`)),
      ];
      const body = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n`
        + urls.map((u) => `  <url><loc>${xmlEsc(u)}</loc></url>`).join('\n') + '\n</urlset>\n';
      res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8' });
      res.end(body);
      return;
    }
    if (url.pathname === '/health') {
      const operators = {};
      for (const op of Object.values(OPERATORS)) {
        operators[op.id] = {
          name: op.name,
          gtfsLoaded: !!op.gtfs.loadedAt,
          gtfsStats: op.gtfs.stats,
          rtUpdatedAt: op.rt.updatedAt ? op.rt.updatedAt.toISOString() : null,
          rtVehicles: op.rt.vehiclesByTrip.size,
          rtError: op.rt.error,
        };
      }
      sendJson(res, 200, {
        ok: true,
        gtfsLoaded: !!gtfs.loadedAt,
        gtfsStats: gtfs.stats,
        rtUpdatedAt: rt.updatedAt ? rt.updatedAt.toISOString() : null,
        operators,
        rssMB: Math.round(process.memoryUsage().rss / 1048576),
        historyEnabled,
      });
      return;
    }
    if (url.pathname === '/api/notices') {
      sendJson(res, 200, { notices: buildNotices(), generatedAt: new Date().toISOString() });
      return;
    }
    if (url.pathname === '/api/stops') {
      const op = parseOperator(url);
      if (!op) { sendJson(res, 404, { error: 'unknown operator' }); return; }
      let areas = null;
      if (op.id === 'yokohama') {
        if (!op.gtfs.loadedAt) await loadOperator(op);
        const counts = new Map(YOKOHAMA_AREAS.map((a) => [a, 0]));
        for (const p of op.gtfs.parentStops) counts.set(yokohamaAreaOf(p.lat, p.lon), (counts.get(yokohamaAreaOf(p.lat, p.lon)) || 0) + 1);
        areas = YOKOHAMA_AREAS.map((name) => ({ name, count: counts.get(name) || 0 }));
      }
      sendJson(res, 200, {
        areas,
        siteName: config.siteName,
        op: op.id,
        operatorName: op.name,
        operators: publicOperators().map((o) => ({ id: o.id, name: o.name })),
        stops: op.majorStops,
        adsenseClient: config.adsenseClient,
        adsenseSlot: config.adsenseSlot,
      });
      return;
    }

    // ここから先のAPIはGTFS読み込みが必要（op指定時はその事業者、無指定は都営）
    if (url.pathname.startsWith('/api/')) {
      const op = parseOperator(url);
      if (op && !op.gtfs.loadedAt) await loadOperator(op);
      if (!gtfs.loadedAt) await loadGtfs();
    }

    if (url.pathname === '/api/area-stops') {
      const op = parseOperator(url);
      if (!op || op.id !== 'yokohama') { sendJson(res, 404, { error: 'unknown operator' }); return; }
      const area = url.searchParams.get('area') || '';
      const stops = op.gtfs.parentStops
        .filter((p) => yokohamaAreaOf(p.lat, p.lon) === area)
        .map((p) => ({ id: p.id, name: p.name, kana: p.kana || '' }))
        .sort((a, b) => a.name.localeCompare(b.name, 'ja'));
      sendJson(res, 200, { op: op.id, area, stops });
      return;
    }
    if (url.pathname === '/api/routes') {
      const op = parseOperator(url);
      if (!op) { sendJson(res, 404, { error: 'unknown operator' }); return; }
      sendJson(res, 200, {
        op: op.id,
        generatedAt: new Date().toISOString(),
        routes: op.gtfs.loadedAt ? buildRoutesList(op) : [],
        gtfsLoaded: !!op.gtfs.loadedAt,
      });
      return;
    }
    if (url.pathname === '/api/search') {
      const op = parseOperator(url);
      if (!op) { sendJson(res, 404, { error: 'unknown operator' }); return; }
      const q = url.searchParams.get('q') || '';
      const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit')) || 20));
      const found = op.gtfs.loadedAt ? op.gtfs.search(q, limit) : { stops: [], routes: [] };
      sendJson(res, 200, {
        op: op.id,
        query: q,
        stops: found.stops.map((s) => ({
          ...s,
          slug: op.majorByParent.has(s.id) ? op.majorByParent.get(s.id).slug : null,
        })),
        routes: found.routes,
      });
      return;
    }
    if (url.pathname === '/api/route-stops') {
      const op = parseOperator(url);
      if (!op) { sendJson(res, 404, { error: 'unknown operator' }); return; }
      const routeName = url.searchParams.get('route') || '';
      if (!op.gtfs.routeIdsByShortName.has(routeName)) {
        sendJson(res, 404, { error: 'unknown route' });
        return;
      }
      const route = op.gtfs.routes.get(op.gtfs.routeIdsByShortName.get(routeName)[0]);
      sendJson(res, 200, {
        op: op.id,
        route: routeName,
        routeColor: route ? route.color : null,
        routeTextColor: route ? route.textColor : null,
        stops: op.gtfs.routeStops(routeName).map((s) => ({
          ...s,
          slug: op.majorByParent.has(s.id) ? op.majorByParent.get(s.id).slug : null,
        })),
      });
      return;
    }
    if (url.pathname === '/api/route') {
      const op = parseOperator(url);
      if (!op) { sendJson(res, 404, { error: 'unknown operator' }); return; }
      const routeName = url.searchParams.get('route') || '';
      if (!op.gtfs.routeIdsByShortName.has(routeName)) {
        sendJson(res, 404, { error: 'unknown route' });
        return;
      }
      const today = todayDayType(op);
      const dayParam = url.searchParams.get('day');
      const day = ['weekday', 'saturday', 'holiday'].includes(dayParam) ? dayParam : today;
      const route = op.gtfs.routes.get(op.gtfs.routeIdsByShortName.get(routeName)[0]);
      const directions = op.gtfs.routePatterns(routeName).map((d) => ({
        direction: d.direction,
        headsign: d.headsign,
        stops: d.stops.map((s) => ({
          stopId: s.stopId,
          parentId: s.parentId,
          slug: op.majorByParent.has(s.parentId) ? op.majorByParent.get(s.parentId).slug : null,
          name: s.name,
          platformCode: s.platformCode,
          lat: s.lat,
          lon: s.lon,
        })),
      }));
      const routeTtGroups = op.gtfs.routeTimetable(routeName, day);
      const routeTtRawLast = new Map();
      for (const g of routeTtGroups) {
        const k = `${g.direction}|${g.baseHeadsign || g.headsign}|${g.fromStopName}`;
        const mx = g.depSecs.length ? g.depSecs[g.depSecs.length - 1] : null;
        if (mx !== null && (routeTtRawLast.get(k) === undefined || mx > routeTtRawLast.get(k))) routeTtRawLast.set(k, mx);
      }
      const timetable = routeTtGroups.map((g) => ({
        direction: g.direction,
        headsign: g.headsign,
        fromStopName: g.fromStopName,
        platformCode: g.platformCode,
        hours: hoursOf(g.depSecs, null, routeTtRawLast.get(`${g.direction}|${g.baseHeadsign || g.headsign}|${g.fromStopName}`)),
      }));
      const routeIds = new Set(op.gtfs.routeIdsByShortName.get(routeName));
      const vehicles = [];
      for (const [tripId, v] of op.rt.vehiclesByTrip) {
        if (!v.vehicleId) continue;
        const trip = op.gtfs.trips.get(tripId);
        if (!trip || !routeIds.has(trip.routeId)) continue;
        const run = runningInfoOf(v.vehicleId, op);
        const vehDisp = op.vehicleDisplay(v.vehicleId);
        vehicles.push({
          vehicleId: vehDisp.displayId,
          vehicleInfo: vehDisp.info,
          headsign: displayHeadsign(op, { route: routeName, tripId, headsign: trip.headsign }),
          state: run ? run.state : (v.status === 1 ? 'stopped' : 'moving'),
          atStopName: run ? run.atStopName : null,
          nextStopName: run ? run.nextStopName : null,
          lat: typeof v.lat === 'number' ? v.lat : null,
          lon: typeof v.lon === 'number' ? v.lon : null,
          delayMin: (() => { const d = rawDelayMin(op, tripId, baseMsOf(serviceDateJst())); return d !== null && Math.round(d) >= 2 ? Math.round(d) : null; })(),
          delayActual: typeof op.rt.delaysByTrip.get(tripId) === 'number',
        });
      }
      vehicles.sort((a, b) => a.vehicleId.localeCompare(b.vehicleId));
      sendJson(res, 200, {
        op: op.id,
        operatorName: op.name,
        route: routeName,
        routeColor: route ? route.color : null,
        routeTextColor: route ? route.textColor : null,
        offices: op.gtfs.officesForRoute(routeName),
        todayDayType: today,
        day,
        delaySummary: routeDelaySummaries(op).get(routeName) || null,
        delayActual: op.rt.delaysByTrip.size > 0,
        directions,
        timetable,
        vehicles,
        generatedAt: new Date().toISOString(),
        rtUpdatedAt: op.rt.updatedAt ? op.rt.updatedAt.toISOString() : null,
      });
      return;
    }
    if (url.pathname === '/api/route-positions') {
      const op = parseOperator(url);
      if (!op) { sendJson(res, 404, { error: 'unknown operator' }); return; }
      const routeName = url.searchParams.get('route') || '';
      const built = op.gtfs.loadedAt ? buildRoutePositions(op, routeName) : null;
      if (!built) {
        sendJson(res, 404, { error: 'unknown route' });
        return;
      }
      sendJson(res, 200, {
        ...built,
        generatedAt: new Date().toISOString(),
        rtUpdatedAt: op.rt.updatedAt ? op.rt.updatedAt.toISOString() : null,
        gtfsLoaded: !!op.gtfs.loadedAt,
      });
      return;
    }
    if (url.pathname === '/api/vehicle') {
      const op = parseOperator(url);
      if (!op) { sendJson(res, 404, { error: 'unknown operator' }); return; }
      const resolved = resolveVehicle(op, url.searchParams.get('id') || '');
      if (!resolved) { sendJson(res, 404, { error: 'unknown vehicle' }); return; }
      const running = runningByDisplayId(op, resolved.displayId);
      if (!resolved.info && !running) {
        sendJson(res, 404, { error: 'unknown vehicle', id: resolved.displayId, op: op.id });
        return;
      }
      sendJson(res, 200, {
        op: op.id,
        operatorName: op.name,
        id: resolved.displayId,
        info: resolved.info,
        running,
        historyEnabled,
        history: await fetchVehicleHistory(resolved.displayId, op.id),
        generatedAt: new Date().toISOString(),
        rtUpdatedAt: op.rt.updatedAt ? op.rt.updatedAt.toISOString() : null,
      });
      return;
    }
    if (url.pathname === '/api/routemap') {
      const op = parseOperator(url);
      if (!op) { sendJson(res, 404, { error: 'unknown operator' }); return; }
      const routeName = url.searchParams.get('route') || '';
      if (!routeName) {
        sendJson(res, 200, { op: op.id, operatorName: op.name, routes: op.gtfs.loadedAt ? buildRoutesList(op) : [], gtfsLoaded: !!op.gtfs.loadedAt });
        return;
      }
      if (!op.gtfs.routeIdsByShortName.has(routeName)) { sendJson(res, 404, { error: 'unknown route' }); return; }
      const route = op.gtfs.routes.get(op.gtfs.routeIdsByShortName.get(routeName)[0]);
      sendJson(res, 200, {
        op: op.id, operatorName: op.name, route: routeName,
        routeColor: route ? route.color : null, routeTextColor: route ? route.textColor : null,
        offices: op.gtfs.officesForRoute(routeName),
        directions: op.gtfs.routePatterns(routeName).map((d) => ({
          direction: d.direction, headsign: d.headsign,
          stops: d.stops.map((st) => ({ parentId: st.parentId, name: st.name, platformCode: st.platformCode, slug: op.majorByParent.has(st.parentId) ? op.majorByParent.get(st.parentId).slug : null })),
        })),
        generatedAt: new Date().toISOString(),
      });
      return;
    }
    if (url.pathname === '/api/fleet-news') {
      // 新車・廃車お知らせ：納車日が新しい車両と、廃車予定・離脱ステータスの車両
      const opParam = url.searchParams.get('op');
      const ops = opParam ? [parseOperator(url)].filter(Boolean) : publicOperators();
      if (opParam && !ops.length) { sendJson(res, 404, { error: 'unknown operator' }); return; }
      const now = new Date();
      const cutoff = new Date(now.getTime() - 180 * 86400000);
      const news = [];
      for (const op of ops) {
        const fleet = FLEET_BY_OP()[op.id] || {};
        for (const [id, info] of Object.entries(fleet)) {
          if (!info) continue;
          const isNew = info.deliveredDate && (() => { const d = new Date(info.deliveredDate.length === 7 ? `${info.deliveredDate}-15` : info.deliveredDate); return !Number.isNaN(d.getTime()) && d >= cutoff && d <= new Date(now.getTime() + 31 * 86400000); })();
          const isRetire = info.status && /廃車|離脱|除籍/.test(info.status);
          if (!isNew && !isRetire) continue;
          const run = runningByDisplayId(op, id);
          const base = { op: op.id, operatorName: op.name, id, info: withPhoto(op.id, id, enrichFleetInfo(info)), running: run ? { route: run.route, headsign: run.headsign } : null };
          if (info.deliveredDate) {
            const d = new Date(info.deliveredDate.length === 7 ? `${info.deliveredDate}-15` : info.deliveredDate);
            if (!Number.isNaN(d.getTime()) && d >= cutoff && d <= new Date(now.getTime() + 31 * 86400000)) {
              news.push({ ...base, type: 'new', date: info.deliveredDate, title: '新車' });
            }
          }
          if (info.status && /廃車|離脱|除籍/.test(info.status)) {
            news.push({ ...base, type: 'retire', date: null, title: info.status });
          }
        }
      }
      news.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')) || a.op.localeCompare(b.op) || a.id.localeCompare(b.id));
      sendJson(res, 200, { news: news.slice(0, 300), generatedAt: new Date().toISOString() });
      return;
    }
    if (url.pathname === '/api/firstlast') {
      const op = parseOperator(url);
      if (!op) { sendJson(res, 404, { error: 'unknown operator' }); return; }
      const dayParam = url.searchParams.get('day');
      const day = ['weekday', 'saturday', 'holiday'].includes(dayParam) ? dayParam : todayDayType(op);
      const routeParam = url.searchParams.get('route') || '';
      const cacheKey = `${op.id}:${day}:${op.gtfs.loadedAt ? op.gtfs.loadedAt.getTime() : 0}`;
      if (!routeParam && firstLastCache.key === cacheKey) { sendJson(res, 200, firstLastCache.body); return; }
      const routeNames = routeParam ? [routeParam] : buildRoutesList(op).map((r) => r.route);
      const fmt = (sec) => `${String(Math.floor(sec / 3600) % 24).padStart(2, '0')}:${String(Math.floor((sec % 3600) / 60)).padStart(2, '0')}`;
      const routes = [];
      for (const routeName of routeNames) {
        const groups = op.gtfs.routeTimetable(routeName, day);
        if (!groups.length) continue;
        const routeObj = op.gtfs.routes.get((op.gtfs.routeIdsByShortName.get(routeName) || [])[0]);
        routes.push({
          route: routeName, routeColor: routeObj ? routeObj.color : null, routeTextColor: routeObj ? routeObj.textColor : null,
          directions: groups.map((g) => ({
            headsign: g.headsign, fromStopName: g.fromStopName, platformCode: g.platformCode,
            first: fmt(g.depSecs[0]), last: fmt(g.depSecs[g.depSecs.length - 1]), count: g.depSecs.length,
          })),
        });
      }
      const body = { op: op.id, operatorName: op.name, day, routes, generatedAt: new Date().toISOString() };
      if (!routeParam) firstLastCache = { key: cacheKey, body };
      sendJson(res, 200, body);
      return;
    }
    if (url.pathname === '/api/depots') {
      const op = parseOperator(url);
      if (!op) { sendJson(res, 404, { error: 'unknown operator' }); return; }
      const fleet = FLEET_BY_OP()[op.id] || {};
      const depotParam = url.searchParams.get('depot') || '';
      const byDepot = new Map();
      for (const [id, info] of Object.entries(fleet)) {
        if (!info) continue;
        const depot = info.depot || '不明';
        if (!byDepot.has(depot)) byDepot.set(depot, []);
        byDepot.get(depot).push([id, info]);
      }
      if (!depotParam) {
        const routesList = buildRoutesList(op);
        const runningIds = runningIndex(op);
        const depots = [...byDepot.entries()].map(([depot, list]) => ({
          depot, count: list.length,
          runningCount: list.filter(([id]) => runningIds.has(id)).length,
          symbol: (list.find(([, i]) => i.symbol) || [null, {}])[1].symbol || '',
          routes: routesList.filter((r) => (r.offices || []).some((o) => o.name.replace(/営業所$/, '') === depot.replace(/営業所$/, ''))).map((r) => r.route),
        })).sort((a, b) => b.count - a.count);
        sendJson(res, 200, { op: op.id, operatorName: op.name, depots, generatedAt: new Date().toISOString(), rtUpdatedAt: op.rt.updatedAt ? op.rt.updatedAt.toISOString() : null });
        return;
      }
      const list = (byDepot.get(depotParam) || []).map(([id, info]) => {
        const run = runningByDisplayId(op, id);
        return { id, info: withPhoto(op.id, id, enrichFleetInfo(info)), running: run ? { route: run.route, routeColor: run.routeColor, routeTextColor: run.routeTextColor, headsign: run.headsign, state: run.state, atStopName: run.atStopName, nextStopName: run.nextStopName } : null };
      }).sort((a, b) => a.id.localeCompare(b.id));
      sendJson(res, 200, { op: op.id, operatorName: op.name, depot: depotParam, vehicles: list, generatedAt: new Date().toISOString(), rtUpdatedAt: op.rt.updatedAt ? op.rt.updatedAt.toISOString() : null });
      return;
    }
    if (url.pathname === '/api/route-vehicles') {
      // 系統別車両一覧：現在運行中＋過去の運行記録に残る車両（型式・営業所別集計つき）
      const op = parseOperator(url);
      if (!op) { sendJson(res, 404, { error: 'unknown operator' }); return; }
      const routeName = url.searchParams.get('route') || '';
      if (!routeName) {
        sendJson(res, 200, { op: op.id, operatorName: op.name, routes: buildRoutesList(op), generatedAt: new Date().toISOString() });
        return;
      }
      const fleet = FLEET_BY_OP()[op.id] || {};
      const byVehicle = new Map();
      for (const [tripId, v] of op.rt.vehiclesByTrip) {
        if (!v.vehicleId) continue;
        const trip = op.gtfs.trips.get(tripId);
        const route = trip ? op.gtfs.routes.get(trip.routeId) : null;
        if (!route || route.shortName !== routeName) continue;
        const disp = op.vehicleDisplay(v.vehicleId);
        byVehicle.set(disp.displayId, { id: disp.displayId, info: disp.info, running: true, headsign: trip.headsign, lastSeen: new Date().toISOString(), count: 1 });
      }
      if (historyEnabled) {
        try {
          const prefix = op.id === 'toei' ? '' : `${op.id}:`;
          const rows = await supabaseRequest('GET', `vehicle_history?route_name=eq.${encodeURIComponent(routeName)}&select=vehicle_id,headsign,first_seen,last_seen&order=last_seen.desc&limit=1000`);
          for (const r of rows || []) {
            if (prefix && !String(r.vehicle_id).startsWith(prefix)) continue;
            if (!prefix && String(r.vehicle_id).includes(':')) continue;
            const id = prefix ? String(r.vehicle_id).slice(prefix.length) : r.vehicle_id;
            const cur = byVehicle.get(id);
            if (cur) { cur.count++; continue; }
            byVehicle.set(id, { id, info: withPhoto(op.id, id, fleet[id] ? enrichFleetInfo(fleet[id]) : null), running: false, headsign: r.headsign, lastSeen: r.last_seen, count: 1 });
          }
        } catch (e) { /* 記録取得失敗時は現在運行中のみ */ }
      }
      const vehicles = [...byVehicle.values()].sort((a, b) => (b.running - a.running) || String(b.lastSeen).localeCompare(String(a.lastSeen)));
      const byModel = {}; const byDepot = {};
      for (const v of vehicles) {
        if (v.info && v.info.model) byModel[v.info.model] = (byModel[v.info.model] || 0) + 1;
        if (v.info && v.info.depot) byDepot[v.info.depot] = (byDepot[v.info.depot] || 0) + 1;
      }
      const routeObj = op.gtfs.routes.get((op.gtfs.routeIdsByShortName.get(routeName) || [])[0]);
      sendJson(res, 200, { op: op.id, operatorName: op.name, route: routeName, routeColor: routeObj ? routeObj.color : null, routeTextColor: routeObj ? routeObj.textColor : null, vehicles, byModel, byDepot, historyEnabled, generatedAt: new Date().toISOString(), rtUpdatedAt: op.rt.updatedAt ? op.rt.updatedAt.toISOString() : null });
      return;
    }
    if (url.pathname === '/api/delaymap') {
      const op = parseOperator(url);
      if (!op) { sendJson(res, 404, { error: 'unknown operator' }); return; }
      const baseMs = baseMsOf(serviceDateJst());
      const vehicles = [];
      for (const [tripId, v] of op.rt.vehiclesByTrip) {
        if (!v.vehicleId || typeof v.lat !== 'number' || typeof v.lon !== 'number') continue;
        const delay = rawDelayMin(op, tripId, baseMs);
        if (delay === null || delay < 2) continue;
        const trip = op.gtfs.trips.get(tripId);
        const route = trip ? op.gtfs.routes.get(trip.routeId) : null;
        const disp = op.vehicleDisplay(v.vehicleId);
        const run = runningInfoOf(v.vehicleId, op);
        vehicles.push({ vehicleId: disp.displayId, vehicleInfo: disp.info, route: route ? route.shortName : null, routeColor: route ? route.color : null, routeTextColor: route ? route.textColor : null, headsign: trip ? trip.headsign : null, delayMin: Math.round(delay), lat: v.lat, lon: v.lon, state: run ? run.state : null, atStopName: run ? run.atStopName : null, nextStopName: run ? run.nextStopName : null });
      }
      vehicles.sort((a, b) => b.delayMin - a.delayMin);
      sendJson(res, 200, { op: op.id, operatorName: op.name, vehicles: vehicles.slice(0, 500), totalDelayed: vehicles.length, delayActual: op.rt.delaysByTrip.size > 0, generatedAt: new Date().toISOString(), rtUpdatedAt: op.rt.updatedAt ? op.rt.updatedAt.toISOString() : null });
      return;
    }
    if (url.pathname === '/api/rare-today') {
      // 今日の珍しい車両：現在運行中の古参・水素・EV・スカニア・連節・ラッピング・特別塗装・新車など
      const opParam = url.searchParams.get('op');
      const ops = opParam ? [parseOperator(url)].filter(Boolean) : publicOperators();
      if (opParam && !ops.length) { sendJson(res, 404, { error: 'unknown operator' }); return; }
      const rareOf = (op, id, info) => {
        if (!info) return [];
        const tags = [];
        const model = info.model || '';
        if (info.hydrogen || model.includes('MUM') || model.includes('ZBC-LV828')) tags.push('💧 水素');
        if (info.ev) tags.push('⚡ EV');
        if (model.includes('NB4X2')) tags.push('◆ スカニア');
        if (info.articulated || model.includes('KX525') || model.includes('LX525')) tags.push('連節バス');
        if (info.wrap && info.wrap !== '燃料電池バス' && info.wrap !== 'EVバス') tags.push(`🎨 ${info.wrap}`);
        if (info.note) tags.push(`⭐ ${info.note}`);
        if (model.includes('LV234L2')) tags.push('LV234L2');
        if (model.includes('KV234L2')) tags.push('KV234L2');
        if (model.includes('LV234Q3')) tags.push('Q尺LV234');
        if (/^(QQG|QSG)-/.test(model) && model.includes('LV')) tags.push('エルハイ（旧）');
        if (model.includes('HU8J')) tags.push('ブルハイ（旧）');
        if (info.year && info.year <= (op.id === 'toei' ? 2015 : 2014)) tags.push('🕰 古参車');
        if (info.era === 'veteran') tags.push('🕰 古参車');
        if (info.year === 2026 || /^[A-Z]?N\d/.test(id) && op.id === 'toei') tags.push('✨ 新車');
        if (isTraining(info)) tags.push('🎓 研修車');
        return [...new Set(tags)];
      };
      const list = [];
      for (const op of ops) {
        for (const [tripId, v] of op.rt.vehiclesByTrip) {
          if (!v.vehicleId) continue;
          const disp = op.vehicleDisplay(v.vehicleId);
          const tags = rareOf(op, disp.displayId, disp.info);
          if (!tags.length) continue;
          const trip = op.gtfs.trips.get(tripId);
          const route = trip ? op.gtfs.routes.get(trip.routeId) : null;
          const run = runningInfoOf(v.vehicleId, op);
          list.push({ op: op.id, operatorName: op.name, id: disp.displayId, info: disp.info, tags, route: route ? route.shortName : null, routeColor: route ? route.color : null, routeTextColor: route ? route.textColor : null, headsign: trip ? trip.headsign : null, state: run ? run.state : null, atStopName: run ? run.atStopName : null, nextStopName: run ? run.nextStopName : null });
        }
      }
      list.sort((a, b) => b.tags.length - a.tags.length || a.op.localeCompare(b.op) || a.id.localeCompare(b.id));
      sendJson(res, 200, { vehicles: list.slice(0, 400), total: list.length, generatedAt: new Date().toISOString() });
      return;
    }
    if (url.pathname === '/api/utilization') {
      // 車両の稼働率：所属台数に対する現在運行中台数（事業者・営業所・型式別）
      const opParam = url.searchParams.get('op');
      const ops = opParam ? [parseOperator(url)].filter(Boolean) : publicOperators();
      if (opParam && !ops.length) { sendJson(res, 404, { error: 'unknown operator' }); return; }
      const result = [];
      for (const op of ops) {
        const fleet = FLEET_BY_OP()[op.id] || {};
        const runningIds = new Set();
        for (const v of op.rt.vehiclesByTrip.values()) if (v.vehicleId) runningIds.add(op.vehicleDisplay(v.vehicleId).displayId);
        const agg = (keyOf) => {
          const m = new Map();
          for (const [id, info] of Object.entries(fleet)) {
            const key = keyOf(id, info || {});
            if (!key) continue;
            if (!m.has(key)) m.set(key, { name: key, total: 0, running: 0 });
            const e = m.get(key); e.total++; if (runningIds.has(id)) e.running++;
          }
          return [...m.values()].map((e) => ({ ...e, rate: e.total ? Math.round((e.running / e.total) * 1000) / 10 : 0 }))
            .sort((a, b) => b.total - a.total);
        };
        const total = Object.keys(fleet).length;
        const running = Object.keys(fleet).filter((id) => runningIds.has(id)).length;
        result.push({
          op: op.id, operatorName: op.name, total, running,
          rate: total ? Math.round((running / total) * 1000) / 10 : 0,
          byDepot: agg((id, info) => info.depot || '不明'),
          byModel: agg((id, info) => info.model || null).slice(0, 30),
        });
      }
      sendJson(res, 200, { operators: result, generatedAt: new Date().toISOString() });
      return;
    }
    if (url.pathname === '/api/stats') {
      // 形式別台数・営業所別稼働台数・車両の年齢分布
      const op = parseOperator(url);
      if (!op) { sendJson(res, 404, { error: 'unknown operator' }); return; }
      const fleet = FLEET_BY_OP()[op.id] || {};
      const runningIds = new Set();
      for (const v of op.rt.vehiclesByTrip.values()) if (v.vehicleId) runningIds.add(op.vehicleDisplay(v.vehicleId).displayId);
      const byModel = new Map(); const byDepot = new Map(); const byYear = new Map(); const byMaker = new Map(); const byFuel = new Map();
      const thisYear = new Date().getFullYear();
      for (const [id, info] of Object.entries(fleet)) {
        if (!info) continue;
        const running = runningIds.has(id);
        const bump = (m, key) => { if (!key) return; if (!m.has(key)) m.set(key, { name: key, total: 0, running: 0 }); const e = m.get(key); e.total++; if (running) e.running++; };
        bump(byModel, info.model || '不明');
        bump(byDepot, info.depot || '不明');
        bump(byMaker, info.maker || '不明');
        const enriched = enrichFleetInfo(info);
        const fuel = enriched.hydrogen || (info.model || '').includes('MUM') || (info.model || '').includes('ZBC-LV828') ? '水素（燃料電池）'
          : enriched.ev ? '電気（EV）'
          : enriched.hybrid ? 'ハイブリッド' : 'ディーゼル';
        bump(byFuel, fuel);
        let year = info.year || null;
        if (!year && info.deliveredDate) year = Number(String(info.deliveredDate).slice(0, 4)) || null;
        if (year) bump(byYear, String(year));
      }
      const finish = (m) => [...m.values()].map((e) => ({ ...e, rate: e.total ? Math.round((e.running / e.total) * 1000) / 10 : 0 }));
      sendJson(res, 200, {
        op: op.id, operatorName: op.name,
        total: Object.keys(fleet).length,
        running: Object.keys(fleet).filter((id) => runningIds.has(id)).length,
        byModel: finish(byModel).sort((a, b) => b.total - a.total),
        byDepot: finish(byDepot).sort((a, b) => b.running - a.running),
        byYear: finish(byYear).sort((a, b) => a.name.localeCompare(b.name)).map((e) => ({ ...e, age: thisYear - Number(e.name) })),
        byMaker: finish(byMaker).sort((a, b) => b.total - a.total),
        byFuel: finish(byFuel).sort((a, b) => b.total - a.total),
        generatedAt: new Date().toISOString(), rtUpdatedAt: op.rt.updatedAt ? op.rt.updatedAt.toISOString() : null,
      });
      return;
    }
    if (url.pathname === '/api/vehiclemap') {
      const op = parseOperator(url);
      if (!op) { sendJson(res, 404, { error: 'unknown operator' }); return; }
      const baseMs = baseMsOf(serviceDateJst());
      const vehicles = [];
      for (const [tripId, v] of op.rt.vehiclesByTrip) {
        if (!v.vehicleId || typeof v.lat !== 'number' || typeof v.lon !== 'number') continue;
        const trip = op.gtfs.trips.get(tripId);
        const route = trip ? op.gtfs.routes.get(trip.routeId) : null;
        const disp = op.vehicleDisplay(v.vehicleId);
        const run = runningInfoOf(v.vehicleId, op);
        const delay = rawDelayMin(op, tripId, baseMs);
        vehicles.push({ vehicleId: disp.displayId, vehicleInfo: disp.info, route: route ? route.shortName : null, routeColor: route ? route.color : null, routeTextColor: route ? route.textColor : null, headsign: trip ? trip.headsign : null, lat: v.lat, lon: v.lon, delayMin: delay === null ? null : Math.round(delay), state: run ? run.state : null, atStopName: run ? run.atStopName : null, nextStopName: run ? run.nextStopName : null });
      }
      sendJson(res, 200, { op: op.id, operatorName: op.name, vehicles, total: vehicles.length, generatedAt: new Date().toISOString(), rtUpdatedAt: op.rt.updatedAt ? op.rt.updatedAt.toISOString() : null });
      return;
    }
    if (url.pathname === '/api/operations') {
      const op = parseOperator(url);
      if (!op) { sendJson(res, 404, { error: 'unknown operator' }); return; }
      const routeName = url.searchParams.get('route') || '';
      // 系統別の運行中車両数を集計
      const byRoute = new Map();
      for (const [tripId, v] of op.rt.vehiclesByTrip) {
        if (!v.vehicleId) continue;
        const trip = op.gtfs.trips.get(tripId);
        if (!trip) continue;
        const route = op.gtfs.routes.get(trip.routeId);
        if (!route) continue;
        if (!byRoute.has(route.shortName)) byRoute.set(route.shortName, []);
        byRoute.get(route.shortName).push({ tripId, v, trip, route });
      }
      if (!routeName) {
        const routes = buildRoutesList(op).map((r) => ({ ...r, runningCount: (byRoute.get(r.route) || []).length, congestion: congestionOf(op, byRoute.get(r.route) || []) }));
        routes.sort((a, b) => b.runningCount - a.runningCount || a.route.localeCompare(b.route, 'ja'));
        sendJson(res, 200, { op: op.id, operatorName: op.name, routes, totalRunning: [...byRoute.values()].reduce((n, a) => n + a.length, 0), generatedAt: new Date().toISOString(), rtUpdatedAt: op.rt.updatedAt ? op.rt.updatedAt.toISOString() : null });
        return;
      }
      const list = (byRoute.get(routeName) || []).map(({ tripId, v, trip, route }) => {
        const run = runningInfoOf(v.vehicleId, op);
        const disp = op.vehicleDisplay(v.vehicleId);
        return {
          vehicleId: disp.displayId, vehicleInfo: disp.info,
          headsign: trip.headsign, state: run ? run.state : (v.status === 1 ? 'stopped' : 'moving'),
          atStopName: run ? run.atStopName : null, nextStopName: run ? run.nextStopName : null,
          delayMin: (() => { const d = rawDelayMin(op, tripId, baseMsOf(serviceDateJst())); return d !== null && Math.round(d) >= 2 ? Math.round(d) : null; })(),
          delayActual: typeof op.rt.delaysByTrip.get(tripId) === 'number',
        };
      });
      list.sort((a, b) => String(a.headsign).localeCompare(String(b.headsign), 'ja') || a.vehicleId.localeCompare(b.vehicleId));
      const routeObj = op.gtfs.routes.get((op.gtfs.routeIdsByShortName.get(routeName) || [])[0]);
      sendJson(res, 200, { op: op.id, operatorName: op.name, route: routeName, routeColor: routeObj ? routeObj.color : null, routeTextColor: routeObj ? routeObj.textColor : null, vehicles: list, congestion: congestionOf(op, byRoute.get(routeName) || []), generatedAt: new Date().toISOString(), rtUpdatedAt: op.rt.updatedAt ? op.rt.updatedAt.toISOString() : null });
      return;
    }
    if (url.pathname === '/api/wrapped') {
      const op = parseOperator(url);
      if (!op) { sendJson(res, 404, { error: 'unknown operator' }); return; }
      const fleet = FLEET_BY_OP()[op.id] || {};
      const vehicles = Object.keys(fleet)
        .filter((id) => fleet[id] && fleet[id].wrap)
        .sort()
        .map((id) => {
          const run = runningByDisplayId(op, id);
          let info = enrichFleetInfo(fleet[id]);
          if (op.id === 'yokohama') info = yokohamaEraInfo(info);
          return {
            id,
            info: withPhoto(op.id, id, info),
            running: run
              ? { route: run.route, routeColor: run.routeColor, routeTextColor: run.routeTextColor, headsign: run.headsign, state: run.state, atStopName: run.atStopName, nextStopName: run.nextStopName }
              : null,
          };
        });
      sendJson(res, 200, {
        op: op.id, operatorName: op.name, vehicles,
        generatedAt: new Date().toISOString(),
        rtUpdatedAt: op.rt.updatedAt ? op.rt.updatedAt.toISOString() : null,
      });
      return;
    }
    if (url.pathname === '/api/special') {
      if ((url.searchParams.get('op') || '') === 'yokohama') {
        const op = OPERATORS.yokohama;
        const running = yokohamaRunningIndex();
        const cats = {
          eruhaiOld: (info) => /^(QQG|QSG)-/.test(info.model || '') && (info.model || '').includes('LV'),
          buruhaiOld: (info) => (info.model || '').includes('HU8J'),
          lv234l2: (info) => (info.model || '').includes('LV234L2'),
          kv234l2: (info) => (info.model || '').includes('KV234L2'),
          // 幕車＝あかいくつ専用車のうち方向幕式（2018年度導入まで）。2023年度以降の専用車はフルカラーLEDのため除外
          makusha: (info, id) => ['4-3772', '8-3905', '2-3363', '6-3499', '8-3512'].includes(id),
          hydrogen: (info) => (info.model || '').includes('MUM'),
          articulated: (info) => (info.model || '').includes('KX525'),
          wrapping: (info) => !!info.wrap,
          lkgMp37: (info) => (info.model || '').includes('LKG-MP37'),
          lv234l3: (info) => (info.model || '').includes('LV234L3'),
          kv234l3: (info) => (info.model || '').includes('KV234L3'),
          lv234q3: (info) => (info.model || '').includes('LV234Q3'),
          training: (info) => isTraining(info),
        };
        const categories = {};
        for (const [key, match] of Object.entries(cats)) {
          categories[key] = Object.keys(FLEET_YOKOHAMA)
            .filter((id) => FLEET_YOKOHAMA[id] && match(FLEET_YOKOHAMA[id], id))
            .sort()
            .map((id) => {
              const run = running.get(id.split('-').pop()) || null;
              return {
                id,
                info: withPhoto('yokohama', id, yokohamaEraInfo(FLEET_YOKOHAMA[id])),
                running: run
                  ? { route: run.route, routeColor: run.routeColor, routeTextColor: run.routeTextColor, headsign: run.headsign, state: run.state, atStopName: run.atStopName, nextStopName: run.nextStopName }
                  : null,
              };
            });
        }
        sendJson(res, 200, {
          op: 'yokohama',
          categories,
          generatedAt: new Date().toISOString(),
          rtUpdatedAt: op.rt.updatedAt ? op.rt.updatedAt.toISOString() : null,
        });
        return;
      }
      if ((url.searchParams.get('op') || '') === 'seibu') {
        const op = OPERATORS.seibu;
        const running = seibuRunningIndex();
        const cats = {
          eruhaiNew: (info) => (info.model || '').includes('HL2ANBD'),
          buruhaiNew: (info) => (info.model || '').includes('HL2ANBP'),
          buruhaiOld: (info) => (info.model || '').includes('HU8J'),
          ev: (info) => info.maker === 'BYD' || info.maker === 'アルファバス' || (info.model || '').startsWith('ZAC-'),
          mp35: (info) => (info.model || '').includes('MP35'),
          mp37: (info) => (info.model || '').includes('MP37'),
          lv234l3: (info) => (info.model || '').includes('LV234L3'),
          veteran: (info) => info.year && info.year <= 2014,
          newcar: (info) => info.year === 2026,
          training: (info) => isTraining(info),
        };
        const categories = {};
        for (const [key, match] of Object.entries(cats)) {
          categories[key] = Object.keys(FLEET_SEIBU)
            .filter((id) => FLEET_SEIBU[id] && match(FLEET_SEIBU[id], id))
            .sort()
            .map((id) => {
              const run = running.get(id.split('-').pop()) || null;
              return {
                id,
                info: enrichFleetInfo(FLEET_SEIBU[id]),
                running: run
                  ? { route: run.route, routeColor: run.routeColor, routeTextColor: run.routeTextColor, headsign: run.headsign, state: run.state, atStopName: run.atStopName, nextStopName: run.nextStopName }
                  : null,
              };
            });
        }
        sendJson(res, 200, {
          op: 'seibu',
          categories,
          generatedAt: new Date().toISOString(),
          rtUpdatedAt: op.rt.updatedAt ? op.rt.updatedAt.toISOString() : null,
        });
        return;
      }
      if (['kawasaki', 'rinko', 'kanto'].includes(url.searchParams.get('op') || '')) {
        const opId = url.searchParams.get('op');
        const op = OPERATORS[opId];
        const fleet = opId === 'kawasaki' ? FLEET_KAWASAKI : opId === 'kanto' ? FLEET_KANTO : FLEET_RINKO;
        const running = genericRunningIndex(op);
        const serialOf = (id) => opId === 'kawasaki' ? id.split('-').pop() : opId === 'kanto' ? id.replace(/^[A-Za-z]/, '') : id.slice(-3);
        const cats = {
          eruhaiOld: (info) => /^(QQG|QSG)-/.test(info.model || '') && (info.model || '').includes('LV'),
          eruhaiNew: (info) => (info.model || '').includes('HL2ANBD'),
          buruhaiNew: (info) => (info.model || '').includes('HL2ANBP') || (info.model || '').includes('HL2ASBP'),
          buruhaiOld: (info) => (info.model || '').includes('HU8J'),
          ev: (info) => info.maker === 'BYD' || info.maker === 'EVモーターズ・ジャパン' || (info.model || '').startsWith('ZAC-') || (info.model || '').includes('WSD6105') || (info.model || '').startsWith('B10A'),
          articulated: (info) => (info.model || '').includes('KX525') || (info.model || '').includes('LX525'),
          mp35: (info) => (info.model || '').includes('MP35'),
          mp37: (info) => (info.model || '').includes('MP37'),
          lv234l2: (info) => (info.model || '').includes('LV234L2'),
          kv234l2: (info) => (info.model || '').includes('KV234L2'),
          lv234l3: (info) => (info.model || '').includes('LV234L3'),
          kv234l3: (info) => (info.model || '').includes('KV234L3'),
          wrapping: (info) => !!info.wrap,
          veteran: (info) => info.year && info.year <= 2014,
          newcar: (info) => info.year === 2026,
          training: (info) => isTraining(info),
        };
        const categories = {};
        for (const [key, match] of Object.entries(cats)) {
          categories[key] = Object.keys(fleet)
            .filter((id) => fleet[id] && match(fleet[id], id))
            .sort()
            .map((id) => {
              const serial = serialOf(id);
              const run = running.get(serial) || running.get(serial.replace(/^0+/, '')) || running.get(serial.padStart(4, '0')) || null;
              return {
                id,
                info: withPhoto(opId, id, enrichFleetInfo(fleet[id])),
                running: run
                  ? { route: run.route, routeColor: run.routeColor, routeTextColor: run.routeTextColor, headsign: run.headsign, state: run.state, atStopName: run.atStopName, nextStopName: run.nextStopName }
                  : null,
              };
            });
        }
        sendJson(res, 200, {
          op: opId,
          categories,
          generatedAt: new Date().toISOString(),
          rtUpdatedAt: op.rt.updatedAt ? op.rt.updatedAt.toISOString() : null,
        });
        return;
      }
      const running = toeiRunningInfoIndex();
      const cats = {
        eruhai: (info) => (info.model || '').includes('QQG-'),
        scania: (info) => (info.model || '').includes('NB4X2'),
        ev: (info) => (info.model || '').includes('ZAC-'),
        hydrogen: (info) => (info.model || '').includes('MUM') || (info.model || '').includes('YV828') || (info.model || '').includes('ZBC-LV828'),
        newcar: (info) => info.year === 2026,
        wrapping: (info) => !!info.wrap && info.wrap !== '燃料電池バス' && info.wrap !== 'EVバス',
        genV: (info, id) => id[0] === 'V',
        genW: (info, id) => id[0] === 'W',
        genX: (info, id) => id[0] === 'X',
        genY: (info, id) => id[0] === 'Y',
        genZ: (info, id) => id[0] === 'Z',
        genA: (info, id) => id[0] === 'A',
        genB: (info, id) => id[0] === 'B',
        genC: (info, id) => id[0] === 'C',
        genD: (info, id) => id[0] === 'D',
        genE: (info, id) => id[0] === 'E',
        genF: (info, id) => id[0] === 'F',
        genG: (info, id) => id[0] === 'G',
        genH: (info, id) => id[0] === 'H',
        genK: (info, id) => id[0] === 'K',
        genL: (info, id) => id[0] === 'L',
        genM: (info, id) => id[0] === 'M',
        genN: (info, id) => id[0] === 'N',
        custom: (info) => !!info.note && !isTraining(info),
        training: (info) => isTraining(info),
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
              info: withPhoto('toei', id, FLEET[id]),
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
      const running = toeiRunningInfoIndex();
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
            info: withPhoto('toei', id, FLEET[id]),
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
      const op = parseOperator(url);
      if (!op) { sendJson(res, 404, { error: 'unknown operator' }); return; }
      const stop = resolveStop(op, url.searchParams.get('stop') || '');
      if (!stop) {
        sendJson(res, 404, { error: 'unknown stop' });
        return;
      }
      const built = op.gtfs.loadedAt
        ? buildDepartures(op, stop)
        : { departures: [], endedGroups: [], suspendedGroups: [], lastGroups: [] };
      sendJson(res, 200, {
        op: op.id,
        stop: stopSummary(op, stop),
        generatedAt: new Date().toISOString(),
        rtUpdatedAt: op.rt.updatedAt ? op.rt.updatedAt.toISOString() : null,
        departures: built.departures,
        groups: groupDepartures(op, built.departures),
        endedGroups: built.endedGroups,
        suspendedGroups: built.suspendedGroups,
        lastGroups: built.lastGroups,
        gtfsLoaded: !!op.gtfs.loadedAt,
      });
      return;
    }
    if (url.pathname === '/api/timetable') {
      const op = parseOperator(url);
      if (!op) { sendJson(res, 404, { error: 'unknown operator' }); return; }
      const stop = resolveStop(op, url.searchParams.get('stop') || '');
      if (!stop) {
        sendJson(res, 404, { error: 'unknown stop' });
        return;
      }
      const today = todayDayType(op);
      const dayParam = url.searchParams.get('day');
      const day = ['weekday', 'saturday', 'holiday'].includes(dayParam) ? dayParam : today;
      const deps = op.gtfs.loadedAt ? op.gtfs.departuresForDayType(stop.parentStopId, day, stop.routes) : [];
      // 当日の時刻表には車両充当（確定／折り返し推定）を付ける
      const vehByTrip = new Map();
      if (day === today && op.gtfs.loadedAt) {
        for (const d of buildDepartures(op, stop).departures) {
          if (d.tripId) vehByTrip.set(d.tripId, d);
        }
      }
      const groupsMap = new Map();
      for (const dep of deps) {
        const key = `${dep.route}|${displayHeadsign(op, dep)}|${dep.stopId}`;
        let g = groupsMap.get(key);
        if (!g) {
          g = {
            route: dep.route, routeColor: dep.routeColor, routeTextColor: dep.routeTextColor,
            headsign: displayHeadsign(op, dep), baseHeadsign: dep.headsign, platform: dep.stopId, platformCode: dep.platformCode,
            entries: [],
          };
          groupsMap.set(key, g);
        }
        g.entries.push(dep);
      }
      const ttRawLast = new Map();
      for (const g of groupsMap.values()) {
        const k = `${g.route}|${g.baseHeadsign}|${g.platform}`;
        for (const e of g.entries) if (ttRawLast.get(k) === undefined || e.depSec > ttRawLast.get(k)) ttRawLast.set(k, e.depSec);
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
                const veh = op.rt.vehiclesByTrip.get(e.tripId);
                if (veh && veh.vehicleId) {
                  const disp = op.vehicleDisplay(veh.vehicleId);
                  entry.vehicleId = disp.displayId;
                  entry.vehicleInfo = disp.info;
                }
              }
              return entry;
            }, ttRawLast.get(`${g.route}|${g.baseHeadsign}|${g.platform}`)),
          };
        });
      sendJson(res, 200, {
        op: op.id,
        stop: stopSummary(op, stop),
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
        // お気に入りキーは都営=従来どおり slug/ID、他事業者は "yokohama:<slug/ID>" 形式
        let op = OPERATORS.toei;
        let stopValue = value;
        const m = value.match(/^([a-z]+):(.+)$/);
        if (m && PUBLIC_OPERATORS.includes(m[1])) { op = OPERATORS[m[1]]; stopValue = m[2]; }
        if (!op.gtfs.loadedAt) await loadOperator(op);
        const stop = resolveStop(op, stopValue);
        if (!stop) { unknown.push(value); continue; }
        const built = op.gtfs.loadedAt
          ? buildDepartures(op, stop)
          : { departures: [], endedGroups: [], suspendedGroups: [] };
        boards.push({
          stop: stopSummary(op, stop),
          groups: groupDepartures(op, built.departures).map((g) => ({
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
      const op = parseOperator(url);
      if (!op) { sendJson(res, 404, { error: 'unknown operator' }); return; }
      const tripId = url.searchParams.get('tripId') || '';
      const detail = op.gtfs.loadedAt ? op.gtfs.tripDetail(tripId, serviceDateJst()) : null;
      if (!detail) {
        sendJson(res, 404, { error: 'unknown trip' });
        return;
      }
      const veh = op.rt.vehiclesByTrip.get(tripId);
      let estId = null;
      const fromStopId = url.searchParams.get('stopId') || '';
      if (!(veh && veh.vehicleId)) {
        const parent = op.gtfs.parentOf.get(fromStopId) || null;
        const depStop = detail.stops.find((s) => s.stopId === fromStopId);
        if (parent && depStop) estId = pickTurnaround(turnaroundCandidates(op, parent, serviceDateJst()), depStop.depMs, null, detail.route);
      }
      let isLast = false;
      {
        const parent = op.gtfs.parentOf.get(fromStopId) || null;
        if (parent) {
          const dayDeps = op.gtfs.departuresFor(parent, serviceDateJst());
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
        headsign: displayHeadsign(op, { route: detail.route, tripId, headsign: detail.headsign }),
        isLast,
        vehicleId: veh && veh.vehicleId ? op.vehicleDisplay(veh.vehicleId).displayId : null,
        vehicleInfo: veh && veh.vehicleId ? op.vehicleDisplay(veh.vehicleId).info : null,
        vehicleEstimateId: estId ? op.vehicleDisplay(estId).displayId : null,
        vehicleEstimateInfo: estId ? op.vehicleDisplay(estId).info : null,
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
    // 静的配信は公開ファイルのみ（bundle構成では配信ルート直下にサーバーコードや車両データJSONがあるため許可リストで制限）
    const STATIC_OK = /\.(html|css|png|svg|ico|webmanifest)$/.test(filePath) || ['/board.js', '/pwa.js', '/sw.js', '/manifest.json', '/videos.json'].includes(filePath);
    if (!STATIC_OK) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Not Found'); return; }
    if (!full.startsWith(path.join(__dirname)) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    // 発車標ページは停留所ごとのタイトル・説明・OGP・canonicalを差し込む
    if (filePath === '/board.html') {
      const op = parseOperator(url) || OPERATORS.toei;
      if (!op.gtfs.loadedAt) await loadOperator(op);
      const stop = resolveStop(op, url.searchParams.get('stop') || '');
      let html = fs.readFileSync(full, 'utf8');
      if (stop) {
        const pageUrl = op.id === 'toei'
          ? `${baseUrl(req)}/board?stop=${encodeURIComponent(stop.key)}`
          : `${baseUrl(req)}/board?op=${op.id}&stop=${encodeURIComponent(stop.key)}`;
        const title = `${stop.name} 発車標（${op.name}）| リアルタイム接近表示`;
        const desc = `${stop.name}の${op.name}発車時刻をリアルタイム表示。系統・行先ごとに次の5本までの時刻と、バスの接近情報（あと◯つ前／バス到着）が分かります。`;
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
  // 公開事業者の静的GTFSだけを読み込む（非公開の京王は読み込まない）
  for (const op of publicOperators()) await loadOperator(op); // メモリピーク抑制のため逐次読み込み
  await Promise.all(publicOperators().map((op) => op.rt.poll()));
  await recordHistory();
  setInterval(async () => {
    await Promise.all(publicOperators().map((op) => op.rt.poll()));
    await recordHistory();
  }, (config.rtPollSeconds || 30) * 1000);
  // 静的GTFSは毎日更新されるため、6時間ごとに再取得
  setInterval(() => { for (const op of publicOperators()) loadOperator(op); }, 6 * 3600 * 1000);
  const port = process.env.PORT || config.port || 8080;
  server.listen(port, () => console.log(`[server] listening on :${port}`));
}

main();
