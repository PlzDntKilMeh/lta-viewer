// Shared LTA render core — used by the page (app.js) AND the export workers
// (export-worker.js), so it must stay free of DOM and app state.
//
// A faithful software port of the engine's draw path (reversed from libfg.so
// LTAAnimationSprite::draw): premultiplied-alpha atlas, bilinear sampling
// clamped to each sprite's UV rect (½-texel inset — no cross-tile bleed),
// single-composite-per-pixel quads, (ONE, 1-SRC_ALPHA) blending with
// destination-alpha accumulation, supersampled and resolved with a
// premultiplied-space box filter (the alpha-correct resolve).
//
// Restructured for speed: the format's quads are axis-aligned rects in both
// screen and UV space, so the hot path is a rect fill with per-row-constant
// v (one bilinear row pair per scanline); non-aligned quads fall back to a
// barycentric rasterizer with incremental edge stepping. No per-pixel
// allocation anywhere; the frame buffer is reusable.
"use strict";

const RenderCore = (() => {
  const UVDIV = 32768;                 // .lta UVs are 15-bit fixed point

  // ctx = everything a render needs: parsed lta, premultiplied Float32 atlas
  // (rgb already ×a/255, values 0..255), atlas dims, framing box, pos scale.
  function makeContext(o) {
    return { lta: o.lta, atlas: o.atlas, AW: o.AW, AH: o.AH,
             box: o.box, posX: o.posX, posY: o.posY };
  }

  // World→raster projection constants for a canonical square raster of size C.
  // Framing = the fixed neutral-pose box, so every clip keeps the same
  // scale/anchor and props fly off-frame, as in-game. Affine per axis.
  function projection(ctx, C) {
    const box = ctx.box;
    const cxW = (box.minx + box.maxx) / 2, cyW = (box.miny + box.maxy) / 2;
    const span = Math.max(box.maxx - box.minx, box.maxy - box.miny) * 0.6 || 1;
    const k = (C / 2 * 0.95) / span;
    return {
      mx: ctx.posX * k, bx: C / 2 - cxW * k,
      my: -ctx.posY * k, by: C / 2 + cyW * k,
      ku: ctx.AW / UVDIV, kv: ctx.AH / UVDIV,
    };
  }

  // Fast path: axis-aligned textured rect (x0f,y0f)-(x1f,y1f) mapping u0..u1 /
  // v0..v1 linearly. v is constant per row → one bilinear row pair per scanline.
  function rasterRect(ctx, buf, W, H, x0f, y0f, x1f, y1f, u0, v0, u1, v1) {
    const A = ctx.atlas, AW = ctx.AW, AH = ctx.AH;
    if (x1f < x0f) { let t = x0f; x0f = x1f; x1f = t; t = u0; u0 = u1; u1 = t; }
    if (y1f < y0f) { let t = y0f; y0f = y1f; y1f = t; t = v0; v0 = v1; v1 = t; }
    let uMin = Math.min(u0, u1) + 0.5, uMax = Math.max(u0, u1) - 0.5;
    let vMin = Math.min(v0, v1) + 0.5, vMax = Math.max(v0, v1) - 0.5;
    if (uMin > uMax) uMin = uMax = (uMin + uMax) / 2;
    if (vMin > vMax) vMin = vMax = (vMin + vMax) / 2;
    if (uMin < 0) uMin = 0; if (uMax > AW - 1) uMax = AW - 1;
    if (vMin < 0) vMin = 0; if (vMax > AH - 1) vMax = AH - 1;
    const minX = Math.max(0, Math.ceil(x0f)), maxX = Math.min(W - 1, Math.floor(x1f));
    const minY = Math.max(0, Math.ceil(y0f)), maxY = Math.min(H - 1, Math.floor(y1f));
    if (minX > maxX || minY > maxY) return;
    const du = x1f > x0f ? (u1 - u0) / (x1f - x0f) : 0;
    const dv = y1f > y0f ? (v1 - v0) / (y1f - y0f) : 0;

    for (let y = minY; y <= maxY; y++) {
      let vv = v0 + (y - y0f) * dv;
      if (vv < vMin) vv = vMin; else if (vv > vMax) vv = vMax;
      const yi = vv | 0, yi1 = yi + 1 < AH ? yi + 1 : yi;
      const fy = vv - yi, gy = 1 - fy;
      const rA = yi * AW * 4, rB = yi1 * AW * 4;
      let uu = u0 + (minX - x0f) * du;
      let o = (y * W + minX) * 4;
      for (let x = minX; x <= maxX; x++, o += 4, uu += du) {
        let cu = uu;
        if (cu < uMin) cu = uMin; else if (cu > uMax) cu = uMax;
        const xi = cu | 0, xi1 = xi + 1 < AW ? xi + 1 : xi;
        const fx = cu - xi, gx = 1 - fx;
        const w00 = gx * gy, w10 = fx * gy, w01 = gx * fy, w11 = fx * fy;
        const o00 = rA + xi * 4, o10 = rA + xi1 * 4, o01 = rB + xi * 4, o11 = rB + xi1 * 4;
        const sa3 = A[o00 + 3] * w00 + A[o10 + 3] * w10 + A[o01 + 3] * w01 + A[o11 + 3] * w11;
        if (sa3 <= 0.51) continue;               // sa/255 <= 0.002, as in the POC
        const ia = 1 - sa3 / 255;
        buf[o] = A[o00] * w00 + A[o10] * w10 + A[o01] * w01 + A[o11] * w11 + buf[o] * ia;
        buf[o + 1] = A[o00 + 1] * w00 + A[o10 + 1] * w10 + A[o01 + 1] * w01 + A[o11 + 1] * w11 + buf[o + 1] * ia;
        buf[o + 2] = A[o00 + 2] * w00 + A[o10 + 2] * w10 + A[o01 + 2] * w01 + A[o11 + 2] * w11 + buf[o + 2] * ia;
        buf[o + 3] = sa3 + buf[o + 3] * ia;
      }
    }
  }

  // General path: textured quad (TL,TR,BL,BR) via two triangles, each pixel
  // composited exactly once (tri-1 else tri-2), barycentrics stepped
  // incrementally across the row.
  function rasterQuad(ctx, buf, W, H,
                      ax, ay, au, av, bx, by, bu, bv,
                      cx, cy, cu, cv, dx, dy, du, dv) {
    const A = ctx.atlas, AW = ctx.AW, AH = ctx.AH;
    let uMin = Math.min(au, bu, cu, du) + 0.5, uMax = Math.max(au, bu, cu, du) - 0.5;
    let vMin = Math.min(av, bv, cv, dv) + 0.5, vMax = Math.max(av, bv, cv, dv) - 0.5;
    if (uMin > uMax) uMin = uMax = (uMin + uMax) / 2;
    if (vMin > vMax) vMin = vMax = (vMin + vMax) / 2;
    if (uMin < 0) uMin = 0; if (uMax > AW - 1) uMax = AW - 1;
    if (vMin < 0) vMin = 0; if (vMax > AH - 1) vMax = AH - 1;

    const minX = Math.max(0, Math.floor(Math.min(ax, bx, cx, dx)));
    const maxX = Math.min(W - 1, Math.ceil(Math.max(ax, bx, cx, dx)));
    const minY = Math.max(0, Math.floor(Math.min(ay, by, cy, dy)));
    const maxY = Math.min(H - 1, Math.ceil(Math.max(ay, by, cy, dy)));
    if (minX > maxX || minY > maxY) return;

    const det1 = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
    const det2 = (dy - cy) * (bx - cx) + (cx - dx) * (by - cy);
    const ok1 = Math.abs(det1) >= 1e-9, ok2 = Math.abs(det2) >= 1e-9;
    if (!ok1 && !ok2) return;
    const id1 = ok1 ? 1 / det1 : 0, id2 = ok2 ? 1 / det2 : 0;
    const t1l0x = (by - cy) * id1, t1l0y = (cx - bx) * id1;
    const t1l1x = (cy - ay) * id1, t1l1y = (ax - cx) * id1;
    const t2l0x = (dy - cy) * id2, t2l0y = (cx - dx) * id2;
    const t2l1x = (cy - by) * id2, t2l1y = (bx - cx) * id2;

    for (let y = minY; y <= maxY; y++) {
      let p1l0 = t1l0x * (minX - cx) + t1l0y * (y - cy);
      let p1l1 = t1l1x * (minX - cx) + t1l1y * (y - cy);
      let p2l0 = t2l0x * (minX - cx) + t2l0y * (y - cy);
      let p2l1 = t2l1x * (minX - cx) + t2l1y * (y - cy);
      let o = (y * W + minX) * 4;
      for (let x = minX; x <= maxX; x++, o += 4,
           p1l0 += t1l0x, p1l1 += t1l1x, p2l0 += t2l0x, p2l1 += t2l1x) {
        let fu = 0, fv = 0, hit = false;
        if (ok1) {
          const l2 = 1 - p1l0 - p1l1;
          if (p1l0 >= 0 && p1l1 >= 0 && l2 >= 0) {
            fu = p1l0 * au + p1l1 * bu + l2 * cu;
            fv = p1l0 * av + p1l1 * bv + l2 * cv;
            hit = true;
          }
        }
        if (!hit && ok2) {
          const l2 = 1 - p2l0 - p2l1;
          if (p2l0 >= 0 && p2l1 >= 0 && l2 >= 0) {
            fu = p2l0 * bu + p2l1 * du + l2 * cu;
            fv = p2l0 * bv + p2l1 * dv + l2 * cv;
            hit = true;
          }
        }
        if (!hit) continue;
        if (fu < uMin) fu = uMin; else if (fu > uMax) fu = uMax;
        if (fv < vMin) fv = vMin; else if (fv > vMax) fv = vMax;
        const x0 = fu | 0, y0 = fv | 0;
        const x1 = x0 + 1 < AW ? x0 + 1 : x0, y1 = y0 + 1 < AH ? y0 + 1 : y0;
        const fx = fu - x0, fyy = fv - y0, gx = 1 - fx, gyy = 1 - fyy;
        const w00 = gx * gyy, w10 = fx * gyy, w01 = gx * fyy, w11 = fx * fyy;
        const o00 = (y0 * AW + x0) * 4, o10 = (y0 * AW + x1) * 4;
        const o01 = (y1 * AW + x0) * 4, o11 = (y1 * AW + x1) * 4;
        const sa3 = A[o00 + 3] * w00 + A[o10 + 3] * w10 + A[o01 + 3] * w01 + A[o11 + 3] * w11;
        if (sa3 <= 0.51) continue;
        const ia = 1 - sa3 / 255;
        buf[o] = A[o00] * w00 + A[o10] * w10 + A[o01] * w01 + A[o11] * w11 + buf[o] * ia;
        buf[o + 1] = A[o00 + 1] * w00 + A[o10 + 1] * w10 + A[o01 + 1] * w01 + A[o11 + 1] * w11 + buf[o + 1] * ia;
        buf[o + 2] = A[o00 + 2] * w00 + A[o10 + 2] * w10 + A[o01 + 2] * w01 + A[o11 + 2] * w11 + buf[o + 2] * ia;
        buf[o + 3] = sa3 + buf[o + 3] * ia;
      }
    }
  }

  // Rasterize global frame f into a premultiplied float buffer covering the
  // viewport (vx,vy,vw,vh) of the canonical C×C raster. Pass `reuse` (a
  // previous return value) to avoid reallocating the buffer every frame.
  function rasterFrame(ctx, f, C, vx, vy, vw, vh, reuse) {
    const n = vw * vh * 4;
    const buf = reuse && reuse.length === n ? (reuse.fill(0), reuse) : new Float32Array(n);
    const P = projection(ctx, C);
    for (const q of ctx.lta.getFrameQuads(f)) {
      const v = q.verts;
      // Axis-aligned in both screen and UV space (the normal case for this
      // format) → rect fast path. Int fields compare exactly.
      if (v[0].y === v[1].y && v[2].y === v[3].y && v[0].x === v[2].x && v[1].x === v[3].x &&
          v[0].v === v[1].v && v[2].v === v[3].v && v[0].u === v[2].u && v[1].u === v[3].u) {
        rasterRect(ctx, buf, vw, vh,
          v[0].x * P.mx + P.bx - vx, v[0].y * P.my + P.by - vy,
          v[3].x * P.mx + P.bx - vx, v[3].y * P.my + P.by - vy,
          v[0].u * P.ku, v[0].v * P.kv, v[3].u * P.ku, v[3].v * P.kv);
      } else {
        rasterQuad(ctx, buf, vw, vh,
          v[0].x * P.mx + P.bx - vx, v[0].y * P.my + P.by - vy, v[0].u * P.ku, v[0].v * P.kv,
          v[1].x * P.mx + P.bx - vx, v[1].y * P.my + P.by - vy, v[1].u * P.ku, v[1].v * P.kv,
          v[2].x * P.mx + P.bx - vx, v[2].y * P.my + P.by - vy, v[2].u * P.ku, v[2].v * P.kv,
          v[3].x * P.mx + P.bx - vx, v[3].y * P.my + P.by - vy, v[3].u * P.ku, v[3].v * P.kv);
      }
    }
    return buf;
  }

  // Resolve the supersampled premultiplied buffer to straight-alpha ImageData:
  // box-average each ss×ss block in PREMULTIPLIED space, composite the optional
  // opaque background, then un-premultiply.
  //
  // `alphaStep` (optional, transparent output only): quantize the alpha channel
  // to that step. WebP stores the ALPH plane LOSSLESSLY — the encoder's quality
  // setting never touches it — and on clips with big soft glows/shadows (35%+
  // of pixels semi-transparent) it dominated exports (84% of the bytes at q50).
  // Colors are un-premultiplied with the TRUE alpha, so the max composite error
  // is step/2 of alpha (≤3% at step 16) — the same order as VP8's own loss.
  function resolve(buf, vw, vh, ss, bg, alphaStep) {
    const ow = (vw / ss) | 0, oh = (vh / ss) | 0;
    const img = new ImageData(ow, oh), out = img.data;
    const inv = 1 / (ss * ss);
    const astep = bg ? 0 : (alphaStep || 0);
    let oi = 0;
    for (let y = 0; y < oh; y++) for (let x = 0; x < ow; x++, oi += 4) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let dy = 0; dy < ss; dy++) {
        let p = ((y * ss + dy) * vw + x * ss) * 4;
        for (let dx = 0; dx < ss; dx++, p += 4) {
          r += buf[p]; g += buf[p + 1]; b += buf[p + 2]; a += buf[p + 3];
        }
      }
      r *= inv; g *= inv; b *= inv; a *= inv;
      if (bg) { const ia = 1 - a / 255; r += bg[0] * ia; g += bg[1] * ia; b += bg[2] * ia; a = 255; }
      if (a > 1e-4) {
        const k = 255 / a;
        let av = a;
        if (astep) {
          av = a >= 256 - astep ? 255 : a < astep ? 0 : Math.round(a / astep) * astep;
          if (!av) continue;
        }
        out[oi] = r * k; out[oi + 1] = g * k; out[oi + 2] = b * k; out[oi + 3] = av;
      }
    }
    return img;
  }

  // Screen-space content box of a clip (projected geometry of every frame +
  // pad), in canonical C×C raster coords snapped to the supersample grid.
  // NOT clamped to the canonical square: framing anchors on the neutral pose,
  // so clips that translate (walk cycles) or carry big props extend past it —
  // clamping used to crop them. rasterFrame takes any viewport, so the box
  // follows the content; only a 4×C runaway cap guards buffer size.
  function clipScreenBBox(ctx, clip, C, padOut, ss) {
    const P = projection(ctx, C);
    let minx = 1e9, maxx = -1e9, miny = 1e9, maxy = -1e9;
    for (let f = clip.startFrame; f <= clip.endFrame; f++)
      for (const q of ctx.lta.getFrameQuads(f)) for (const v of q.verts) {
        const x = v.x * P.mx + P.bx, y = v.y * P.my + P.by;
        if (x < minx) minx = x; if (x > maxx) maxx = x;
        if (y < miny) miny = y; if (y > maxy) maxy = y;
      }
    if (minx > maxx) return { x: 0, y: 0, w: C, h: C };
    const pad = padOut * ss, lim = 4 * C;
    let x0 = Math.max(-lim, Math.floor(minx) - pad), y0 = Math.max(-lim, Math.floor(miny) - pad);
    let x1 = Math.min(lim, Math.ceil(maxx) + pad), y1 = Math.min(lim, Math.ceil(maxy) + pad);
    x0 = Math.floor(x0 / ss) * ss; y0 = Math.floor(y0 / ss) * ss;
    x1 = Math.ceil(x1 / ss) * ss; y1 = Math.ceil(y1 / ss) * ss;
    if (x1 <= x0 || y1 <= y0) return { x: 0, y: 0, w: C, h: C };
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }

  // Content box of ONE frame as a sub-rect of the clip viewport `vp`, in
  // vp-RELATIVE raster coords, snapped outward to a 2·ss grid so the rect's
  // origin lands on EVEN output pixels (animated-WebP ANMF stores offsets /2).
  // Empty frames get a minimal 2·ss square. Consumers encode each frame at its
  // own rect instead of the full union canvas — on clips that translate, the
  // union canvas is mostly empty margin on every individual frame.
  function frameScreenBBox(ctx, f, C, vp, padOut, ss) {
    const P = projection(ctx, C);
    let minx = 1e9, maxx = -1e9, miny = 1e9, maxy = -1e9;
    for (const q of ctx.lta.getFrameQuads(f)) for (const v of q.verts) {
      const x = v.x * P.mx + P.bx, y = v.y * P.my + P.by;
      if (x < minx) minx = x; if (x > maxx) maxx = x;
      if (y < miny) miny = y; if (y > maxy) maxy = y;
    }
    const g = 2 * ss;
    if (minx > maxx) return { x: 0, y: 0, w: g, h: g };
    const pad = padOut * ss;
    let x0 = Math.max(0, Math.floor((minx - pad - vp.x) / g) * g);
    let y0 = Math.max(0, Math.floor((miny - pad - vp.y) / g) * g);
    let x1 = Math.min(vp.w, Math.ceil((maxx + pad - vp.x) / g) * g);
    let y1 = Math.min(vp.h, Math.ceil((maxy + pad - vp.y) / g) * g);
    if (x1 - x0 < g) { x0 = Math.max(0, Math.min(x0, vp.w - g)); x1 = x0 + g; }
    if (y1 - y0 < g) { y0 = Math.max(0, Math.min(y0, vp.h - g)); y1 = y0 + g; }
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }

  // Byte-exact changed region between two same-size resolved frames (RGBA
  // ImageData), in output px snapped OUTWARD to even coords (ANMF offsets are
  // stored /2). Returns null when identical. Static content re-emits identical
  // quads every frame and rasterizes byte-identically, so diffing pixels finds
  // the true change region — far smaller than the geometry boxes.
  function diffRect(aImg, bImg, w, h) {
    const A = new Uint32Array(aImg.data.buffer, aImg.data.byteOffset, w * h);
    const B = new Uint32Array(bImg.data.buffer, bImg.data.byteOffset, w * h);
    let minx = w, maxx = -1, miny = -1, maxy = -1;
    for (let y = 0; y < h; y++) {
      const row = y * w;
      let x = 0;
      while (x < w && A[row + x] === B[row + x]) x++;
      if (x === w) continue;
      if (miny < 0) miny = y;
      maxy = y;
      if (x < minx) minx = x;
      let e = w - 1;
      while (e > x && A[row + e] === B[row + e]) e--;
      if (e > maxx) maxx = e;
    }
    if (maxy < 0) return null;
    const x0 = minx & ~1, y0 = miny & ~1;
    const x1 = Math.min(w, (maxx + 2) & ~1), y1 = Math.min(h, (maxy + 2) & ~1);
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }

  // Rectangular copy out of an ImageData (row-wise typed-array copies).
  function cropImageData(img, x, y, w, h) {
    const out = new ImageData(w, h), src = img.data, W = img.width;
    for (let row = 0; row < h; row++) {
      const s = ((y + row) * W + x) * 4;
      out.data.set(src.subarray(s, s + w * 4), row * w * 4);
    }
    return out;
  }

  // At a 512px base render, measure (atlas texels / screen px) for every quad of
  // EVERY clip (not just the framing reference: a close-up clip can sample a
  // denser tile than the idle pose, and it would export soft otherwise); the
  // "native" size scales the canvas so that ratio hits 1:1 — one texel per pixel.
  // The target ratio is the area-weighted 99th PERCENTILE, not the max: real
  // files carry degenerate slivers and outlier tiles (observed max/typical of
  // 15×–1500×) that would otherwise inflate the whole canvas with upscaled
  // pixels. p99 keeps essentially all content un-downsampled. [128, 4096]×32.
  function computeNativeSize(ctx) {
    const P = projection(ctx, 512);
    const samples = [];              // { r: texels per screen px, a: screen area }
    for (const clip of ctx.lta.clips)
      for (let f = clip.startFrame; f <= clip.endFrame; f++)
        for (const q of ctx.lta.getFrameQuads(f)) {
          const v = q.verts;
          const scrW = Math.abs((v[1].x - v[0].x) * P.mx), texW = Math.abs(v[1].u - v[0].u) * P.ku;
          const scrH = Math.abs((v[2].y - v[0].y) * P.my), texH = Math.abs(v[2].v - v[0].v) * P.kv;
          if (scrW > 1e-3 && scrH > 1e-3 && texW > 0 && texH > 0)
            samples.push({ r: Math.max(texW / scrW, texH / scrH), a: scrW * scrH });
        }
    if (!samples.length) return 512;
    samples.sort((x, y) => x.r - y.r);
    const total = samples.reduce((s, x) => s + x.a, 0);
    let acc = 0, ratio = samples[samples.length - 1].r;
    for (const s of samples) { acc += s.a; if (acc >= total * 0.99) { ratio = s.r; break; } }
    return Math.min(4096, Math.max(128, Math.round(512 * ratio / 32) * 32));
  }

  return { makeContext, projection, rasterFrame, resolve, clipScreenBBox, frameScreenBBox,
           diffRect, cropImageData, computeNativeSize };
})();

if (typeof module !== "undefined" && module.exports) module.exports = RenderCore;
