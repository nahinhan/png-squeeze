
// freqs: array of non-negative integer frequencies for symbols 0..n-1.
// maxLen: maximum code length (e.g. 15 for DEFLATE).
// Returns: Uint8Array of code lengths (0 for symbols with freq 0).

function mergeSorted(a, b) {
  const out = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i].w <= b[j].w) out.push(a[i++]);
    else out.push(b[j++]);
  }
  while (i < a.length) out.push(a[i++]);
  while (j < b.length) out.push(b[j++]);
  return out;
}

function lengthLimitedLengths(freqs, maxLen) {
  const n = freqs.length;
  const syms = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) syms.push(i);
  const m = syms.length;
  const lengths = new Uint8Array(n);
  if (m === 0) return lengths;
  if (m === 1) {
    lengths[syms[0]] = 1;
    return lengths;
  }
  syms.sort((a, b) => freqs[a] - freqs[b] || a - b);
  const singletons = syms.map((s) => ({ w: freqs[s], syms: [s] }));
  const cap = 2 * m - 2;
  let prevList = singletons;
  const allLists = [singletons];
  for (let level = 1; level < maxLen; level++) {
    const packaged = [];
    for (let j = 0; j + 1 < prevList.length; j += 2) {
      packaged.push({
        w: prevList[j].w + prevList[j + 1].w,
        syms: prevList[j].syms.concat(prevList[j + 1].syms),
      });
    }
    const merged = mergeSorted(packaged, singletons);
    prevList = merged.length > cap ? merged.slice(0, cap) : merged;
    allLists.push(prevList);
  }
  const finalList = allLists[maxLen - 1];
  for (const item of finalList) {
    for (const s of item.syms) lengths[s]++;
  }
  return lengths;
}

// Canonical Huffman codes from lengths: returns { codes, lengths } where
// codes[s] is the code value and lengths[s] its bit length.
function canonicalCodes(lengths) {
  const n = lengths.length;
  const maxLen = Math.max(0, ...lengths);
  const blCount = new Uint32Array(maxLen + 1);
  for (let i = 0; i < n; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Uint32Array(maxLen + 1);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    const len = lengths[i];
    if (len > 0) codes[i] = nextCode[len]++;
  }
  return { codes, lengths };
}


// deflate2.mjs — an optimal-parsing DEFLATE compressor with dynamic Huffman
// blocks (zopfli-style), for the filtered PNG data. Node 22, stdlib only.
//
// Each block is parsed twice by dynamic programming: once with fixed-Huffman
// costs to seed the symbol frequencies, once with the dynamic Huffman costs
// those frequencies imply. The block is emitted as a dynamic-Huffman block
// (BTYPE=10) with the code lengths the second parse implies.
//
// Deterministic: no clock, no randomness. Input: Uint8Array. Output: a zlib
// stream (header + raw deflate blocks + Adler-32).




// ---------------------------------------------------------------------------
// DEFLATE tables
// ---------------------------------------------------------------------------

const LEN_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67,
  83, 99, 115, 131, 163, 195, 227, 258,
];
const LEN_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5,
  5, 5, 5, 0,
];
const DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513,
  769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DIST_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10,
  11, 11, 12, 12, 13, 13,
];

function lenCode(len) {
  let lo = 0;
  let hi = 28;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (LEN_BASE[mid] <= len) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}
function distCode(dist) {
  let lo = 0;
  let hi = 29;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (DIST_BASE[mid] <= dist) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function fixedLitLen(sym) {
  if (sym < 144) return 8;
  if (sym < 256) return 9;
  if (sym < 280) return 7;
  return 8;
}
function fixedLitCode(sym) {
  if (sym < 144) return 0x30 + sym;
  if (sym < 256) return 0x190 + (sym - 144);
  if (sym < 280) return sym - 256;
  return 0xc0 + (sym - 280);
}

// ---------------------------------------------------------------------------
// Bit writer
// ---------------------------------------------------------------------------

class BitWriter {
  constructor() {
    this.out = [];
    this.bitBuf = 0;
    this.bitLen = 0;
  }
  writeBits(value, len) {
    this.bitBuf |= value << this.bitLen;
    this.bitLen += len;
    while (this.bitLen >= 8) {
      this.out.push(this.bitBuf & 0xff);
      this.bitBuf >>>= 8;
      this.bitLen -= 8;
    }
  }
  writeCode(code, len) {
    for (let i = len - 1; i >= 0; i--) this.writeBits((code >> i) & 1, 1);
  }
  finish() {
    if (this.bitLen > 0) {
      this.out.push(this.bitBuf & 0xff);
      this.bitBuf = 0;
      this.bitLen = 0;
    }
    return new Uint8Array(this.out);
  }
}

function adler32(data) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length; i++) {
    a = (a + data[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------------------
// Optimal parsing of one block, driven by a cost model
// ---------------------------------------------------------------------------

const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
const MAX_CHAIN = 32;
const MIN_MATCH = 3;
const MAX_MATCH = 258;
const WINDOW = 32768;

function matchLenAt(data, i, j, maxLen) {
  let len = 0;
  while (
    len + 4 <= maxLen &&
    data[i + len] === data[j + len] &&
    data[i + len + 1] === data[j + len + 1] &&
    data[i + len + 2] === data[j + len + 2] &&
    data[i + len + 3] === data[j + len + 3]
  )
    len += 4;
  while (len < maxLen && data[i + len] === data[j + len]) len++;
  return len;
}

// A cost model: litCost[b] (bits for literal b), lenCost[lc] (bits for a
// length code, including its extra bits), distCost[dc] (bits for a distance
// code, including its extra bits), and the end-of-block cost.
function fixedCostModel() {
  const litCost = new Float64Array(288);
  for (let s = 0; s < 288; s++) litCost[s] = fixedLitLen(s);
  const lenCost = new Float64Array(29);
  for (let lc = 0; lc < 29; lc++) lenCost[lc] = fixedLitLen(257 + lc) + LEN_EXTRA[lc];
  const distCost = new Float64Array(30);
  for (let dc = 0; dc < 30; dc++) distCost[dc] = 5 + DIST_EXTRA[dc];
  return { litCost, lenCost, distCost, eobCost: fixedLitLen(256) };
}

function dynamicCostModel(litLen, distLen) {
  // Symbols unused in the seeding parse have length 0; they must NOT cost 0
  // bits (the DP would then emit them for free). Fall back to the fixed
  // Huffman length as a realistic estimate for such symbols.
  const litCost = new Float64Array(288);
  for (let s = 0; s < 288; s++) litCost[s] = litLen[s] > 0 ? litLen[s] : fixedLitLen(s);
  const lenCost = new Float64Array(29);
  for (let lc = 0; lc < 29; lc++)
    lenCost[lc] = (litLen[257 + lc] > 0 ? litLen[257 + lc] : fixedLitLen(257 + lc)) + LEN_EXTRA[lc];
  const distCost = new Float64Array(30);
  for (let dc = 0; dc < 30; dc++) distCost[dc] = (distLen[dc] > 0 ? distLen[dc] : 5) + DIST_EXTRA[dc];
  return { litCost, lenCost, distCost, eobCost: litLen[256] > 0 ? litLen[256] : fixedLitLen(256) };
}

/**
 * The optimal parse of data[start..end) under `model`, with matches reaching
 * back into data[max(0, start - WINDOW)..start). Returns { ops, litFreq,
 * distFreq } where ops is a list of [type, ...] ([0, byte] or [1, len, dist])
 * in forward order, and the frequencies count the parse's symbols.
 */
function parseBlock(data, start, end, model) {
  const n = end - start;
  const winStart = Math.max(0, start - WINDOW);
  const span = end - winStart;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(span).fill(-1);
  const hashAt = (p) => ((data[p] << 10) ^ (data[p + 1] << 5) ^ data[p + 2]) & HASH_MASK;
  for (let p = winStart; p < start; p++) {
    if (p + 2 >= end) break;
    const h = hashAt(p);
    prev[p - winStart] = head[h];
    head[h] = p - winStart;
  }

  const cost = new Float64Array(n + 1).fill(Infinity);
  const fromPos = new Int32Array(n + 1);
  const matchLen = new Int32Array(n + 1);
  const matchDist = new Int32Array(n + 1);
  cost[0] = 0;
  const { litCost, lenCost, distCost } = model;
  const cands = new Int32Array(MAX_CHAIN * 2);

  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    if (ci === Infinity) continue;
    const abs = start + i;
    const lc = ci + litCost[data[abs]];
    if (lc < cost[i + 1]) {
      cost[i + 1] = lc;
      fromPos[i + 1] = i;
      matchLen[i + 1] = 0;
    }
    if (i + MIN_MATCH <= n && abs + 2 < end) {
      const h = hashAt(abs);
      let chain = head[h];
      let ncand = 0;
      let steps = 0;
      let bestLen = MIN_MATCH - 1;
      while (chain !== -1 && steps < MAX_CHAIN) {
        const j = winStart + chain;
        const dist = abs - j;
        if (dist > 0 && dist <= WINDOW) {
          const maxLen = Math.min(MAX_MATCH, n - i);
          const len = matchLenAt(data, abs, j, maxLen);
          if (len >= MIN_MATCH) {
            let dup = -1;
            for (let k = 0; k < ncand; k++) {
              if (cands[k * 2] === len) {
                dup = k;
                break;
              }
            }
            if (dup >= 0) {
              if (dist < cands[dup * 2 + 1]) cands[dup * 2 + 1] = dist;
            } else {
              cands[ncand * 2] = len;
              cands[ncand * 2 + 1] = dist;
              ncand++;
            }
            if (len > bestLen) bestLen = len;
            if (bestLen >= 32) break;
          }
        }
        chain = prev[chain];
        steps++;
      }
      for (let k = 0; k < ncand; k++) {
        const len = cands[k * 2];
        const dist = cands[k * 2 + 1];
        const mc = ci + lenCost[lenCode(len)] + distCost[distCode(dist)];
        if (mc < cost[i + len]) {
          cost[i + len] = mc;
          fromPos[i + len] = i;
          matchLen[i + len] = len;
          matchDist[i + len] = dist;
        }
      }
    }
    if (abs + 2 < end) {
      const h = hashAt(abs);
      prev[abs - winStart] = head[h];
      head[h] = abs - winStart;
    }
  }

  const ops = [];
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  let pos = n;
  while (pos > 0) {
    const from = fromPos[pos];
    const len = matchLen[pos];
    if (len === 0) {
      const b = data[start + from];
      ops.push([0, b]);
      litFreq[b]++;
    } else {
      const dist = matchDist[pos];
      ops.push([1, len, dist]);
      litFreq[257 + lenCode(len)]++;
      distFreq[distCode(dist)]++;
    }
    pos = from;
  }
  ops.reverse();
  litFreq[256]++; // end of block
  return { ops, litFreq, distFreq };
}

// ---------------------------------------------------------------------------
// Dynamic Huffman block emission
// ---------------------------------------------------------------------------

// The order the code-length code's lengths are written in.
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** Emit one dynamic-Huffman block for `ops` with the given code lengths. */
function emitDynamicBlock(bw, isLast, ops, litLen, distLen) {
  const lit = canonicalCodes(litLen);
  const dist = canonicalCodes(distLen);
  // How many lit/len and dist codes are actually used (at least 1 each, and
  // the lit count must cover the end-of-block symbol 256).
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  // The code lengths to encode, as a sequence of (symbol, run) with runs
  // compressed by 16/17/18.
  const seq = [];
  for (let i = 0; i < hlit; i++) seq.push(litLen[i]);
  for (let i = 0; i < hdist; i++) seq.push(distLen[i]);
  // Build the run-length encoding of the sequence.
  const tokens = []; // [symbol, extraValue, extraBits] for the CL alphabet
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    if (v === 0) {
      let run = 1;
      while (i + run < seq.length && seq[i + run] === 0) run++;
      while (run >= 11) {
        const take = Math.min(run, 138);
        tokens.push([18, take - 11, 7]);
        run -= take;
        i += take;
      }
      if (run >= 3) {
        tokens.push([17, run - 3, 3]);
        i += run;
        run = 0;
      }
      while (run > 0) {
        tokens.push([0, 0, 0]);
        run--;
        i++;
      }
    } else {
      tokens.push([v, 0, 0]);
      i++;
      let run = 0;
      while (i < seq.length && seq[i] === v) {
        run++;
        i++;
      }
      while (run >= 3) {
        const take = Math.min(run, 6);
        tokens.push([16, take - 3, 2]);
        run -= take;
      }
      while (run > 0) {
        tokens.push([v, 0, 0]);
        run--;
      }
    }
  }
  // Frequencies of the CL symbols, then their (<=7-bit) code lengths.
  const clFreq = new Uint32Array(19);
  for (const t of tokens) clFreq[t[0]]++;
  const clLen = lengthLimitedLengths(clFreq, 7);
  const cl = canonicalCodes(clLen);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;

  bw.writeBits(isLast ? 1 : 0, 1);
  bw.writeBits(2, 2); // BTYPE=10 dynamic
  bw.writeBits(hlit - 257, 5);
  bw.writeBits(hdist - 1, 5);
  bw.writeBits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) bw.writeBits(clLen[CL_ORDER[k]], 3);
  for (const t of tokens) {
    bw.writeCode(cl.codes[t[0]], clLen[t[0]]);
    if (t[2] > 0) bw.writeBits(t[1], t[2]);
  }
  for (const op of ops) {
    if (op[0] === 0) {
      bw.writeCode(lit.codes[op[1]], litLen[op[1]]);
    } else {
      const lc = lenCode(op[1]);
      bw.writeCode(lit.codes[257 + lc], litLen[257 + lc]);
      if (LEN_EXTRA[lc] > 0) bw.writeBits(op[1] - LEN_BASE[lc], LEN_EXTRA[lc]);
      const dc = distCode(op[2]);
      bw.writeCode(dist.codes[dc], distLen[dc]);
      if (DIST_EXTRA[dc] > 0) bw.writeBits(op[2] - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  bw.writeCode(lit.codes[256], litLen[256]);
}

/** A zlib stream of `data` via two-pass optimal parsing + dynamic Huffman. */
function deflateOptimal2(data) {
  const bw = new BitWriter();
  const BLOCK = 256 * 1024;
  for (let start = 0; start < data.length; start += BLOCK) {
    const end = Math.min(start + BLOCK, data.length);
    const isLast = end === data.length;
    // Pass 1: fixed costs, to seed the frequencies.
    const p1 = parseBlock(data, start, end, fixedCostModel());
    let litLen = lengthLimitedLengths(p1.litFreq, 15);
    let distLen = lengthLimitedLengths(p1.distFreq, 15);
    // Pass 2: dynamic costs from pass 1's lengths.
    const p2 = parseBlock(data, start, end, dynamicCostModel(litLen, distLen));
    litLen = lengthLimitedLengths(p2.litFreq, 15);
    distLen = lengthLimitedLengths(p2.distFreq, 15);
    emitDynamicBlock(bw, isLast, p2.ops, litLen, distLen);
  }
  const body = bw.finish();
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(body, 2);
  const ad = adler32(data);
  out[2 + body.length] = (ad >>> 24) & 0xff;
  out[2 + body.length + 1] = (ad >>> 16) & 0xff;
  out[2 + body.length + 2] = (ad >>> 8) & 0xff;
  out[2 + body.length + 3] = ad & 0xff;
  return out;
}


// Squeeze: a lossless PNG compressor for 1280x720 screenshots.
//
// Reads each /input/<id>/image.png (stored RGBA PNG), and writes the same pixels
// back as the smallest PNG it can, in /output/<id>/image.png. Every pixel's
// channels decode exactly.
//
// How it wins bytes over a plain RGBA + Paeth + zlib write:
//  - the colour form: a palette (type 3) when the image has at most 256 colours,
//    grey (type 0) or grey+alpha (type 4) when every pixel is grey, RGB (type 2)
//    or RGBA (type 6) otherwise, and a tRNS key when one fully transparent value
//    is the only non-opaque colour;
//  - the filters: each row gets the filter (None, Sub, Up, Average, Paeth) that
//    compresses best, chosen by the minimum-sum heuristic, by the fewest distinct
//    byte pairs, or by brute force (each filter actually deflated after the 32 KiB
//    written before it, the smallest kept);
//  - the deflate: the winner is written with zlib at level 9 (and level 6, the
//    smaller kept), one stream per image.
//
// Everything is deterministic: no wall clock, no environment, no randomness, so
// two runs write byte-identical files. Node 22, standard library only.

import { deflateSync, inflateSync } from 'node:zlib';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// PNG chunks
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

function ihdr(width, height, colourType) {
  const data = new Uint8Array(13);
  const view = new DataView(data.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  data[8] = 8; // bit depth
  data[9] = colourType;
  data[10] = 0; // compression
  data[11] = 0; // filter
  data[12] = 0; // interlace
  return data;
}

function pngOf(chunks) {
  const head = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const parts = chunks.map(([type, data]) => chunk(type, data));
  const total = 8 + parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  out.set(head, 0);
  let at = 8;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// ---------------------------------------------------------------------------
// PNG decoding (the input is a stored, unfiltered RGBA PNG, but this reads any
// 8-bit, non-interlaced PNG of colour type 0, 2, 3, 4 or 6).
// ---------------------------------------------------------------------------

function paeth(left, above, upLeft) {
  const p = left + above - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - above);
  const pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  if (pb <= pc) return above;
  return upLeft;
}

function decodePng(bytes) {
  if (bytes.length < 8 || bytes[0] !== 0x89 || bytes[1] !== 0x50) return { ok: false, why: 'not a PNG' };
  let pos = 8;
  let width = 0;
  let height = 0;
  let colourType = 0;
  let bitDepth = 0;
  let interlace = 0;
  let plte = null;
  let trns = null;
  const idat = [];
  while (pos + 8 <= bytes.length) {
    const len = (bytes[pos] << 24) | (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3];
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const data = bytes.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
      width = v.getUint32(0);
      height = v.getUint32(4);
      bitDepth = data[8];
      colourType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0) return { ok: false, why: 'bit depth or interlace not supported' };
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colourType];
  if (channels === undefined) return { ok: false, why: 'colour type not supported' };
  const total = idat.reduce((n, d) => n + d.length, 0);
  const z = new Uint8Array(total);
  let at = 0;
  for (const d of idat) {
    z.set(d, at);
    at += d.length;
  }
  const raw = inflateSync(z);
  const stride = width * channels;
  const rgba = new Uint8Array(width * height * 4);
  const bpp = colourType === 3 ? 1 : channels;
  let prev = null;
  let rp = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[rp++];
    const row = raw.subarray(rp, rp + stride);
    rp += stride;
    const cur = new Uint8Array(stride);
    for (let x = 0; x < stride; x++) {
      const left = x >= bpp ? cur[x - bpp] : 0;
      const up = prev ? prev[x] : 0;
      const upLeft = prev && x >= bpp ? prev[x - bpp] : 0;
      let v = row[x];
      if (filter === 1) v = (v + left) & 0xff;
      else if (filter === 2) v = (v + up) & 0xff;
      else if (filter === 3) v = (v + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) v = (v + paeth(left, up, upLeft)) & 0xff;
      cur[x] = v;
    }
    const base = y * width * 4;
    if (colourType === 3) {
      for (let x = 0; x < width; x++) {
        const idx = cur[x];
        const o = base + x * 4;
        rgba[o] = plte[idx * 3];
        rgba[o + 1] = plte[idx * 3 + 1];
        rgba[o + 2] = plte[idx * 3 + 2];
        rgba[o + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    } else if (colourType === 0) {
      const key = trns ? (trns[0] << 8) | trns[1] : -1;
      for (let x = 0; x < width; x++) {
        const o = base + x * 4;
        rgba[o] = rgba[o + 1] = rgba[o + 2] = cur[x];
        rgba[o + 3] = cur[x] === key ? 0 : 255;
      }
    } else if (colourType === 2) {
      const hasKey = !!trns;
      const r = hasKey ? (trns[0] << 8) | trns[1] : -1;
      const g = hasKey ? (trns[2] << 8) | trns[3] : -1;
      const b = hasKey ? (trns[4] << 8) | trns[5] : -1;
      for (let x = 0; x < width; x++) {
        const o = base + x * 4;
        rgba[o] = cur[x * 3];
        rgba[o + 1] = cur[x * 3 + 1];
        rgba[o + 2] = cur[x * 3 + 2];
        rgba[o + 3] = hasKey && cur[x * 3] === r && cur[x * 3 + 1] === g && cur[x * 3 + 2] === b ? 0 : 255;
      }
    } else if (colourType === 4) {
      for (let x = 0; x < width; x++) {
        const o = base + x * 4;
        rgba[o] = rgba[o + 1] = rgba[o + 2] = cur[x * 2];
        rgba[o + 3] = cur[x * 2 + 1];
      }
    } else {
      for (let x = 0; x < width; x++) {
        const o = base + x * 4;
        rgba[o] = cur[x * 4];
        rgba[o + 1] = cur[x * 4 + 1];
        rgba[o + 2] = cur[x * 4 + 2];
        rgba[o + 3] = cur[x * 4 + 3];
      }
    }
    prev = cur;
  }
  return { ok: true, width, height, rgba };
}

// ---------------------------------------------------------------------------
// Image analysis
// ---------------------------------------------------------------------------

function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many
    ? null
    : [...counts.keys()].map((c) => {
        const b = new Uint8Array(Uint32Array.of(c).buffer);
        return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
      });
  return { opaque, grey, colours };
}

// The one fully transparent value the image may key by tRNS instead of an
// alpha channel: every pixel opaque or that exact value at alpha 0, and no
// opaque pixel of the same value. Null when there is none.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Palette
// ---------------------------------------------------------------------------

function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

// ---------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
    return;
  }
  if (type === 1) {
    for (let x = 0; x < n; x++) out[x] = cur[x] - (x >= bpp ? cur[x - bpp] : 0);
    return;
  }
  if (type === 2) {
    if (!prev) {
      out.set(cur);
      return;
    }
    for (let x = 0; x < n; x++) out[x] = cur[x] - prev[x];
    return;
  }
  if (type === 3) {
    for (let x = 0; x < n; x++) {
      const left = x >= bpp ? cur[x - bpp] : 0;
      const up = prev ? prev[x] : 0;
      out[x] = cur[x] - ((left + up) >> 1);
    }
    return;
  }
  for (let x = 0; x < n; x++) {
    const left = x >= bpp ? cur[x - bpp] : 0;
    const up = prev ? prev[x] : 0;
    const upLeft = prev && x >= bpp ? prev[x - bpp] : 0;
    out[x] = cur[x] - paeth(left, up, upLeft);
  }
}

// The minimum-sum heuristic (PNG spec 12.8): the sum of the signed bytes.
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : v - 256;
  }
  return Math.abs(s);
}

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

// The raw data of an image of `samples` (height rows of width x bpp samples),
// each row behind its filter byte, by `choice`: a filter type (0-4) for every
// row, or 'minsum', 'pairs' or 'brute'.
function filtered(samples, width, height, bpp, choice, raw = new Uint8Array(height * (width * bpp + 1))) {
  const stride = width * bpp;
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else
        cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Forms and the screen
// ---------------------------------------------------------------------------

const FILTERS = {
  palette: [0],
  paletteByLuminance: [0, 'minsum', 'brute'],
  channels: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'],
};

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', FILTERS.palette],
      ['luminance', FILTERS.paletteByLuminance],
    ]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: FILTERS.channels });
  return forms;
}

const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// The screen's winner for an image: its form, filter choice and filtered data,
// each choice weighed by zlib at level 6 plus its PLTE/tRNS chunk bytes.
function screen(rgba, width, height) {
  let best = null;
  let spare = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice, spare !== null && spare.length === size ? spare : new Uint8Array(size));
      spare = null;
      const zlib = deflateSync(data, { level: 6, memLevel: 8 });
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, choice, data, bytes };
      } else {
        spare = data;
      }
    }
  }
  return best;
}

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdr(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (!image.ok) throw new Error(`${id}/image.png: ${image.why}`);
  const best = screen(image.rgba, image.width, image.height);
  // Write the winner with the smaller of zlib (levels 9/6) and the
  // optimal-parsing deflate.
  const z9 = deflateSync(best.data, { level: 9, memLevel: 9 });
  const z6 = deflateSync(best.data, { level: 6, memLevel: 8 });
  let idat = z9.length <= z6.length ? new Uint8Array(z9.buffer, z9.byteOffset, z9.length) : new Uint8Array(z6.buffer, z6.byteOffset, z6.length);
  const mine = deflateOptimal2(best.data);
  if (mine.length < idat.length) idat = mine;
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), pngOfForm(image.width, image.height, best.form, idat));
}
