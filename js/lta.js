// Parser for the game's .lta skeletal-animation format.
// Source: https://github.com/PlzDntKilMeh/lta-viewer
// Reversed from libfg.so (LTAAnimation_ctor_parse 0x1a87ad0 / LTAAnimationSprite_draw
// 0x1a90ff8) plus empirical analysis; the format is documented in the README
// ("Format notes"). FULLY MAPPED: header + clip table (incl. per-axis position scale &
// canonical bounds) + frame table (indexes the INDEX buffer) + vertex/index pool.
// Playback is 1:1 with the engine (premultiplied-alpha + bilinear + over-compositing;
// the port lives in js/render-core.js).
//
// Per-clip `bounds` floats: [0..3] = canonical [minX,minY,width,height] (world units);
// [6],[7] = per-axis int16->world POSITION scale (world_x=x*[6], world_y=y*[7]); these are
// constant per file. Consumers must apply [6],[7] or non-square characters get distorted.
//
// Works in Node (pass a Buffer/Uint8Array) and the browser (pass a Uint8Array from
// fetch().arrayBuffer()). No dependencies.

function parseLta(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let o = 0;
  const u8 = () => b[o++];
  const u16 = () => { const v = dv.getUint16(o, true); o += 2; return v; };
  const u32 = () => { const v = dv.getUint32(o, true); o += 4; return v; };
  const f32 = () => { const v = dv.getFloat32(o, true); o += 4; return v; };
  const str = () => { const n = u8(); let s = ""; for (let i = 0; i < n; i++) s += String.fromCharCode(b[o++]); return s; };

  const magic = String.fromCharCode(b[0], b[1], b[2]);
  if (magic !== "LTA") throw new Error("not an LTA file (magic=" + magic + ")");
  const version = b[3];

  // TWO format versions exist in the wild (FG:QfS CDN: 8861 v1 + 1333 v4; Futurama:WoT ships
  // both plus v4 flag variants). Reversed 2026-06-29 from 50speter_action1_007 (v4), corrected
  // 2026-07-02 against the Futurama v4 files (X10001 flags=0x11, HF0001 flags=0x10):
  //   field        v1                     v4
  //   header       20 B (A@4,C@8,D@12,    21 B: u8 FLAGS@4, then A@5,B@7,C@9,D@13,
  //                nClips@16)             nClips@17  (clip table @21)
  //   clip floats  8                      9, +1 more when flags&0x10 — the extra f32 is a
  //                                       per-clip movement speed (non-zero on walk clips)
  //   pool lead    none                   u16 (== vertex count C)
  //   vertex       8 B (x,y,u,v i16)      flags&0x01 ? 10 B (x,y,u,v i16 + trailing u16 id)
  //                                                  : 8 B (x,y,u,v i16, as v1)
  // Shared: C = vertex count, D = max index (index-buffer length); frame table = A×(u32,u32)
  // ranges into the u16 index buffer; pool = [lead][verts][indices]; quad walk is the SAME
  // for both versions: groups of 6 [a,a,b,c,d,d], verts at idx{k,k+2,k+3,k+4}. UVs are
  // normalised (val/32768). (The earlier v4 model — no pool lead, leading vertex id, strip
  // phase +1 — described byte-identical vertex fields but mis-phased the index walk, whose
  // end guard then dropped the LAST quad of every frame.)
  // The clip-float count is chosen by VALIDATION, not by trusting the flag byte: a candidate
  // layout is accepted only if the frame table's max index equals D and the vertex+index
  // pool then exactly fills the file (≤4 B pad) — a wrong count shreds both checks.
  const V4 = version >= 4;
  if (version !== 1 && version !== 4) throw new Error("unsupported LTA version " + version);
  const L = V4
    ? { hdrA: 5, hdrC: 9, hdrD: 13, hdrN: 17, clipFloats: 9, vtxStride: (b[4] & 1) ? 10 : 8, poolLead: 2 }
    : { hdrA: 4, hdrC: 8, hdrD: 12, hdrN: 16, clipFloats: 8, vtxStride: 8, poolLead: 0 };

  const header = {
    magic, version,
    A_frameCount: dv.getUint16(L.hdrA, true),
    C: dv.getUint32(L.hdrC, true),     // = vertex count
    D_poolCount: dv.getUint32(L.hdrD, true), // = max index (index-buffer length)
  };
  const numClips = dv.getUint16(L.hdrN, true);

  // Per clip: u8 nameLen + name + [u8 kind, u8 flag, u16 startFrame, u16 endFrame, u16 extra]
  // + clipFloats × f32, then the frame table: exactly A_frameCount entries of
  // (startIdx, endIdx) u32 into the index buffer. endFrame is u16 (deco anims set the
  // following `extra`!=0 — reading endFrame as u32 folded it in → endFrame ≈ 2.6e9 → the
  // player's bbox loop froze the tab). bounds[6],[7] = per-axis int16→world position scale.
  function parseClipsAndFrames(clipFloats) {
    o = L.hdrN + 4; // skip nClips(u16) + reserved(u16) → clip table (offset 20 in v1, 21 in v4)
    const clips = [];
    for (let i = 0; i < numClips; i++) {
      if (o >= b.length || o + 1 + b[o] + 8 + clipFloats * 4 > b.length) return null;
      const name = str().replace(/\0+$/g, "");
      const kind = u8();
      const flag = u8();
      const startFrame = u16();
      const endFrame = u16();
      const extra = u16();
      const f = [];
      for (let k = 0; k < clipFloats; k++) f.push(f32());
      // Defensive: clamp to the real frame range so a malformed clip can never drive a
      // multi-billion-iteration loop in the player.
      const maxF = Math.max(0, header.A_frameCount - 1);
      const sf = Math.min(Math.max(startFrame, 0), maxF), ef = Math.min(Math.max(endFrame, sf), maxF);
      clips.push({ name, kind, flag, extra, startFrame: sf, endFrame: ef, frameCount: ef - sf + 1, bounds: f });
    }
    const frames = [];
    for (let i = 0; i < header.A_frameCount && o + 8 <= b.length; i++) {
      const start = u32(), end = u32();
      frames.push({ start, end, count: end - start });
    }
    const frameTableEnd = o;
    const maxEnd = frames.reduce((m, f) => Math.max(m, f.end), 0);
    const slack = b.length - frameTableEnd -
                  (L.poolLead + header.C * L.vtxStride + header.D_poolCount * 2);
    const valid = frames.length === header.A_frameCount &&
                  maxEnd === header.D_poolCount && slack >= 0 && slack <= 4;
    return { clips, frames, frameTableEnd, maxEnd, valid };
  }

  // Candidate clip-float counts, flag-byte-preferred order; first VALIDATED layout wins,
  // else fall back to the first candidate (matches the pre-variant behavior).
  const flags = V4 ? b[4] : 0;
  const candidates = V4 ? ((flags & 0x10) ? [10, 9] : [9, 10]) : [L.clipFloats];
  let parsed = null;
  for (const cf of candidates) {
    const p = parseClipsAndFrames(cf);
    if (p && p.valid) { parsed = p; break; }
  }
  if (!parsed) parsed = parseClipsAndFrames(candidates[0]);
  if (!parsed) throw new Error("clip table runs past end of file");
  const { clips, frames, frameTableEnd, maxEnd } = parsed;
  clips.sort((a, c) => a.startFrame - c.startFrame);

  // POOL = [ vertex buffer ][ index buffer ]. The frame (start,end) indexes the INDEX buffer
  // (u16, triangle-strip order, 6 per quad). Each frame is a COMPLETE pose (no accumulation).
  // Prefer header C for the vertex count (exact); fall back to computing it from the pool
  // size if C looks wrong for the file.
  let vertCount = header.C;
  const poolBytes = b.length - frameTableEnd;
  const VTX = frameTableEnd + L.poolLead;      // v4: skip the pool's leading u16 (== C)
  if (!(vertCount > 0 && VTX + vertCount * L.vtxStride + maxEnd * 2 <= b.length + 4)) {
    vertCount = Math.floor((poolBytes - L.poolLead - maxEnd * 2) / L.vtxStride);
  }
  const IDX = VTX + vertCount * L.vtxStride;
  function vertex(i) {
    const p = VTX + i * L.vtxStride;           // x,y,u,v at +0; v4 stride-10 has a trailing u16 id
    return { x: dv.getInt16(p, true), y: dv.getInt16(p + 2, true), u: dv.getInt16(p + 4, true), v: dv.getInt16(p + 6, true) };
  }
  const index = (i) => dv.getUint16(IDX + i * 2, true);

  // Identity key for a frame's geometry: the vertex pool is static, so two frames whose
  // index-buffer ranges hold identical bytes render identically. Held poses repeat heavily —
  // consumers use this to dedup render work and run-length-collapse export frames.
  const _keyCache = new Map();
  function frameKey(frameIndex) {
    let key = _keyCache.get(frameIndex);
    if (key !== undefined) return key;
    const fr = frames[frameIndex];
    if (!fr) return "";
    const s = IDX + fr.start * 2, e = Math.min(IDX + Math.min(fr.end, maxEnd) * 2, b.length);
    // two FNV-1a passes with different seeds over the range bytes
    let h1 = 0x811c9dc5, h2 = 0xcbf29ce4;
    for (let i = s; i < e; i++) {
      h1 = Math.imul(h1 ^ b[i], 0x01000193);
      h2 = Math.imul(h2 ^ b[i], 0x01000197);
    }
    key = (fr.end - fr.start) + ":" + (h1 >>> 0).toString(36) + ":" + (h2 >>> 0).toString(36);
    _keyCache.set(frameIndex, key);
    return key;
  }

  // Quads for a frame: walk its index range in groups of 6 (one quad each, degenerate-strip
  // pattern [a,a,b,c,d,d]). The 4 distinct vertices [TL,TR,BL,BR] are at idx{k,k+2,k+3,k+4};
  // same walk for v1 and v4.
  function getFrameQuads(frameIndex) {
    const fr = frames[frameIndex];
    if (!fr) return [];
    const quads = [];
    for (let k = fr.start; k + 6 <= fr.end && k + 4 < maxEnd; k += 6) {
      quads.push({ verts: [vertex(index(k)), vertex(index(k + 2)), vertex(index(k + 3)), vertex(index(k + 4))] });
    }
    return quads;
  }

  return {
    header,
    clips,
    frames,
    frameTableEnd,
    vertCount,
    indexCount: maxEnd,
    poolByteLength: poolBytes,
    raw: b,
    vertex,
    index,
    getFrameQuads,
    frameKey,
  };
}

if (typeof module !== "undefined" && module.exports) module.exports = { parseLta };
if (typeof window !== "undefined") window.parseLta = parseLta;
