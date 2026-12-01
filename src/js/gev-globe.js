// The God's Eye View globe card: an orthographic canvas globe you drag to rotate and zoom, with GEV's own layers
// (flights, ships, fires, satellites, earthquakes) drawn from GEV tool-result rows. Each layer loads live when its
// public feed answers and falls back to a labelled synthetic sample; a host can hand it real `mcp__gev__*` answers.
// Click a marker for the inspector. Actions stay intents; nothing here runs an app action.
import { h } from "./motion.js";
import { shell } from "./shell.js";
import { tell } from "./loop.js";
import { LAND } from "./gev-land.js";
import {
  GEV_GLOBE_SOURCE, LAYERS, LAYER_BY_ID, DEFAULT_LAYERS, LIVE_SOURCES, project, unproject, destination, wrapLon, altitudeForZoom,
  fallbackResult, markersFromResult, layerOfResult, loadLayer, positionAt, viewFor,
} from "./gev-globe-data.js";

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const DEG = 180 / Math.PI, RAD = Math.PI / 180;
const MIN_ZOOM = 1, MAX_ZOOM = 6, START = { lat: 22, lon: 20, zoom: 1 };
const hasCanvas = () => { try { return typeof document !== "undefined" && typeof document.createElement("canvas").getContext === "function"; } catch { return false; } };
const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

/* ---------------- the land mask: coastlines rasterised once, blurred, sampled per globe pixel ---------------- */
const MW = 1440, MH = 720;
let maskCache = null;
function landMask() {
  if (maskCache) return maskCache;
  const c = document.createElement("canvas"); c.width = MW; c.height = MH;
  const g = c.getContext("2d", { willReadFrequently: true });
  g.fillStyle = "#000"; g.fillRect(0, 0, MW, MH); g.fillStyle = "#fff";
  const X = (lon) => ((lon + 180) / 360) * MW, Y = (lat) => ((90 - lat) / 180) * MH;
  for (const r of LAND.rings) for (const dx of [-360, 0, 360]) { g.beginPath(); for (let i = 0; i < r.length; i += 2) (i ? g.lineTo : g.moveTo).call(g, X(r[i] / 10 + dx), Y(r[i + 1] / 10)); g.closePath(); g.fill(); } // rings crossing the antimeridian run past +-180
  g.fillRect(0, Y(-85.4), MW, MH - Y(-85.4)); // Antarctica reaches the pole
  const px = g.getImageData(0, 0, MW, MH).data;
  if (!(px instanceof Uint8ClampedArray)) throw new Error("no canvas pixels");
  const a = new Uint8Array(MW * MH), b = new Uint8Array(MW * MH);
  for (let i = 0; i < a.length; i++) a[i] = px[i * 4];
  for (let y = 0; y < MH; y++) for (let x = 0; x < MW; x++) { // 3-tap blur twice: smooth coast edges without a distance field
    let s = 0; for (let k = -1; k <= 1; k++) s += a[y * MW + ((x + k + MW) % MW)]; b[y * MW + x] = s / 3;
  }
  for (let y = 0; y < MH; y++) for (let x = 0; x < MW; x++) {
    let s = 0; for (let k = -1; k <= 1; k++) s += b[clamp(y + k, 0, MH - 1) * MW + x]; a[y * MW + x] = s / 3;
  }
  return (maskCache = a);
}

/** Subsolar point at `ms` (low-precision solar ephemeris), for the globe's day side. */
function sunVector(ms) {
  const d = ms / 86400000 + 2440587.5 - 2451545.0;
  const L = (280.46 + 0.9856474 * d) % 360, g = ((357.528 + 0.9856003 * d) % 360) * RAD;
  const lam = (L + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * RAD, eps = 23.439 * RAD;
  const dec = Math.asin(Math.sin(eps) * Math.sin(lam)), ra = Math.atan2(Math.cos(eps) * Math.sin(lam), Math.cos(lam));
  const gmst = ((280.46061837 + 360.98564736629 * d) % 360) * RAD, lon = ra - gmst;
  return [Math.cos(dec) * Math.cos(lon), Math.cos(dec) * Math.sin(lon), Math.sin(dec)];
}

/** The globe, drawn in two passes: land and light per pixel (base canvas), then crisp vectors (overlay canvas). */
function createGlobe(stage, { onPick, onView, reduced, start }) {
  const base = h("canvas", { class: "gg-base", "aria-hidden": "true" }), over = h("canvas", { class: "gg-over", role: "img", tabindex: "0", "aria-label": "Interactive globe. Drag to rotate, plus and minus to zoom, arrow keys to turn, Enter on a marker to inspect." });
  stage.prepend(base, over);
  const bctx = base.getContext("2d"), octx = over.getContext("2d");
  const view = { ...start };
  let W = 0, Hh = 0, dpr = 1, cx = 0, cy = 0, R = 1, mask = null, bw = 0, bimg = null, markers = [], selected = null;
  let baseDirty = true, drawDirty = true, moving = false, raf = 0, last = 0, auto = !reduced, visible = true, disposed = false;
  let velocity = { lon: 0, lat: 0 }, fly = null, lastPaint = 0, inset = 0;
  const projected = [];
  const pointers = new Map();
  let drag = null, pinch = null;
  const sun = sunVector(Date.now());

  const resize = () => {
    const r = over.getBoundingClientRect();
    if (!r.width || !r.height) return;
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    W = Math.round(r.width); Hh = Math.round(r.height);
    over.width = Math.round(W * dpr); over.height = Math.round(Hh * dpr);
    bw = Math.min(Math.round(W * dpr), 560); // the pixel pass caps its cost; vectors and markers stay full resolution
    base.width = bw; base.height = Math.round(bw * Hh / W);
    bimg = null; baseDirty = drawDirty = true; schedule();
  };
  const radius = () => Math.min(W, Hh) * 0.46 * view.zoom;

  const needMask = () => { if (!mask && hasCanvas()) try { mask = landMask(); } catch { mask = null; } return mask; };

  function paintBase() {
    if (!bw) return;
    const m = needMask(), S = base.width, T = base.height, step = moving ? 2 : 1;
    if (!bimg || bimg.width !== S) bimg = bctx.createImageData(S, T);
    if (!(bimg?.data instanceof Uint8ClampedArray)) return; // a stub canvas (tests, exports under a fake DOM)
    const px = bimg.data, scale = S / W, Rb = radius() * scale, cxb = S / 2, cyb = T / 2 - (inset * scale) / 2;
    const p0 = view.lat * RAD, l0 = view.lon * RAD, sp = Math.sin(p0), cp = Math.cos(p0), sl = Math.sin(l0), cl = Math.cos(l0);
    const ex = -sl, ey = cl, nx = -sp * cl, ny = -sp * sl, nz = cp, fx = cp * cl, fy = cp * sl, fz = sp;
    const [sx, sy, sz] = sun;
    px.fill(0);
    for (let y = 0; y < T; y += step) {
      const ny0 = (cyb - y - 0.5) / Rb;
      for (let x = 0; x < S; x += step) {
        const nx0 = (x + 0.5 - cxb) / Rb, r2 = nx0 * nx0 + ny0 * ny0;
        if (r2 >= 1) continue;
        const z = Math.sqrt(1 - r2);
        const wx = nx0 * ex + ny0 * nx + z * fx, wy = nx0 * ey + ny0 * ny + z * fy, wz = ny0 * nz + z * fz;
        let land = 0;
        if (m) {
          const lat = Math.asin(wz), lon = Math.atan2(wy, wx);
          const u = ((lon / Math.PI + 1) * 0.5 * MW) | 0, v = ((0.5 - lat / Math.PI) * MH) | 0;
          land = m[clamp(v, 0, MH - 1) * MW + (u % MW)] / 255;
        }
        const day = smooth(-0.18, 0.3, wx * sx + wy * sy + wz * sz), lit = 0.5 + 0.5 * day;
        const edge = 1 - Math.abs(land * 2 - 1); // 1 at the coast, 0 in open sea or deep land
        const rim = Math.pow(1 - z, 3);
        const lm = smooth(0.35, 0.65, land);
        let r = (3 + 4 * z) * (1 - lm) + (11 + 9 * z) * lm, g = (8 + 9 * z) * (1 - lm) + (22 + 16 * z) * lm, b = (15 + 13 * z) * (1 - lm) + (30 + 20 * z) * lm;
        r = r * lit + edge * 3; g = g * lit + edge * 26 * lit + rim * 26; b = b * lit + edge * 40 * lit + rim * 70;
        const o = (y * S + x) * 4;
        for (let dy = 0; dy < step && y + dy < T; dy++) for (let dx = 0; dx < step && x + dx < S; dx++) {
          const q = o + (dy * S + dx) * 4;
          px[q] = r; px[q + 1] = g; px[q + 2] = b; px[q + 3] = 255;
        }
      }
    }
    bctx.putImageData(bimg, 0, 0);
  }

  const toPx = (p) => [cx + p.x * R, cy - p.y * R];
  const lineSeg = (pts) => { // polyline through projected points, broken where the path crosses the horizon
    let open = false;
    for (const p of pts) {
      if (p.z <= 0) { open = false; continue; }
      const [x, y] = toPx(p);
      if (open) octx.lineTo(x, y); else { octx.moveTo(x, y); open = true; }
    }
  };

  function paintOverlay(now) {
    octx.setTransform(dpr, 0, 0, dpr, 0, 0);
    octx.clearRect(0, 0, W, Hh);
    cx = W / 2; cy = Hh / 2 - inset / 2; R = radius();
    // atmosphere and limb
    const glow = octx.createRadialGradient(cx, cy, R * 0.97, cx, cy, R * 1.16);
    glow.addColorStop(0, "rgba(0,212,255,0.16)"); glow.addColorStop(1, "rgba(0,212,255,0)");
    octx.fillStyle = glow; octx.beginPath(); octx.arc(cx, cy, R * 1.16, 0, 7); octx.fill();
    octx.strokeStyle = "rgba(0,212,255,0.42)"; octx.lineWidth = 1; octx.beginPath(); octx.arc(cx, cy, R, 0, 7); octx.stroke();
    // graticule: 30 degree lines, the equator and the prime meridian a little stronger
    octx.lineWidth = 0.6;
    for (let lat = -60; lat <= 60; lat += 30) {
      octx.strokeStyle = lat === 0 ? "rgba(0,212,255,0.2)" : "rgba(0,212,255,0.08)";
      octx.beginPath(); const pts = []; for (let lon = -180; lon <= 180; lon += 3) pts.push(project(lat, lon, view)); lineSeg(pts); octx.stroke();
    }
    for (let lon = -180; lon < 180; lon += 30) {
      octx.strokeStyle = lon === 0 ? "rgba(0,212,255,0.2)" : "rgba(0,212,255,0.08)";
      octx.beginPath(); const pts = []; for (let lat = -90; lat <= 90; lat += 3) pts.push(project(lat, lon, view)); lineSeg(pts); octx.stroke();
    }
    // coastlines
    octx.strokeStyle = "rgba(140,226,255,0.5)"; octx.lineWidth = 0.9;
    octx.beginPath();
    for (const r of LAND.rings) { const pts = []; for (let i = 0; i < r.length; i += 2) pts.push(project(r[i + 1] / 10, r[i] / 10, view)); pts.push(pts[0]); lineSeg(pts); }
    octx.stroke();
    paintMarkers(now);
  }

  function shape(layer, x, y, s, rot, alpha, color, m) {
    octx.save(); octx.translate(x, y); octx.globalAlpha = alpha; octx.fillStyle = color; octx.strokeStyle = color; octx.lineWidth = 1.2;
    switch (layer.shape) {
      case "chevron": octx.rotate(rot); octx.beginPath(); octx.moveTo(0, -s * 1.5); octx.lineTo(s * 1.05, s * 1.1); octx.lineTo(0, s * 0.45); octx.lineTo(-s * 1.05, s * 1.1); octx.closePath(); m.ground ? octx.stroke() : octx.fill(); break;
      case "diamond": octx.rotate(m.course == null ? 0 : rot); octx.beginPath(); octx.moveTo(0, -s * 1.3); octx.lineTo(s, 0); octx.lineTo(0, s * 1.3); octx.lineTo(-s, 0); octx.closePath(); octx.fill(); break;
      case "flame": { const k = m.size == null ? 1 : clamp(0.8 + Math.log10(1 + m.size) * 0.5, 0.8, 2); octx.globalAlpha = alpha * 0.28; octx.beginPath(); octx.arc(0, 0, s * 2.1 * k, 0, 7); octx.fill(); octx.globalAlpha = alpha; octx.beginPath(); octx.arc(0, 0, s * 0.85 * k, 0, 7); octx.fill(); break; }
      case "cross": octx.beginPath(); octx.moveTo(-s * 1.2, 0); octx.lineTo(s * 1.2, 0); octx.moveTo(0, -s * 1.2); octx.lineTo(0, s * 1.2); octx.stroke(); octx.beginPath(); octx.arc(0, 0, s * 0.55, 0, 7); octx.fill(); break;
      case "ring": { const k = m.size == null ? 1 : clamp((m.size - 1.5) * 0.55, 0.7, 3); octx.beginPath(); octx.arc(0, 0, s * 1.15 * k, 0, 7); octx.stroke(); octx.globalAlpha = alpha * 0.22; octx.fill(); octx.globalAlpha = alpha; octx.beginPath(); octx.arc(0, 0, s * 0.35, 0, 7); octx.fill(); break; }
    }
    octx.restore();
  }

  function paintMarkers(now) {
    projected.length = 0;
    const unit = clamp(2.6 + view.zoom * 0.55, 3, 5.5);
    for (const m of markers) {
      if (!m.on) continue;
      const pos = m.pos, p = project(pos.lat, pos.lon, view);
      if (p.z <= 0.02) continue;
      const [x, y] = toPx(p);
      const layer = LAYER_BY_ID[m.layer];
      let rot = 0;
      if (m.course != null && (layer.shape === "chevron" || layer.shape === "diamond")) { // heading on screen, not on the map
        const ahead = destination(pos.lat, pos.lon, m.course, 80), q = project(ahead.lat, ahead.lon, view), [ax, ay] = toPx(q);
        rot = Math.atan2(ax - x, -(ay - y));
      }
      const alpha = clamp(p.z / 0.3, 0.22, 1);
      shape(layer, x, y, unit, rot, alpha, layer.color, m);
      projected.push({ m, x, y, z: p.z });
      if (m === selected) {
        const pulse = reduced ? 0.5 : 0.5 + 0.5 * Math.sin(now / 280), k = unit * 2.6 + pulse * 3;
        octx.save(); octx.strokeStyle = "#fff"; octx.lineWidth = 1.4; octx.globalAlpha = 0.95;
        octx.beginPath(); for (const [sx, sy] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) { octx.moveTo(x + sx * k, y + sy * (k - 5)); octx.lineTo(x + sx * k, y + sy * k); octx.lineTo(x + sx * (k - 5), y + sy * k); }
        octx.stroke(); octx.restore();
      }
    }
  }

  function frame(t) {
    raf = 0;
    if (disposed) return;
    const dt = last ? Math.min(0.05, (t - last) / 1000) : 0.016; last = t;
    let animating = false, interacting = false;
    if (fly) {
      fly.t = Math.min(1, fly.t + dt / 0.7); const e = 1 - Math.pow(1 - fly.t, 3);
      view.lat = fly.from.lat + (fly.to.lat - fly.from.lat) * e; view.lon = wrapLon(fly.from.lon + fly.dlon * e);
      if (fly.t >= 1) fly = null; baseDirty = drawDirty = true; animating = interacting = true;
    } else if (!drag && !pinch && (Math.abs(velocity.lon) > 0.02 || Math.abs(velocity.lat) > 0.02)) {
      view.lon = wrapLon(view.lon + velocity.lon * dt); view.lat = clamp(view.lat + velocity.lat * dt, -85, 85);
      velocity.lon *= Math.pow(0.04, dt); velocity.lat *= Math.pow(0.04, dt);
      if (Math.abs(velocity.lon) < 0.02 && Math.abs(velocity.lat) < 0.02) velocity = { lon: 0, lat: 0 };
      baseDirty = drawDirty = true; animating = interacting = true;
    } else if (auto && visible && !drag && !pinch && !selected) {
      if (!lastPaint) lastPaint = t;
      if (t - lastPaint > 32) { view.lon = wrapLon(view.lon - 4 * ((t - lastPaint) / 1000)); baseDirty = drawDirty = true; lastPaint = t; }
      animating = true;
    }
    moving = interacting || !!drag || !!pinch; // stride-2 pixels only while the user is moving the globe
    if (selected && !reduced) drawDirty = true; // the reticle pulses
    if (baseDirty) { paintBase(); baseDirty = false; }
    if (drawDirty) { paintOverlay(t); drawDirty = false; onView?.(view, projected); }
    if (moving) baseDirty = true; // settle: a full-resolution pass follows when the motion stops
    if (animating || drag || pinch || (selected && !reduced)) schedule();
  }
  function schedule() { if (!raf && !disposed && typeof requestAnimationFrame === "function" && W) raf = requestAnimationFrame(frame); }
  const dirty = (b = false) => { drawDirty = true; baseDirty ||= b; schedule(); };

  /* ---------------- interaction ---------------- */
  const pointOf = (e) => { const r = over.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  const nearest = (x, y, touch) => {
    let best = null, bd = (touch ? 24 : 14) ** 2;
    for (const p of projected) { const d = (p.x - x) ** 2 + (p.y - y) ** 2; if (d < bd) { bd = d; best = p.m; } }
    return best;
  };
  const stop = () => { auto = false; velocity = { lon: 0, lat: 0 }; fly = null; };

  over.addEventListener("pointerdown", (e) => {
    over.focus({ preventScroll: true });
    over.setPointerCapture?.(e.pointerId);
    const [x, y] = pointOf(e);
    pointers.set(e.pointerId, { x, y });
    if (pointers.size === 2) { const [a, b] = [...pointers.values()]; pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), zoom: view.zoom }; drag = null; }
    else { drag = { id: e.pointerId, x, y, sx: x, sy: y, t: performance.now(), lastT: performance.now(), moved: 0, touch: e.pointerType === "touch" }; }
    stop(); stage.classList.add("engaged", "dragging"); schedule();
  });
  over.addEventListener("pointermove", (e) => {
    const [x, y] = pointOf(e);
    if (pointers.has(e.pointerId)) pointers.set(e.pointerId, { x, y });
    if (pinch && pointers.size >= 2) {
      const [a, b] = [...pointers.values()], d = Math.hypot(a.x - b.x, a.y - b.y);
      view.zoom = clamp(pinch.zoom * d / (pinch.d || d), MIN_ZOOM, MAX_ZOOM); baseDirty = drawDirty = true; schedule(); return;
    }
    if (drag && drag.id === e.pointerId) {
      const dx = x - drag.x, dy = y - drag.y, Rpx = radius(), now = performance.now(), dtm = Math.max(1, now - drag.lastT);
      drag.moved += Math.abs(dx) + Math.abs(dy);
      const dlon = -(dx / Rpx) * DEG, dlat = (dy / Rpx) * DEG;
      view.lon = wrapLon(view.lon + dlon); view.lat = clamp(view.lat + dlat, -85, 85);
      velocity = { lon: (dlon / dtm) * 1000 * 0.6 + velocity.lon * 0.4, lat: (dlat / dtm) * 1000 * 0.6 + velocity.lat * 0.4 };
      drag.x = x; drag.y = y; drag.lastT = now; baseDirty = drawDirty = true; schedule();
    } else if (!pointers.size) {
      const m = nearest(x, y, false); over.style.cursor = m ? "pointer" : "grab";
    }
  });
  const release = (e) => {
    const d = drag;
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinch = null;
    if (!pointers.size) { stage.classList.remove("dragging"); drag = null; }
    if (d && d.id === e.pointerId && e.type === "pointerup") {
      const [x, y] = pointOf(e);
      if (d.moved < 6 && performance.now() - d.t < 600) { velocity = { lon: 0, lat: 0 }; onPick(nearest(x, y, d.touch)); }
      else if (reduced || performance.now() - d.lastT > 90) velocity = { lon: 0, lat: 0 }; // a held pause is not a fling
    }
    baseDirty = drawDirty = true; schedule();
  };
  over.addEventListener("pointerup", release); over.addEventListener("pointercancel", release);
  over.addEventListener("wheel", (e) => {
    if (!stage.classList.contains("engaged") && !e.ctrlKey && !e.metaKey) return; // never hijack the transcript's scroll
    e.preventDefault(); stop(); zoomBy(Math.exp(-e.deltaY * 0.0015));
  }, { passive: false });
  over.addEventListener("keydown", (e) => {
    const step = 10 / view.zoom;
    const k = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] }[e.key];
    if (k) { e.preventDefault(); stop(); view.lon = wrapLon(view.lon + k[0]); view.lat = clamp(view.lat + k[1], -85, 85); dirty(true); onView?.(view, projected); }
    else if (e.key === "+" || e.key === "=") { e.preventDefault(); stop(); zoomBy(1.4); }
    else if (e.key === "-" || e.key === "_") { e.preventDefault(); stop(); zoomBy(1 / 1.4); }
    else if (e.key === "Escape") onPick(null);
    else if (e.key === "Enter" || e.key === " ") { e.preventDefault(); const mid = nearest(cx, cy, true); onPick(mid); }
  });
    function zoomBy(f) { view.zoom = clamp(view.zoom * f, MIN_ZOOM, MAX_ZOOM); dirty(true); onView?.(view, projected); }

  const ro = typeof ResizeObserver === "function" ? new ResizeObserver(resize) : null;
  ro?.observe(stage);
  const io = typeof IntersectionObserver === "function" ? new IntersectionObserver(([en]) => { visible = en.isIntersecting; if (visible) schedule(); }, { threshold: 0.05 }) : null;
  io?.observe(stage);
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => resize());

  return {
    view, projected, get selected() { return selected; },
    setMarkers(list) { markers = list; dirty(); },
    select(m) { selected = m; dirty(); },
    redraw: dirty,
    zoomBy, stop,
    /** Lift the globe by half of `px` so a panel docked along the bottom leaves the centre of the view visible. */
    setInset(px) { px = Math.max(0, Math.round(px)); if (px !== inset) { inset = px; dirty(true); } },
    flyTo(lat, lon) {
      stop();
      if (reduced) { view.lat = clamp(lat, -85, 85); view.lon = lon; dirty(true); onView?.(view, projected); return; }
      let dlon = wrapLon(lon - view.lon); fly = { t: 0, from: { lat: view.lat, lon: view.lon }, to: { lat: clamp(lat, -85, 85) }, dlon }; schedule();
    },
    reset() { stop(); Object.assign(view, start); dirty(true); onView?.(view, projected); },
    pointFor(m) { return projected.find((p) => p.m === m) || null; },
    size: () => ({ W, Hh }),
    dispose() { disposed = true; if (raf && typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf); ro?.disconnect(); io?.disconnect(); },
  };
}

/* ---------------- the card ---------------- */

const fmtLat = (v) => `${Math.abs(v).toFixed(1)}°${v >= 0 ? "N" : "S"}`;
const fmtLon = (v) => `${Math.abs(v).toFixed(1)}°${v >= 0 ? "E" : "W"}`;
const PROV = { live: "LIVE", fallback: "SAMPLE", host: "GEV ANSWER" };

export function gevGlobeMake(app, rng, input, opts = {}) {
  const reduced = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  const start = { ...START };
  if (input?.center && Number.isFinite(input.center.lat) && Number.isFinite(input.center.lon)) { start.lat = clamp(input.center.lat, -85, 85); start.lon = wrapLon(input.center.lon); }
  const spec = { kind: "gev-globe", app: app.id, source: GEV_GLOBE_SOURCE, layers: [...DEFAULT_LAYERS], camera: { ...start }, provenance: "synthetic-fallback-until-live", actions: "intent-only" };
  const state = new Map(); // layer id -> { on, provenance, reason, result, markers, dropped, observedMs }
  const enabled = () => LAYERS.filter((l) => state.get(l.id).on).map((l) => l.id);
  const now = () => Date.now();
  let selected = null, globe = null, disposed = false, tipFor = null;

  const stage = h("div", { class: "gg-stage" });
  const hudTag = h("span", { class: "gg-tag" }, "GOD'S EYE VIEW");
  const readout = h("span", { class: "gg-read" }, "");
  const zoomIn = h("button", { type: "button", class: "gg-btn", "aria-label": "Zoom in", title: "Zoom in" }, "+");
  const zoomOut = h("button", { type: "button", class: "gg-btn", "aria-label": "Zoom out", title: "Zoom out" }, "−");
  const home = h("button", { type: "button", class: "gg-btn", "aria-label": "Reset view", title: "Reset view" }, "⌖");
  const tip = h("div", { class: "gg-tip", role: "dialog", "aria-label": "Selected marker", hidden: true });
  stage.append(h("div", { class: "gg-hud" }, hudTag, readout), h("div", { class: "gg-ctl", role: "group", "aria-label": "Globe view" }, zoomIn, zoomOut, home), tip);
  const layerBar = h("div", { class: "gg-layers", role: "group", "aria-label": "GEV layers" });
  const status = h("p", { class: "gg-status", role: "status", "aria-live": "polite" });
  const roster = h("div", { class: "gg-roster", role: "group", "aria-label": "Nearest markers (keyboard access to the globe)" });
  const note = h("p", { class: "gg-note" }, "Drag to rotate. Pinch or +/− to zoom; scroll zooms after you click the globe. Click a marker to inspect it.");
  const send = h("button", { type: "button", class: "eu-btn primary" }, "Open in God's Eye View");
  const refresh = h("button", { type: "button", class: "eu-btn ghost" }, "Refresh feeds");
  const body = h("div", { class: "gg-root" }, stage, layerBar, status, roster, note);
  const el = shell(app, "gev-globe", { verb: "Inspect the live globe", status: "Sample", body, foot: [refresh, send], summary: "God's Eye View globe" });

  /* data */
  function adopt(layer, result, provenance, reason) {
    const { markers, dropped } = markersFromResult(layer, result);
    const old = state.get(layer), observedMs = Date.parse(result.data.observed_at) || now();
    markers.forEach((m) => { m.on = old?.on ?? true; m.pos = { lat: m.lat, lon: m.lon }; });
    state.set(layer, { on: old?.on ?? true, provenance, reason, result, markers, dropped, observedMs, loadedMs: now() });
    if (selected && selected.layer === layer) { const again = markers.find((m) => m.id === selected.id); selected = again || null; if (!again) closeTip(); }
  }
  for (const l of LAYERS) { state.set(l.id, { on: true }); adopt(l.id, fallbackResult(l.id), "fallback", "synthetic sample until the live feed answers"); }
  const hostResults = input?.results && typeof input.results === "object" ? input.results : {};
  for (const [id, result] of Object.entries(hostResults)) if (LAYER_BY_ID[id]) { adopt(id, result, "host", null); spec.provenance = "caller-supplied"; }
  if (Array.isArray(input?.layers)) for (const l of LAYERS) { const on = input.layers.includes(l.id); state.get(l.id).on = on; state.get(l.id).markers.forEach((m) => (m.on = on)); }

  const allMarkers = () => LAYERS.flatMap((l) => state.get(l.id).markers);
  const total = () => LAYERS.reduce((n, l) => n + (state.get(l.id).on ? state.get(l.id).markers.length : 0), 0);
  const liveCount = () => LAYERS.filter((l) => state.get(l.id).provenance === "live").length;

  /* controls */
  const buttons = new Map();
  for (const l of LAYERS) {
    const count = h("span", { class: "gg-n" }), chip = h("span", { class: "gg-chip" });
    const b = h("button", { type: "button", class: "gg-layer", "data-layer": l.id, "aria-pressed": "true", "aria-label": `${l.label} layer`, style: { "--lc": l.color } }, h("i", { class: "gg-dot", "aria-hidden": "true" }), h("span", { class: "gg-lname" }, l.label), h("span", { class: "gg-meta" }, count, chip));
    b.addEventListener("click", () => toggle(l.id));
    buttons.set(l.id, { b, count, chip }); layerBar.append(b);
  }
  function toggle(id) {
    const st = state.get(id); st.on = !st.on; st.markers.forEach((m) => (m.on = st.on));
    if (!st.on && selected?.layer === id) { selected = null; globe?.select(null); closeTip(); }
    sync(); globe?.redraw();
    tell(el, { action: "toggle_layer", label: `${st.on ? "Show" : "Hide"} ${LAYER_BY_ID[id].label} layer`, entities: { layer: id, enabled: st.on }, quiet: true });
  }
  function sync() {
    for (const l of LAYERS) {
      const st = state.get(l.id), { b, count, chip } = buttons.get(l.id);
      b.setAttribute("aria-pressed", String(st.on));
      count.textContent = String(st.markers.length);
      chip.textContent = PROV[st.provenance];
      chip.dataset.prov = st.provenance;
      b.title = `${l.label}: ${st.result.data.source}${st.reason ? ` — ${st.reason}` : ""} · ${st.markers.length} markers${st.dropped ? `, ${st.dropped} without a position dropped` : ""}`;
    }
    const live = liveCount(), hostN = LAYERS.filter((l) => state.get(l.id).provenance === "host").length;
    el.querySelector(".eu-status").textContent = hostN ? "GEV answer" : live ? "Live" : "Sample";
    const on = enabled();
    status.textContent = `${on.length} of ${LAYERS.length} layers on · ${total()} markers · ${live} live feed${live === 1 ? "" : "s"}${live < LAYERS.length ? `, ${LAYERS.length - live - hostN} on labelled sample data` : ""}`;
    spec.layers = on; el.dataset.layers = on.join(","); el.dataset.markers = String(total());
    el.summary = `GEV globe: ${on.length} layers, ${total()} markers`;
    drawRoster(globe?.view || start); // markers were replaced or switched: the roster must name the live ones
  }

  /* inspector tooltip */
  function closeTip() { tip.hidden = true; tipFor = null; tip.replaceChildren(); globe?.setInset(0); }
  function openTip(m) {
    const layer = LAYER_BY_ID[m.layer], st = state.get(m.layer);
    const close = h("button", { type: "button", class: "gg-x", "aria-label": "Close inspector" }, "×");
    close.onclick = () => pick(null);
    const track = h("button", { type: "button", class: "gg-track" }, "Ask agent to track");
    track.onclick = () => { tell(el, { action: "request_track", label: `Track ${m.title} in GEV`, entities: { layer: m.layer, id: m.id }, text: JSON.stringify({ layer: m.layer, id: m.id, source: st.result.data.source, observed_at: st.result.data.observed_at, row: stripRow(m.row) }), quiet: true }); track.textContent = "Request emitted · execution unconfirmed"; };
    tip.replaceChildren(h("div", { class: "gg-tip-h", style: { "--lc": layer.color } }, h("i", { class: "gg-dot", "aria-hidden": "true" }), h("div", {}, h("b", {}, m.title), h("span", {}, m.sub)), close),
      h("dl", {}, ...m.fields.map(([k, v]) => h("div", { class: "gg-f" }, h("dt", {}, k), h("dd", {}, String(v))))),
      h("p", { class: "gg-tip-src" }, `${layer.label.toUpperCase()} · ${PROV[st.provenance]} · ${st.result.data.source}`), track);
    tip.hidden = false; tipFor = m; placeTip();
  }
  function placeTip() {
    if (!tipFor || !globe) return;
    const p = globe.pointFor(tipFor), { W, Hh } = globe.size();
    const dock = W > 0 && W < 420; // a phone-sized globe: the inspector docks along the bottom instead of covering the marker
    tip.classList.toggle("gg-dock", dock);
    if (dock) { tip.style.transform = ""; tip.classList.toggle("gg-away", !p); globe.setInset(tip.offsetHeight + 6); return; }
    globe.setInset(0);
    if (!p) { tip.classList.add("gg-away"); return; } // rotated out of sight: keep the inspector, anchored to the limb
    tip.classList.remove("gg-away");
    const w = tip.offsetWidth || 220, hh = tip.offsetHeight || 160;
    let x = p.x + 16, y = p.y - hh / 2;
    if (x + w > W - 6) x = p.x - w - 16;
    x = clamp(x, 6, Math.max(6, W - w - 6)); y = clamp(y, 6, Math.max(6, Hh - hh - 6));
    tip.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
  }
  const stripRow = (row) => { const { elements, ...rest } = row; return rest; };
  function pick(m, fly = false) {
    if (m) m = state.get(m.layer)?.markers.find((x) => x.id === m.id) || null; // always the current marker object, never one a reload replaced
    selected = m; globe?.select(m);
    if (!m) { closeTip(); status.dataset.selected = ""; return; }
    openTip(m); status.dataset.selected = m.id; el.dataset.selected = `${m.layer}:${m.id}`;
    if (fly) globe?.flyTo(m.pos.lat, m.pos.lon);
    spec.selected = { layer: m.layer, id: m.id };
    tell(el, { action: "select_marker", label: `Inspect ${m.title}`, entities: { layer: m.layer, id: m.id }, text: JSON.stringify({ layer: m.layer, source: state.get(m.layer).result.data.source, observed_at: state.get(m.layer).result.data.observed_at, row: stripRow(m.row) }), quiet: true });
  }

  /* roster: the nearest markers to the view centre, as buttons (keyboard and screen-reader route to the globe) */
  let rosterAt = 0;
  function drawRoster(view) {
    const list = allMarkers().filter((m) => m.on).map((m) => ({ m, d: Math.hypot(m.pos.lat - view.lat, (m.pos.lon - view.lon) * Math.cos(view.lat * RAD)) }))
      .sort((a, b) => a.d - b.d).slice(0, 6);
    roster.replaceChildren(...list.map(({ m }) => h("button", { type: "button", class: "gg-pick", "aria-pressed": String(m === selected), "data-id": m.id, style: { "--lc": LAYER_BY_ID[m.layer].color }, onclick: () => pick(m, true) }, h("i", { class: "gg-dot", "aria-hidden": "true" }), h("b", {}, m.title), h("span", {}, m.sub))));
    if (!list.length) roster.append(h("p", { class: "gg-empty" }, "No markers on. Turn a layer on."));
  }

  /* globe */
  let live = null;
  const publishView = (view) => {
    el.dataset.lon = view.lon.toFixed(2); el.dataset.lat = view.lat.toFixed(2); el.dataset.zoom = view.zoom.toFixed(2);
    readout.textContent = `${fmtLat(view.lat)} ${fmtLon(view.lon)} · ${view.zoom.toFixed(1)}×`;
    spec.camera = { lat: Number(view.lat.toFixed(2)), lon: Number(view.lon.toFixed(2)), zoom: Number(view.zoom.toFixed(2)) };
    placeTip();
    if (performance.now() - rosterAt > 400) { rosterAt = performance.now(); drawRoster(view); }
  };
  if (hasCanvas()) {
    globe = createGlobe(stage, { onPick: (m) => pick(m), onView: publishView, reduced, start });
    zoomIn.onclick = () => globe.zoomBy(1.4); zoomOut.onclick = () => globe.zoomBy(1 / 1.4); home.onclick = () => globe.reset();
    globe.setMarkers(allMarkers());
  } else stage.append(h("p", { class: "gg-empty" }, "Canvas is unavailable here; the layers below still list GEV rows."));
  sync(); drawRoster(start);
  // positions tick once a second: aircraft and vessels dead-reckon, satellites re-propagate
  const tick = setInterval(() => {
    if (disposed || !globe) return;
    const t = now();
    for (const l of LAYERS) { const st = state.get(l.id); if (st.on) for (const m of st.markers) m.pos = positionAt(m, t, st.observedMs); }
    globe.redraw();
  }, 1000);
  if (typeof tick.unref === "function") tick.unref();

  async function loadLive() {
    if (input?.live === false || opts?.live === false) return;
    refresh.disabled = true; refresh.textContent = "Loading feeds…";
    const ids = LAYERS.map((l) => l.id).filter((id) => state.get(id).provenance !== "host");
    await Promise.all(ids.map(async (id) => {
      const r = await loadLayer(id, { now: now(), loaders: input?.loaders || opts?.loaders || {} });
      if (disposed) return;
      adopt(id, r.result, r.provenance, r.reason);
      sync(); globe?.setMarkers(allMarkers()); if (selected && tipFor) openTip(selected);
    }));
    refresh.disabled = false; refresh.textContent = "Refresh feeds";
    if (liveCount()) spec.provenance = "live-with-labelled-fallback";
    el.dataset.feeds = LAYERS.map((l) => `${l.id}:${state.get(l.id).provenance}`).join(",");
  }
  refresh.onclick = () => { loadLive(); tell(el, { action: "refresh_feeds", label: "Refresh GEV feeds", quiet: true }); };
  send.onclick = () => {
    const v = globe ? viewFor(globe.view, globe.view.zoom, enabled()) : viewFor(start, 1, enabled());
    tell(el, { action: "open_in_gev", label: "Open this view in God's Eye View", entities: { layers: v.layers }, text: JSON.stringify({ ...v, source: GEV_GLOBE_SOURCE.repo }), quiet: true });
    send.textContent = "Request emitted · execution unconfirmed";
  };

  el.gevGlobe = globe; // the live globe (view, projected markers) for hosts and browser checks
  const done = Promise.resolve();
  return {
    el, spec, done,
    async play() { await loadLive(); },
    /** Hand the card a real GEV tool answer (`mcp__gev__*` result); the layer follows from the rows. */
    setResult(result, layer = layerOfResult(result)) {
      if (!layer) throw new TypeError("This GEV result has no rows the globe can place");
      adopt(layer, result, "host", null); spec.provenance = "caller-supplied";
      sync(); globe?.setMarkers(allMarkers()); drawRoster(globe?.view || start);
      const first = state.get(layer).markers[0]; if (first && globe) globe.flyTo(first.lat, first.lon);
    },
    select(layer, id) { const m = state.get(layer)?.markers.find((x) => x.id === id); if (m) pick(m, true); return !!m; },
    get globe() { return globe; },
    dispose() { disposed = true; clearInterval(tick); globe?.dispose(); },
  };
}
