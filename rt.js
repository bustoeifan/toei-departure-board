'use strict';
// GTFS-RT（VehiclePosition＋任意でTripUpdate）の取得と保持
// url / tripUpdateUrl は文字列でも関数（キー付きURLを都度組み立てる場合）でもよい。
const GtfsRealtimeBindings = require('gtfs-realtime-bindings');
const { fetchBuffer } = require('./gtfs');

class RtFeed {
  constructor(url, opts = {}) {
    this.url = url;
    this.tripUpdateUrl = opts.tripUpdateUrl || null;
    this.vehicleLabel = !!opts.vehicleLabel; // 京王バス等、社番がlabel側にある場合
    this.vehiclesByTrip = new Map(); // trip_id -> { stopId, seq, status, ts, vehicleId, lat, lon }
    this.delaysByTrip = new Map(); // trip_id -> delaySec（TripUpdate由来の実遅延。便内では一様）
    this.updatedAt = null;
    this.error = null;
  }

  resolveUrl(u) {
    return typeof u === 'function' ? u() : u;
  }

  async poll() {
    try {
      const url = this.resolveUrl(this.url);
      if (!url) { this.error = 'no rt url'; return; }
      const buf = await fetchBuffer(url);
      const feed = GtfsRealtimeBindings.transit_realtime.FeedMessage.decode(buf);
      const next = new Map();
      for (const entity of feed.entity || []) {
        const v = entity.vehicle;
        if (!v || !v.trip || !v.trip.tripId) continue;
        next.set(v.trip.tripId, {
          stopId: v.stopId || '',
          seq: v.currentStopSequence || 0,
          status: v.currentStatus, // 0=INCOMING_AT,1=STOPPED_AT,2=IN_TRANSIT_TO
          ts: v.timestamp ? Number(v.timestamp) * 1000 : null,
          vehicleId: (v.vehicle && (this.vehicleLabel ? (v.vehicle.label || v.vehicle.id) : v.vehicle.id)) || '',
          // GTFS-RT の position（緯度経度）。都営バスのフィードには全車両分含まれている（2026-12-13確認）。
          // 無い場合は null のままにし、位置を推測で作らない。
          lat: v.position && typeof v.position.latitude === 'number' ? v.position.latitude : null,
          lon: v.position && typeof v.position.longitude === 'number' ? v.position.longitude : null,
        });
      }
      this.vehiclesByTrip = next;
      this.updatedAt = new Date();
      this.error = null;
    } catch (e) {
      this.error = String(e && e.message ? e.message : e);
    }
    if (this.tripUpdateUrl) {
      try {
        const url = this.resolveUrl(this.tripUpdateUrl);
        if (url) {
          const buf = await fetchBuffer(url);
          const feed = GtfsRealtimeBindings.transit_realtime.FeedMessage.decode(buf);
          const delays = new Map();
          for (const entity of feed.entity || []) {
            const t = entity.tripUpdate;
            if (!t || !t.trip || !t.trip.tripId) continue;
            let delay = null;
            for (const s of t.stopTimeUpdate || []) {
              const d = s.departure && typeof s.departure.delay === 'number'
                ? s.departure.delay
                : (s.arrival && typeof s.arrival.delay === 'number' ? s.arrival.delay : null);
              if (d !== null) { delay = d; break; }
            }
            if (delay !== null) delays.set(t.trip.tripId, delay);
          }
          this.delaysByTrip = delays;
        }
      } catch (e) {
        // TripUpdate取得失敗時は前回値を保持し、VehiclePosition側の結果は活かす
        this.error = String(e && e.message ? e.message : e);
      }
    }
  }

  // 対象便の車両状態から発車標向けステータスを作る
  statusFor(dep) {
    const v = this.vehiclesByTrip.get(dep.tripId);
    if (!v) return null;
    if (v.stopId === dep.stopId || (v.seq && v.seq === dep.seq)) {
      return { kind: 'at-stop', label: 'バス到着', stopsAway: 0 };
    }
    if (v.seq && dep.seq) {
      if (v.seq < dep.seq) {
        return { kind: 'approaching', label: `あと${dep.seq - v.seq}つ前`, stopsAway: dep.seq - v.seq };
      }
      return { kind: 'departed', label: '発車済', stopsAway: -1 };
    }
    return null;
  }
}

module.exports = { RtFeed };
