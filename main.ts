// png-squeeze-01 entry: lossless PNG re-encoder for 1280x720 RGBA screenshots.
// Strategy: decode the stored PNG, analyse each image (palette <=256 colours incl.
// alpha via PLTE+tRNS, greyscale detection, opaque-alpha drop, single transparent
// key via tRNS), try several colour forms and per-row filter choices (fixed
// filters, minimum-sum and fewest-pairs heuristics), deflate each candidate with
// zlib level 9 (default and filtered strategies, memLevel 9) and keep the smallest
// whole file. Deterministic: fixed candidate list, no clock reads, no randomness.
// Node 22, built-in node:zlib only.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

// ---------- CRC-32 (PNG) ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------- PNG decode (to RGBA) ----------
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function unfilterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
    return;
  }
  if (type === 1) {
    for (let x = 0; x < n; x++) {
      const l = x >= bpp ? out[x - bpp] : 0;
      out[x] = (cur[x] + l) & 0xff;
    }
    return;
  }
  if (type === 2) {
    for (let x = 0; x < n; x++) {
      const u = prev ? prev[x] : 0;
      out[x] = (cur[x] + u) & 0xff;
    }
    return;
  }
  if (type === 3) {
    for (let x = 0; x < n; x++) {
      const l = x >= bpp ? out[x - bpp] : 0;
      const u = prev ? prev[x] : 0;
      out[x] = (cur[x] + ((l + u) >> 1)) & 0xff;
    }
    return;
  }
  for (let x = 0; x < n; x++) {
    const l = x >= bpp ? out[x - bpp] : 0;
    const u = prev ? prev[x] : 0;
    const ul = prev && x >= bpp ? prev[x - bpp] : 0;
    out[x] = (cur[x] + paeth(l, u, ul)) & 0xff;
  }
}

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function decodePng(bytes) {
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIGNATURE[i]) throw new Error('bad PNG signature');
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let plte = null;
  let trns = null;
  const idat = [];
  while (at < bytes.length) {
    const view = new DataView(bytes.buffer, bytes.byteOffset + at, 4);
    const len = view.getUint32(0);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      const v = new DataView(data.buffer, data.byteOffset, data.length);
      width = v.getUint32(0);
      height = v.getUint32(4);
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported PNG: bit depth/interlace');
      colourType = data[9];
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    at += 12 + len;
  }
  const ch = CHANNELS[colourType];
  if (!ch) throw new Error('unsupported colour type ' + colourType);
  const total = idat.reduce((a, d) => a + d.length, 0);
  const stream = new Uint8Array(total);
  let off = 0;
  for (const d of idat) {
    stream.set(d, off);
    off += d.length;
  }
  const raw = inflateSync(stream);
  const stride = width * ch;
  const bpp = Math.max(1, ch);
  const out = new Uint8Array(width * height * 4);
  const row = new Uint8Array(stride);
  let prev = null;
  let rp = 0;
  for (let y = 0; y < height; y++) {
    const f = raw[rp++];
    const cur = raw.subarray(rp, rp + stride);
    rp += stride;
    unfilterRow(f, cur, prev, bpp, row);
    prev = row.slice();
    const base = y * width * 4;
    if (colourType === 6) {
      out.set(row, base);
    } else if (colourType === 2) {
      for (let x = 0, s = 0; x < width; x++, s += 3) {
        out[base + x * 4] = row[s];
        out[base + x * 4 + 1] = row[s + 1];
        out[base + x * 4 + 2] = row[s + 2];
        out[base + x * 4 + 3] = 255;
      }
    } else if (colourType === 0) {
      for (let x = 0; x < width; x++) {
        const g = row[x];
        out[base + x * 4] = g;
        out[base + x * 4 + 1] = g;
        out[base + x * 4 + 2] = g;
        out[base + x * 4 + 3] = 255;
      }
    } else if (colourType === 4) {
      for (let x = 0, s = 0; x < width; x++, s += 2) {
        const g = row[s];
        out[base + x * 4] = g;
        out[base + x * 4 + 1] = g;
        out[base + x * 4 + 2] = g;
        out[base + x * 4 + 3] = row[s + 1];
      }
    } else if (colourType === 3) {
      for (let x = 0; x < width; x++) {
        const idx = row[x] * 3;
        out[base + x * 4] = plte[idx];
        out[base + x * 4 + 1] = plte[idx + 1];
        out[base + x * 4 + 2] = plte[idx + 2];
        out[base + x * 4 + 3] = trns && idx / 3 < trns.length ? trns[idx / 3] : 255;
      }
    }
  }
  return { rgba: out, width, height };
}

// ---------- analysis ----------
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
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
    });
  }
  return { opaque, grey, colours };
}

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

// ---------- filtering ----------
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
    return;
  }
  if (type === 1) {
    for (let x = 0; x < n; x++) {
      const l = x >= bpp ? cur[x - bpp] : 0;
      out[x] = (cur[x] - l) & 0xff;
    }
    return;
  }
  if (type === 2) {
    for (let x = 0; x < n; x++) {
      const u = prev ? prev[x] : 0;
      out[x] = (cur[x] - u) & 0xff;
    }
    return;
  }
  if (type === 3) {
    for (let x = 0; x < n; x++) {
      const l = x >= bpp ? cur[x - bpp] : 0;
      const u = prev ? prev[x] : 0;
      out[x] = (cur[x] - ((l + u) >> 1)) & 0xff;
    }
    return;
  }
  for (let x = 0; x < n; x++) {
    const l = x >= bpp ? cur[x - bpp] : 0;
    const u = prev ? prev[x] : 0;
    const ul = prev && x >= bpp ? prev[x - bpp] : 0;
    out[x] = (cur[x] - paeth(l, u, ul)) & 0xff;
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const b = row[i];
    s += b < 128 ? b : 256 - b;
  }
  return s;
}

const PAIRS_SEEN = new Uint32Array(65536);
let pairsStamp = 0;
function pairsOf(row) {
  const stamp = ++pairsStamp;
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (PAIRS_SEEN[pair] !== stamp) {
      PAIRS_SEEN[pair] = stamp;
      n++;
    }
  }
  return n;
}

// Filter `samples` (height rows of width*bpp) by `choice`: a fixed filter type,
// 'minsum', 'pairs' or 'brute' per row. 'brute' weighs each filter by the size of
// the row's deflate at level 4 after the 32 KiB written before it (as the kit's
// scale/reference do). Returns the raw filtered bytes.
const BRUTE_CONTEXT = 32768;
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = choice === 'brute' ? raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at) : null;
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1));
      else {
        cost = deflateSync(
          trial[t],
          before.length === 0 ? { level: 6, memLevel: 9 } : { level: 6, memLevel: 9, dictionary: before },
        ).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------- per-image encode ----------
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', [0, 'brute']],
      ['luminance', [0, 'minsum', 'brute']],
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
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 'minsum', 'pairs', 'brute'] });
  return forms;
}

function encodeImage(rgba, width, height) {
  const forms = formsOf(rgba);
  let best = null; // {file, bytes}
  for (const form of forms) {
    const overhead =
      25 + // IHDR chunk
      12 + // IEND chunk
      (form.plte === null ? 0 : 12 + form.plte.length) +
      (form.trns === null ? 0 : 12 + form.trns.length) +
      12; // IDAT chunk header
    let bestRaw = null;
    let bestLen = Infinity;
    for (const choice of form.filters) {
      const raw = filtered(form.samples, width, height, form.bpp, choice);
      // memLevel 5 and 6 consistently beat 8/9 on this filtered screenshot data
      // (smaller hash tables find different, often better, matches).
      for (const memLevel of [5, 6]) {
        const comp = deflateSync(raw, { level: 9, memLevel, strategy: 0 });
        if (comp.length < bestLen) {
          bestLen = comp.length;
          bestRaw = { raw, comp };
        }
      }
    }
    // Second strategy on the winning filtered form only, at both memLevels.
    for (const memLevel of [5, 6]) {
      const compF = deflateSync(bestRaw.raw, { level: 9, memLevel, strategy: 1 });
      if (compF.length < bestLen) {
        bestLen = compF.length;
        bestRaw = { raw: bestRaw.raw, comp: compF };
      }
    }
    const total = bestLen + overhead;
    if (best === null || total < best.bytes) {
      const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
      if (form.plte !== null) chunks.push(['PLTE', form.plte]);
      if (form.trns !== null) chunks.push(['tRNS', form.trns]);
      chunks.push(['IDAT', new Uint8Array(bestRaw.comp)]);
      chunks.push(['IEND', new Uint8Array(0)]);
      best = { file: pngOf(chunks), bytes: total };
    }
  }
  return best.file;
}

// ---------- main ----------
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const file = encodeImage(image.rgba, image.width, image.height);
  // Verify losslessness: decode what we wrote and compare every pixel.
  const check = decodePng(new Uint8Array(file));
  if (check.width !== image.width || check.height !== image.height) throw new Error(`${id}: size mismatch after encode`);
  const a = image.rgba;
  const b = check.rgba;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) throw new Error(`${id}: pixel mismatch at byte ${i}`);
  }
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), file);
}
