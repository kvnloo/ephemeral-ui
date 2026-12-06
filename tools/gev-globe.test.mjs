import { test } from "node:test";
import assert from "node:assert/strict";
import {
  LAYERS, LAYER_BY_ID, DEFAULT_LAYERS, MAX_ROWS, project, unproject, destination, distanceKm, wrapLon, altitudeForZoom, layerOfResult, markersFromResult,
  fallbackResult, FALLBACK_AT, parseTle, propagate, LIVE_ADAPTERS, loadLayer, positionAt, viewFor, BROWSER_FEEDS,
} from "../src/js/gev-globe-data.js";
import { LAND } from "../src/js/gev-land.js";

const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg ?? ""} ${a} vs ${b}`);

test("layers are GEV's registered layer ids and each names the tool whose rows feed it", () => {
  assert.deepEqual(LAYERS.map((l) => l.id), ["flights", "ais-live-vessels", "local-firms", "satellites", "earthquakes"]);
  assert.deepEqual(LAYERS.map((l) => l.tool), ["aircraft_in_area", "vessels_in_area", "get_active_fires", "satellites_overhead", "get_earthquakes"]);
  assert.deepEqual(DEFAULT_LAYERS, LAYERS.map((l) => l.id));
  assert.equal(new Set(LAYERS.map((l) => l.color)).size, LAYERS.length);
  for (const l of LAYERS) assert.equal(LAYER_BY_ID[l.id], l);
});

test("every fallback is a synthetic GEV result that passes the same validation as a real answer, with nothing dropped", () => {
  for (const { id } of LAYERS) {
    const result = fallbackResult(id);
    const { markers, dropped } = markersFromResult(id, result);
    assert.ok(markers.length >= 10, `${id} rows`);
    assert.equal(dropped, 0, id);
    assert.equal(result.data.source, "synthetic", id);
    assert.equal(result.data.freshness, "stale", id);
    assert.equal(result.data.observed_at, FALLBACK_AT, id);
    assert.equal(result.data.total, markers.length);
    assert.match(result.summary, /synthetic/);
    assert.equal(layerOfResult(result), id, `${id} is recognised from its rows`);
    assert.deepEqual(fallbackResult(id), result, `${id} is deterministic`);
    for (const m of markers) { assert.ok(Math.abs(m.lat) <= 90 && Math.abs(m.lon) <= 180); assert.ok(m.title && m.fields.length >= 3, `${id} inspector fields`); }
  }
});

test("fallback rows follow the GEV row contracts field for field", () => {
  const [ac] = fallbackResult("flights").data.rows, [ship] = fallbackResult("ais-live-vessels").data.rows;
  const [fire] = fallbackResult("local-firms").data.rows, [quake] = fallbackResult("earthquakes").data.rows, [sat] = fallbackResult("satellites").data.rows;
  for (const k of ["id", "callsign", "lat", "lon", "altitude_m", "on_ground", "speed_mps", "course_deg", "vertical_rate_mps", "type_code", "registration", "operator", "origin_country", "last_contact"]) assert.ok(k in ac, `aircraft ${k}`);
  for (const k of ["id", "mmsi", "name", "imo", "type", "destination", "lat", "lon", "speed_mps", "course_deg", "heading_deg", "observed_at"]) assert.ok(k in ship, `vessel ${k}`);
  for (const k of ["lat", "lon", "frp_mw", "confidence", "acquired", "satellite", "day_night"]) assert.ok(k in fire, `fire ${k}`);
  for (const k of ["id", "magnitude", "place", "time", "lat", "lon", "depth_km"]) assert.ok(k in quake, `quake ${k}`);
  for (const k of ["name", "norad", "lat", "lon", "altitude_km"]) assert.ok(k in sat, `satellite ${k}`);
});

test("layerOfResult reads the layer from the rows and refuses what it cannot place", () => {
  assert.equal(layerOfResult({ data: { rows: [{ id: "x", magnitude: 5, depth_km: 3, lat: 1, lon: 2 }] } }), "earthquakes");
  assert.equal(layerOfResult({ data: { rows: [{ lat: 1, lon: 2, frp_mw: 9 }] } }), "local-firms");
  assert.equal(layerOfResult({ data: { rows: [{ lat: 1, lon: 2, mmsi: "1" }] } }), "ais-live-vessels");
  assert.equal(layerOfResult({ data: { rows: [{ lat: 1, lon: 2, callsign: "UAL1" }] } }), "flights");
  for (const bad of [null, {}, { data: {} }, { data: { rows: [] } }, { data: { rows: [{ lat: 1, lon: 2 }] } }]) assert.equal(layerOfResult(bad), null);
});

test("markersFromResult rejects non-lists, drops rows with no usable position and keeps ids unique", () => {
  assert.throws(() => markersFromResult("flights", null), TypeError);
  assert.throws(() => markersFromResult("flights", { data: { rows: "x" } }), TypeError);
  assert.throws(() => markersFromResult("nope", { data: { rows: [] } }), /Unknown GEV layer/);
  assert.throws(() => markersFromResult("flights", { data: { rows: new Array(MAX_ROWS + 1).fill({ lat: 0, lon: 0 }) } }), TypeError);
  const { markers, dropped } = markersFromResult("flights", { data: { rows: [
    { id: "a", callsign: "A", lat: 10, lon: 20 }, { id: "a", callsign: "B", lat: 11, lon: 21 }, { id: "c", lat: null, lon: 5 }, { id: "d", lat: "1", lon: 5 }, { id: "e", lat: 95, lon: 5 }, { id: "f", lat: 0, lon: 181 }, null,
  ] } });
  assert.equal(markers.length, 2); assert.equal(dropped, 5);
  assert.notEqual(markers[0].id, markers[1].id);
  assert.deepEqual(markers.map((m) => [m.lat, m.lon]), [[10, 20], [11, 21]]);
});

test("missing telemetry reads Unavailable, never zero", () => {
  const { markers: [m] } = markersFromResult("flights", { data: { rows: [{ id: "abc123", lat: 1, lon: 2, altitude_m: null, speed_mps: null, course_deg: null, on_ground: false }] } });
  const text = Object.fromEntries(m.fields);
  assert.equal(text.Altitude, "Unavailable"); assert.equal(text["Ground speed"], "Unavailable"); assert.equal(text.Course, "Unavailable");
  const { markers: [q] } = markersFromResult("earthquakes", { data: { rows: [{ id: "q", magnitude: 0, depth_km: 0, lat: 0, lon: 0 }] } });
  assert.equal(Object.fromEntries(q.fields).Depth, "0 km"); // a real zero stays a zero
});

test("orthographic projection: centre is straight ahead, the far side is hidden, unproject inverts it", () => {
  const v = { lat: 30, lon: -40 };
  const c = project(30, -40, v); near(c.x, 0, 1e-12); near(c.y, 0, 1e-12); near(c.z, 1, 1e-12);
  assert.ok(project(-30, 140, v).z < -0.999, "antipode is behind the globe");
  near(project(30, 50, v).x, Math.cos(30 * Math.PI / 180), 1e-9, "90 degrees east sits at the sub-latitude limb");
  for (const lat of [-80, -45, 0, 33, 71]) for (const lon of [-170, -90, -41, 0, 60, 179]) {
    const p = project(lat, lon, v);
    if (p.z <= 0.01) continue;
    const q = unproject(p.x, p.y, v);
    near(q.lat, lat, 1e-6, `lat ${lat},${lon}`); near(wrapLon(q.lon - lon), 0, 1e-6, `lon ${lat},${lon}`);
  }
  assert.equal(unproject(1.01, 0, v), null);
});

test("destination and distance agree with each other and with the earth's size", () => {
  const p = destination(0, 0, 90, 111.19); near(p.lat, 0, 1e-6); near(p.lon, 1, 0.01);
  near(distanceKm({ lat: 0, lon: 0 }, { lat: 0, lon: 90 }), 10007.5, 1);
  const q = destination(48, 11, 217, 833); near(distanceKm({ lat: 48, lon: 11 }, q), 833, 0.01);
  assert.equal(wrapLon(190), -170); assert.equal(wrapLon(-181), 179);
  assert.equal(altitudeForZoom(1), 15_000_000); assert.equal(altitudeForZoom(6), 2_500_000); assert.equal(altitudeForZoom(1000), 500_000);
});

test("coastline data covers the world: rings, continents and no antimeridian band", () => {
  assert.ok(LAND.rings.length > 100);
  const lons = LAND.rings.flatMap((r) => r.filter((_, i) => i % 2 === 0)).map((x) => x / 10), lats = LAND.rings.flatMap((r) => r.filter((_, i) => i % 2)).map((x) => x / 10);
  assert.ok(Math.min(...lats) < -80 && Math.max(...lats) > 80 && Math.min(...lons) <= -170 && Math.max(...lons) >= 170);
  for (const r of LAND.rings) { // every ring is continuous unless it winds round a pole
    let jumps = 0; for (let i = 2; i < r.length; i += 2) if (Math.abs(r[i] - r[i - 2]) > 1800) jumps++;
    const polar = r.some((v, i) => i % 2 && v < -800); // Antarctica winds round the pole: its closing edge is the only jump
    assert.ok(jumps === 0 || (polar && jumps === 1), `ring starting ${r[0]},${r[1]} jumps across the antimeridian`);
  }
});

test("TLE parsing and propagation put the ISS where an ISS can be", () => {
  const el = parseTle("ISS (ZARYA)", "1 25544U 98067A   26339.58527709  .00008098  00000+0  15106-3 0  9996", "2 25544  51.6301 171.8450 0007316  98.1828 261.9991 15.49733092598324");
  assert.equal(el.norad, 25544); near(el.inclination, 51.6301, 1e-9); near(el.mean_motion, 15.49733092, 1e-8); near(el.eccentricity, 0.0007316, 1e-10);
  assert.equal(el.epoch.slice(0, 10), "2026-12-05");
  const t0 = Date.parse(el.epoch);
  let maxLat = 0;
  for (let m = 0; m < 93; m += 3) { const p = propagate(el, t0 + m * 60000); maxLat = Math.max(maxLat, Math.abs(p.lat)); assert.ok(p.altitude_km > 380 && p.altitude_km < 440, `altitude ${p.altitude_km}`); }
  near(maxLat, 51.6, 0.5, "the ground track reaches the inclination");
  const a = propagate(el, t0), b = propagate(el, t0 + 86400000 / el.mean_motion);
  near(a.lat, b.lat, 0.5, "one period later it is at the same latitude"); // the longitude shifts with the earth's turn
  for (const bad of [null, "x"]) assert.equal(parseTle("x", bad, bad), null);
  assert.equal(parseTle("x", "1 abc", "2 def"), null);
});

const quakes = { metadata: { generated: 1_780_000_000_000 }, features: [
  { id: "us1", properties: { mag: 5.2, place: "10 km N of Somewhere", time: 1_779_990_000_000 }, geometry: { coordinates: [142.1, 38.2, 24.5] } },
  { id: "us2", properties: { mag: 2.7, place: "Offshore", time: 1_779_991_000_000 }, geometry: { coordinates: [-150, 61, 10] } },
  { id: "bad", properties: { mag: null }, geometry: { coordinates: [0, 0, 0] } },
] };
const eonet = { events: [{ id: "EONET_1", title: "Big Fire", geometry: [{ type: "Point", date: "2026-12-01T00:00:00Z", magnitudeValue: 1200, magnitudeUnit: "acres", coordinates: [-121.5, 37.5] }, { type: "Point", date: "2026-12-05T00:00:00Z", magnitudeValue: 4000, magnitudeUnit: "acres", coordinates: [-121.4, 37.6] }] }, { id: "EONET_2", title: "Polygon fire", geometry: [{ type: "Polygon", coordinates: [] }] }] };
const tleApi = { member: [{ name: "ISS (ZARYA)", line1: "1 25544U 98067A   26339.58527709  .00008098  00000+0  15106-3 0  9996", line2: "2 25544  51.6301 171.8450 0007316  98.1828 261.9991 15.49733092598324" }, { name: "BROKEN", line1: "x", line2: "y" }] };
const adsb = { now: 1_780_000_000_000, ac: [{ hex: "abc123", flight: "UAL12  ", lat: 51.5, lon: -0.4, alt_baro: 36000, gs: 450, track: 271.4, baro_rate: -64, t: "B77W", r: "N123UA", seen: 1.2 }, { hex: "def456", lat: 51.4, lon: -0.5, alt_baro: "ground", gs: 5 }, { hex: "nopos", lat: null }] };

test("live adapters turn each public feed into a GEV-shaped result that the same validation accepts", () => {
  const now = 1_780_000_500_000;
  const q = LIVE_ADAPTERS.earthquakes(quakes, now);
  assert.deepEqual(q.data.rows.map((r) => r.id), ["us1", "us2"]); assert.equal(q.data.rows[0].depth_km, 24.5); assert.equal(q.data.freshness, "live"); assert.equal(markersFromResult("earthquakes", q).markers.length, 2);
  assert.equal(q.data.rows[0].time, new Date(1_779_990_000_000).toISOString());
  const f = LIVE_ADAPTERS["local-firms"](eonet, now);
  assert.equal(f.data.rows.length, 1); assert.deepEqual([f.data.rows[0].lat, f.data.rows[0].lon], [37.6, -121.4]); assert.equal(f.data.rows[0].area_acres, 4000); assert.equal(f.data.rows[0].frp_mw, null);
  assert.equal(layerOfResult(f), "local-firms"); assert.match(f.data.coverage, /not FIRMS pixels/);
  const s = LIVE_ADAPTERS.satellites(tleApi, now);
  assert.equal(s.data.rows.length, 1); assert.equal(s.data.rows[0].norad, 25544); assert.ok(s.data.rows[0].altitude_km > 380 && s.data.rows[0].altitude_km < 440); assert.equal(markersFromResult("satellites", s).markers.length, 1);
  const a = LIVE_ADAPTERS.flights([adsb], now);
  assert.equal(a.data.rows.length, 2); const [u, g] = a.data.rows;
  assert.equal(u.callsign, "UAL12"); near(u.altitude_m, 10973, 1); near(u.speed_mps, 231.5, 0.1); assert.equal(u.course_deg, 271); near(u.vertical_rate_mps, -0.3, 0.01); assert.equal(g.on_ground, true); assert.equal(g.altitude_m, 0);
  assert.equal(layerOfResult(a), "flights");
});

const respond = (body, status = 200) => async () => ({ ok: status < 400, status, json: async () => body });

test("loadLayer answers live when the feed does and a labelled sample with the reason when it does not", async () => {
  const ok = await loadLayer("earthquakes", { fetchImpl: respond(quakes), now: 1_780_000_500_000 });
  assert.equal(ok.provenance, "live"); assert.equal(ok.reason, null); assert.equal(ok.result.data.source, "USGS");
  for (const [name, impl, match] of [["http error", respond({}, 503), /answered 503/], ["empty feed", respond({ features: [] }), /no rows/], ["network failure", async () => { throw new Error("offline"); }, /offline/], ["bad json", respond(null), /./]]) {
    const r = await loadLayer("earthquakes", { fetchImpl: impl });
    assert.equal(r.provenance, "fallback", name); assert.match(r.reason, match, name); assert.equal(r.result.data.source, "synthetic", name);
  }
  const abort = await loadLayer("local-firms", { fetchImpl: (url, { signal }) => new Promise((_, rej) => signal.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "AbortError" })))), timeoutMs: 20 });
  assert.equal(abort.provenance, "fallback"); assert.match(abort.reason, /timed out/);
  assert.equal((await loadLayer("local-firms", { fetchImpl: undefined === 1 ? null : "nope" })).provenance, "fallback");
});

test("flights and ships never call a CORS-closed feed from a page; a host loader gives them real GEV rows", async () => {
  let calls = 0;
  const spy = async () => { calls++; return { ok: true, status: 200, json: async () => adsb }; };
  const browser = await loadLayer("flights", { fetchImpl: spy, server: false });
  assert.equal(calls, 0); assert.equal(browser.provenance, "fallback"); assert.match(browser.reason, /aircraft_in_area/);
  const ship = await loadLayer("ais-live-vessels", { fetchImpl: spy, server: true });
  assert.equal(calls, 0); assert.equal(ship.provenance, "fallback"); assert.match(ship.reason, /vessels_in_area/);
  assert.deepEqual([...BROWSER_FEEDS].sort(), ["earthquakes", "local-firms", "satellites"]);
  const server = await loadLayer("flights", { fetchImpl: spy, server: true, now: 1_780_000_500_000 });
  assert.equal(server.provenance, "live"); assert.equal(calls, 6);
  const hosted = { data: { source: "GEV aircraft_in_area", observed_at: FALLBACK_AT, freshness: "live", rows: [{ id: "a1b2c3", callsign: "DAL9", lat: 33.6, lon: -84.4, altitude_m: 9000, on_ground: false, speed_mps: 220, course_deg: 90 }] } };
  const viaLoader = await loadLayer("flights", { server: false, loaders: { flights: async () => hosted } });
  assert.equal(viaLoader.provenance, "live"); assert.equal(viaLoader.result, hosted);
  const broken = await loadLayer("flights", { server: false, loaders: { flights: async () => ({ data: { rows: "nope" } }) } });
  assert.equal(broken.provenance, "fallback"); assert.match(broken.reason, /host loader failed/);
});

test("aircraft and vessels dead-reckon along their course, grounded ones and unknown speeds stay put", () => {
  const [m] = markersFromResult("flights", { data: { rows: [{ id: "a", lat: 0, lon: 0, speed_mps: 250, course_deg: 90, on_ground: false }] } }).markers;
  const t0 = 1_000_000;
  const p = positionAt(m, t0 + 60_000, t0);
  near(p.lat, 0, 1e-6); near(p.lon, 15 / 111.19, 0.01, "60 s at 250 m/s is 15 km east");
  assert.deepEqual(positionAt(m, t0, t0), { lat: 0, lon: 0 });
  near(distanceKm({ lat: 0, lon: 0 }, positionAt(m, t0 + 3_600_000, t0)), 150, 0.01, "extrapolation stops at 10 minutes");
  const [g] = markersFromResult("flights", { data: { rows: [{ id: "g", lat: 5, lon: 5, speed_mps: 5, course_deg: 0, on_ground: true }] } }).markers;
  assert.deepEqual(positionAt(g, t0 + 60_000, t0), { lat: 5, lon: 5 });
  const [q] = markersFromResult("earthquakes", { data: { rows: [{ id: "q", magnitude: 4, depth_km: 1, lat: 3, lon: 4 }] } }).markers;
  assert.deepEqual(positionAt(q, t0 + 60_000, t0), { lat: 3, lon: 4 });
  const [s] = markersFromResult("satellites", fallbackResult("satellites")).markers;
  assert.notDeepEqual(positionAt(s, Date.parse(FALLBACK_AT) + 600_000, 0), { lat: s.lat, lon: s.lon });
});

test("viewFor emits GEV createView arguments: a camera and only registered, enabled layers in registry order", () => {
  const v = viewFor({ lat: 12.3456, lon: -45.6789 }, 2, ["earthquakes", "flights"]);
  assert.deepEqual(v, { camera: { lat: 12.346, lon: -45.679, altitude_m: 7_500_000 }, layers: ["flights", "earthquakes"] });
  assert.deepEqual(viewFor({ lat: 0, lon: 0 }, 1, []).layers, []);
});
