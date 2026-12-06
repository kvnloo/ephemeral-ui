// The God's Eye View globe card's data layer: GEV's layer ids and tool-result row contracts, the projection math,
// live feeds with a labelled fallback, and a two-body+J2 satellite propagator. Pure, DOM-free, testable in node.
//
// Contract source (kvnloo/gods-eye-view, src/):
//   layer ids          data/layerState.js REGISTERED_LAYER_IDS: flights, ais-live-vessels, local-firms, satellites, earthquakes
//   aircraft row       tools/queries/aviation.js aircraftRow   (aircraft_in_area)
//   vessel row         tools/queries/maritime.js vesselRow     (vessels_in_area)
//   fire row           tools/queries/hazards.js get_active_fires rows
//   earthquake row     tools/queries/hazards.js get_earthquakes rows
//   satellite row      tools/queries/space.js satellites_overhead (name, norad); the globe adds lat/lon/altitude_km
//   tool result        { summary, data: { view, rows, total, returned, truncated, source, coverage, observed_at, freshness } }
//   view               tools/views.js suggestView -> view/index.js createView({ camera: { lat, lon, altitude_m }, layers })
// No fixture here is an observation: fallback rows are synthetic and say so (provenance 'synthetic').

export const GEV_GLOBE_SOURCE = Object.freeze({
  repo: "https://github.com/kvnloo/gods-eye-view",
  paths: ["src/data/layerState.js", "src/tools/queries/aviation.js", "src/tools/queries/maritime.js", "src/tools/queries/hazards.js", "src/tools/queries/space.js", "src/tools/views.js"],
});

/** GEV layers the globe draws. `id` is GEV's registered layer id; `tool` is the MCP tool whose rows feed it. */
export const LAYERS = Object.freeze([
  { id: "flights", label: "Flights", tool: "aircraft_in_area", color: "#00d4ff", shape: "chevron", noun: "aircraft" },
  { id: "ais-live-vessels", label: "Ships", tool: "vessels_in_area", color: "#3ddc97", shape: "diamond", noun: "vessel" },
  { id: "local-firms", label: "Fires", tool: "get_active_fires", color: "#ff7a3d", shape: "flame", noun: "fire detection" },
  { id: "satellites", label: "Satellites", tool: "satellites_overhead", color: "#ffd24a", shape: "cross", noun: "satellite" },
  { id: "earthquakes", label: "Quakes", tool: "get_earthquakes", color: "#ff4d79", shape: "ring", noun: "earthquake" },
]);
export const LAYER_BY_ID = Object.freeze(Object.fromEntries(LAYERS.map((l) => [l.id, l])));
export const DEFAULT_LAYERS = Object.freeze(["flights", "ais-live-vessels", "local-firms", "satellites", "earthquakes"]);
export const MAX_ROWS = 2000;

const RAD = Math.PI / 180;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
export const wrapLon = (lon) => ((((lon + 180) % 360) + 360) % 360) - 180;
const isNum = (n) => typeof n === "number" && Number.isFinite(n);
const round = (n, d = 1) => (isNum(n) ? Number(n.toFixed(d)) : null);

/* ---------------- projection: orthographic, centre (lat0, lon0) ---------------- */

/** Unit-disc coordinates of a point: x right, y up, z toward the viewer (z > 0 is on the visible hemisphere). */
export function project(lat, lon, view) {
  const p = lat * RAD, dl = (lon - view.lon) * RAD, p0 = view.lat * RAD;
  const cp = Math.cos(p);
  const x = cp * Math.sin(dl);
  const y = Math.cos(p0) * Math.sin(p) - Math.sin(p0) * cp * Math.cos(dl);
  const z = Math.sin(p0) * Math.sin(p) + Math.cos(p0) * cp * Math.cos(dl);
  return { x, y, z };
}

/** Inverse of project for a point on the unit disc (x² + y² <= 1), or null outside the globe. */
export function unproject(x, y, view) {
  const r2 = x * x + y * y;
  if (r2 > 1) return null;
  const z = Math.sqrt(1 - r2), p0 = view.lat * RAD;
  const lat = Math.asin(clamp(z * Math.sin(p0) + y * Math.cos(p0), -1, 1)) / RAD;
  const lon = wrapLon(view.lon + Math.atan2(x, z * Math.cos(p0) - y * Math.sin(p0)) / RAD);
  return { lat, lon };
}

/** The point `km` away from (lat, lon) along bearing `deg`. */
export function destination(lat, lon, deg, km) {
  const d = km / 6371.0088, b = deg * RAD, p = lat * RAD, l = lon * RAD;
  const p2 = Math.asin(Math.sin(p) * Math.cos(d) + Math.cos(p) * Math.sin(d) * Math.cos(b));
  const l2 = l + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(p), Math.cos(d) - Math.sin(p) * Math.sin(p2));
  return { lat: p2 / RAD, lon: wrapLon(l2 / RAD) };
}

/** Great-circle distance in km. */
export function distanceKm(a, b) {
  const p = a.lat * RAD, q = b.lat * RAD, dl = (b.lon - a.lon) * RAD;
  return 6371.0088 * Math.acos(clamp(Math.sin(p) * Math.sin(q) + Math.cos(p) * Math.cos(q) * Math.cos(dl), -1, 1));
}

/** GEV's camera altitude (metres) for a globe zoom: zoom 1 shows the whole earth from about 15 000 km. */
export const altitudeForZoom = (zoom) => Math.round(clamp(15_000_000 / zoom, 500_000, 15_000_000));

/* ---------------- GEV result contract ---------------- */

/** Which GEV layer a tool result's rows belong to, from the row shape (the result carries no layer field). */
export function layerOfResult(result) {
  const rows = result?.data?.rows;
  const row = Array.isArray(rows) ? rows.find((r) => r && typeof r === "object") : null;
  if (!row) return null;
  if ("magnitude" in row && "depth_km" in row) return "earthquakes";
  if ("frp_mw" in row || "day_night" in row) return "local-firms";
  if ("norad" in row) return "satellites";
  if ("mmsi" in row || "imo" in row || "destination" in row) return "ais-live-vessels";
  if ("callsign" in row || "on_ground" in row || "altitude_m" in row) return "flights";
  return null;
}

const fix = (n, unit, d = 0) => (isNum(n) ? `${n.toLocaleString("en-US", { maximumFractionDigits: d })} ${unit}` : "Unavailable");
const knots = (mps) => (isNum(mps) ? `${Math.round(mps * 1.943844)} kt` : "Unavailable");

/** One marker per row GEV would show on its map: id, position, a title, and the fields the inspector lists. */
function markerOf(layer, row, i) {
  const base = { layer, lat: row.lat, lon: row.lon, row };
  switch (layer) {
    case "flights": return { ...base, id: String(row.id ?? `ac${i}`), title: row.callsign || String(row.id ?? "Aircraft"), sub: row.type_code || "Type unavailable", course: isNum(row.course_deg) ? row.course_deg : null, ground: row.on_ground === true,
      fields: [["ICAO", row.id ?? "Unavailable"], ["Altitude", row.on_ground ? "On ground" : fix(row.altitude_m, "m")], ["Ground speed", knots(row.speed_mps)], ["Course", isNum(row.course_deg) ? `${Math.round(row.course_deg)}°` : "Unavailable"], ["Vertical", fix(row.vertical_rate_mps, "m/s", 1)], ["Type", row.type_code || "Unavailable"]] };
    case "ais-live-vessels": return { ...base, id: String(row.id ?? row.mmsi ?? `v${i}`), title: row.name || (row.mmsi ? `MMSI ${row.mmsi}` : "Vessel"), sub: row.type || "Type unavailable", course: isNum(row.course_deg) ? row.course_deg : isNum(row.heading_deg) ? row.heading_deg : null,
      fields: [["MMSI", row.mmsi || "Unavailable"], ["IMO", row.imo || "Unavailable"], ["Speed", knots(row.speed_mps)], ["Course", isNum(row.course_deg) ? `${Math.round(row.course_deg)}°` : "Unavailable"], ["Destination", row.destination || "Unavailable"], ["Type", row.type || "Unavailable"]] };
    case "local-firms": return { ...base, id: String(row.id ?? `${row.lat},${row.lon},${row.acquired ?? i}`), title: row.name || (isNum(row.frp_mw) ? `${Math.round(row.frp_mw)} MW fire` : "Fire detection"), sub: row.acquired ? `Detected ${row.acquired}` : "Detection time unavailable", size: isNum(row.frp_mw) ? row.frp_mw : null,
      fields: [["Radiative power", fix(row.frp_mw, "MW", 1)], ["Confidence", row.confidence ?? "Unavailable"], ["Satellite", row.satellite || "Unavailable"], ["Acquired", row.acquired || "Unavailable"], ["Day/night", row.day_night || "Unavailable"], ...(isNum(row.area_acres) ? [["Area", fix(row.area_acres, "acres")]] : [])] };
    case "satellites": return { ...base, id: String(row.norad ?? row.id ?? `s${i}`), title: row.name || `NORAD ${row.norad}`, sub: `NORAD ${row.norad ?? "—"}`,
      fields: [["NORAD", row.norad ?? "Unavailable"], ["Altitude", fix(row.altitude_km, "km")], ["Latitude", `${round(row.lat, 2)}°`], ["Longitude", `${round(row.lon, 2)}°`], ["Orbit", isNum(row.period_min) ? `${row.period_min} min` : "Unavailable"], ["Inclination", isNum(row.inclination_deg) ? `${row.inclination_deg}°` : "Unavailable"]] };
    case "earthquakes": return { ...base, id: String(row.id ?? `q${i}`), title: isNum(row.magnitude) ? `M${row.magnitude.toFixed(1)}` : "Earthquake", sub: row.place || "Place unavailable", size: isNum(row.magnitude) ? row.magnitude : null,
      fields: [["Magnitude", isNum(row.magnitude) ? row.magnitude.toFixed(1) : "Unavailable"], ["Place", row.place || "Unavailable"], ["Depth", fix(row.depth_km, "km", 1)], ["Time", row.time || "Unavailable"]] };
    default: throw new TypeError(`Unknown GEV layer ${layer}`);
  }
}

/**
 * Validates a GEV tool result and returns { markers, dropped }. Throws for a result that is not a GEV list at all;
 * rows without a finite position are dropped and counted, never drawn at 0,0.
 */
export function markersFromResult(layer, result) {
  if (!LAYER_BY_ID[layer]) throw new TypeError(`Unknown GEV layer ${layer}`);
  const rows = result?.data?.rows;
  if (!Array.isArray(rows) || rows.length > MAX_ROWS) throw new TypeError(`Expected GEV result data.rows (max ${MAX_ROWS})`);
  const markers = [], seen = new Set();
  let dropped = 0;
  rows.forEach((row, i) => {
    if (!row || !isNum(row.lat) || !isNum(row.lon) || Math.abs(row.lat) > 90 || Math.abs(row.lon) > 180) { dropped++; return; }
    const m = markerOf(layer, row, i);
    if (seen.has(m.id)) m.id = `${m.id}#${i}`;
    seen.add(m.id);
    markers.push(m);
  });
  return { markers, dropped };
}

/** The envelope every layer reports with: where it came from and how trustworthy it is. */
export function envelope(layer, rows, { source, coverage, observed_at, freshness, summary, view = null }) {
  const noun = LAYER_BY_ID[layer].noun;
  return { summary: summary ?? `${rows.length} ${noun}${rows.length === 1 ? "" : "s"}.`, data: { view, source, coverage, observed_at, freshness, rows, total: rows.length, returned: rows.length, truncated: false } };
}

/* ---------------- satellite propagation: two-body with J2 secular drift ---------------- */

const MU = 398600.4418, RE = 6378.137, J2 = 1.08263e-3;
const gmst = (ms) => { const d = ms / 86400000 + 2440587.5 - 2451545.0; return ((280.46061837 + 360.98564736629 * d) % 360 + 360) % 360 * RAD; };

/** Sub-satellite point and altitude from mean elements (a Celestrak GP record) at `ms`. Visual grade, not SGP4. */
export function propagate(el, ms) {
  const n0 = el.mean_motion * 2 * Math.PI / 86400; // rad/s
  const a = Math.cbrt(MU / (n0 * n0)), e = el.eccentricity, inc = el.inclination * RAD;
  const p = a * (1 - e * e), k = 1.5 * J2 * (RE / p) ** 2 * n0;
  const dt = (ms - Date.parse(el.epoch)) / 1000;
  const raan = el.raan * RAD - k * Math.cos(inc) * dt;
  const argp = el.arg_perigee * RAD + 0.5 * k * (5 * Math.cos(inc) ** 2 - 1) * dt;
  const M = (el.mean_anomaly * RAD + n0 * dt) % (2 * Math.PI);
  let E = M;
  for (let i = 0; i < 8; i++) E -= (E - e * Math.sin(E) - M) / (1 - e * Math.cos(E));
  const nu = 2 * Math.atan2(Math.sqrt(1 + e) * Math.sin(E / 2), Math.sqrt(1 - e) * Math.cos(E / 2));
  const r = a * (1 - e * Math.cos(E)), u = argp + nu;
  const xo = r * Math.cos(u), yo = r * Math.sin(u);
  const xe = xo * Math.cos(raan) - yo * Math.cos(inc) * Math.sin(raan);
  const ye = xo * Math.sin(raan) + yo * Math.cos(inc) * Math.cos(raan);
  const ze = yo * Math.sin(inc);
  const th = gmst(ms), xf = xe * Math.cos(th) + ye * Math.sin(th), yf = -xe * Math.sin(th) + ye * Math.cos(th);
  return { lat: Math.asin(clamp(ze / r, -1, 1)) / RAD, lon: wrapLon(Math.atan2(yf, xf) / RAD), altitude_km: r - RE };
}

const satRow = (el, ms) => {
  const pos = propagate(el, ms);
  return { id: String(el.norad), name: el.name, norad: el.norad, lat: round(pos.lat, 3), lon: round(pos.lon, 3), altitude_km: round(pos.altitude_km, 0), period_min: round(1440 / el.mean_motion, 1), inclination_deg: round(el.inclination, 1), elements: el };
};

/** Mean elements from a two-line element set, or null when the lines are not a valid TLE. */
export function parseTle(name, line1, line2) {
  if (typeof line1 !== "string" || typeof line2 !== "string" || line1[0] !== "1" || line2[0] !== "2") return null;
  const num = (str) => Number(str.trim());
  const yy = num(line1.slice(18, 20)), doy = num(line1.slice(20, 32));
  const el = { name: String(name || line1.slice(2, 7)).trim(), norad: num(line2.slice(2, 7)), epoch: new Date(Date.UTC(yy < 57 ? 2000 + yy : 1900 + yy, 0, 1) + (doy - 1) * 86400000).toISOString(),
    inclination: num(line2.slice(8, 16)), raan: num(line2.slice(17, 25)), eccentricity: num(`0.${line2.slice(26, 33).trim()}`), arg_perigee: num(line2.slice(34, 42)), mean_anomaly: num(line2.slice(43, 51)), mean_motion: num(line2.slice(52, 63)) };
  return [el.norad, el.inclination, el.raan, el.eccentricity, el.arg_perigee, el.mean_anomaly, el.mean_motion, Date.parse(el.epoch)].every(Number.isFinite) && el.mean_motion > 0 ? el : null;
}

/* ---------------- deterministic fallback fixtures (synthetic, never an observation) ---------------- */

export const FALLBACK_AT = "2026-01-01T12:00:00Z";
function mulberry32(seed) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const pick = (rnd, [lo, hi]) => lo + (hi - lo) * rnd();
const bearing = (a, b) => { const p = a.lat * RAD, q = b.lat * RAD, dl = (b.lon - a.lon) * RAD; return (Math.atan2(Math.sin(dl) * Math.cos(q), Math.cos(p) * Math.sin(q) - Math.sin(p) * Math.cos(q) * Math.cos(dl)) / RAD + 360) % 360; };
function between(a, b, f) { // along the great circle
  const p = a.lat * RAD, l = a.lon * RAD, q = b.lat * RAD, m = b.lon * RAD;
  const d = Math.acos(clamp(Math.sin(p) * Math.sin(q) + Math.cos(p) * Math.cos(q) * Math.cos(m - l), -1, 1)) || 1e-9;
  const A = Math.sin((1 - f) * d) / Math.sin(d), B = Math.sin(f * d) / Math.sin(d);
  const x = A * Math.cos(p) * Math.cos(l) + B * Math.cos(q) * Math.cos(m), y = A * Math.cos(p) * Math.sin(l) + B * Math.cos(q) * Math.sin(m), z = A * Math.sin(p) + B * Math.sin(q);
  return { lat: Math.atan2(z, Math.hypot(x, y)) / RAD, lon: Math.atan2(y, x) / RAD };
}

const HUBS = { SFO: [37.62, -122.38], LAX: [33.94, -118.4], JFK: [40.64, -73.78], LHR: [51.47, -0.45], FRA: [50.04, 8.56], DXB: [25.25, 55.36], SIN: [1.36, 103.99], HND: [35.55, 139.78], SYD: [-33.94, 151.18], GRU: [-23.43, -46.47], JNB: [-26.14, 28.24], DEL: [28.56, 77.1], ICN: [37.46, 126.44], MEX: [19.44, -99.07], ORD: [41.98, -87.9] };
const ROUTES = [["SFO", "HND"], ["JFK", "LHR"], ["LAX", "SYD"], ["DXB", "SIN"], ["ORD", "FRA"], ["GRU", "JNB"], ["DEL", "FRA"], ["MEX", "JFK"], ["ICN", "SFO"], ["LHR", "DXB"]];
const TYPES = ["B738", "A321", "B77W", "A359", "B789", "A333", "E190", "B38M"];
const LANES = [[[30, 32.5], [29, 33.5], [12.6, 43.3], [11.5, 49]], [[1.2, 103.8], [5.5, 98.5], [6.5, 92]], [[50.5, -1.5], [51.1, 1.4], [52.3, 3.5]], [[8.8, -79.4], [9.4, -79.9], [13, -76]], [[-34.5, 18.5], [-30, 5], [-20, -5]], [[34, -125], [35, -150], [40, 175]], [[31.2, 122.5], [30, 135], [33, 150]], [[25.4, 55.3], [24, 60], [18, 68]]];
const FIRE_ZONES = [[37.5, -121.5, 4, 4], [-9, -55, 7, 8], [60, 100, 5, 14], [-34, 148, 4, 4], [-5, 22, 8, 9], [39, 22, 3, 4], [14, 78, 3, 3], [48, -118, 3, 5]];
const QUAKE_ZONES = [[35.7, 139.7], [-33.4, -70.6], [38.3, 142.4], [-6.2, 106.8], [61.2, -150], [-20, -175], [37.4, 37.2], [15, -92], [28, 84], [-4, 102]];

export function fallbackRows(layer, nowMs = Date.parse(FALLBACK_AT)) {
  const rnd = mulberry32({ flights: 11, "ais-live-vessels": 23, "local-firms": 37, satellites: 41, earthquakes: 53 }[layer]);
  const stamp = new Date(Date.parse(FALLBACK_AT)).toISOString();
  if (layer === "flights") {
    const rows = [];
    ROUTES.forEach(([f, t], r) => {
      const A = { lat: HUBS[f][0], lon: HUBS[f][1] }, B = { lat: HUBS[t][0], lon: HUBS[t][1] };
      for (let k = 0; k < 6; k++) {
        const pos = between(A, B, 0.06 + 0.88 * rnd());
        rows.push({ id: (0xa00000 + r * 16 + k).toString(16), callsign: `DEMO${100 + r * 10 + k}`, lat: round(pos.lat, 5), lon: round(wrapLon(pos.lon), 5), altitude_m: Math.round(pick(rnd, [9000, 12000])), on_ground: false, speed_mps: round(pick(rnd, [215, 255]), 1), course_deg: Math.round(bearing(pos, B)), vertical_rate_mps: 0, type_code: TYPES[(r + k) % TYPES.length], registration: null, operator: null, origin_country: null, last_contact: stamp });
      }
    });
    return rows;
  }
  if (layer === "ais-live-vessels") {
    const rows = [];
    LANES.forEach((lane, l) => {
      for (let k = 0; k < 5; k++) {
        const s = Math.min(lane.length - 2, Math.floor(rnd() * (lane.length - 1))), A = { lat: lane[s][0], lon: lane[s][1] }, B = { lat: lane[s + 1][0], lon: lane[s + 1][1] };
        const pos = between(A, B, rnd());
        rows.push({ id: `99900${l}${k}`, mmsi: `99900${l}${k}`, name: `SAMPLE ${["MAERSK", "EVER", "MSC", "COSCO", "ONE"][k]} ${l + 1}${k}`, imo: null, type: ["Cargo", "Tanker", "Container ship"][k % 3], destination: null, lat: round(pos.lat, 5), lon: round(wrapLon(pos.lon), 5), speed_mps: round(pick(rnd, [5, 11]), 1), course_deg: Math.round(bearing(A, B)), heading_deg: null, observed_at: stamp });
      }
    });
    return rows;
  }
  if (layer === "local-firms") {
    const rows = [];
    FIRE_ZONES.forEach(([la, lo, dla, dlo], z) => { for (let k = 0; k < 7; k++) rows.push({ id: `sample-fire-${z}-${k}`, lat: round(la + (rnd() - 0.5) * dla * 2, 4), lon: round(wrapLon(lo + (rnd() - 0.5) * dlo * 2), 4), frp_mw: round(pick(rnd, [4, 140]) * (k === 0 ? 1.8 : 1), 1), confidence: ["nominal", "high", "low"][k % 3], acquired: stamp, satellite: "SAMPLE", day_night: k % 2 ? "N" : "D" }); });
    return rows;
  }
  if (layer === "earthquakes") {
    return QUAKE_ZONES.flatMap(([la, lo], z) => [0, 1].map((k) => ({ id: `sample-quake-${z}-${k}`, magnitude: round(pick(rnd, [2.6, 6.4]), 1), place: `Sample zone ${z + 1}`, time: stamp, lat: round(la + (rnd() - 0.5) * 3, 3), lon: round(wrapLon(lo + (rnd() - 0.5) * 3), 3), depth_km: round(pick(rnd, [5, 120]), 1) })));
  }
  if (layer === "satellites") {
    const defs = [[51.64, 15.5], [98.2, 14.6], [53, 15.06], [55, 2.0], [97.5, 14.9], [87.9, 13.2], [28.5, 14.1], [64.8, 2.0], [51.64, 15.5], [53, 15.06], [98.2, 14.6], [45, 12.5]];
    return defs.map(([inc, mm], i) => satRow({ name: `SAMPLE-SAT-${i + 1}`, norad: 990000 + i, epoch: FALLBACK_AT, mean_motion: mm, eccentricity: 0.0008 + i * 0.0002, inclination: inc, raan: (i * 31) % 360, arg_perigee: (i * 57) % 360, mean_anomaly: (i * 83) % 360 }, nowMs));
  }
  throw new TypeError(`Unknown GEV layer ${layer}`);
}

export function fallbackResult(layer, nowMs = Date.parse(FALLBACK_AT)) {
  const rows = fallbackRows(layer, nowMs);
  return envelope(layer, rows, { source: "synthetic", coverage: "worldwide sample", observed_at: FALLBACK_AT, freshness: "stale", summary: `${rows.length} ${LAYER_BY_ID[layer].noun}s in a synthetic worldwide sample (not an observation).` });
}

/* ---------------- live feeds (keyless, CORS-enabled); each answers a GEV-shaped result or throws ---------------- */

const FEEDS = Object.freeze({
  earthquakes: "https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/2.5_day.geojson",
  "local-firms": "https://eonet.gsfc.nasa.gov/api/v3/events?category=wildfires&status=open&limit=250",
  satellites: "https://tle.ivanstanojevic.me/api/tle/?sort=popularity&sort-dir=desc&page-size=60",
  flights: (lat, lon) => `https://api.adsb.lol/v2/point/${lat}/${lon}/250`,
});
export const FLIGHT_HUBS = Object.freeze([[51.5, -0.5], [40.7, -74], [35.7, 139.7], [25.3, 55.4], [-33.9, 151.2], [37.6, -122.4]]);
export const LIVE_SOURCES = Object.freeze({ earthquakes: "USGS earthquake feed (2.5+, 24 h)", "local-firms": "NASA EONET open wildfires", satellites: "TLE API (tle.ivanstanojevic.me), two-body+J2 propagation", flights: "adsb.lol (6 regions, 250 nm)", "ais-live-vessels": null });
/**
 * Feeds a browser may call: they answer with CORS headers. adsb.lol, OpenSky and AIS do not (GEV reaches them through its
 * own server proxy), so in a page flights and ships come from a host-run GEV tool (`loaders`, `setResult`) or fall back
 * to the labelled sample; `server: true` (the default outside a page) also calls adsb.lol directly.
 */
export const BROWSER_FEEDS = Object.freeze(new Set(["earthquakes", "local-firms", "satellites"]));

async function getJson(fetchImpl, url, timeoutMs, signal) {
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), timeoutMs);
  signal?.addEventListener("abort", () => ctl.abort(), { once: true });
  try {
    const res = await fetchImpl(url, { signal: ctl.signal, headers: { accept: "application/json" } });
    if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}`);
    return await res.json();
  } finally { clearTimeout(timer); }
}

export const LIVE_ADAPTERS = Object.freeze({
  earthquakes(json, nowMs) {
    const rows = (json.features || []).map((f) => ({ id: f.id, magnitude: f.properties?.mag, place: f.properties?.place ?? null, time: isNum(f.properties?.time) ? new Date(f.properties.time).toISOString() : null, lat: f.geometry?.coordinates?.[1], lon: f.geometry?.coordinates?.[0], depth_km: round(f.geometry?.coordinates?.[2], 1) }))
      .filter((r) => isNum(r.magnitude) && isNum(r.lat) && isNum(r.lon)).sort((a, b) => b.magnitude - a.magnitude);
    return envelope("earthquakes", rows, { source: "USGS", coverage: "worldwide, M2.5+, last 24 hours", observed_at: new Date(json.metadata?.generated ?? nowMs).toISOString(), freshness: "live", summary: `${rows.length} earthquakes of M2.5+ in the last 24 hours worldwide.` });
  },
  "local-firms"(json, nowMs) {
    const rows = (json.events || []).flatMap((ev) => {
      const g = [...(ev.geometry || [])].reverse().find((x) => x.type === "Point" && isNum(x.coordinates?.[0]));
      return g ? [{ id: ev.id, name: ev.title, lat: round(g.coordinates[1], 4), lon: round(g.coordinates[0], 4), frp_mw: null, confidence: null, acquired: g.date ?? null, satellite: "NASA EONET", day_night: null, ...(g.magnitudeUnit === "acres" && isNum(g.magnitudeValue) ? { area_acres: Math.round(g.magnitudeValue) } : {}) }] : [];
    });
    return envelope("local-firms", rows, { source: "NASA EONET", coverage: "open wildfire events, worldwide (event positions, not FIRMS pixels)", observed_at: new Date(nowMs).toISOString(), freshness: "live", summary: `${rows.length} open wildfire events worldwide.` });
  },
  satellites(json, nowMs) {
    const rows = (json?.member || []).flatMap((m) => { const el = parseTle(m.name, m.line1, m.line2); return el ? [satRow(el, nowMs)] : []; });
    return envelope("satellites", rows, { source: "TLE API (tle.ivanstanojevic.me), two-body+J2 (not SGP4)", coverage: "most-requested satellites, worldwide", observed_at: new Date(nowMs).toISOString(), freshness: "live", summary: `${rows.length} popular satellites propagated to now.` });
  },
  flights(hubs, nowMs) {
    const rows = [], seen = new Set();
    for (const json of hubs) {
      const list = (json?.ac || []).filter((a) => isNum(a.lat) && isNum(a.lon));
      const step = Math.max(1, Math.ceil(list.length / 60));
      list.filter((_, i) => i % step === 0).forEach((a) => {
        if (seen.has(a.hex)) return;
        seen.add(a.hex);
        const ground = a.alt_baro === "ground";
        rows.push({ id: a.hex, callsign: (a.flight || "").trim() || null, lat: round(a.lat, 5), lon: round(a.lon, 5), altitude_m: ground ? 0 : isNum(a.alt_baro) ? Math.round(a.alt_baro * 0.3048) : null, on_ground: ground, speed_mps: isNum(a.gs) ? round(a.gs * 0.514444, 1) : null, course_deg: isNum(a.track) ? Math.round(a.track) : null, vertical_rate_mps: isNum(a.baro_rate) ? round(a.baro_rate * 0.00508, 1) : null, type_code: a.t ?? null, registration: a.r ?? null, operator: null, origin_country: null, last_contact: isNum(json.now) ? new Date(json.now - (a.seen ?? 0) * 1000).toISOString() : null });
      });
    }
    return envelope("flights", rows, { source: "adsb.lol", coverage: `${hubs.length} regions, 250 nm each, thinned`, observed_at: new Date(nowMs).toISOString(), freshness: "live", summary: `${rows.length} aircraft over ${hubs.length} regions (thinned).` });
  },
});

/**
 * Loads one layer: live when its feed answers, the labelled synthetic fallback otherwise. Never throws.
 * Answers { layer, result, provenance: 'live' | 'fallback', reason }.
 */
export async function loadLayer(layer, { fetchImpl = globalThis.fetch, timeoutMs = 6000, now = Date.now(), signal, loaders = {}, server = typeof window === "undefined" } = {}) {
  const fallback = (reason) => ({ layer, result: fallbackResult(layer, now), provenance: "fallback", reason });
  try {
    if (typeof loaders[layer] === "function") { // a host-run GEV tool (aircraft_in_area, vessels_in_area, ...): the card's way to real flights and ships
      const result = await loaders[layer]({ signal });
      markersFromResult(layer, result);
      return { layer, result, provenance: "live", reason: null };
    }
  } catch (error) { return fallback(`the host loader failed: ${error?.message || error}`); }
  if (layer === "ais-live-vessels" || (layer === "flights" && !server)) return fallback(layer === "ais-live-vessels" ? "no keyless public AIS feed; GEV reads AISStream with a key (hand the card a vessels_in_area answer)" : "no CORS-open public ADS-B feed; hand the card an aircraft_in_area answer");
  if (!LIVE_SOURCES[layer]) return fallback("no live source");
  if (typeof fetchImpl !== "function") return fallback("fetch is unavailable here");
  try {
    let json;
    if (layer === "flights") {
      const got = await Promise.allSettled(FLIGHT_HUBS.map(([la, lo]) => getJson(fetchImpl, FEEDS.flights(la, lo), timeoutMs, signal)));
      json = got.filter((g) => g.status === "fulfilled").map((g) => g.value);
      if (!json.length) throw new Error("no region answered");
    } else json = await getJson(fetchImpl, FEEDS[layer], timeoutMs, signal);
    const result = LIVE_ADAPTERS[layer](json, now);
    if (!result.data.rows.length) throw new Error("the feed returned no rows");
    markersFromResult(layer, result);
    return { layer, result, provenance: "live", reason: null };
  } catch (error) {
    return fallback(error?.name === "AbortError" ? "feed timed out" : String(error?.message || error));
  }
}

/** Positions of a marker at `ms`: aircraft and vessels dead-reckon along their course (like GEV), satellites re-propagate. */
export function positionAt(marker, ms, observedMs) {
  if (marker.layer === "satellites" && marker.row.elements) { const p = propagate(marker.row.elements, ms); return { lat: p.lat, lon: p.lon }; }
  const speed = marker.row.speed_mps;
  if ((marker.layer === "flights" || marker.layer === "ais-live-vessels") && !marker.ground && isNum(speed) && isNum(marker.course) && isNum(observedMs)) {
    const dt = clamp((ms - observedMs) / 1000, 0, 600);
    return dt ? destination(marker.lat, marker.lon, marker.course, speed * dt / 1000) : { lat: marker.lat, lon: marker.lon };
  }
  return { lat: marker.lat, lon: marker.lon };
}

/** GEV's createView arguments for what the card shows: the camera and the layer ids that are on. */
export function viewFor(view, zoom, enabled) {
  return { camera: { lat: round(view.lat, 3), lon: round(view.lon, 3), altitude_m: altitudeForZoom(zoom) }, layers: DEFAULT_LAYERS.filter((id) => enabled.includes(id)) };
}
