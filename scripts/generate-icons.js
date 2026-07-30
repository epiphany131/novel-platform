'use strict';

/**
 * 生成 PWA 所需的全套图标，输出到 public/icons/。
 *
 * 不依赖任何图像库：内部用 4 倍超采样画矢量形状，再做盒式降采样得到平滑边缘，
 * 最后手写 PNG（RGBA / 8bit / zlib deflate）。换主色或换形状后重跑即可：
 *   node scripts/generate-icons.js
 */

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const OUT_DIR = path.join(__dirname, '..', 'public', 'icons');
const SS = 4; // 超采样倍数

const CINNABAR = [0xa6, 0x3d, 0x36];
const CINNABAR_DARK = [0x7e, 0x29, 0x26];
const PAPER = [0xf7, 0xf5, 0xf0];

/* ---------- 光栅画布 ---------- */

function createCanvas(size) {
  return { size, data: new Uint8ClampedArray(size * size * 4) };
}

function setPixel(canvas, x, y, [r, g, b], alpha = 1) {
  if (x < 0 || y < 0 || x >= canvas.size || y >= canvas.size) return;
  const i = (y * canvas.size + x) * 4;
  const data = canvas.data;
  if (alpha >= 1) {
    data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = 255;
    return;
  }
  // 简单 source-over 混合，够用即可。
  const dstA = data[i + 3] / 255;
  const outA = alpha + dstA * (1 - alpha);
  if (outA === 0) return;
  data[i] = (r * alpha + data[i] * dstA * (1 - alpha)) / outA;
  data[i + 1] = (g * alpha + data[i + 1] * dstA * (1 - alpha)) / outA;
  data[i + 2] = (b * alpha + data[i + 2] * dstA * (1 - alpha)) / outA;
  data[i + 3] = outA * 255;
}

function pixelColor(canvas, x, y) {
  const i = (y * canvas.size + x) * 4;
  return [canvas.data[i], canvas.data[i + 1], canvas.data[i + 2], canvas.data[i + 3]];
}

/** 圆角矩形填充，r=0 即普通矩形。坐标为像素。 */
function fillRoundRect(canvas, x0, y0, x1, y1, radius, color) {
  for (let y = Math.floor(y0); y < Math.ceil(y1); y += 1) {
    for (let x = Math.floor(x0); x < Math.ceil(x1); x += 1) {
      if (radius > 0) {
        const cx = Math.min(Math.max(x, x0 + radius), x1 - radius);
        const cy = Math.min(Math.max(y, y0 + radius), y1 - radius);
        if ((x - cx) ** 2 + (y - cy) ** 2 > radius * radius) continue;
      }
      setPixel(canvas, x, y, color);
    }
  }
}

/** 多边形填充（奇偶规则扫描线）。points 为 [[x,y], ...] 像素坐标。 */
function fillPolygon(canvas, points, color) {
  const ys = points.map(([, y]) => y);
  const top = Math.max(0, Math.floor(Math.min(...ys)));
  const bottom = Math.min(canvas.size - 1, Math.ceil(Math.max(...ys)));
  for (let y = top; y <= bottom; y += 1) {
    const crossings = [];
    for (let i = 0; i < points.length; i += 1) {
      const [x1, y1] = points[i];
      const [x2, y2] = points[(i + 1) % points.length];
      if (y1 === y2) continue;
      const sample = y + 0.5;
      if ((sample >= y1 && sample < y2) || (sample >= y2 && sample < y1)) {
        crossings.push(x1 + ((sample - y1) / (y2 - y1)) * (x2 - x1));
      }
    }
    crossings.sort((a, b) => a - b);
    for (let i = 0; i + 1 < crossings.length; i += 2) {
      for (let x = Math.ceil(crossings[i] - 0.5); x <= Math.floor(crossings[i + 1] - 0.5); x += 1) {
        setPixel(canvas, x, y, color);
      }
    }
  }
}

/** 只在已经是 target 颜色的像素上画，用来把文字条纹裁进书页内部。 */
function fillPolygonClipped(canvas, points, color, target) {
  const stencil = createCanvas(canvas.size);
  fillPolygon(stencil, points, [255, 255, 255]);
  for (let y = 0; y < canvas.size; y += 1) {
    for (let x = 0; x < canvas.size; x += 1) {
      if (pixelColor(stencil, x, y)[3] === 0) continue;
      const [r, g, b] = pixelColor(canvas, x, y);
      if (r !== target[0] || g !== target[1] || b !== target[2]) continue;
      setPixel(canvas, x, y, color);
    }
  }
}

function downsample(canvas, factor) {
  const size = canvas.size / factor;
  const out = createCanvas(size);
  const area = factor * factor;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let dy = 0; dy < factor; dy += 1) {
        for (let dx = 0; dx < factor; dx += 1) {
          const [pr, pg, pb, pa] = pixelColor(canvas, x * factor + dx, y * factor + dy);
          const weight = pa / 255;
          r += pr * weight; g += pg * weight; b += pb * weight; a += pa;
        }
      }
      const i = (y * size + x) * 4;
      const totalWeight = a / 255;
      if (totalWeight > 0) {
        out.data[i] = r / totalWeight;
        out.data[i + 1] = g / totalWeight;
        out.data[i + 2] = b / totalWeight;
      }
      out.data[i + 3] = a / area;
    }
  }
  return out;
}

/* ---------- PNG 编码 ---------- */

let crcTable = null;
function crc32(buf) {
  if (!crcTable) {
    crcTable = new Int32Array(256);
    for (let i = 0; i < 256; i += 1) {
      let c = i;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[i] = c;
    }
  }
  let crc = -1;
  for (const byte of buf) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff];
  return (crc ^ -1) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

function encodePng(canvas) {
  const { size, data } = canvas;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 6;  // RGBA
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y += 1) {
    const rowStart = y * (size * 4 + 1);
    raw[rowStart] = 0; // filter: none
    for (let x = 0; x < size * 4; x += 1) raw[rowStart + 1 + x] = data[y * size * 4 + x];
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

/* ---------- 图标绘制 ---------- */

/**
 * 画一本摊开的书。
 * @param {number} size 最终边长
 * @param {object} options
 * @param {boolean} options.maskable 满幅背景（Android 自适应图标会裁掉四角）
 * @param {boolean} options.transparent 背景透明（favicon 用）
 */
function drawIcon(size, { maskable = false, transparent = false } = {}) {
  const S = size * SS;
  const canvas = createCanvas(S);
  const u = (value) => value * S;

  if (!transparent) {
    if (maskable) fillRoundRect(canvas, 0, 0, S, S, 0, CINNABAR);
    else fillRoundRect(canvas, 0, 0, S, S, u(0.22), CINNABAR);
  }

  // maskable 图标的安全区是中心 80%，因此内容整体收缩一档。
  const scale = maskable ? 0.8 : 1;
  const c = 0.5;
  const p = (x, y) => [u(c + (x - c) * scale), u(c + (y - c) * scale)];

  const leftPage = [p(0.5, 0.24), p(0.13, 0.31), p(0.13, 0.71), p(0.5, 0.79)];
  const rightPage = [p(0.5, 0.24), p(0.87, 0.31), p(0.87, 0.71), p(0.5, 0.79)];
  fillPolygon(canvas, leftPage, PAPER);
  fillPolygon(canvas, rightPage, PAPER);

  // 书脊：一条略深的竖线，让两页读起来是一本书而不是两张纸。
  fillPolygon(canvas, [p(0.485, 0.243), p(0.515, 0.243), p(0.515, 0.787), p(0.485, 0.787)], CINNABAR_DARK);

  // 页面上的文字条纹，裁在纸色区域内。
  for (let i = 0; i < 4; i += 1) {
    const y = 0.38 + i * 0.1;
    const inset = 0.04 + i * 0.005;
    fillPolygonClipped(canvas, [
      p(0.19 + inset, y), p(0.44, y + 0.012), p(0.44, y + 0.042), p(0.19 + inset, y + 0.03)
    ], CINNABAR, PAPER);
    fillPolygonClipped(canvas, [
      p(0.56, y + 0.012), p(0.81 - inset, y), p(0.81 - inset, y + 0.03), p(0.56, y + 0.042)
    ], CINNABAR, PAPER);
  }

  return downsample(canvas, SS);
}

function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const targets = [
    ['icon-192.png', 192, {}],
    ['icon-512.png', 512, {}],
    ['icon-maskable-512.png', 512, { maskable: true }],
    ['apple-touch-icon.png', 180, { maskable: true }],
    ['favicon-32.png', 32, { transparent: true }]
  ];
  for (const [name, size, options] of targets) {
    const png = encodePng(drawIcon(size, options));
    fs.writeFileSync(path.join(OUT_DIR, name), png);
    console.log(`${name}  ${size}×${size}  ${(png.length / 1024).toFixed(1)} KB`);
  }
}

main();
