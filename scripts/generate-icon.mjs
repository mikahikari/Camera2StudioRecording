/**
 * Generates Camera2StudioRecording desktop icons (build/icon.png 256x256 and build/icon.ico multi-size)
 * using zero external dependencies (Node built-in zlib + raw PNG/ICO encoding).
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const buildDir = path.resolve(process.cwd(), 'build');
fs.mkdirSync(buildDir, { recursive: true });

// CRC32 table for valid PNG chunks
const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  crcTable[n] = c >>> 0;
}
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}
function encodePng(width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;

  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0; // filter None
    rgba.copy(raw, y * stride + 1, y * width * 4, (y + 1) * width * 4);
  }
  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', compressed), pngChunk('IEND', Buffer.alloc(0))]);
}

function clamp01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }

function blendPixel(buf, idx, r, g, b, a) {
  const alpha = clamp01(a);
  if (alpha <= 0) return;
  const dstA = buf[idx + 3] / 255;
  const outA = alpha + dstA * (1 - alpha);
  if (outA <= 1e-6) return;
  buf[idx] = Math.round((r * alpha + buf[idx] * dstA * (1 - alpha)) / outA);
  buf[idx + 1] = Math.round((g * alpha + buf[idx + 1] * dstA * (1 - alpha)) / outA);
  buf[idx + 2] = Math.round((b * alpha + buf[idx + 2] * dstA * (1 - alpha)) / outA);
  buf[idx + 3] = Math.round(outA * 255);
}

function roundedRectSdf(x, y, cx, cy, hw, hh, r) {
  const qx = Math.abs(x - cx) - hw + r;
  const qy = Math.abs(y - cy) - hh + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

function renderIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const s = size / 256;
  const cx = size * 0.5;
  const cy = size * 0.5;
  const half = size * 0.455;
  const radius = size * 0.21;

  // Dual-track waveforms (top: video blue, bottom: guitar tube amber)
  const bars = [0.22, 0.45, 0.82, 0.62, 0.35, 0.94, 0.72, 0.48, 0.86, 0.55, 0.30];
  const barCount = bars.length;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const d = roundedRectSdf(x + 0.5, y + 0.5, cx, cy, half, half, radius);
      if (d > 1.2) continue;

      const edgeCov = clamp01(0.5 - d);
      // Anodized dark charcoal gradient background
      const gy = y / size;
      const bgR = 20 + Math.round((1 - gy) * 14);
      const bgG = 22 + Math.round((1 - gy) * 15);
      const bgB = 27 + Math.round((1 - gy) * 18);
      blendPixel(rgba, idx, bgR, bgG, bgB, edgeCov);

      // Subtle machined rim highlight
      if (Math.abs(d + 2.2 * s) < 1.6 * s) {
        const rimAlpha = (1 - Math.abs(d + 2.2 * s) / (1.6 * s)) * 0.26 * edgeCov;
        blendPixel(rgba, idx, 255, 255, 255, rimAlpha);
      }

      // Warm subtle tube glow behind bottom lane
      const distGlow = Math.hypot((x - cx) / (size * 0.42), (y - size * 0.66) / (size * 0.28));
      if (distGlow < 1) {
        blendPixel(rgba, idx, 229, 147, 58, (1 - distGlow) * (1 - distGlow) * 0.18 * edgeCov);
      }

      // Horizontal center track divider
      if (Math.abs(y - cy) < 1.2 * s && Math.abs(x - cx) < size * 0.34) {
        blendPixel(rgba, idx, 255, 255, 255, 0.12 * edgeCov);
      }

      // Render waveform bars in both lanes
      const startX = size * 0.21;
      const spanX = size * 0.58;
      const stepX = spanX / (barCount - 1);
      const barHalfW = Math.max(1.2, 4.4 * s);

      for (let b = 0; b < barCount; b++) {
        const bx = startX + b * stepX;
        const dx = Math.abs(x + 0.5 - bx);
        if (dx > barHalfW + 1.2) continue;

        const amp = bars[b] * size * 0.115;

        // Top lane: Slate-Blue (#5B9CF5) iPhone video waveform
        const topCy = size * 0.355;
        const dTop = roundedRectSdf(x + 0.5, y + 0.5, bx, topCy, barHalfW, Math.max(barHalfW, amp), barHalfW);
        if (dTop < 1.0) {
          blendPixel(rgba, idx, 91, 156, 245, clamp01(0.5 - dTop) * edgeCov);
        }

        // Bottom lane: Warm Tube Amber (#E5933A -> #F5B562) Studio One guitar waveform
        const botCy = size * 0.645;
        const dBot = roundedRectSdf(x + 0.5, y + 0.5, bx, botCy, barHalfW, Math.max(barHalfW, amp), barHalfW);
        if (dBot < 1.0) {
          const lift = clamp01(1 - Math.abs(y - botCy) / Math.max(1, amp));
          blendPixel(rgba, idx, 229 + Math.round(lift * 18), 147 + Math.round(lift * 34), 58 + Math.round(lift * 34), clamp01(0.5 - dBot) * edgeCov);
        }
      }

      // Crisp vertical sync alignment cursor right down the middle
      const cursorHalfW = Math.max(0.8, 2.2 * s);
      const dCur = roundedRectSdf(x + 0.5, y + 0.5, cx, cy, cursorHalfW, size * 0.31, cursorHalfW);
      if (dCur < 1.0) {
        blendPixel(rgba, idx, 245, 243, 238, clamp01(0.5 - dCur) * 0.94 * edgeCov);
      }

      // Emerald lock dot at top of sync cursor
      const dotR = Math.max(1.5, 6.2 * s);
      const dDot = Math.hypot(x + 0.5 - cx, y + 0.5 - size * 0.175) - dotR;
      if (dDot < 1.0) {
        blendPixel(rgba, idx, 52, 199, 123, clamp01(0.5 - dDot) * edgeCov);
      }
    }
  }
  return encodePng(size, size, rgba);
}

function encodeIco(pngEntries) {
  // Windows ICO container with PNG-compressed images (supported since Windows Vista/7/10/11)
  const count = pngEntries.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);     // reserved
  header.writeUInt16LE(1, 2);     // type = 1 (ICO)
  header.writeUInt16LE(count, 4); // count

  const dirEntries = [];
  let offset = 6 + count * 16;
  for (const { size, png } of pngEntries) {
    const entry = Buffer.alloc(16);
    entry[0] = size >= 256 ? 0 : size;
    entry[1] = size >= 256 ? 0 : size;
    entry[2] = 0; // color count
    entry[3] = 0; // reserved
    entry.writeUInt16LE(1, 4);          // planes
    entry.writeUInt16LE(32, 6);         // bpp
    entry.writeUInt32LE(png.length, 8); // bytes in res
    entry.writeUInt32LE(offset, 12);    // offset
    dirEntries.push(entry);
    offset += png.length;
  }
  return Buffer.concat([header, ...dirEntries, ...pngEntries.map((e) => e.png)]);
}

const sizes = [256, 128, 64, 48, 32, 16];
const entries = sizes.map((size) => ({ size, png: renderIcon(size) }));

fs.writeFileSync(path.join(buildDir, 'icon.png'), entries[0].png);
fs.writeFileSync(path.join(buildDir, 'icon.ico'), encodeIco(entries));
console.log(`Generated build/icon.png (${entries[0].png.length}B) and build/icon.ico (${sizes.join('/')}px)`);
