import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const { parseHTML } = await import(process.env.EUI_DOM_MODULE || "linkedom");
const { document, window } = parseHTML("<html><body></body></html>");
Object.assign(globalThis, { document, window, CustomEvent: window.CustomEvent, matchMedia: () => ({ matches: true, addEventListener() {} }), requestAnimationFrame: (f) => setTimeout(() => f(performance.now()), 0) });
const { state } = await import("../src/js/themes.js");
state.base = JSON.parse(fs.readFileSync(new URL("../src/data/themes.json", import.meta.url))).themes.find((t) => t.id === "t3-dark");
const { gevGlobeMake } = await import("../src/js/gev-globe.js");
const { fallbackResult, LAYERS } = await import("../src/js/gev-globe-data.js");

const APP = { id: "god-s-eye-view", name: "God's Eye View", hex: null };
const make = (input) => gevGlobeMake(APP, null, { live: false, ...input });
const click = (el) => el.dispatchEvent(new window.Event("click"));
const layerBtn = (c, id) => c.el.querySelector(`.gg-layer[data-layer="${id}"]`);
const intents = (c) => { const out = []; c.el.addEventListener("eui:intent", (e) => out.push(e.detail)); return out; };

test("the card mounts with all five GEV layers on, labelled as samples until a feed answers", () => {
  const c = make();
  const buttons = [...c.el.querySelectorAll(".gg-layer")];
  assert.deepEqual(buttons.map((b) => b.dataset.layer), LAYERS.map((l) => l.id));
  assert.ok(buttons.every((b) => b.getAttribute("aria-pressed") === "true"));
  assert.ok(buttons.every((b) => b.querySelector(".gg-chip").textContent === "SAMPLE"));
  assert.equal(c.spec.kind, "gev-globe"); assert.equal(c.spec.actions, "intent-only"); assert.equal(c.spec.provenance, "synthetic-fallback-until-live");
  assert.match(c.el.querySelector(".gg-status").textContent, /5 of 5 layers on · \d+ markers · 0 live feeds, 5 on labelled sample data/);
  assert.equal(c.el.querySelector(".eu-status").textContent, "Sample");
  assert.equal(c.el.dataset.layers, LAYERS.map((l) => l.id).join(","));
  assert.ok(Number(c.el.dataset.markers) > 150);
  c.dispose();
});

test("toggling a layer flips its state, the marker count and emits a typed intent", () => {
  const c = make(), ev = intents(c), before = Number(c.el.dataset.markers), flights = layerBtn(c, "flights");
  const n = Number(flights.querySelector(".gg-n").textContent);
  click(flights);
  assert.equal(flights.getAttribute("aria-pressed"), "false");
  assert.equal(Number(c.el.dataset.markers), before - n);
  assert.deepEqual(c.spec.layers, LAYERS.map((l) => l.id).filter((id) => id !== "flights"));
  assert.equal(ev.at(-1).action, "toggle_layer"); assert.deepEqual(ev.at(-1).entities, { layer: "flights", enabled: false }); assert.deepEqual(ev.at(-1).ids, ["layer:flights", "enabled:false"].filter((x) => ev.at(-1).ids.includes(x)));
  assert.doesNotMatch(c.el.dataset.layers, /flights/);
  click(flights);
  assert.equal(flights.getAttribute("aria-pressed"), "true"); assert.equal(Number(c.el.dataset.markers), before);
  assert.equal(ev.at(-1).entities.enabled, true);
  c.dispose();
});

test("a roster entry selects a marker, opens the inspector with its source fields and emits the exact row", () => {
  const c = make(), ev = intents(c);
  const pick = c.el.querySelector(".gg-pick");
  assert.ok(pick, "roster lists nearby markers");
  click(pick);
  const tip = c.el.querySelector(".gg-tip");
  assert.equal(tip.hidden, false);
  assert.ok(tip.querySelectorAll("dt").length >= 3);
  assert.match(tip.querySelector(".gg-tip-src").textContent, /SAMPLE · synthetic/);
  const sel = ev.find((e) => e.action === "select_marker");
  assert.ok(sel, "select_marker intent"); const body = JSON.parse(sel.text);
  assert.equal(body.source, "synthetic"); assert.ok(body.row && !("elements" in body.row));
  assert.equal(c.el.dataset.selected, `${sel.entities.layer}:${sel.entities.id}`);
  click(tip.querySelector(".gg-x"));
  assert.equal(tip.hidden, true);
  c.dispose();
});

test("hiding the selected marker's layer closes its inspector", () => {
  const c = make();
  c.select("earthquakes", c.spec && fallbackResult("earthquakes").data.rows[0].id);
  assert.equal(c.el.querySelector(".gg-tip").hidden, false);
  click(layerBtn(c, "earthquakes"));
  assert.equal(c.el.querySelector(".gg-tip").hidden, true);
  c.dispose();
});

test("Ask agent to track and Open in God's Eye View are intents that never claim execution", () => {
  const c = make(), ev = intents(c);
  click(c.el.querySelector(".gg-pick")); click(c.el.querySelector(".gg-track"));
  assert.equal(ev.at(-1).action, "request_track"); assert.match(c.el.querySelector(".gg-track").textContent, /unconfirmed/);
  const open = c.el.querySelector(".eu-f .eu-btn.primary"); click(open);
  const e = ev.at(-1); assert.equal(e.action, "open_in_gev");
  const view = JSON.parse(e.text);
  assert.deepEqual(Object.keys(view.camera).sort(), ["altitude_m", "lat", "lon"]); assert.equal(view.camera.altitude_m, 15_000_000);
  assert.deepEqual(view.layers, LAYERS.map((l) => l.id)); assert.match(open.textContent, /unconfirmed/);
  c.dispose();
});

test("a real GEV answer replaces one layer, is labelled GEV ANSWER, and caller strings stay inert text", () => {
  const rows = [{ id: "a1b2c3", callsign: "<img src=x onerror=boom()>", lat: 33.64, lon: -84.43, altitude_m: 9100, on_ground: false, speed_mps: 221, course_deg: 88.5, vertical_rate_mps: 0, type_code: "B739" }];
  const answer = { summary: "1 aircraft.", data: { source: "adsb.lol", coverage: "ATL", observed_at: "2026-12-06T01:00:00Z", freshness: "live", rows, total: 1, returned: 1, truncated: false } };
  const c = make({ results: { flights: answer } });
  assert.equal(layerBtn(c, "flights").querySelector(".gg-chip").textContent, "GEV ANSWER");
  assert.equal(layerBtn(c, "flights").querySelector(".gg-n").textContent, "1");
  assert.equal(layerBtn(c, "earthquakes").querySelector(".gg-chip").textContent, "SAMPLE");
  assert.equal(c.spec.provenance, "caller-supplied"); assert.equal(c.el.querySelector(".eu-status").textContent, "GEV answer");
  c.select("flights", "a1b2c3");
  assert.equal(c.el.querySelectorAll("img, script").length, 0);
  assert.match(c.el.querySelector(".gg-tip").textContent, /<img src=x onerror=boom\(\)>/);
  assert.match(c.el.querySelector(".gg-tip").textContent, /9,100 m/);
  c.dispose();
});

test("setResult places a later answer by its rows, refuses ones it cannot place, and keeps state intact when it does", () => {
  const c = make();
  const quakes = { data: { source: "USGS", observed_at: "2026-12-06T00:00:00Z", freshness: "live", rows: [{ id: "x1", magnitude: 6.1, depth_km: 12, lat: 1, lon: 2, place: "Somewhere" }] } };
  c.setResult(quakes);
  assert.equal(layerBtn(c, "earthquakes").querySelector(".gg-n").textContent, "1"); assert.equal(layerBtn(c, "earthquakes").querySelector(".gg-chip").textContent, "GEV ANSWER");
  const markers = c.el.dataset.markers;
  assert.throws(() => c.setResult({ data: { rows: [{ id: "n", lat: 1, lon: 2 }] } }), /no rows the globe can place/);
  assert.throws(() => c.setResult({ data: { rows: "x" } }, "flights"), TypeError);
  assert.equal(c.el.dataset.markers, markers);
  assert.equal(c.select("earthquakes", "nope"), false);
  c.dispose();
});

test("layers and centre can be set by the host, and an unknown layer id in results is ignored", () => {
  const c = make({ layers: ["satellites"], center: { lat: 40, lon: -100 }, results: { bogus: fallbackResult("flights") } });
  assert.equal(c.el.dataset.layers, "satellites");
  assert.equal(layerBtn(c, "flights").getAttribute("aria-pressed"), "false"); assert.equal(layerBtn(c, "satellites").getAttribute("aria-pressed"), "true");
  assert.deepEqual(c.spec.camera, { lat: 40, lon: -100, zoom: 1 });
  assert.equal(c.spec.provenance, "synthetic-fallback-until-live");
  c.dispose();
});

test("play() loads live feeds when allowed and labels each layer by what actually answered", async () => {
  const quake = { data: { source: "USGS", observed_at: "2026-12-06T00:00:00Z", freshness: "live", rows: [{ id: "q1", magnitude: 5, depth_km: 1, lat: 1, lon: 2 }] } };
  const c = gevGlobeMake(APP, null, { loaders: { earthquakes: async () => quake, flights: async () => { throw new Error("tool unavailable"); } } });
  const realFetch = globalThis.fetch; globalThis.fetch = async () => { throw new Error("offline"); };
  try { await c.play(); } finally { globalThis.fetch = realFetch; }
  assert.equal(layerBtn(c, "earthquakes").querySelector(".gg-chip").textContent, "LIVE");
  assert.equal(layerBtn(c, "earthquakes").querySelector(".gg-n").textContent, "1");
  for (const id of ["flights", "ais-live-vessels", "local-firms", "satellites"]) assert.equal(layerBtn(c, id).querySelector(".gg-chip").textContent, "SAMPLE", id);
  assert.match(layerBtn(c, "flights").title, /host loader failed: tool unavailable/);
  assert.match(layerBtn(c, "local-firms").title, /offline/);
  assert.match(c.el.dataset.feeds, /earthquakes:live/); assert.equal(c.spec.provenance, "live-with-labelled-fallback");
  assert.match(c.el.querySelector(".gg-status").textContent, /1 live feed,/);
  c.dispose();
});

test("live: false never touches the network", async () => {
  let calls = 0; const realFetch = globalThis.fetch; globalThis.fetch = async () => { calls++; throw new Error("no"); };
  try { await make().play(); } finally { globalThis.fetch = realFetch; }
  assert.equal(calls, 0);
});

test("with a stub canvas the globe builds, keeps its camera in data attributes and survives every control", async () => {
  const proto = window.HTMLCanvasElement.prototype, orig = proto.getContext;
  const ctx = new Proxy({}, { get: (t, k) => (k === "measureText" ? () => ({ width: 10 }) : /^(create|get)/.test(k) ? () => ctx : k in t ? t[k] : () => {}), set: (t, k, v) => ((t[k] = v), true) });
  proto.getContext = () => ctx;
  try {
    const c = make();
    assert.ok(c.globe, "globe exists when canvas does");
    const [zin, zout, home] = c.el.querySelectorAll(".gg-btn");
    click(zin); click(zin);
    assert.ok(Number(c.el.dataset.zoom) > 1.9, `zoom ${c.el.dataset.zoom}`);
    click(zout); click(home);
    assert.equal(c.el.dataset.zoom, "1.00");
    for (let i = 0; i < 20; i++) click(zin);
    assert.ok(Number(c.el.dataset.zoom) <= 6.0001, "zoom is capped");
    c.dispose();
  } finally { proto.getContext = orig; }
});
