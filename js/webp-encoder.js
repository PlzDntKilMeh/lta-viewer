// Handle for the libwebp WASM encoder — the project's only runtime dependency,
// imported straight from jsDelivr, pinned at @jsquash/webp 1.5.0 (jamsinclair/
// jSquash, repackaged from GoogleChromeLabs/squoosh — Apache-2.0). Nothing is
// vendored or patched: the package is stock ESM, so dynamic import() loads it
// as-is, and the Emscripten glue then fetches its own .wasm from the same CDN
// path (jsDelivr sends CORS headers). The export workers import the same URL,
// which lands in the HTTP cache after the first load.
//
// Why a real encoder at all: canvas.toBlob gives no control over WebP's alpha
// plane, which is encoded LOSSLESSLY and ignores the quality setting — on
// alpha-heavy clips it dominated exports. libwebp exposes alpha_quality (lossy
// alpha), and its quality 100 is still lossy (no accidental-lossless trap).
// If the CDN is unreachable, callers fall back to the canvas.toBlob path.
"use strict";

const WebpEnc = (() => {
  const CDN = "https://cdn.jsdelivr.net/npm/@jsquash/webp@1.5.0/codec/enc/webp_enc.js";
  let modPromise = null;

  // Full WebPConfig object — Embind requires EVERY field present. Defaults from
  // @jsquash/webp meta.js (== struct WebPConfig defaults in libwebp encode.h).
  function options(quality, alphaQuality) {
    return {
      quality, alpha_quality: alphaQuality,
      target_size: 0, target_PSNR: 0, method: 4,
      sns_strength: 50, filter_strength: 60, filter_sharpness: 0, filter_type: 1,
      partitions: 0, segments: 4, pass: 1, show_compressed: 0, preprocessing: 0,
      autofilter: 0, partition_limit: 0, alpha_compression: 1, alpha_filtering: 1,
      lossless: 0, exact: 0, image_hint: 0, emulate_jpeg_size: 0, thread_level: 0,
      low_memory: 0, near_lossless: 100, use_delta_palette: 0, use_sharp_yuv: 0,
    };
  }

  // Resolves to the initialized module (with .encode) or null if unavailable.
  function load() {
    if (!modPromise) modPromise = import(CDN).then(m => m.default()).catch(() => null);
    return modPromise;
  }

  return { CDN, options, load };
})();
