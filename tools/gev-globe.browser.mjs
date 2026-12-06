// Real-browser proof for the gev-globe card, at a desktop and a phone viewport. Run against `python3 -m http.server --directory src`:
//
//   node tools/gev-globe.browser.mjs http://localhost:8765/ [--out ../proof/gev-globe]
//
// Per viewport it proves, from canvas pixels and page state rather than from the card's own claims:
//   a. zero console and page errors (a live-feed run with the public network, and an offline run on the labelled fallback)
//   b. dragging rotates the globe: the camera moves by the angle the drag implies and the composited pixels change,
//      while an undisturbed globe stays pixel-identical; vertical drag tilts, zoom works, auto-rotation stops on touch
//   c. toggling a layer flips its state and removes exactly that layer's marker pixels
//   d. clicking a marker opens its inspector inside the card; clicking open sea closes it
//   e. no static image anywhere in the card (zero <img>/<video>), a real canvas with non-flat pixels
// It writes screenshots and report.json to --out.
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright";

const base = new URL(process.argv.find((a) => /^https?:/.test(a)) ?? "http://localhost:8765/");
const oi = process.argv.indexOf("--out"), out = path.resolve(oi > 0 ? process.argv[oi + 1] : "proof/gev-globe");
fs.mkdirSync(out, { recursive: true });
const URL_CARD = new URL("demos.html?kind=gev-globe", base).href;
const VIEWPORTS = [{ name: "desktop", viewport: { width: 1280, height: 900 }, dsf: 1, touch: false }, { name: "mobile", viewport: { width: 390, height: 844 }, dsf: 2, touch: true }];
const report = { url: URL_CARD, at: new Date().toISOString(), viewports: {}, failures: [] };
const browser = await chromium.launch({ executablePath: process.env.EUI_CHROMIUM || undefined, args: ["--enable-unsafe-swiftshader"] });

const check = (vp, name, ok, detail = "") => {
  (report.viewports[vp].checks ??= []).push({ name, ok: !!ok, detail: String(detail) });
  console.log(`${ok ? "PASS" : "FAIL"} [${vp}] ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) report.failures.push(`[${vp}] ${name}: ${detail}`);
};

/** Composite of both canvases as an RGBA array, plus the globe disc's centre and radius in canvas pixels. */
const grab = (page, only = "all") => page.evaluate((only) => {
  const root = document.querySelector(".k-gev-globe"), over = root.querySelector(".gg-over"), baseC = root.querySelector(".gg-base");
  const c = document.createElement("canvas"); c.width = over.width; c.height = over.height;
  const g = c.getContext("2d"); g.drawImage(baseC, 0, 0, c.width, c.height); if (only === "all") g.drawImage(over, 0, 0);
  const d = g.getImageData(0, 0, c.width, c.height).data;
  return { w: c.width, h: c.height, data: Array.from(d) };
}, only);
const diff = (a, b, minDelta = 30) => { let n = 0, lit = 0; for (let i = 0; i < a.data.length; i += 4) { if (a.data[i + 3] && (a.data[i] + a.data[i + 1] + a.data[i + 2] > 60)) lit++; if (Math.abs(a.data[i] - b.data[i]) + Math.abs(a.data[i + 1] - b.data[i + 1]) + Math.abs(a.data[i + 2] - b.data[i + 2]) > minDelta) n++; } return { changed: n, lit, fraction: n / Math.max(1, lit) }; };
const overlayColour = (page, rgb, tol = 28) => page.evaluate(([rgb, tol]) => {
  const o = document.querySelector(".k-gev-globe .gg-over"), d = o.getContext("2d").getImageData(0, 0, o.width, o.height).data; let n = 0;
  for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 200 && Math.abs(d[i] - rgb[0]) < tol && Math.abs(d[i + 1] - rgb[1]) < tol && Math.abs(d[i + 2] - rgb[2]) < tol) n++;
  return n;
}, [rgb, tol]);
const view = (page) => page.evaluate(() => { const d = document.querySelector(".k-gev-globe").dataset; return { lon: +d.lon, lat: +d.lat, zoom: +d.zoom, layers: d.layers, markers: +d.markers, selected: d.selected || null, feeds: d.feeds || null }; });
const wrapDelta = (a, b) => ((((b - a) % 360) + 540) % 360) - 180;
const stageBox = async (page) => { const b = await page.locator(".gg-stage").boundingBox(); return { ...b, cx: b.x + b.width / 2, cy: b.y + b.height / 2, R: Math.min(b.width, b.height) * 0.46 }; };
async function drag(page, from, to, steps = 12) { await page.mouse.move(from[0], from[1]); await page.mouse.down(); for (let i = 1; i <= steps; i++) await page.mouse.move(from[0] + ((to[0] - from[0]) * i) / steps, from[1] + ((to[1] - from[1]) * i) / steps); await page.mouse.up(); }
const shot = (page, vp, name) => page.screenshot({ path: path.join(out, `${vp}-${name}.png`), fullPage: false });

async function open(vp, { live, reducedMotion }) {
  const ctx = await browser.newContext({ viewport: vp.viewport, deviceScaleFactor: vp.dsf, hasTouch: vp.touch, isMobile: vp.touch, reducedMotion: reducedMotion ? "reduce" : "no-preference" });
  const page = await ctx.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("console", (m) => { if (m.type() === "error") errors.push(`${m.text()} @ ${m.location().url}`); });
  if (!live) await page.route("**/*", (r) => (new URL(r.request().url()).origin === base.origin ? r.continue() : r.abort()));
  await page.goto(URL_CARD);
  await page.waitForSelector(".k-gev-globe .gg-over");
  await page.waitForFunction(() => { const o = document.querySelector(".gg-over"); return o && o.width > 0 && document.querySelector(".k-gev-globe").dataset.lon; });
  await page.locator(".k-gev-globe").scrollIntoViewIfNeeded();
  return { ctx, page, errors };
}

for (const vp of VIEWPORTS) {
  report.viewports[vp.name] = { viewport: vp.viewport, dsf: vp.dsf };

  /* ---- live run: the public feeds, strict zero errors ---- */
  {
    const { ctx, page, errors } = await open(vp, { live: true, reducedMotion: true });
    await page.waitForFunction(() => document.querySelector(".k-gev-globe").dataset.feeds, null, { timeout: 30000 });
    await page.waitForTimeout(600);
    const v = await view(page);
    const feeds = Object.fromEntries(v.feeds.split(",").map((s) => s.split(":")));
    report.viewports[vp.name].feeds = feeds;
    check(vp.name, "live feeds: earthquakes, fires and satellites answer from the public network", ["earthquakes", "local-firms", "satellites"].every((k) => feeds[k] === "live"), JSON.stringify(feeds));
    check(vp.name, "live feeds: flights and ships are labelled sample (no CORS-open public feed), never silently live", feeds.flights === "fallback" && feeds["ais-live-vessels"] === "fallback");
    const chips = await page.locator(".gg-layer").evaluateAll((els) => els.map((e) => `${e.dataset.layer}=${e.querySelector(".gg-chip").textContent}`));
    check(vp.name, "live feeds: layer chips say LIVE or SAMPLE", chips.every((c) => /=(LIVE|SAMPLE)$/.test(c)) && chips.some((c) => c.endsWith("LIVE")), chips.join(" "));
    check(vp.name, "(a) live run: 0 console errors and 0 page errors", errors.length === 0, errors.join(" | "));
    await shot(page, vp.name, "1-live");
    await ctx.close();
  }

  /* ---- offline run: interaction proof on the deterministic fallback ---- */
  const { ctx, page, errors } = await open(vp, { live: false, reducedMotion: true });
  const card = page.locator(".k-gev-globe");
  await page.waitForFunction(() => document.querySelector(".k-gev-globe").dataset.feeds, null, { timeout: 15000 });

  // (e) no static image, a real canvas with pixels
  const dom = await page.evaluate(() => { const r = document.querySelector(".k-gev-globe"); return { imgs: r.querySelectorAll("img, video, picture, svg image").length, canvases: r.querySelectorAll("canvas").length, hasGlobe: !!r.gevGlobe }; });
  check(vp.name, "(e) zero static images in the card; two real canvases and a live globe object", dom.imgs === 0 && dom.canvases === 2 && dom.hasGlobe, JSON.stringify(dom));
  const first = await grab(page);
  let distinct = new Set(); for (let i = 0; i < first.data.length; i += 4 * 97) distinct.add(first.data[i] << 16 | first.data[i + 1] << 8 | first.data[i + 2]);
  check(vp.name, "(e) the canvas is not flat or blank", distinct.size > 60 && diff(first, { data: new Array(first.data.length).fill(0) }).lit > first.w * first.h * 0.2, `${distinct.size} distinct colours`);
  await shot(page, vp.name, "2-initial");

  // (b) rotation: still globe is stable, drag moves it by the implied angle and changes pixels
  // Markers keep moving on their own (aircraft and satellites are dead-reckoned every second), so the control is the earth itself:
  // land, sea and light (the base canvas) and the camera must not change unless the user moves the globe.
  const cam0 = await view(page), still0 = await grab(page, "base"); await page.waitForTimeout(1500); const still1 = await grab(page, "base"), cam1 = await view(page);
  check(vp.name, "(b) control: an undisturbed globe keeps its camera and a pixel-identical earth", diff(still0, still1, 1).changed === 0 && cam0.lon === cam1.lon && cam0.lat === cam1.lat && cam0.zoom === cam1.zoom, `${diff(still0, still1, 1).changed} base px changed, camera ${JSON.stringify([cam0.lon, cam1.lon])}`);
  const box = await stageBox(page), v0 = await view(page), pre = await grab(page);
  await drag(page, [box.cx + 70, box.cy], [box.cx - 80, box.cy]);
  await page.waitForTimeout(300);
  const v1 = await view(page), post = await grab(page), d = diff(pre, post);
  const expected = (150 / box.R) * (180 / Math.PI), got = wrapDelta(v0.lon, v1.lon);
  check(vp.name, "(b) horizontal drag rotates the camera by the angle the drag implies", Math.abs(got - expected) < expected * 0.12 && got > 0, `lon ${v0.lon} -> ${v1.lon} (${got.toFixed(1)}°, expected ${expected.toFixed(1)}°)`);
  check(vp.name, "(b) horizontal drag changes the rendered pixels", d.fraction > 0.04, `${d.changed} px changed (${(d.fraction * 100).toFixed(1)}% of lit pixels)`);
  await shot(page, vp.name, "3-after-drag");
  const tiltBefore = await view(page); await drag(page, [box.cx, box.cy + 60], [box.cx, box.cy - 20]); await page.waitForTimeout(250);
  const tilt = await view(page);
  check(vp.name, "(b) vertical drag tilts the globe (latitude changes, longitude holds)", Math.abs(tilt.lat - tiltBefore.lat) > 10 && Math.abs(wrapDelta(tiltBefore.lon, tilt.lon)) < 1, `lat ${tiltBefore.lat} -> ${tilt.lat}`);
  const zb = await view(page); await page.getByRole("button", { name: "Zoom in" }).click(); await page.getByRole("button", { name: "Zoom in" }).click(); await page.waitForTimeout(250);
  const zoomed = await view(page), zpx = await grab(page);
  check(vp.name, "(b) zoom in magnifies the globe", zoomed.zoom > zb.zoom * 1.9 && diff(post, zpx).fraction > 0.1, `zoom ${zb.zoom} -> ${zoomed.zoom}`);
  await page.getByRole("button", { name: "Reset view" }).click(); await page.waitForTimeout(250);
  const reset = await view(page);
  check(vp.name, "(b) reset returns to the starting camera", reset.zoom === 1 && reset.lon === 20 && reset.lat === 22, JSON.stringify(reset));

  // (c) layer toggle: state, count and exactly that layer's pixels
  const flightsBtn = page.getByRole("button", { name: "Flights layer" }), FLIGHT = [0, 212, 255];
  const beforeV = await view(page), beforePx = await overlayColour(page, FLIGHT), nBefore = Number(await flightsBtn.locator(".gg-n").textContent());
  const shipsBefore = await overlayColour(page, [61, 220, 151]);
  await flightsBtn.click(); await page.waitForTimeout(250);
  const afterV = await view(page), afterPx = await overlayColour(page, FLIGHT), shipsAfter = await overlayColour(page, [61, 220, 151]);
  check(vp.name, "(c) toggling Flights flips its aria-pressed state and layer list", (await flightsBtn.getAttribute("aria-pressed")) === "false" && !afterV.layers.includes("flights") && afterV.layers.split(",").length === 4, afterV.layers);
  check(vp.name, "(c) toggling Flights drops its markers from the count and its pixels from the canvas", afterV.markers === beforeV.markers - nBefore && beforePx > 40 && afterPx < beforePx * 0.2, `markers ${beforeV.markers} -> ${afterV.markers}; flight-colour px ${beforePx} -> ${afterPx}`);
  check(vp.name, "(c) the other layers keep drawing", shipsBefore > 20 && shipsAfter >= shipsBefore * 0.8, `ship px ${shipsBefore} -> ${shipsAfter}`);
  await shot(page, vp.name, "4-flights-off");
  await flightsBtn.click(); await page.waitForTimeout(250);
  const back = await view(page), backPx = await overlayColour(page, FLIGHT);
  check(vp.name, "(c) toggling it back restores the layer", back.markers === beforeV.markers && backPx > beforePx * 0.8, `px ${backPx}`);

  // (d) marker inspector: click a real marker, then open sea
  const target = await page.evaluate(() => { const g = document.querySelector(".k-gev-globe").gevGlobe, c = g.projected.filter((p) => p.m.layer === "ais-live-vessels" && p.z > 0.6).sort((a, b) => b.z - a.z); const p = c[0]; return p ? { x: p.x, y: p.y, id: p.m.id, title: p.m.title } : null; });
  check(vp.name, "(d) a ship marker is on screen to click", !!target);
  await page.mouse.click(box.x + target.x, box.y + target.y); await page.waitForTimeout(250);
  const tip = card.locator(".gg-tip");
  const tipBox = await tip.boundingBox(), stage = await stageBox(page);
  check(vp.name, "(d) clicking the marker opens its inspector with the marker's own fields", await tip.isVisible() && (await tip.textContent()).includes(target.title) && /Destination/.test(await tip.textContent()), (await tip.textContent())?.slice(0, 80));
  check(vp.name, "(d) the inspector sits fully inside the globe stage", tipBox && tipBox.x >= stage.x - 1 && tipBox.y >= stage.y - 1 && tipBox.x + tipBox.width <= stage.x + stage.width + 1 && tipBox.y + tipBox.height <= stage.y + stage.height + 1, JSON.stringify(tipBox));
  check(vp.name, "(d) the selection is reflected in card state", (await view(page)).selected === `ais-live-vessels:${target.id}`);
  await shot(page, vp.name, "5-inspector");
  await page.mouse.click(box.x + 8, box.y + 8); await page.waitForTimeout(200); // the stage corner, outside the globe (the phone inspector docks along the bottom)
  check(vp.name, "(d) clicking empty space closes the inspector", !(await tip.isVisible()));
  const roster = card.locator(".gg-pick").first(); await roster.click(); await page.waitForTimeout(900);
  check(vp.name, "(d) the keyboard roster selects a marker and flies the globe to it", await tip.isVisible() && (await view(page)).selected !== null);

  // keyboard: arrows turn the globe, + zooms
  await page.locator(".gg-over").focus(); const k0 = await view(page); await page.keyboard.press("ArrowRight"); await page.keyboard.press("+");
  const k1 = await view(page);
  check(vp.name, "(b) keyboard: arrow keys turn the globe and + zooms", Math.abs(wrapDelta(k0.lon, k1.lon)) > 5 && k1.zoom > k0.zoom);

  // layout
  const layout = await page.evaluate(() => ({ overflow: document.documentElement.scrollWidth > innerWidth + 1, cardRight: document.querySelector(".k-gev-globe").getBoundingClientRect().right, vw: innerWidth }));
  check(vp.name, "layout: no horizontal overflow", !layout.overflow && layout.cardRight <= layout.vw + 1, JSON.stringify(layout));
  const own = errors.filter((e) => !/Failed to load resource/.test(e));
  check(vp.name, "(a) offline run: 0 console errors and 0 page errors from the card (blocked third-party fetches excluded)", own.length === 0, own.join(" | "));
  await ctx.close();

  /* ---- motion run: auto-rotation spins, touch/pointer stops it ---- */
  {
    const { ctx, page, errors } = await open(vp, { live: false, reducedMotion: false });
    const a0 = await view(page); await page.waitForTimeout(1500); const a1 = await view(page);
    check(vp.name, "(b) with motion allowed the globe turns by itself", Math.abs(wrapDelta(a0.lon, a1.lon)) > 2, `lon ${a0.lon} -> ${a1.lon}`);
    const b = await stageBox(page); await page.mouse.click(b.cx - b.R * 0.9 / 1, b.cy + b.R * 0.95); await page.waitForTimeout(400);
    const s0 = await view(page); await page.waitForTimeout(900); const s1 = await view(page);
    check(vp.name, "(b) the first touch stops the auto-rotation", Math.abs(wrapDelta(s0.lon, s1.lon)) < 0.5, `lon ${s0.lon} -> ${s1.lon}`);
    const own2 = errors.filter((e) => !/Failed to load resource/.test(e));
    check(vp.name, "(a) motion run: 0 console errors and 0 page errors", own2.length === 0, own2.join(" | "));
    if (vp.touch) { // two-finger pinch and one-finger drag, as real touch events
      const cdp = await ctx.newCDPSession(page); await page.waitForTimeout(100);
      const t = (type, pts) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: pts.map(([x, y], id) => ({ x, y, id })) });
      const bb = await stageBox(page), c0 = await view(page);
      await t("touchStart", [[bb.cx - 40, bb.cy], [bb.cx + 40, bb.cy]]);
      for (let i = 1; i <= 8; i++) await t("touchMove", [[bb.cx - 40 - i * 10, bb.cy], [bb.cx + 40 + i * 10, bb.cy]]);
      await t("touchEnd", []); await page.waitForTimeout(250);
      const c1 = await view(page);
      check(vp.name, "(b) touch: a two-finger pinch zooms the globe", c1.zoom > c0.zoom * 1.5, `zoom ${c0.zoom} -> ${c1.zoom}`);
      await t("touchStart", [[bb.cx + 60, bb.cy]]);
      for (let i = 1; i <= 8; i++) await t("touchMove", [[bb.cx + 60 - i * 12, bb.cy]]);
      await t("touchEnd", []); await page.waitForTimeout(600);
      const c2 = await view(page);
      check(vp.name, "(b) touch: a one-finger drag rotates it", Math.abs(wrapDelta(c1.lon, c2.lon)) > 3, `lon ${c1.lon} -> ${c2.lon}`);
    }
    await ctx.close();
  }
}

await browser.close();
report.passed = report.failures.length === 0;
report.counts = Object.fromEntries(Object.entries(report.viewports).map(([k, v]) => [k, { pass: v.checks.filter((c) => c.ok).length, fail: v.checks.filter((c) => !c.ok).length }]));
fs.writeFileSync(path.join(out, "report.json"), JSON.stringify(report, null, 1) + "\n");
console.log(`\n${Object.entries(report.counts).map(([k, c]) => `${k}: ${c.pass} passed, ${c.fail} failed`).join(" · ")} — report ${path.join(out, "report.json")}`);
process.exit(report.passed ? 0 : 1);
