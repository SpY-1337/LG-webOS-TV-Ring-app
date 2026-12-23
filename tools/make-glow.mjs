// Generates the corner-glow images: node tools/make-glow.mjs [outDir]   (default: assets/glow)
// Four opaque 1000x1000 RGB PNGs (dark/light x top-left/bottom-right) with triangular dither baked in,
// so the slow glow shows no colour banding on the TV. Deterministic: a seeded PRNG, fixed zlib level.
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const SIZE = 1000;
const GLOW = [25, 152, 213];
const THEMES = { dark: [18, 18, 18], light: [250, 251, 252] };
const CORNERS = { tl: [0, 0], br: [SIZE - 1, SIZE - 1] };

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}
function png(rgb) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(SIZE, 0);
  ihdr.writeUInt32BE(SIZE, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB, opaque
  const raw = Buffer.alloc(SIZE * (SIZE * 3 + 1));
  for (let y = 0; y < SIZE; y++) {
    raw[y * (SIZE * 3 + 1)] = 0; // filter: none
    rgb.copy(raw, y * (SIZE * 3 + 1) + 1, y * SIZE * 3, (y + 1) * SIZE * 3);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function image(bg, [cx, cy], seed) {
  const rand = mulberry32(seed);
  const rgb = Buffer.alloc(SIZE * SIZE * 3);
  let o = 0;
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const r = Math.min(1, Math.hypot(x - cx, y - cy) / SIZE);
      const t = 1 - r;
      const a = 0.42 * t * t * (3 - 2 * t) * Math.pow(t, 0.35);
      for (let c = 0; c < 3; c++) {
        let v = bg[c] + a * (GLOW[c] - bg[c]);
        if (a > 0.002) v += (rand() + rand() - 1) * 2.5;
        rgb[o++] = Math.max(0, Math.min(255, Math.round(v)));
      }
    }
  }
  return png(rgb);
}

const outDir = process.argv[2] || 'assets/glow';
mkdirSync(outDir, { recursive: true });
let seed = 1;
for (const [theme, bg] of Object.entries(THEMES)) {
  for (const [corner, at] of Object.entries(CORNERS)) {
    const file = join(outDir, `glow-${theme}-${corner}.png`);
    writeFileSync(file, image(bg, at, seed++));
    console.log('wrote', file);
  }
}
