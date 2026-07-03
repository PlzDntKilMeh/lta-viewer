// Software ASTC LDR decoder (2D blocks), plus the cocos2d ".ccz" wrapper parser.
//
// Ported from the ARM astc-encoder reference implementation
// (github.com/ARM-software/astc-encoder, Apache-2.0): block-mode decode, BISE
// integer-sequence decode, color/weight unquantization, partition hash, weight
// infill and sRGB interpolation all follow that code exactly, using the tables
// in astc-tables.js (machine-extracted from the same sources). Output is verified
// byte-exact against the reference decoder — see the repo README.
//
// Only what game textures need is implemented: LDR profile, 2D block sizes.
// HDR endpoint modes and malformed blocks decode to the spec error color (magenta).
"use strict";

const AstcDecoder = (() => {
  const T = typeof ASTC_TABLES !== "undefined" ? ASTC_TABLES : require("./astc-tables.js");

  // bits/trits/quints per quant level QUANT_2..QUANT_256
  const BTQ = [
    [1, 0, 0], [0, 1, 0], [2, 0, 0], [0, 0, 1], [1, 1, 0], [3, 0, 0],
    [1, 0, 1], [2, 1, 0], [4, 0, 0], [2, 0, 1], [3, 1, 0], [5, 0, 0],
    [3, 0, 1], [4, 1, 0], [6, 0, 0], [4, 0, 1], [5, 1, 0], [7, 0, 0],
    [5, 0, 1], [6, 1, 0], [8, 0, 0],
  ];
  // ISE sequence size: (scale * count + divisor - 1) / divisor, divisor = (d << 1) + 1
  const ISE_SIZE = [
    [1, 0], [8, 2], [2, 0], [7, 1], [13, 2], [3, 0], [10, 1], [18, 2],
    [4, 0], [13, 1], [23, 2], [5, 0], [16, 1], [28, 2], [6, 0], [19, 1],
    [33, 2], [7, 0], [22, 1], [38, 2], [8, 0],
  ];
  const QUANT_6 = 4;                     // enum index of QUANT_6
  const PARTITION_INDEX_BITS = 10;

  function iseBitcount(count, quantLevel) {
    if (quantLevel >= ISE_SIZE.length || quantLevel < 0) return 1024;
    const [scale, d] = ISE_SIZE[quantLevel];
    const divisor = (d << 1) + 1;
    return Math.floor((scale * count + divisor - 1) / divisor);
  }

  function readBits(buf, bitcount, bitoffset) {
    const mask = (1 << bitcount) - 1;
    const byte = bitoffset >> 3;
    const shift = bitoffset & 7;
    let value = buf[byte] | ((buf[byte + 1] || 0) << 8);
    return (value >> shift) & mask;
  }

  function bitrev8(p) {
    p = ((p & 0x0F) << 4) | ((p >> 4) & 0x0F);
    p = ((p & 0x33) << 2) | ((p >> 2) & 0x33);
    p = ((p & 0x55) << 1) | ((p >> 1) & 0x55);
    return p;
  }

  // Bounded Integer Sequence Encoding decode (astcenc decode_ise)
  function decodeISE(quantLevel, count, buf, bitOffset, out) {
    const [bits, trits, quints] = BTQ[quantLevel];
    const tqBlocks = new Uint8Array(22);
    let lcounter = 0, hcounter = 0;
    for (let i = 0; i < count; i++) {
      out[i] = readBits(buf, bits, bitOffset);
      bitOffset += bits;
      if (trits) {
        const bitsToRead = [2, 2, 1, 2, 1], blockShift = [0, 2, 4, 5, 7];
        const nextL = [1, 2, 3, 4, 0], hIncr = [0, 0, 0, 0, 1];
        tqBlocks[hcounter] |= readBits(buf, bitsToRead[lcounter], bitOffset) << blockShift[lcounter];
        bitOffset += bitsToRead[lcounter];
        hcounter += hIncr[lcounter];
        lcounter = nextL[lcounter];
      }
      if (quints) {
        const bitsToRead = [3, 2, 2], blockShift = [0, 3, 5];
        const nextL = [1, 2, 0], hIncr = [0, 0, 1];
        tqBlocks[hcounter] |= readBits(buf, bitsToRead[lcounter], bitOffset) << blockShift[lcounter];
        bitOffset += bitsToRead[lcounter];
        hcounter += hIncr[lcounter];
        lcounter = nextL[lcounter];
      }
    }
    if (trits) {
      const blocks = Math.floor((count + 4) / 5);
      for (let i = 0; i < blocks; i++) {
        const t = tqBlocks[i] * 5;
        for (let j = 0; j < 5; j++) {
          const k = 5 * i + j;
          if (k < count) out[k] |= T.TRITS[t + j] << bits;
        }
      }
    }
    if (quints) {
      const blocks = Math.floor((count + 2) / 3);
      for (let i = 0; i < blocks; i++) {
        const q = tqBlocks[i] * 3;
        for (let j = 0; j < 3; j++) {
          const k = 3 * i + j;
          if (k < count) out[k] |= T.QUINTS[q + j] << bits;
        }
      }
    }
  }

  // astcenc decode_block_mode_2d → {wx, wy, dual, quant, weightBits} or null
  function decodeBlockMode2d(mode) {
    let baseQuant = (mode >> 4) & 1;
    let H = (mode >> 9) & 1;
    let D = (mode >> 10) & 1;
    const A = (mode >> 5) & 3;
    let wx = 0, wy = 0;
    if ((mode & 3) !== 0) {
      baseQuant |= (mode & 3) << 1;
      let B = (mode >> 7) & 3;
      switch ((mode >> 2) & 3) {
        case 0: wx = B + 4; wy = A + 2; break;
        case 1: wx = B + 8; wy = A + 2; break;
        case 2: wx = A + 2; wy = B + 8; break;
        case 3:
          B &= 1;
          if (mode & 0x100) { wx = B + 2; wy = A + 2; }
          else { wx = A + 2; wy = B + 6; }
          break;
      }
    } else {
      baseQuant |= ((mode >> 2) & 3) << 1;
      if (((mode >> 2) & 3) === 0) return null;
      const B = (mode >> 9) & 3;
      switch ((mode >> 7) & 3) {
        case 0: wx = 12; wy = A + 2; break;
        case 1: wx = A + 2; wy = 12; break;
        case 2: wx = A + 6; wy = B + 6; D = 0; H = 0; break;
        case 3:
          switch ((mode >> 5) & 3) {
            case 0: wx = 6; wy = 10; break;
            case 1: wx = 10; wy = 6; break;
            default: return null;
          }
          break;
      }
    }
    const weightCount = wx * wy * (D + 1);
    const quant = (baseQuant - 2) + 6 * H;
    const weightBits = iseBitcount(weightCount, quant);
    if (weightCount > 64 || weightBits < 24 || weightBits > 96) return null;
    return { wx, wy, dual: D !== 0, quant, weightBits };
  }

  // astcenc hash52 + select_partition
  function hash52(v) {
    v = (v ^ (v >>> 15)) >>> 0;
    v = Math.imul(v, 0xEEDE0891) >>> 0;
    v = (v ^ (v >>> 5)) >>> 0;
    v = (v + (v << 16)) >>> 0;
    v = (v ^ (v >>> 7)) >>> 0;
    v = (v ^ (v >>> 3)) >>> 0;
    v = (v ^ (v << 6)) >>> 0;
    v = (v ^ (v >>> 17)) >>> 0;
    return v;
  }
  function selectPartition(seed, x, y, partitionCount, smallBlock) {
    if (smallBlock) { x <<= 1; y <<= 1; }
    seed += (partitionCount - 1) * 1024;
    const rnum = hash52(seed >>> 0);
    let s1 = (rnum & 0xF) ** 2, s2 = ((rnum >>> 4) & 0xF) ** 2;
    let s3 = ((rnum >>> 8) & 0xF) ** 2, s4 = ((rnum >>> 12) & 0xF) ** 2;
    let s5 = ((rnum >>> 16) & 0xF) ** 2, s6 = ((rnum >>> 20) & 0xF) ** 2;
    let s7 = ((rnum >>> 24) & 0xF) ** 2, s8 = ((rnum >>> 28) & 0xF) ** 2;
    let sh1, sh2;
    if (seed & 1) { sh1 = (seed & 2) ? 4 : 5; sh2 = (partitionCount === 3) ? 6 : 5; }
    else { sh1 = (partitionCount === 3) ? 6 : 5; sh2 = (seed & 2) ? 4 : 5; }
    s1 >>= sh1; s2 >>= sh2; s3 >>= sh1; s4 >>= sh2;
    s5 >>= sh1; s6 >>= sh2; s7 >>= sh1; s8 >>= sh2;
    let a = (s1 * x + s2 * y + (rnum >>> 14)) & 0x3F;
    let b = (s3 * x + s4 * y + (rnum >>> 10)) & 0x3F;
    let c = partitionCount <= 2 ? 0 : (s5 * x + s6 * y + (rnum >>> 6)) & 0x3F;
    let d = partitionCount <= 3 ? 0 : (s7 * x + s8 * y + (rnum >>> 2)) & 0x3F;
    if (a >= b && a >= c && a >= d) return 0;
    if (b >= c && b >= d) return 1;
    if (c >= d) return 2;
    return 3;
  }

  // ── LDR color endpoint unquantization (astcenc_color_unquantize.cpp) ──
  const clamp255 = v => v < 0 ? 0 : v > 255 ? 255 : v;

  function bitTransferSigned(a, b) {   // a = deltas, b = base; both int[4], in place
    for (let i = 0; i < 4; i++) {
      b[i] = (b[i] >> 1) | (a[i] & 0x80);
      a[i] = (a[i] >> 1) & 0x3F;
      if (a[i] & 0x20) a[i] -= 0x40;
    }
  }
  function uncontract(c) {             // blue-uncontract r,g in place
    c[0] = (c[0] + c[2]) >> 1;
    c[1] = (c[1] + c[2]) >> 1;
  }

  // Returns [e0, e1] (int[4] each, 0..255) or null for HDR/invalid formats.
  function unpackEndpoints(format, v) {
    let e0, e1;
    switch (format) {
      case 0:   // luminance direct
        e0 = [v[0], v[0], v[0], 255]; e1 = [v[1], v[1], v[1], 255];
        break;
      case 1: { // luminance delta
        const l0 = (v[0] >> 2) | (v[1] & 0xC0);
        const l1 = Math.min(l0 + (v[1] & 0x3F), 255);
        e0 = [l0, l0, l0, 255]; e1 = [l1, l1, l1, 255];
        break;
      }
      case 4:   // luminance+alpha direct
        e0 = [v[0], v[0], v[0], v[2]]; e1 = [v[1], v[1], v[1], v[3]];
        break;
      case 5: { // luminance+alpha delta
        let lum0 = v[0], lum1 = v[1], a0 = v[2], a1 = v[3];
        lum0 |= (lum1 & 0x80) << 1; a0 |= (a1 & 0x80) << 1;
        lum1 &= 0x7F; a1 &= 0x7F;
        if (lum1 & 0x40) lum1 -= 0x80;
        if (a1 & 0x40) a1 -= 0x80;
        lum0 >>= 1; lum1 >>= 1; a0 >>= 1; a1 >>= 1;
        lum1 = clamp255(lum1 + lum0); a1 = clamp255(a1 + a0);
        e0 = [lum0, lum0, lum0, a0]; e1 = [lum1, lum1, lum1, a1];
        break;
      }
      case 6:   // RGB scale
        e1 = [v[0], v[1], v[2], 255];
        e0 = [(v[0] * v[3]) >> 8, (v[1] * v[3]) >> 8, (v[2] * v[3]) >> 8, 255];
        break;
      case 8: { // RGB direct
        e0 = [v[0], v[2], v[4], 255]; e1 = [v[1], v[3], v[5], 255];
        if (e0[0] + e0[1] + e0[2] > e1[0] + e1[1] + e1[2]) {
          uncontract(e0); uncontract(e1);
          const t = e0; e0 = e1; e1 = t;
        }
        break;
      }
      case 9: { // RGB base+offset
        const b = [v[0], v[2], v[4], 0], d = [v[1], v[3], v[5], 0];
        bitTransferSigned(d, b);
        const sum = d[0] + d[1] + d[2];
        for (let i = 0; i < 4; i++) d[i] += b[i];
        let lo = b, hi = d;
        if (sum < 0) { uncontract(b); uncontract(d); lo = d; hi = b; }
        e0 = lo.map(clamp255); e1 = hi.map(clamp255);
        e0[3] = 255; e1[3] = 255;
        break;
      }
      case 10:  // RGB scale + alpha
        e1 = [v[0], v[1], v[2], v[5]];
        e0 = [(v[0] * v[3]) >> 8, (v[1] * v[3]) >> 8, (v[2] * v[3]) >> 8, v[4]];
        break;
      case 12: { // RGBA direct
        e0 = [v[0], v[2], v[4], v[6]]; e1 = [v[1], v[3], v[5], v[7]];
        if (e0[0] + e0[1] + e0[2] > e1[0] + e1[1] + e1[2]) {
          uncontract(e0); uncontract(e1);
          const t = e0; e0 = e1; e1 = t;
        }
        break;
      }
      case 13: { // RGBA base+offset
        const b = [v[0], v[2], v[4], v[6]], d = [v[1], v[3], v[5], v[7]];
        bitTransferSigned(d, b);
        const sum = d[0] + d[1] + d[2];
        for (let i = 0; i < 4; i++) d[i] += b[i];
        let lo = b, hi = d;
        if (sum < 0) { uncontract(b); uncontract(d); lo = d; hi = b; }
        e0 = lo.map(clamp255); e1 = hi.map(clamp255);
        break;
      }
      default:  // HDR formats (2,3,7,11,14,15) — error color in an LDR decode
        return null;
    }
    return [e0, e1];
  }

  // ── block decode ──
  const ERROR_COLOR = [255, 0, 255, 255];

  function fillBlock(out, ow, bx, by, bw, bh, color) {
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
      const px = bx + x, py = by + y;
      const o = (py * ow + px) * 4;
      out[o] = color[0]; out[o + 1] = color[1]; out[o + 2] = color[2]; out[o + 3] = color[3];
    }
  }

  function decodeBlock(pcb, out, ow, bxPos, byPos, bw, bh, srgb) {
    const blockMode = readBits(pcb, 11, 0);

    // void-extent (constant color) block
    if ((blockMode & 0x1FF) === 0x1FC) {
      if (blockMode & 0x200) { fillBlock(out, ow, bxPos, byPos, bw, bh, ERROR_COLOR); return; } // FP16 → HDR
      const c = [];
      for (let i = 0; i < 4; i++) {
        const v = pcb[2 * i + 8] | (pcb[2 * i + 9] << 8);
        c.push(Math.round(v / 65535 * 255));
      }
      fillBlock(out, ow, bxPos, byPos, bw, bh, c);
      return;
    }

    const bm = decodeBlockMode2d(blockMode);
    if (!bm || bm.wx > bw || bm.wy > bh) { fillBlock(out, ow, bxPos, byPos, bw, bh, ERROR_COLOR); return; }
    const { wx, wy, dual, quant: weightQuant, weightBits } = bm;

    const partitionCount = readBits(pcb, 2, 11) + 1;
    if (dual && partitionCount === 4) { fillBlock(out, ow, bxPos, byPos, bw, bh, ERROR_COLOR); return; }

    // weights: stored bit-reversed from the top of the block
    const bswapped = new Uint8Array(16);
    for (let i = 0; i < 16; i++) bswapped[i] = bitrev8(pcb[15 - i]);
    const realWeightCount = dual ? 2 * wx * wy : wx * wy;
    const rawWeights = new Uint8Array(realWeightCount);
    decodeISE(weightQuant, realWeightCount, bswapped, 0, rawWeights);
    const wUnq = T.WEIGHT_UNQUANT[weightQuant];
    const plane1 = new Uint8Array(wx * wy), plane2 = new Uint8Array(wx * wy);
    if (dual) {
      for (let i = 0; i < wx * wy; i++) {
        plane1[i] = wUnq[rawWeights[2 * i]];
        plane2[i] = wUnq[rawWeights[2 * i + 1]];
      }
    } else {
      for (let i = 0; i < wx * wy; i++) plane1[i] = wUnq[rawWeights[i]];
    }

    // color endpoint formats (CEM)
    let belowWeightsPos = 128 - weightBits;
    const colorFormats = [];
    let encodedTypeHighpartSize = 0;
    let partitionIndex = 0;
    if (partitionCount === 1) {
      colorFormats.push(readBits(pcb, 4, 13));
    } else {
      encodedTypeHighpartSize = (3 * partitionCount) - 4;
      belowWeightsPos -= encodedTypeHighpartSize;
      let encodedType = readBits(pcb, 6, 13 + PARTITION_INDEX_BITS) |
                        (readBits(pcb, encodedTypeHighpartSize, belowWeightsPos) << 6);
      const baseclass = encodedType & 3;
      if (baseclass === 0) {
        for (let i = 0; i < partitionCount; i++) colorFormats.push((encodedType >> 2) & 0xF);
        belowWeightsPos += encodedTypeHighpartSize;
        encodedTypeHighpartSize = 0;
      } else {
        let bitpos = 2;
        const base = baseclass - 1;
        for (let i = 0; i < partitionCount; i++, bitpos++)
          colorFormats.push((((encodedType >> bitpos) & 1) + base) << 2);
        for (let i = 0; i < partitionCount; i++, bitpos += 2)
          colorFormats[i] |= (encodedType >> bitpos) & 3;
      }
      partitionIndex = readBits(pcb, 8, 13) | (readBits(pcb, 2, 21) << 8);
    }

    let colorIntegerCount = 0;
    for (let i = 0; i < partitionCount; i++)
      colorIntegerCount += ((colorFormats[i] >> 2) + 1) * 2;
    if (colorIntegerCount > 18) { fillBlock(out, ow, bxPos, byPos, bw, bh, ERROR_COLOR); return; }

    const colorBitsArr = [-1, 115 - 4, 113 - 4 - PARTITION_INDEX_BITS, 113 - 4 - PARTITION_INDEX_BITS, 113 - 4 - PARTITION_INDEX_BITS];
    let colorBits = colorBitsArr[partitionCount] - weightBits - encodedTypeHighpartSize;
    if (dual) colorBits -= 2;
    if (colorBits < 0) colorBits = 0;
    const colorQuant = T.QUANT_MODE[colorIntegerCount >> 1][colorBits];
    if (colorQuant < QUANT_6) { fillBlock(out, ow, bxPos, byPos, bw, bh, ERROR_COLOR); return; }

    const scrambled = new Uint8Array(colorIntegerCount);
    decodeISE(colorQuant, colorIntegerCount, pcb, partitionCount === 1 ? 17 : 19 + PARTITION_INDEX_BITS, scrambled);
    const cUnq = T.COLOR_UNQUANT[colorQuant - QUANT_6];

    // per-partition endpoints, expanded to 16 bits (sRGB: <<8|0x80, linear: ×257)
    const ep0 = [], ep1 = [];
    let vpos = 0;
    for (let i = 0; i < partitionCount; i++) {
      const vals = 2 * ((colorFormats[i] >> 2) + 1);
      const v = [];
      for (let j = 0; j < vals; j++) v.push(cUnq[scrambled[vpos + j]]);
      vpos += vals;
      const eps = unpackEndpoints(colorFormats[i], v) || [ERROR_COLOR, ERROR_COLOR];
      if (srgb) {
        // sRGB 16-bit expansion: RGB = (v<<8)|0x80, alpha = replication (v*257)
        ep0.push(eps[0].map((c, ch) => ch === 3 ? c * 257 : (c << 8) | 0x80));
        ep1.push(eps[1].map((c, ch) => ch === 3 ? c * 257 : (c << 8) | 0x80));
      } else {
        ep0.push(eps[0].map(c => c * 257));
        ep1.push(eps[1].map(c => c * 257));
      }
    }

    let ccs = -1;
    if (dual) ccs = readBits(pcb, 2, belowWeightsPos - 2);

    // per-texel: partition select + weight infill (spec C.2.18) + interpolate
    const smallBlock = bw * bh < 32;
    const Ds = Math.floor((1024 + (bw >> 1)) / (bw - 1));
    const Dt = Math.floor((1024 + (bh >> 1)) / (bh - 1));
    for (let t = 0; t < bh; t++) for (let s = 0; s < bw; s++) {
      const gs = ((Ds * s) * (wx - 1) + 32) >> 6;
      const gt = ((Dt * t) * (wy - 1) + 32) >> 6;
      const js = gs >> 4, fs = gs & 0xF;
      const jt = gt >> 4, ft = gt & 0xF;
      const w11 = (fs * ft + 8) >> 4;
      const w10 = ft - w11, w01 = fs - w11, w00 = 16 - fs - ft + w11;
      const js1 = js + 1 < wx ? js + 1 : js, jt1 = jt + 1 < wy ? jt + 1 : jt;
      const p00 = jt * wx + js, p01 = jt * wx + js1, p10 = jt1 * wx + js, p11 = jt1 * wx + js1;
      const w1 = (plane1[p00] * w00 + plane1[p01] * w01 + plane1[p10] * w10 + plane1[p11] * w11 + 8) >> 4;
      let w2 = 0;
      if (dual) w2 = (plane2[p00] * w00 + plane2[p01] * w01 + plane2[p10] * w10 + plane2[p11] * w11 + 8) >> 4;

      const part = partitionCount === 1 ? 0 : selectPartition(partitionIndex, s, t, partitionCount, smallBlock);
      const e0 = ep0[part], e1 = ep1[part];
      const o = ((byPos + t) * ow + (bxPos + s)) * 4;
      for (let ch = 0; ch < 4; ch++) {
        const w = (dual && ch === ccs) ? w2 : w1;
        const c = (e0[ch] * (64 - w) + e1[ch] * w + 32) >> 6;
        out[o + ch] = c >> 8;
      }
    }
  }

  // ── file-level API ──

  // Parse a .astc file (16-byte header + blocks) → { width, height, rgba }
  function decodeASTC(bytes, opts) {
    const srgb = !opts || opts.srgb !== false;
    if (bytes.length < 16 || bytes[0] !== 0x13 || bytes[1] !== 0xAB || bytes[2] !== 0xA1 || bytes[3] !== 0x5C)
      throw new Error("not an ASTC file");
    const bw = bytes[4], bh = bytes[5], bz = bytes[6];
    const rd3 = o => bytes[o] | (bytes[o + 1] << 8) | (bytes[o + 2] << 16);
    const width = rd3(7), height = rd3(10), depth = rd3(13);
    if (bz !== 1 || depth !== 1) throw new Error(`3D ASTC (${bw}x${bh}x${bz}) not supported`);
    if (bw < 4 || bw > 12 || bh < 4 || bh > 12) throw new Error(`bad block size ${bw}x${bh}`);
    const xBlocks = Math.ceil(width / bw), yBlocks = Math.ceil(height / bh);
    if (bytes.length < 16 + xBlocks * yBlocks * 16) throw new Error("ASTC data truncated");

    // Decode into a block-aligned buffer, then crop if the image isn't a multiple
    // of the block size.
    const aw = xBlocks * bw, ah = yBlocks * bh;
    const full = new Uint8ClampedArray(aw * ah * 4);
    let off = 16;
    for (let by = 0; by < yBlocks; by++) for (let bx = 0; bx < xBlocks; bx++, off += 16) {
      decodeBlock(bytes.subarray(off, off + 16), full, aw, bx * bw, by * bh, bw, bh, srgb);
    }
    let rgba = full;
    if (aw !== width || ah !== height) {
      rgba = new Uint8ClampedArray(width * height * 4);
      for (let y = 0; y < height; y++)
        rgba.set(full.subarray((y * aw) * 4, (y * aw + width) * 4), y * width * 4);
    }
    return { width, height, blockW: bw, blockH: bh, rgba };
  }

  // Unwrap a cocos2d .ccz container ("CCZ!" header + zlib) → the raw payload bytes.
  // Inflation needs a zlib: pass one in (Node), or the browser DecompressionStream
  // path in the caller handles it.
  function parseCCZ(bytes) {
    if (bytes.length >= 16 && bytes[0] === 0x43 && bytes[1] === 0x43 && bytes[2] === 0x5A && bytes[3] === 0x21)
      return { compressed: bytes.subarray(16), wrapped: true };
    return { compressed: bytes, wrapped: false };
  }

  return { decodeASTC, parseCCZ };
})();

if (typeof module !== "undefined" && module.exports) module.exports = AstcDecoder;
