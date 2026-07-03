// Animated-WebP muxer, zero dependencies.
//
// The browser can already ENCODE single WebP images (canvas.toBlob("image/webp")),
// but has no API for ANIMATED WebP. The container is just RIFF, though: an animation
// is  RIFF/WEBP [ VP8X, ANIM, ANMF×N ]  where each ANMF wraps the same ALPH/VP8/VP8L
// payload chunks a single-image file uses. So we encode every frame with the browser,
// unwrap its payload chunks, and re-wrap them into one animation — no re-encoding,
// no WASM. Spec: https://developers.google.com/speed/webp/docs/riff_container
"use strict";

const WebpMux = (() => {

  function u24(v) { return [v & 255, (v >> 8) & 255, (v >> 16) & 255]; }
  function u32(v) { return [v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >>> 24) & 255]; }
  function fourcc(s) { return [s.charCodeAt(0), s.charCodeAt(1), s.charCodeAt(2), s.charCodeAt(3)]; }

  // A complete chunk: fourcc + u32 size + payload + pad byte if the size is odd.
  function chunk(tag, payload) {
    const out = new Uint8Array(8 + payload.length + (payload.length & 1));
    out.set(fourcc(tag), 0);
    out.set(u32(payload.length), 4);
    out.set(payload, 8);
    return out;
  }

  // Pull the image payload chunks out of one single-image .webp (as produced by
  // canvas.toBlob). Handles all three shapes the encoder may emit: simple lossy
  // ("VP8 "), simple lossless ("VP8L"), and extended (VP8X [+ALPH] +VP8).
  function extractFrame(bytes) {
    if (bytes.length < 20 ||
        String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) !== "RIFF" ||
        String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]) !== "WEBP")
      throw new Error("frame is not a WebP file");
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let o = 12, alph = null, img = null, imgTag = null;
    while (o + 8 <= bytes.length) {
      const tag = String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
      const size = dv.getUint32(o + 4, true);
      const payload = bytes.subarray(o + 8, o + 8 + size);
      if (tag === "ALPH") alph = payload;
      else if (tag === "VP8 " || tag === "VP8L") { img = payload; imgTag = tag; }
      o += 8 + size + (size & 1);
    }
    if (!img) throw new Error("no VP8/VP8L bitstream in frame");
    return { alph, img, imgTag, hasAlpha: !!alph || imgTag === "VP8L" };
  }

  // frames: [{ bytes: Uint8Array (a single-image .webp), durationMs,
  //            x?, y?, w?, h? }] — optional per-frame sub-rect in canvas px
  // (x/y MUST be even; ANMF stores them /2). Omitted = full canvas.
  // Returns the animated .webp as a Uint8Array. Loops forever; every frame is
  // no-blend + no-dispose, so a sub-rect frame REPLACES only its own rectangle
  // and the rest of the canvas persists. For that to be correct the CALLER must
  // make frame 0 full-canvas and give each later frame a rect covering the
  // previous frame's content too (union of adjacent bboxes) — then the persisted
  // pixels outside the rect are always identical to the current full frame's.
  function mux(frames, width, height) {
    const parts = [];
    let hasAlpha = false;
    for (const f of frames) {
      const { alph, img, imgTag, hasAlpha: a } = extractFrame(f.bytes);
      hasAlpha = hasAlpha || a;
      const data = [];
      if (alph) data.push(chunk("ALPH", alph));
      data.push(chunk(imgTag, img));
      const dataLen = data.reduce((n, c) => n + c.length, 0);
      // ANMF payload: 16-byte frame header, then the payload chunks.
      const anmf = new Uint8Array(16 + dataLen);
      anmf.set(u24((f.x || 0) >> 1), 0);              // frame X / 2
      anmf.set(u24((f.y || 0) >> 1), 3);              // frame Y / 2
      anmf.set(u24((f.w || width) - 1), 6);
      anmf.set(u24((f.h || height) - 1), 9);
      anmf.set(u24(Math.max(1, Math.round(f.durationMs))), 12);
      anmf[15] = 0x02;                                // no-blend, keep (no dispose)
      let p = 16;
      for (const c of data) { anmf.set(c, p); p += c.length; }
      parts.push(chunk("ANMF", anmf));
    }

    const vp8x = new Uint8Array(10);
    vp8x[0] = 0x02 | (hasAlpha ? 0x10 : 0);           // animation + alpha flags
    vp8x.set(u24(width - 1), 4);
    vp8x.set(u24(height - 1), 7);
    parts.unshift(chunk("ANIM", new Uint8Array([0, 0, 0, 0, 0, 0])));  // bg RGBA0, loop ∞
    parts.unshift(chunk("VP8X", vp8x));

    const body = parts.reduce((n, c) => n + c.length, 0);
    const out = new Uint8Array(12 + body);
    out.set(fourcc("RIFF"), 0);
    out.set(u32(4 + body), 4);
    out.set(fourcc("WEBP"), 8);
    let p = 12;
    for (const c of parts) { out.set(c, p); p += c.length; }
    return out;
  }

  return { mux, extractFrame };
})();

if (typeof module !== "undefined" && module.exports) module.exports = WebpMux;
