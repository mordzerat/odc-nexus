#!/usr/bin/env node
/**
 * make-icon.cjs — Render the ODC Nexus app icon (an agent tree: one root node
 * linked to three children on a dark rounded tile) with the Node.js standard
 * library only, and write packaging/icon.png (256 px) plus packaging/icon.ico
 * (PNG-compressed entries at 16–256 px). Re-run after changing the design;
 * the outputs are committed so packaging needs no extra step.
 *
 * Usage: node scripts/make-icon.cjs
 */
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { crc32 } = require('./zip.cjs');

const OUT_DIR = path.resolve(__dirname, '..', 'packaging');
const BG = [0x16, 0x1b, 0x22];
const EDGE = [0x30, 0x36, 0x3d];
const ACCENT = [0x58, 0xa6, 0xff];
const LINE = [0x8b, 0x94, 0x9e];

/**
 * @sps makeIcon.sdRoundRect
 * @what Signed distance from a point to a centred rounded square.
 * @params {number} x - Point x (unit square coordinates, 0..1).
 * @params {number} y - Point y.
 * @params {number} half - Half the square's side.
 * @params {number} r - Corner radius.
 * @sideEffects none
 * @returns {number} Negative inside, positive outside.
 */
function sdRoundRect(x, y, half, r) {
  const qx = Math.abs(x - 0.5) - half + r;
  const qy = Math.abs(y - 0.5) - half + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

/**
 * @sps makeIcon.sdSegment
 * @what Signed distance from a point to a line segment of a given half-width.
 * @params {number} x - Point x.
 * @params {number} y - Point y.
 * @params {number[]} a - Segment start [x, y].
 * @params {number[]} b - Segment end [x, y].
 * @params {number} w - Half the stroke width.
 * @sideEffects none
 * @returns {number} Negative inside the stroke.
 */
function sdSegment(x, y, a, b, w) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const t = Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(x - a[0] - t * dx, y - a[1] - t * dy) - w;
}

/**
 * @sps makeIcon.render
 * @what Rasterize the icon at a size into straight-alpha RGBA with 4x4
 * supersampling per pixel.
 * @params {number} size - Edge length in pixels.
 * @sideEffects none
 * @returns {Buffer} size*size*4 RGBA bytes.
 */
function render(size) {
  const root = [0.5, 0.3];
  const kids = [[0.24, 0.7], [0.5, 0.7], [0.76, 0.7]];
  const out = Buffer.alloc(size * size * 4);
  const S = 4;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0; let g = 0; let b = 0; let a = 0;
      for (let sy = 0; sy < S; sy++) {
        for (let sx = 0; sx < S; sx++) {
          const x = (px + (sx + 0.5) / S) / size;
          const y = (py + (sy + 0.5) / S) / size;
          const tile = sdRoundRect(x, y, 0.47, 0.11);
          if (tile > 0) continue;
          let c = tile > -0.018 ? EDGE : BG;
          for (const k of kids) {
            const bend = [k[0], 0.5];
            if (sdSegment(x, y, root, [0.5, 0.5], 0.022) < 0 || sdSegment(x, y, [0.5, 0.5], bend, 0.022) < 0 || sdSegment(x, y, bend, k, 0.022) < 0) c = LINE;
          }
          if (Math.hypot(x - root[0], y - root[1]) < 0.13) c = ACCENT;
          for (const k of kids) if (Math.hypot(x - k[0], y - k[1]) < 0.095) c = ACCENT;
          r += c[0]; g += c[1]; b += c[2]; a += 255;
        }
      }
      const n = S * S;
      const i = (py * size + px) * 4;
      const cov = a / 255;
      out[i] = cov ? Math.round(r / cov) : 0;
      out[i + 1] = cov ? Math.round(g / cov) : 0;
      out[i + 2] = cov ? Math.round(b / cov) : 0;
      out[i + 3] = Math.round(a / n);
    }
  }
  return out;
}

/**
 * @sps makeIcon.encodePng
 * @what Encode RGBA pixels as a PNG (8-bit RGBA, filter 0, zlib-compressed).
 * @params {Buffer} rgba - size*size*4 pixel bytes.
 * @params {number} size - Edge length in pixels.
 * @sideEffects none
 * @returns {Buffer} PNG file bytes.
 */
function encodePng(rgba, size) {
  // @sps makeIcon.encodePng.chunk
  // @what Build one PNG chunk (length, type, data, CRC).
  // @params {string} type - Four-letter chunk type.
  // @params {Buffer} data - Chunk payload.
  // @sideEffects none
  // @returns {Buffer} The chunk bytes.
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * @sps makeIcon.encodeIco
 * @what Pack PNG images into a Windows .ico container (PNG-compressed entries, Vista+).
 * @params {Array<{size: number, png: Buffer}>} images - Images, any order.
 * @sideEffects none
 * @returns {Buffer} ICO file bytes.
 */
function encodeIco(images) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); header.writeUInt16LE(1, 2); header.writeUInt16LE(images.length, 4);
  const dir = Buffer.alloc(16 * images.length);
  let offset = 6 + dir.length;
  images.forEach((img, i) => {
    const o = i * 16;
    dir[o] = img.size >= 256 ? 0 : img.size;
    dir[o + 1] = img.size >= 256 ? 0 : img.size;
    dir.writeUInt16LE(1, o + 4);
    dir.writeUInt16LE(32, o + 6);
    dir.writeUInt32LE(img.png.length, o + 8);
    dir.writeUInt32LE(offset, o + 12);
    offset += img.png.length;
  });
  return Buffer.concat([header, dir, ...images.map((i) => i.png)]);
}

/**
 * @sps makeIcon.main
 * @what Render every icon size and write packaging/icon.png and packaging/icon.ico.
 * @params none
 * @sideEffects Writes two files under packaging/; prints their sizes.
 * @returns {void}
 */
function main() {
  const sizes = [16, 24, 32, 48, 64, 128, 256];
  const images = sizes.map((size) => ({ size, png: encodePng(render(size), size) }));
  fs.writeFileSync(path.join(OUT_DIR, 'icon.png'), images[images.length - 1].png);
  fs.writeFileSync(path.join(OUT_DIR, 'icon.ico'), encodeIco(images));
  console.log('make-icon: wrote packaging/icon.png and packaging/icon.ico (' + sizes.join(', ') + ' px).');
}

if (require.main === module) main();

module.exports = { sdRoundRect, sdSegment, render, encodePng, encodeIco, main };
