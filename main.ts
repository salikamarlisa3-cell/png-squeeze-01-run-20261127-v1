// SPDX-License-Identifier: MIT
// png-squeeze-01-run-20261127 — lossless PNG re-encoder for 1280x720 RGBA screenshots.
//
// Strategy (measured, per image — never guessed):
//   1. Analyse the pixels: opacity, greyness, distinct-colour count, and a
//      single-colour transparency key when one exists.
//   2. Build every exact colour form that can hold the image: palette
//      (colour type 3) when there are at most 256 distinct RGBA values,
//      grey (0) / grey+alpha (4) when every pixel is grey, RGB (2) when the
//      image is opaque or keyable, otherwise RGBA (6). Each form cuts the
//      bytes-per-pixel before any compression happens — the house baseline
//      always writes 4 bytes/pixel, so this alone is a large win on flat,
//      grey and opaque-rich screenshots.
//   3. For each form, filter every row five ways in a single pass and keep
//      whole-image candidates chosen per row by three different costs
//      (minimum sum of signed filtered bytes, fewest distinct adjacent
//      byte pairs, and lowest histogram-entropy estimate) plus the
//      fixed-Paeth candidate as a control.
//   4. Screen the candidates with zlib level 6, then re-deflate the best
//      three at level 9 — always including the Paeth stream among them,
//      because on the practice set's alpha screenshots Paeth ranked below
//      the heuristics at level 6 yet beat them at level 9, and the entry
//      must never lose to the fixed-Paeth house baseline — and keep the
//      smallest complete file, counting PLTE/tRNS chunk overhead.
//   5. A soft wall-clock guard degrades the search (fewer screenings) if a
//      set is running long, so all 8 instances still get answered inside
//      the 60 second budget.
// Every form is lossless by construction: palette indices, grey samples,
// keyed transparency and dropped alpha channels only happen when the
// dropped information is provably recoverable or constant, and the local
// test harness re-decodes each output and compares every pixel.

import { deflateSync, inflateSync, constants } from "node:zlib";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// ---------------------------------------------------------------- CRC / PNG
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

function ihdr(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const dv = new DataView(d.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  d[8] = 8; // bit depth 8, always — the checker refuses anything else
  d[9] = colourType;
  return d;
}

function pngFile(parts: Uint8Array[]): Uint8Array {
  let total = 8;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// ------------------------------------------------------------------ decoder
// Decode an 8-bit, non-interlaced PNG of any colour type the checker
// accepts into RGBA. The contest inputs are type 6 with stored rows, but
// handling the general case costs little and makes the program robust.
function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

interface Decoded {
  width: number;
  height: number;
  rgba: Uint8Array;
}

function decodePng(bytes: Uint8Array): Decoded {
  let pos = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let plte: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let idatLen = 0;
  while (pos < bytes.length) {
    const len = new DataView(bytes.buffer, bytes.byteOffset + pos).getUint32(0);
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const data = bytes.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      const dv = new DataView(bytes.buffer, bytes.byteOffset + pos + 8);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      colourType = data[9];
    } else if (type === "PLTE") plte = data.slice();
    else if (type === "tRNS") trns = data.slice();
    else if (type === "IDAT") {
      idat.push(data.slice());
      idatLen += len;
    } else if (type === "IEND") break;
    pos += 12 + len;
  }
  const joined = new Uint8Array(idatLen);
  let off = 0;
  for (const part of idat) {
    joined.set(part, off);
    off += part.length;
  }
  const raw = inflateSync(joined);
  const channels = colourType === 0 || colourType === 3 ? 1 : colourType === 4 ? 2 : colourType === 2 ? 3 : 4;
  const stride = width * channels;
  const samples = new Uint8Array(stride * height);
  let rp = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[rp++];
    const rowAt = y * stride;
    const prevAt = rowAt - stride;
    for (let x = 0; x < stride; x++) {
      const v = raw[rp++];
      const left = x >= channels ? samples[rowAt + x - channels] : 0;
      const up = y > 0 ? samples[prevAt + x] : 0;
      const upLeft = y > 0 && x >= channels ? samples[prevAt + x - channels] : 0;
      let out: number;
      if (filter === 0) out = v;
      else if (filter === 1) out = v + left;
      else if (filter === 2) out = v + up;
      else if (filter === 3) out = v + ((left + up) >> 1);
      else out = v + paeth(left, up, upLeft);
      samples[rowAt + x] = out & 0xff;
    }
  }
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, s = 0, d = 0; i < width * height; i++, s += channels, d += 4) {
    if (colourType === 6) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = samples[s + 3];
    } else if (colourType === 2) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] =
        trns !== null &&
        samples[s] === trns[1] &&
        samples[s + 1] === trns[3] &&
        samples[s + 2] === trns[5]
          ? 0
          : 255;
    } else if (colourType === 0) {
      const g = samples[s];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = trns !== null && g === trns[1] ? 0 : 255;
    } else if (colourType === 4) {
      const g = samples[s];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = samples[s + 1];
    } else {
      // palette
      const idx = samples[s];
      rgba[d] = plte![idx * 3];
      rgba[d + 1] = plte![idx * 3 + 1];
      rgba[d + 2] = plte![idx * 3 + 2];
      rgba[d + 3] = trns !== null && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { width, height, rgba };
}

// ----------------------------------------------------------------- analysis
interface Analysis {
  opaque: boolean;
  grey: boolean;
  colours: { r: number; g: number; b: number; a: number; count: number }[] | null;
}

function analyse(rgba: Uint8Array): Analysis {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      // Pack RGBA into one exact key without colliding channel boundaries.
      const key = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
      const prev = counts.get(key);
      if (prev === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, 1);
      } else counts.set(key, prev + 1);
    }
  }
  const colours = many
    ? null
    : [...counts.entries()].map(([key, count]) => ({
        r: (key >>> 24) & 0xff,
        g: (key >>> 16) & 0xff,
        b: (key >>> 8) & 0xff,
        a: key & 0xff,
        count,
      }));
  return { opaque, grey, colours };
}

// The single RGB (or grey) value that appears only at alpha 0, if any:
// such an image can drop its alpha channel and key that value in tRNS.
function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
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

// -------------------------------------------------------------------- forms
interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  overhead: number; // PLTE + tRNS chunk bytes, counted when comparing forms
}

function samplesOf(rgba: Uint8Array, colourType: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (colourType === 6) return rgba;
  const ch = colourType === 0 ? 1 : colourType === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    out[s] = rgba[d];
    if (colourType === 4) out[s + 1] = rgba[d + 3];
    else if (ch === 3) {
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

type PaletteOrder = "luminance" | "count";

function paletteForm(
  rgba: Uint8Array,
  colours: NonNullable<Analysis["colours"]>,
  order: PaletteOrder,
): Form {
  const lum = (c: { r: number; g: number; b: number }) => 299 * c.r + 587 * c.g + 114 * c.b;
  // Transparent entries first, by alpha, so tRNS stays as short as the
  // format allows; the rest follow the requested order.
  const entries = [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === "luminance") return lum(x) - lum(y) || x.r - y.r || x.g - y.g || x.b - y.b;
    return y.count - x.count || lum(x) - lum(y);
  });
  const indexOf = new Map<string, number>();
  entries.forEach((c, i) => indexOf.set(`${c.r},${c.g},${c.b},${c.a}`, i));
  const plte = new Uint8Array(entries.length * 3);
  let lastTransparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) lastTransparent = i + 1;
  });
  const trns =
    lastTransparent === 0 ? null : Uint8Array.from(entries.slice(0, lastTransparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    indices[i] = indexOf.get(`${rgba[d]},${rgba[d + 1]},${rgba[d + 2]},${rgba[d + 3]}`)!;
  }
  const overhead = 12 + plte.length + (trns === null ? 0 : 12 + trns.length);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns, overhead };
}

function formsOf(rgba: Uint8Array, info: Analysis): Form[] {
  const forms: Form[] = [];
  if (info.colours !== null) {
    forms.push(paletteForm(rgba, info.colours, "luminance"));
    forms.push(paletteForm(rgba, info.colours, "count"));
    if (!info.grey) return forms; // palette at 1 byte/pixel dominates RGB(A)
  }
  const key = info.opaque ? null : transparentKey(rgba, info.grey);
  let colourType: number;
  let trns: Uint8Array | null = null;
  if (info.grey) {
    colourType = info.opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    colourType = info.opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, (key >>> 16) & 0xff, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = colourType === 0 ? 1 : colourType === 4 ? 2 : colourType === 2 ? 3 : 4;
  forms.push({
    colourType,
    bpp,
    samples: samplesOf(rgba, colourType),
    plte: null,
    trns,
    overhead: trns === null ? 0 : 12 + trns.length,
  });
  return forms;
}

// ----------------------------------------------------------------- filtering
function filterRowInto(
  type: number,
  cur: Uint8Array,
  prev: Uint8Array | null,
  bpp: number,
  out: Uint8Array,
): void {
  for (let x = 0; x < cur.length; x++) {
    const left = x >= bpp ? cur[x - bpp] : 0;
    const up = prev !== null ? prev[x] : 0;
    const upLeft = prev !== null && x >= bpp ? prev[x - bpp] : 0;
    let pred = 0;
    if (type === 1) pred = left;
    else if (type === 2) pred = up;
    else if (type === 3) pred = (left + up) >> 1;
    else if (type === 4) pred = paeth(left, up, upLeft);
    out[x] = (cur[x] - pred) & 0xff;
  }
}

interface Candidates {
  minsum: Uint8Array;
  pairs: Uint8Array;
  entropy: Uint8Array;
  paethFixed: Uint8Array;
}

// c * log2(c) for every count a row histogram can hold (a row is at most
// 1280 * 4 bytes), used by the entropy cost below.
const CLOG = (() => {
  const table = new Float64Array(1280 * 4 + 1);
  for (let c = 2; c < table.length; c++) table[c] = c * Math.log2(c);
  return table;
})();

// One pass over the image: every row is filtered all five ways once, and
// four candidate streams are assembled from the per-row winners of three
// cost functions plus the fixed-Paeth control stream. The entropy cost of
// a filtered row is estimated from its byte histogram: for a fixed row
// length, a larger sum of c*log2(c) over the histogram means a lower
// entropy, so the winner is the trial maximising that sum.
function buildCandidates(samples: Uint8Array, width: number, height: number, bpp: number): Candidates {
  const stride = width * bpp;
  const rowBytes = stride + 1;
  const minsum = new Uint8Array(rowBytes * height);
  const pairs = new Uint8Array(rowBytes * height);
  const entropy = new Uint8Array(rowBytes * height);
  const paethFixed = new Uint8Array(rowBytes * height);
  const trials: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) trials.push(new Uint8Array(stride));
  const seen = new Int32Array(65536);
  const hist = new Uint16Array(256);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let bestSumType = 0;
    let bestSum = Infinity;
    let bestPairType = 0;
    let bestPairs = Infinity;
    let bestEntType = 0;
    let bestEnt = -Infinity;
    for (let t = 0; t < 5; t++) {
      const row = trials[t];
      filterRowInto(t, cur, prev, bpp, row);
      hist.fill(0);
      let sum = 0;
      for (let x = 0; x < stride; x++) {
        const v = row[x];
        sum += v < 128 ? v : 256 - v;
        hist[v]++;
      }
      if (sum < bestSum) {
        bestSum = sum;
        bestSumType = t;
      }
      let ent = 0;
      for (let v = 0; v < 256; v++) ent += CLOG[hist[v]];
      if (ent > bestEnt) {
        bestEnt = ent;
        bestEntType = t;
      }
      stamp++;
      let distinct = 0;
      for (let x = 1; x < stride; x++) {
        const pair = (row[x - 1] << 8) | row[x];
        if (seen[pair] !== stamp) {
          seen[pair] = stamp;
          distinct++;
        }
      }
      if (distinct < bestPairs) {
        bestPairs = distinct;
        bestPairType = t;
      }
    }
    const at = y * rowBytes;
    minsum[at] = bestSumType;
    minsum.set(trials[bestSumType], at + 1);
    pairs[at] = bestPairType;
    pairs.set(trials[bestPairType], at + 1);
    entropy[at] = bestEntType;
    entropy.set(trials[bestEntType], at + 1);
    paethFixed[at] = 4;
    paethFixed.set(trials[4], at + 1);
  }
  return { minsum, pairs, entropy, paethFixed };
}

// ------------------------------------------------------------------ squeeze
const SCREEN_OPTS = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY } as const;
// Both memLevels are tried in the finals, because which one wins is
// image-dependent, measured on the practice set: memLevel 8 beat 9 on
// the alpha screenshots (107,240 vs 108,969 bytes on i003's Paeth stream)
// while memLevel 9 beat 8 on the rich i006 and grey i008 winners. The
// larger hash table simply finds different matches on different data.
const FINAL_OPTS = { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY } as const;
const FINAL_OPTS9 = { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY } as const;
const FINAL_FILTERED = { level: 9, memLevel: 8, strategy: constants.Z_FILTERED } as const;
const FINAL_FILTERED9 = { level: 9, memLevel: 9, strategy: constants.Z_FILTERED } as const;

const startedAt = Date.now();
const SOFT_LIMIT_MS = 42000; // leave head-room inside the 60 s set budget

function squeeze(image: Decoded): Uint8Array {
  const { width, height, rgba } = image;
  const info = analyse(rgba);
  const forms = formsOf(rgba, info);
  const rushed = Date.now() - startedAt > SOFT_LIMIT_MS;

  interface Scored {
    form: Form;
    raw: Uint8Array;
    size: number; // screened size including chunk overhead
    isPaeth: boolean;
  }
  const screened: Scored[] = [];
  for (const form of forms) {
    const cand = buildCandidates(form.samples, width, height, form.bpp);
    const streams: { raw: Uint8Array; isPaeth: boolean }[] = rushed
      ? [{ raw: cand.minsum, isPaeth: false }]
      : [
          { raw: cand.minsum, isPaeth: false },
          { raw: cand.pairs, isPaeth: false },
          { raw: cand.entropy, isPaeth: false },
          { raw: cand.paethFixed, isPaeth: true },
        ];
    // Identical streams (the heuristics often agree) are screened once.
    const unique = [...new Map(streams.map((s) => [s.raw, s])).values()];
    for (const s of unique) {
      const z = deflateSync(s.raw, SCREEN_OPTS);
      screened.push({ form, raw: s.raw, size: z.length + form.overhead, isPaeth: s.isPaeth });
    }
  }
  screened.sort((a, b) => a.size - b.size);

  let bestFile: Uint8Array | null = null;
  // The best three screened streams go to the level-9 final — plus the
  // Paeth stream whenever screening left it out, so the fixed-Paeth
  // baseline's own stream is always among the finalists at level 9.
  const finals = rushed ? screened.slice(0, 1) : screened.slice(0, 3);
  if (!rushed && !finals.some((e) => e.isPaeth)) {
    const paethEntry = screened.find((e) => e.isPaeth);
    if (paethEntry !== undefined) finals.push(paethEntry);
  }
  for (let fi = 0; fi < finals.length; fi++) {
    const entry = finals[fi];
    // The two screened leaders are deflated four ways (both memLevels x
    // both strategies — each combination won on some practice image);
    // the remaining finalists, including the guaranteed Paeth stream,
    // get both memLevels under the default strategy.
    const optsList = rushed
      ? [FINAL_OPTS]
      : fi < 2
        ? [FINAL_OPTS, FINAL_OPTS9, FINAL_FILTERED, FINAL_FILTERED9]
        : [FINAL_OPTS, FINAL_OPTS9];
    for (const opts of optsList) {
      const z = deflateSync(entry.raw, opts);
      const parts: Uint8Array[] = [chunk("IHDR", ihdr(width, height, entry.form.colourType))];
      if (entry.form.plte !== null) parts.push(chunk("PLTE", entry.form.plte));
      if (entry.form.trns !== null) parts.push(chunk("tRNS", entry.form.trns));
      parts.push(chunk("IDAT", new Uint8Array(z)));
      parts.push(chunk("IEND", new Uint8Array(0)));
      const file = pngFile(parts);
      if (bestFile === null || file.length < bestFile.length) bestFile = file;
    }
  }
  return bestFile!;
}

// ---------------------------------------------------------------------- main
const inputDir = process.env.MAKEFUN_INPUT_DIR ?? "/input";
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
for (const id of readdirSync(inputDir).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(inputDir, id, "image.png"))));
  const out = squeeze(image);
  mkdirSync(join(outputDir, id), { recursive: true });
  writeFileSync(join(outputDir, id, "image.png"), out);
}
