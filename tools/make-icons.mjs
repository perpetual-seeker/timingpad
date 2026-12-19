// 產生 App 圖示 PNG（不靠任何套件）：node tools/make-icons.mjs
// 圖案：深藍底、白色時脈方波、淺藍匯流排六角形；內容收在 maskable 安全圈內
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const outDir = fileURLToPath(new URL('../icons/', import.meta.url));

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function encodePNG(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const stride = size * 4 + 1;
  const raw = Buffer.alloc(stride * size);
  for (let y = 0; y < size; y++) {
    raw[y * stride] = 0; // filter: none
    rgba.copy(raw, y * stride + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// 圖形定義在 0..1 座標，先整體縮到 0.88 讓內容落在 maskable 安全圈內
const S = 0.88;
const tf = ([x, y]) => [0.5 + (x - 0.5) * S, 0.5 + (y - 0.5) * S];
const polyline = (pts) => pts.map(tf);

const BG = [0x17, 0x4a, 0x8b];
const layers = [
  {
    color: [0x9f, 0xd3, 0xff],
    width: 0.03,
    lines: [
      polyline([[0.14, 0.67], [0.19, 0.58], [0.45, 0.58], [0.5, 0.67], [0.45, 0.76], [0.19, 0.76], [0.14, 0.67]]),
      polyline([[0.5, 0.67], [0.55, 0.58], [0.81, 0.58], [0.86, 0.67], [0.81, 0.76], [0.55, 0.76], [0.5, 0.67]]),
    ],
  },
  {
    color: [0xff, 0xff, 0xff],
    width: 0.042,
    lines: [
      polyline([[0.14, 0.44], [0.24, 0.44], [0.24, 0.26], [0.38, 0.26], [0.38, 0.44], [0.52, 0.44],
        [0.52, 0.26], [0.66, 0.26], [0.66, 0.44], [0.8, 0.44], [0.8, 0.26], [0.86, 0.26]]),
    ],
  },
];

function distToSeg(px, py, [ax, ay], [bx, by]) {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function colorAt(x, y) {
  let c = BG;
  for (const layer of layers) {
    const half = layer.width / 2;
    for (const line of layer.lines) {
      for (let i = 0; i < line.length - 1; i++) {
        if (distToSeg(x, y, line[i], line[i + 1]) <= half) { c = layer.color; break; }
      }
      if (c === layer.color) break;
    }
  }
  return c;
}

function render(size) {
  const SS = 4; // 4×4 超取樣做反鋸齒
  const buf = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const c = colorAt((px + (sx + 0.5) / SS) / size, (py + (sy + 0.5) / SS) / size);
          r += c[0];
          g += c[1];
          b += c[2];
        }
      }
      const o = (py * size + px) * 4;
      buf[o] = Math.round(r / (SS * SS));
      buf[o + 1] = Math.round(g / (SS * SS));
      buf[o + 2] = Math.round(b / (SS * SS));
      buf[o + 3] = 255;
    }
  }
  return encodePNG(size, buf);
}

mkdirSync(outDir, { recursive: true });
for (const [name, size] of [['apple-touch-icon.png', 180], ['icon-192.png', 192], ['icon-512.png', 512]]) {
  writeFileSync(join(outDir, name), render(size));
  console.log(`wrote icons/${name} (${size}×${size})`);
}
