'use strict';
// 都営バス GTFS-RT（VehiclePositionのみ提供）の取得と保持
const GtfsRealtimeBindings = require('gtfs-realtime-bindings');
const { fetchBuffer } = require('./gtfs');

class RtFeed {
  constructor(url) {
    this.url = url;
    this.vehiclesByTrip = new Map(); // trip_id -> { stopId, seq, status, ts, vehicleId, lat, lon }
    this.updatedAt = null;
    this.error = null;
  }

  async poll() {
    try {
      const buf = await fetchBuffer(this.url);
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
          vehicleId: (v.vehicle && v.vehicle.id) || '',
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
