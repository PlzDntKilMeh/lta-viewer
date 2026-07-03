// Export worker: renders + WebP-encodes frames off the main thread. app.js
// spawns one per core (roughly), so rendering AND encoding — the two dominant
// export costs — run in parallel. Each worker owns a private copy of the
// parsed .lta and the premultiplied atlas; frames are encoded with libwebp
// (imported from the CDN URL in the init message — see js/webp-encoder.js;
// hits the HTTP cache after the page's own load) or, if that fails,
// OffscreenCanvas.convertToBlob.
"use strict";

importScripts("lta.js", "render-core.js");

let ctx = null, C = 0, vp = null, ss = 2, bg = null, quality = 0.92, alphaStep = 0;
let canvas = null, c2d = null, bufA = null, bufB = null;
let wasm = null, webpOptions = null;   // libwebp module + full WebPConfig, when available

onmessage = async e => {
  const m = e.data;
  try {
    if (m.type === "init") {
      const lta = parseLta(new Uint8Array(m.ltaBytes));
      ctx = RenderCore.makeContext({
        lta, atlas: m.atlas, AW: m.AW, AH: m.AH,
        box: m.box, posX: m.posX, posY: m.posY,
      });
      C = m.C; vp = m.vp; ss = m.ss; bg = m.bg; quality = m.quality; alphaStep = m.alphaStep;
      if (m.webpOptions) {
        try { wasm = await (await import(m.webpModuleUrl)).default(); }
        catch (err) { wasm = null; }   // fall back to canvas encoding
        webpOptions = m.webpOptions;
      }
      postMessage({ type: "ready", encoder: wasm ? "libwebp" : "canvas" });
    } else if (m.type === "frame") {
      // m.r = this frame's geometry sub-rect of the clip viewport (raster px,
      // vp-relative). When m.pf (the previous frame index) is given, render
      // that frame over the SAME region and pixel-diff: static content emits
      // identical quads every frame and rasterizes byte-identically, so only
      // the truly changed rectangle gets encoded and stored.
      const r = m.r, ow = r.w / ss, oh = r.h / ss;
      bufB = RenderCore.rasterFrame(ctx, m.f, C, vp.x + r.x, vp.y + r.y, r.w, r.h, bufB);
      let img = RenderCore.resolve(bufB, r.w, r.h, ss, bg, alphaStep);
      let rx = r.x / ss, ry = r.y / ss;
      if (m.pf !== undefined) {
        bufA = RenderCore.rasterFrame(ctx, m.pf, C, vp.x + r.x, vp.y + r.y, r.w, r.h, bufA);
        const prev = RenderCore.resolve(bufA, r.w, r.h, ss, bg, alphaStep);
        // identical frames (possible after alpha quantization) → 2×2 no-op repaint
        const d = RenderCore.diffRect(img, prev, ow, oh) || { x: 0, y: 0, w: 2, h: 2 };
        img = RenderCore.cropImageData(img, d.x, d.y, d.w, d.h);
        rx += d.x; ry += d.y;
      }
      let bytes, ok;
      if (wasm) {
        const res = wasm.encode(img.data, img.width, img.height, webpOptions);
        ok = !!res;
        bytes = !ok ? new ArrayBuffer(0)
          : (res.byteOffset === 0 && res.byteLength === res.buffer.byteLength)
            ? res.buffer : res.slice().buffer;
      } else {
        if (!canvas || canvas.width !== img.width || canvas.height !== img.height) {
          canvas = new OffscreenCanvas(img.width, img.height);
          c2d = canvas.getContext("2d");
        }
        c2d.putImageData(img, 0, 0);
        const blob = await canvas.convertToBlob({ type: "image/webp", quality });
        ok = blob.type === "image/webp";
        bytes = await blob.arrayBuffer();
      }
      postMessage({ type: "frame", i: m.i, ok, bytes,
                    x: rx, y: ry, w: img.width, h: img.height }, [bytes]);
    }
  } catch (err) {
    postMessage({ type: "error", message: err.message });
  }
};
