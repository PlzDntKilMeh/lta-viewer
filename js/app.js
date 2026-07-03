// LTA viewer — load a .lta + its atlas, play every clip, export animated WebP.
// Rendering is a faithful software port of the engine's draw path (reversed from
// libfg.so LTAAnimationSprite::draw): premultiplied-alpha atlas, bilinear sampling
// clamped to each sprite's UV rect, per-quad single-composite rasterization,
// (ONE, 1-SRC_ALPHA) blending, 2× supersampling. See README for the format notes.
"use strict";

/* ── constants ─────────────────────────────────────────────────────────── */
const UVDIV = 32768;              // .lta UVs are 15-bit fixed point
const S = 512, SS = 2, IS = S * SS;   // stage size / supersample / raster size
const BG_PRESETS = { transparent: null, dark: [22, 24, 28], white: [255, 255, 255] };

/* ── state ─────────────────────────────────────────────────────────────── */
const st = {
  lta: null, name: null,
  atlasImg: null, atlas: null, AW: 0, AH: 0, atlasName: null,
  clip: null, cur: 0, fps: 24, playing: false, raf: 0, last: 0,
  posX: 1, posY: 1, box: null,
  exporting: false,
};

/* ── tiny dom helpers ──────────────────────────────────────────────────── */
const $ = id => document.getElementById(id);
// Log messages carry filenames / URLs from the loaded file and the deep-link
// params — untrusted text — so they go in as textContent, never innerHTML.
const log = (m, c = "") => {
  const e = $("log");
  const span = document.createElement("span");
  if (c) span.className = c;
  span.textContent = m + "\n";
  e.appendChild(span);
  e.parentElement.scrollTop = e.parentElement.scrollHeight;
};
// HTML-escape a value for the couple of places that must build markup.
const esc = s => String(s).replace(/[&<>"]/g, c =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

/* ══ renderer — thin wrappers over the shared RenderCore (js/render-core.js),
   which the export workers also load. st.rctx is the render context. ═══════ */

// World-space (per-axis scaled) bbox over every frame of a clip.
function clipBBox(clip) {
  let minx = 1e9, maxx = -1e9, miny = 1e9, maxy = -1e9;
  for (let f = clip.startFrame; f <= clip.endFrame; f++)
    for (const q of st.lta.getFrameQuads(f)) for (const v of q.verts) {
      const x = v.x * st.posX, y = v.y * st.posY;
      if (x < minx) minx = x; if (x > maxx) maxx = x;
      if (y < miny) miny = y; if (y > maxy) maxy = y;
    }
  return { minx, maxx, miny, maxy };
}

// Full-square render at output size `size` (raster at size×SS) → ImageData.
let _squareBuf = null;
function renderSquare(f, size, bg) {
  const C = size * SS;
  _squareBuf = RenderCore.rasterFrame(st.rctx, f, C, 0, 0, C, C, _squareBuf);
  return RenderCore.resolve(_squareBuf, C, C, SS, bg);
}

/* ══ playback ══════════════════════════════════════════════════════════── */

function clipFps(clip) {
  if (clip && clip.kind >= 1 && clip.kind <= 48) return clip.kind;
  // fall back to the dominant sane kind across the file
  const counts = new Map();
  for (const c of st.lta.clips) if (c.kind >= 1 && c.kind <= 48) counts.set(c.kind, (counts.get(c.kind) || 0) + 1);
  let best = 24, n = 0;
  for (const [v, k] of counts) if (k > n || (k === n && v === 24)) { best = v; n = k; }
  return best;
}

// Stage render, memoized on the frame's geometry key — held poses repeat heavily,
// so most playback ticks are a cache hit + putImageData.
const stageCache = new Map();
function renderStage(f) {
  const key = st.lta.frameKey(f);
  let img = stageCache.get(key);
  if (!img) {
    img = renderSquare(f, S, null);
    if (stageCache.size >= 96) stageCache.delete(stageCache.keys().next().value);
    stageCache.set(key, img);
  }
  $("stageCanvas").getContext("2d").putImageData(img, 0, 0);
}

function drawCurrent() {
  renderStage(st.cur);
  drawAtlasOverlay();
  const local = st.cur - st.clip.startFrame;
  $("scrub").value = local;
  $("framev").textContent = `${local + 1}/${st.clip.frameCount}`;
  const quads = st.lta.getFrameQuads(st.cur).length;
  $("hud").innerHTML =
    `<span><span class="k">clip</span> ${esc(st.clip.name || "clip")}</span>` +
    `<span><span class="k">frame</span> ${local + 1}/${st.clip.frameCount}</span>` +
    `<span><span class="k">quads</span> ${quads}</span>` +
    `<span><span class="k">fps</span> ${st.fps}</span>`;
}

function tick(ts) {
  st.raf = requestAnimationFrame(tick);
  if (!st.playing || st.exporting || ts - st.last < 1000 / st.fps) return;
  st.last = ts;
  st.cur++;
  if (st.cur > st.clip.endFrame || st.cur < st.clip.startFrame) st.cur = st.clip.startFrame;
  drawCurrent();
}

function setPlaying(p) {
  st.playing = p;
  $("playBtn").textContent = p ? "Pause" : "Play";
  if (p) st.last = 0;
}

function selectClip(i) {
  st.clip = st.lta.clips[i];
  st.cur = st.clip.startFrame;
  st.fps = clipFps(st.clip);
  $("fps").value = st.fps; $("fpsv").textContent = st.fps;
  $("scrub").max = st.clip.frameCount - 1; $("scrub").value = 0;
  drawCurrent();
}

/* ══ atlas inspector ═══════════════════════════════════════════════════── */

function drawAtlasOverlay() {
  if (!st.atlasImg) return;
  const c = $("atlasCanvas");
  const k = st.AW <= 256 ? 3 : st.AW <= 512 ? 2 : 1;   // upscale small atlases for crisp strokes
  if (c.width !== st.AW * k) { c.width = st.AW * k; c.height = st.AH * k; }
  const ctx = c.getContext("2d");
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, c.width, c.height);
  ctx.drawImage(st.atlasImg, 0, 0, c.width, c.height);
  const quads = st.lta.getFrameQuads(st.cur);
  ctx.strokeStyle = "rgba(255,180,84,.9)";
  ctx.lineWidth = 1;
  for (const q of quads) {
    const us = q.verts.map(v => v.u / UVDIV * st.AW * k), vs = q.verts.map(v => v.v / UVDIV * st.AH * k);
    const x = Math.min(...us), y = Math.min(...vs);
    ctx.strokeRect(x + .5, y + .5, Math.max(...us) - x, Math.max(...vs) - y);
  }
  $("atlasInfo").textContent = `${st.AW}×${st.AH} · ${quads.length} tiles in this frame`;
}

/* ══ loading ═══════════════════════════════════════════════════════════── */

function setLta(bytes, name) {
  const parsed = parseLta(bytes);                       // throws on bad magic/version
  st.lta = parsed;
  st.name = name.replace(/\.lta$/i, "");
  $("slotLta").textContent = name;
  log(`${name}: LTA v${parsed.header.version}, ${parsed.header.A_frameCount} frames, ` +
      `${parsed.clips.length} clips, ${parsed.vertCount} verts, ${parsed.indexCount} indices`, "ok");
  maybeStart();
}

// Common atlas entry point: straight-alpha RGBA pixels + something drawImage-able
// for the inspector panel.
function setAtlasData(straight, w, h, displaySource, name, how) {
  st.atlasImg = displaySource; st.AW = w; st.AH = h; st.atlasName = name;
  // premultiply: rgb *= a/255 — zeroes the garbage color the atlas stores in fully
  // transparent texels, so filtering/compositing never pick up an edge fringe.
  st.atlas = new Float32Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const a = straight[i * 4 + 3] / 255;
    st.atlas[i * 4] = straight[i * 4] * a;
    st.atlas[i * 4 + 1] = straight[i * 4 + 1] * a;
    st.atlas[i * 4 + 2] = straight[i * 4 + 2] * a;
    st.atlas[i * 4 + 3] = straight[i * 4 + 3];
  }
  $("slotAtlas").textContent = name;
  log(`${name}: atlas ${w}×${h}${how ? ", " + how : ""}, premultiplied`, "ok");
  maybeStart();
}

function setAtlasImage(img, name) {
  const tc = document.createElement("canvas"); tc.width = img.width; tc.height = img.height;
  const tctx = tc.getContext("2d", { willReadFrequently: true });
  tctx.drawImage(img, 0, 0);
  setAtlasData(tctx.getImageData(0, 0, img.width, img.height).data, img.width, img.height, img, name);
}

// zlib-wrapped deflate (the .ccz payload) via the browser's native decompressor
async function inflate(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// Sniff atlas bytes: .astc.ccz / .astc are software-decoded (js/astc.js), anything
// else is handed to the browser's image decoder.
async function loadAtlasBytes(bytes, name) {
  if (/\.pvr\.ccz$/i.test(name))
    throw new Error(".pvr.ccz is PVRTC (the iOS variant) — use the .astc.ccz or .png");
  // AstcDecoder.parseCCZ owns the "CCZ!" detection: it strips the wrapper when
  // present, else passes the bytes straight through (a raw .astc or a plain image).
  const ccz = AstcDecoder.parseCCZ(bytes);
  const payload = ccz.wrapped ? await inflate(ccz.compressed) : bytes;
  const isASTC = payload[0] === 0x13 && payload[1] === 0xAB && payload[2] === 0xA1 && payload[3] === 0x5C;
  if (ccz.wrapped || isASTC) {
    if (!isASTC)
      throw new Error("the .ccz payload isn't ASTC — PVRTC isn't supported, use .astc.ccz or .png");
    const t0 = performance.now();
    const { width, height, blockW, blockH, rgba } = AstcDecoder.decodeASTC(payload);
    const c = document.createElement("canvas"); c.width = width; c.height = height;
    c.getContext("2d").putImageData(new ImageData(rgba, width, height), 0, 0);
    setAtlasData(rgba, width, height, c, name,
                 `ASTC ${blockW}×${blockH} software-decoded in ${(performance.now() - t0).toFixed(0)}ms`);
    return;
  }
  const url = URL.createObjectURL(new Blob([bytes]));
  try {
    const img = await new Promise((res, rej) => {
      const im = new Image();
      im.onload = () => res(im);
      im.onerror = () => rej(new Error("could not decode image"));
      im.src = url;
    });
    setAtlasImage(img, name);
  } finally {
    URL.revokeObjectURL(url);
  }
}

function maybeStart() {
  if (!st.lta || !st.atlas) {
    $("topStatus").textContent = st.lta ? "atlas missing — drop the .png" :
                                 st.atlas ? "animation missing — drop the .lta" : "no file loaded";
    return;
  }
  // per-axis int16→world position scale (clip bounds[6]/[7]); constant per file
  const sb = st.lta.clips[0] && st.lta.clips[0].bounds || [];
  const sane = v => (v > 1e-6 && v < 1) ? v : 1;
  st.posX = sane(sb[6]); st.posY = sane(sb[7]);

  // fixed framing box from the neutral pose (prefer an "idle" clip, else clip 0)
  const ref = st.lta.clips.find(c => /idle/i.test(c.name)) || st.lta.clips[0];
  st.box = clipBBox(ref);
  st.rctx = RenderCore.makeContext({
    lta: st.lta, atlas: st.atlas, AW: st.AW, AH: st.AH,
    box: st.box, posX: st.posX, posY: st.posY,
  });
  stageCache.clear();

  // Exports always run at the native size: the canvas scaled so the atlas
  // renders 1:1 — one pixel per texel of the imported texture (area-weighted
  // p99 tile density; see RenderCore.computeNativeSize).
  st.nativeSize = RenderCore.computeNativeSize(st.rctx);
  $("exSizeInfo").textContent = `≈ ${st.nativeSize} px (atlas 1:1)`;

  // facts panel
  const h = st.lta.header;
  $("facts").innerHTML = [
    ["name", st.name],
    ["format", `LTA v${h.version}`],
    ["clips", st.lta.clips.length],
    ["frames", h.A_frameCount],
    ["vertices", st.lta.vertCount],
    ["indices", st.lta.indexCount],
    ["atlas", `${st.atlasName} (${st.AW}×${st.AH})`],
    ["pos scale", `${st.posX.toFixed(5)} × ${st.posY.toFixed(5)}`],
  ].map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join("");

  const sel = $("clipSelect");
  sel.innerHTML = "";
  st.lta.clips.forEach((c, i) => {
    const o = document.createElement("option");
    o.value = i; o.textContent = `${c.name || "clip " + i} · ${c.frameCount}f`;
    sel.appendChild(o);
  });

  $("filePanel").hidden = false; $("exportPanel").hidden = false;
  $("transport").hidden = false; $("atlasWrap").hidden = false;
  $("stageEmpty").hidden = true; $("hud").hidden = false;
  $("topStatus").textContent = `${st.name} · ${st.lta.clips.length} clips`;
  $("topStatus").classList.add("ok");

  selectClip(0);
  cancelAnimationFrame(st.raf);
  setPlaying(!matchMedia("(prefers-reduced-motion: reduce)").matches);
  st.raf = requestAnimationFrame(tick);
}

async function handleFiles(files) {
  for (const f of files) {
    try {
      if (/\.lta$/i.test(f.name)) {
        setLta(new Uint8Array(await f.arrayBuffer()), f.name);
      } else if (/\.(png|webp|jpe?g|ccz|astc)$/i.test(f.name) || /^image\//.test(f.type)) {
        await loadAtlasBytes(new Uint8Array(await f.arrayBuffer()), f.name);
      } else {
        log(`${f.name}: not a .lta, an image, or an .astc.ccz — skipped`, "err");
      }
    } catch (e) {
      log(`${f.name}: ${e.message}`, "err");
    }
  }
}

async function fetchBytes(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`fetch failed (${r.status}): ${url}`);
  return new Uint8Array(await r.arrayBuffer());
}

/* ══ export ════════════════════════════════════════════════════════════── */

function canvasToWebp(canvas, q) {
  return new Promise(res => canvas.toBlob(res, "image/webp", q));
}
function download(blob, filename) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
const safe = s => (s || "clip").replace(/[^\w.-]+/g, "_");

// Run-length collapse: the unique poses of a clip in order, each carrying the
// summed duration of its consecutive repeats. Playback is time-identical.
function uniqueClipFrames(clip, fps) {
  const baseDur = 1000 / fps;
  const uniq = [];
  let prevKey = null;
  for (let f = clip.startFrame; f <= clip.endFrame; f++) {
    const key = st.lta.frameKey(f);
    if (key === prevKey && uniq.length) uniq[uniq.length - 1].durationMs += baseDur;
    else { uniq.push({ f, durationMs: baseDur }); prevKey = key; }
  }
  return uniq;
}

// Parallel render+encode across a Web Worker pool (each worker renders frames
// at their per-frame sub-rects and encodes them with OffscreenCanvas) — the two
// dominant export costs run on all cores, like the offline exporter's pool.
// Resolves to results[] ({bytes,x,y,w,h}) ordered like uniq; rejects on failure.
function renderEncodeParallel(uniq, rects, C, vp, bg, q, alphaStep, webpOptions, onProgress) {
  // one copy of the atlas per worker — keep the pool small for huge atlases
  const memCap = st.atlas.byteLength > (32 << 20) ? 3 : 6;
  const n = Math.min(uniq.length, memCap, Math.max(1, (navigator.hardwareConcurrency || 4) - 1));
  if (typeof OffscreenCanvas === "undefined" || typeof Worker === "undefined" || n < 2)
    return Promise.reject(new Error("workers unavailable"));
  return new Promise((resolveP, rejectP) => {
    const workers = [], results = new Array(uniq.length);
    let next = 0, done = 0, settled = false, encoder = "";
    const finish = err => {
      if (settled) return;
      settled = true;
      workers.forEach(w => w.terminate());
      err ? rejectP(err) : resolveP(results);
    };
    const pump = w => {
      if (settled || next >= uniq.length) return;
      const i = next++;
      w.postMessage({ type: "frame", i, f: uniq[i].f, r: rects[i],
                      pf: i ? uniq[i - 1].f : undefined });
    };
    for (let wi = 0; wi < n; wi++) {
      let w;
      try { w = new Worker("js/export-worker.js"); }
      catch (e) { finish(new Error("workers unavailable")); return; }
      workers.push(w);
      w.onerror = ev => finish(new Error("worker failed: " + (ev.message || "script error")));
      w.onmessage = ev => {
        const m = ev.data;
        if (m.type === "ready") { encoder = m.encoder || ""; pump(w); }
        else if (m.type === "error") { finish(new Error(m.message)); }
        else if (m.type === "frame") {
          if (!m.ok) {
            const e = new Error("this browser can't encode WebP — export from Chrome, Edge or Firefox");
            e.fatal = true;
            finish(e);
            return;
          }
          results[m.i] = { bytes: new Uint8Array(m.bytes), x: m.x, y: m.y, w: m.w, h: m.h };
          done++;
          if (onProgress) onProgress(done, uniq.length, `${n} workers · ${encoder}`);
          done === uniq.length ? finish() : pump(w);
        }
      };
      w.postMessage({
        type: "init",
        ltaBytes: st.lta.raw.slice().buffer,     // slice: clone just the file, not a larger backing buffer
        atlas: st.atlas, AW: st.AW, AH: st.AH,
        box: st.box, posX: st.posX, posY: st.posY,
        C, vp, ss: SS, bg, quality: q, alphaStep,
        webpOptions, webpModuleUrl: WebpEnc.CDN,
      });
    }
  });
}

// Sequential fallback (no worker/OffscreenCanvas support, or worker failure).
async function renderEncodeSequential(uniq, rects, C, vp, bg, q, alphaStep, webpOptions, onProgress) {
  const wasm = webpOptions ? await WebpEnc.load() : null;
  const ec = document.createElement("canvas");
  const ctx = ec.getContext("2d");
  const results = [];
  let bufA = null, bufB = null;
  for (let i = 0; i < uniq.length; i++) {
    const r = rects[i];
    bufB = RenderCore.rasterFrame(st.rctx, uniq[i].f, C, vp.x + r.x, vp.y + r.y, r.w, r.h, bufB);
    let img = RenderCore.resolve(bufB, r.w, r.h, SS, bg, alphaStep);
    let rx = r.x / SS, ry = r.y / SS;
    if (i) {                        // pixel-diff against the previous frame (see worker)
      bufA = RenderCore.rasterFrame(st.rctx, uniq[i - 1].f, C, vp.x + r.x, vp.y + r.y, r.w, r.h, bufA);
      const prev = RenderCore.resolve(bufA, r.w, r.h, SS, bg, alphaStep);
      const d = RenderCore.diffRect(img, prev, r.w / SS, r.h / SS) || { x: 0, y: 0, w: 2, h: 2 };
      img = RenderCore.cropImageData(img, d.x, d.y, d.w, d.h);
      rx += d.x; ry += d.y;
    }
    let bytes;
    if (wasm) {
      const res = wasm.encode(img.data, img.width, img.height, webpOptions);
      if (!res) throw new Error("libwebp encode failed");
      bytes = res;
    } else {
      ec.width = img.width; ec.height = img.height;     // resizing also clears
      ctx.putImageData(img, 0, 0);
      const blob = await canvasToWebp(ec, q);
      if (!blob || blob.type !== "image/webp")
        throw new Error("this browser can't encode WebP — export from Chrome, Edge or Firefox");
      bytes = new Uint8Array(await blob.arrayBuffer());
    }
    results.push({ bytes, x: rx, y: ry, w: img.width, h: img.height });
    if (onProgress) onProgress(i + 1, uniq.length, `1 thread · ${wasm ? "libwebp" : "canvas"}`);
    await new Promise(r2 => setTimeout(r2));            // keep the UI alive
  }
  return results;
}

// Render + encode a clip into one animated WebP at the native (atlas 1:1) size.
// The CANVAS is the clip's whole-content box, but each frame is stored as its
// own ANMF sub-rect: frame 0 full-canvas; every later frame starts from
// union(this bbox, previous bbox) — the region where anything COULD have
// changed — and is then pixel-diffed against the previous frame so only the
// truly changed rectangle is encoded. No-blend compositing then replaces
// exactly what changed (correct for transparent AND opaque backgrounds, and
// across the loop wrap since frame 0 repaints the whole canvas).
async function encodeClip(clip, bg, q, fps, onProgress) {
  const size = st.nativeSize || 512;
  const C = size * SS;
  const pad = Math.max(2, size >> 6);
  const vp = RenderCore.clipScreenBBox(st.rctx, clip, C, pad, SS);
  const outW = vp.w / SS, outH = vp.h / SS;
  const uniq = uniqueClipFrames(clip, fps);
  const bboxes = uniq.map(u => RenderCore.frameScreenBBox(st.rctx, u.f, C, vp, pad, SS));
  const rects = bboxes.map((r, i) => {
    if (i === 0) return { x: 0, y: 0, w: vp.w, h: vp.h };
    const p = bboxes[i - 1];
    const x = Math.min(r.x, p.x), y = Math.min(r.y, p.y);
    return { x, y, w: Math.max(r.x + r.w, p.x + p.w) - x, h: Math.max(r.y + r.h, p.y + p.h) - y };
  });
  // Preferred encoder = the libwebp WASM (js/webp-encoder.js): its alpha_quality makes the
  // alpha plane LOSSY under the same quality slider. The browser encoder can't
  // do that — its ALPH plane is lossless and ignores quality; on clips with big
  // soft glows/shadows it dominated the file (84% of the bytes at q50 on
  // X10001-action1). When libwebp is available the resolve-side alpha
  // quantization is left OFF (lossy alpha subsumes it); the canvas fallback
  // keeps it (≥95 untouched, ≥85 32 levels, below that 16 levels).
  // alpha_quality tracks ~22 points below quality: libwebp's alpha knob is very
  // nonlinear (≥90 ≈ near-lossless, no savings). Measured on X10001-action1
  // @4x: q92/a70 = 21MB vs 60MB canvas-encoded; a55 only 5% smaller than a70.
  const q100 = Math.round(q * 100);
  const wasm = await WebpEnc.load();     // probe once on the page; workers import the same (cached) URL
  const webpOptions = wasm ? WebpEnc.options(q100, Math.max(30, q100 - 22)) : null;
  const alphaStep = (bg || wasm) ? 0 : q >= 0.95 ? 0 : q >= 0.85 ? 8 : 16;
  let results, mode = "parallel";
  try {
    results = await renderEncodeParallel(uniq, rects, C, vp, bg, q, alphaStep, webpOptions, onProgress);
  } catch (e) {
    if (e.fatal) throw e;                              // "can't encode WebP" — no point retrying
    mode = "sequential";
    results = await renderEncodeSequential(uniq, rects, C, vp, bg, q, alphaStep, webpOptions, onProgress);
  }
  const frames = uniq.map((u, i) => ({ ...results[i], durationMs: u.durationMs }));
  const area = results.reduce((s, r) => s + r.w * r.h, 0) / (outW * outH * results.length);
  return { bytes: WebpMux.mux(frames, outW, outH), width: outW, height: outH,
           encoded: uniq.length, total: clip.frameCount, mode,
           subrectPct: Math.round(area * 100) };
}

async function exportClipWebp() {
  if (st.exporting || !st.lta) return;
  st.exporting = true;
  const btn = $("exportBtn"), prog = $("exProgress"), bar = $("exBar"), txt = $("exTxt");
  btn.disabled = true; $("framePngBtn").disabled = true; prog.hidden = false;
  try {
    const clip = st.clip;
    const t0 = performance.now();
    // cap at 0.99: quality 1.0 flips Chrome's WebP encoder into LOSSLESS mode
    // (~10× the bytes for no visible gain on these renders)
    const res = await encodeClip(
      clip, BG_PRESETS[$("exBg").value], Math.min(0.99, +$("exQ").value / 100), st.fps,
      (done, total, note) => {
        bar.style.width = (done / total * 100) + "%";
        txt.textContent = `frame ${done}/${total} unique · ${note}`;
      });
    const name = `${safe(st.name)}.${safe(clip.name)}.webp`;
    download(new Blob([res.bytes], { type: "image/webp" }), name);
    txt.textContent = "done";
    log(`exported ${name} — ${res.total} frames (${res.encoded} unique) @ ${st.fps} fps, ` +
        `${res.width}×${res.height} (frames stored as sub-rects, ~${res.subrectPct}% of canvas), ` +
        `${(res.bytes.length / 1024).toFixed(0)} KiB in ` +
        `${((performance.now() - t0) / 1000).toFixed(1)}s (${res.mode})`, "ok");
  } catch (e) {
    txt.textContent = "failed";
    log("export: " + e.message, "err");
  } finally {
    st.exporting = false; btn.disabled = false; $("framePngBtn").disabled = false;
    setTimeout(() => { prog.hidden = true; bar.style.width = "0%"; }, 1500);
  }
}

async function exportFramePng() {
  if (st.exporting || !st.lta) return;
  // Same framing as the WebP export: native size, cropped to the CLIP's content
  // box (not the single frame's), so stills from one clip align with each other.
  const size = st.nativeSize || 512, bg = BG_PRESETS[$("exBg").value];
  const C = size * SS;
  const vp = RenderCore.clipScreenBBox(st.rctx, st.clip, C, Math.max(2, size >> 6), SS);
  const buf = RenderCore.rasterFrame(st.rctx, st.cur, C, vp.x, vp.y, vp.w, vp.h, null);
  const ec = document.createElement("canvas"); ec.width = vp.w / SS; ec.height = vp.h / SS;
  ec.getContext("2d").putImageData(RenderCore.resolve(buf, vp.w, vp.h, SS, bg), 0, 0);
  const blob = await new Promise(res => ec.toBlob(res, "image/png"));
  const local = st.cur - st.clip.startFrame + 1;
  const name = `${safe(st.name)}.${safe(st.clip.name)}.f${local}.png`;
  download(blob, name);
  log(`exported ${name}`, "ok");
}

/* ══ wiring ════════════════════════════════════════════════════════════── */

$("pickBtn").onclick = e => { e.stopPropagation(); $("fileInput").click(); };
$("drop").onclick = () => $("fileInput").click();
$("drop").onkeydown = e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); $("fileInput").click(); } };
$("fileInput").onchange = e => { handleFiles([...e.target.files]); e.target.value = ""; };

// whole-window drag & drop
addEventListener("dragover", e => { e.preventDefault(); $("drop").classList.add("over"); });
addEventListener("dragleave", e => { if (!e.relatedTarget) $("drop").classList.remove("over"); });
addEventListener("drop", e => {
  e.preventDefault(); $("drop").classList.remove("over");
  if (e.dataTransfer.files.length) handleFiles([...e.dataTransfer.files]);
});

$("playBtn").onclick = () => setPlaying(!st.playing);
$("clipSelect").onchange = e => selectClip(+e.target.value);
$("fps").oninput = e => { st.fps = +e.target.value; $("fpsv").textContent = st.fps; };
$("scrub").oninput = e => {
  if (!st.clip) return;
  setPlaying(false);
  st.cur = st.clip.startFrame + +e.target.value;
  drawCurrent();
};
$("exQ").oninput = e => $("exQv").textContent = e.target.value;
$("exportBtn").onclick = exportClipWebp;
$("framePngBtn").onclick = exportFramePng;

addEventListener("keydown", e => {
  if (!st.clip || /^(INPUT|SELECT|TEXTAREA|BUTTON)$/.test(document.activeElement.tagName)) return;
  if (e.key === " ") { e.preventDefault(); setPlaying(!st.playing); }
  else if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
    e.preventDefault(); setPlaying(false);
    const d = e.key === "ArrowRight" ? 1 : -1;
    st.cur += d;
    if (st.cur > st.clip.endFrame) st.cur = st.clip.startFrame;
    if (st.cur < st.clip.startFrame) st.cur = st.clip.endFrame;
    drawCurrent();
  }
});

// Deep links: ?lta=<url>&atlas=<url> load from any reachable URL (relative or
// absolute, CORS permitting). The atlas may be a .png/.webp or an .astc.ccz.
const params = new URLSearchParams(location.search);
const qLta = params.get("lta"), qAtlas = params.get("atlas");
window.viewer = st;                      // console/debug handle
(async () => {
  try {
    if (qLta) setLta(await fetchBytes(qLta), qLta.split("/").pop());
    if (qAtlas) await loadAtlasBytes(await fetchBytes(qAtlas), qAtlas.split("/").pop());
  } catch (e) { log("url load: " + e.message, "err"); }
})();
