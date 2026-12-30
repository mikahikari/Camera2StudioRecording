const fs = require('fs');
const path = require('path');

/**
 * Generates realistic studio stereo convolution Impulse Responses (48 kHz, 32-bit float PCM WAV).
 * Both the browser Web Audio ConvolverNode and FFmpeg `afir` consume the exact same WAV files,
 * ensuring WYSIWYG parity between real-time preview and final rendered exports.
 */

const SAMPLE_RATE = 48000;
const MIN_DECAY_SEC = 0.25;
const MAX_DECAY_SEC = 6.0;
const MIN_PREDELAY_MS = 0;
const MAX_PREDELAY_MS = 120;
const DEFAULT_MAX_CACHE_FILES = 32;

const _inFlightIrWrites = new Map();

function parseOptionalFinite(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function normalizeIrParams({ presetId = 'plate', decaySec, preDelayMs } = {}) {
  if (!presetId || presetId === 'none') {
    return null;
  }
  const preset = (REVERB_PRESETS[presetId] && presetId !== 'none')
    ? REVERB_PRESETS[presetId]
    : REVERB_PRESETS.plate;
  const parsedDecay = parseOptionalFinite(decaySec);
  const parsedPreDelay = parseOptionalFinite(preDelayMs);
  const rawDecay = parsedDecay !== null ? parsedDecay : (preset.decaySec || 1.6);
  const rawPreDelay = parsedPreDelay !== null ? parsedPreDelay : (preset.preDelayMs ?? 14);
  const clampedDecay = Number(Math.max(MIN_DECAY_SEC, Math.min(MAX_DECAY_SEC, rawDecay)).toFixed(2));
  const clampedPreDelay = Math.round(Math.max(MIN_PREDELAY_MS, Math.min(MAX_PREDELAY_MS, rawPreDelay)));
  return {
    preset,
    presetId: preset.id,
    decaySec: clampedDecay,
    preDelayMs: clampedPreDelay,
    fileName: `ir_${preset.id}_d${clampedDecay}_p${clampedPreDelay}.wav`,
  };
}

const REVERB_PRESETS = {
  none: {
    id: 'none',
    label: '关闭（纯干声）',
    decaySec: 0,
    preDelayMs: 0,
    damping: 0.5,
    earlyLevel: 0,
    stereoWidth: 1,
  },
  plate: {
    id: 'plate',
    label: 'Studio Plate（吉他板式混响）',
    decaySec: 1.8,
    preDelayMs: 14,
    damping: 0.34,
    earlyLevel: 0.32,
    stereoWidth: 0.92,
    bright: true,
    springFlutter: false,
  },
  room: {
    id: 'room',
    label: 'Warm Room（录音棚自然房间）',
    decaySec: 0.95,
    preDelayMs: 8,
    damping: 0.56,
    earlyLevel: 0.65,
    stereoWidth: 0.78,
    bright: false,
    springFlutter: false,
  },
  spring: {
    id: 'spring',
    label: 'Spring Vibe（音箱弹簧混响）',
    decaySec: 1.45,
    preDelayMs: 22,
    damping: 0.42,
    earlyLevel: 0.48,
    stereoWidth: 0.65,
    bright: true,
    springFlutter: true,
  },
  hall: {
    id: 'hall',
    label: 'Concert Hall（宽广厅堂混响）',
    decaySec: 2.9,
    preDelayMs: 28,
    damping: 0.46,
    earlyLevel: 0.38,
    stereoWidth: 1.0,
    bright: false,
    springFlutter: false,
  },
};

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function generateStereoIrSamples({
  presetId = 'plate',
  decaySec,
  preDelayMs,
  sampleRate = SAMPLE_RATE,
} = {}) {
  if (!presetId || presetId === 'none') {
    return {
      left: new Float32Array(0),
      right: new Float32Array(0),
      sampleRate,
      totalSamples: 0,
    };
  }
  const normalized = normalizeIrParams({ presetId, decaySec, preDelayMs });
  const preset = normalized.preset;
  const rt60 = normalized.decaySec;
  const preDelay = normalized.preDelayMs;
  const preDelaySamples = Math.round((preDelay / 1000) * sampleRate);
  const tailSamples = Math.round(rt60 * 1.15 * sampleRate);
  const totalSamples = Math.max(1024, preDelaySamples + tailSamples);

  const left = new Float32Array(totalSamples);
  const right = new Float32Array(totalSamples);

  const seedBase = preset.id.split('').reduce((acc, ch) => acc * 31 + ch.charCodeAt(0), 1337);
  const randL = mulberry32(seedBase + 17);
  const randR = mulberry32(seedBase + 997);

  // Early reflections (distinct stereo room taps)
  const earlyTaps = [
    { ms: 5.2, gainL: 0.62, gainR: 0.35 },
    { ms: 8.7, gainL: 0.38, gainR: 0.58 },
    { ms: 13.4, gainL: 0.45, gainR: 0.31 },
    { ms: 19.1, gainL: 0.28, gainR: 0.44 },
    { ms: 26.8, gainL: 0.33, gainR: 0.24 },
    { ms: 34.5, gainL: 0.21, gainR: 0.30 },
    { ms: 43.2, gainL: 0.17, gainR: 0.19 },
  ];
  const earlyScale = preset.earlyLevel ?? 0.4;
  for (const tap of earlyTaps) {
    const idx = preDelaySamples + Math.round((tap.ms / 1000) * sampleRate);
    if (idx < totalSamples) {
      const signL = randL() > 0.5 ? 1 : -1;
      const signR = randR() > 0.5 ? 1 : -1;
      left[idx] += tap.gainL * earlyScale * signL;
      right[idx] += tap.gainR * earlyScale * signR;
    }
  }

  // Dense exponentially decaying stereo velvet/gaussian diffuse tail with progressive HF damping
  const decayRate = Math.log(1000) / (rt60 * sampleRate); // -60 dB at rt60
  const damping = preset.damping ?? 0.45;
  const attackSamples = Math.max(1, Math.round((preset.bright ? 0.008 : 0.022) * sampleRate));

  let lpL = 0;
  let lpR = 0;
  let hpL = 0;
  let hpR = 0;
  const hpAlpha = 0.992; // Gentle sub-bass trim (~60 Hz) so guitar reverb stays clean, not muddy

  for (let i = 0; i < tailSamples; i++) {
    const idx = preDelaySamples + i;
    const progress = i / tailSamples;
    const env = Math.exp(-decayRate * i) * Math.min(1, i / attackSamples);

    // Box-Muller-ish dense noise (sum of 3 uniforms approximates Gaussian)
    let nL = (randL() + randL() + randL() - 1.5) * 0.65;
    let nR = (randR() + randR() + randR() - 1.5) * 0.65;

    // Optional spring metallic dispersion / flutter
    if (preset.springFlutter) {
      const flutter = 1 + 0.25 * Math.sin(2 * Math.PI * (31 * i / sampleRate));
      const chirp = Math.sin(2 * Math.PI * (920 + 680 * Math.exp(-i / (0.09 * sampleRate))) * (i / sampleRate));
      nL = (nL * 0.78 + chirp * 0.22 * Math.exp(-i / (0.18 * sampleRate))) * flutter;
      nR = (nR * 0.78 - chirp * 0.22 * Math.exp(-i / (0.18 * sampleRate))) * flutter;
    }

    // Progressive low-pass damping as tail decays (higher frequencies die faster like real rooms)
    const lpCoeff = Math.min(0.92, Math.max(0.08, damping * (0.35 + 0.95 * progress)));
    lpL = lpL * lpCoeff + nL * (1 - lpCoeff);
    lpR = lpR * lpCoeff + nR * (1 - lpCoeff);

    // Gentle high-pass to prevent low-end mud on electric guitar palm mutes
    hpL = hpAlpha * hpL + (1 - hpAlpha) * lpL;
    hpR = hpAlpha * hpR + (1 - hpAlpha) * lpR;
    const cleanL = lpL - hpL;
    const cleanR = lpR - hpR;

    // Stereo width blend
    const width = preset.stereoWidth ?? 0.9;
    const mid = 0.5 * (cleanL + cleanR);
    const side = 0.5 * (cleanL - cleanR) * width;

    left[idx] += (mid + side) * env;
    right[idx] += (mid - side) * env;
  }

  // Energy-normalize IR so wet gain stays predictable regardless of decay length
  let energy = 0;
  for (let i = 0; i < totalSamples; i++) {
    energy += left[i] * left[i] + right[i] * right[i];
  }
  const rmsEnergy = Math.sqrt(energy / 2) || 1;
  const targetGain = 0.85 / rmsEnergy;
  for (let i = 0; i < totalSamples; i++) {
    left[i] = Math.max(-0.99, Math.min(0.99, left[i] * targetGain));
    right[i] = Math.max(-0.99, Math.min(0.99, right[i] * targetGain));
  }

  return { left, right, sampleRate, totalSamples };
}

function encodeStereoWav32Float(left, right, sampleRate) {
  const numChannels = 2;
  const bytesPerSample = 4; // IEEE float32
  const numFrames = left.length;
  const dataSize = numFrames * numChannels * bytesPerSample;
  const buffer = Buffer.alloc(44 + dataSize);

  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16); // PCM/IEEE fmt chunk size
  buffer.writeUInt16LE(3, 20); // Format 3 = IEEE 32-bit float
  buffer.writeUInt16LE(numChannels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * numChannels * bytesPerSample, 28);
  buffer.writeUInt16LE(numChannels * bytesPerSample, 32);
  buffer.writeUInt16LE(bytesPerSample * 8, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);

  let offset = 44;
  for (let i = 0; i < numFrames; i++) {
    buffer.writeFloatLE(left[i], offset);
    offset += 4;
    buffer.writeFloatLE(right[i], offset);
    offset += 4;
  }
  return buffer;
}

function touchFileMtime(filePath) {
  try {
    const now = new Date();
    fs.utimesSync(filePath, now, now);
  } catch {
    // Non-fatal if locked or unsupported
  }
}

function pruneIrCacheDir(cacheDir, { maxFiles = DEFAULT_MAX_CACHE_FILES, keepPath = null } = {}) {
  if (!cacheDir || maxFiles <= 0 || !fs.existsSync(cacheDir)) return 0;
  let entries;
  try {
    entries = fs.readdirSync(cacheDir);
  } catch {
    return 0;
  }

  const nowMs = Date.now();
  const irFiles = [];
  for (const name of entries) {
    const full = path.join(cacheDir, name);
    if (/^\.ir_.*\.tmp$/i.test(name)) {
      // Opportunistically clean up abandoned temp files older than 5 minutes
      try {
        const st = fs.statSync(full);
        if (nowMs - st.mtimeMs > 5 * 60 * 1000) fs.unlinkSync(full);
      } catch {}
      continue;
    }
    if (!/^ir_.*\.wav$/i.test(name)) continue;
    try {
      const st = fs.statSync(full);
      if (st.isFile()) {
        irFiles.push({ path: full, mtimeMs: st.mtimeMs });
      }
    } catch {}
  }

  if (irFiles.length <= maxFiles) return 0;
  irFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const normalizedKeep = keepPath ? path.resolve(keepPath) : null;
  let removed = 0;
  let kept = 0;
  for (const item of irFiles) {
    const isKeep = normalizedKeep && path.resolve(item.path) === normalizedKeep;
    if (isKeep || kept < maxFiles) {
      kept++;
      continue;
    }
    try {
      fs.unlinkSync(item.path);
      removed++;
    } catch {
      // Ignore transient Windows EBUSY/EPERM if file is being read
    }
  }
  return removed;
}

function writeAtomicSync(filePath, wavBuf) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tmpPath = path.join(
    dir,
    `.${base}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`
  );
  try {
    fs.writeFileSync(tmpPath, wavBuf);
    try {
      fs.renameSync(tmpPath, filePath);
    } catch (renameErr) {
      try { fs.unlinkSync(tmpPath); } catch {}
      if (!fs.existsSync(filePath)) throw renameErr;
    }
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

async function writeAtomicAsync(filePath, wavBuf) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tmpPath = path.join(
    dir,
    `.${base}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`
  );
  try {
    await fs.promises.writeFile(tmpPath, wavBuf);
    try {
      await fs.promises.rename(tmpPath, filePath);
    } catch (renameErr) {
      try { await fs.promises.unlink(tmpPath); } catch {}
      if (!fs.existsSync(filePath)) throw renameErr;
    }
  } catch (err) {
    try { await fs.promises.unlink(tmpPath); } catch {}
    throw err;
  }
}

function ensureIrWavFile(cacheDir, { presetId = 'plate', decaySec, preDelayMs } = {}, options = {}) {
  const normalized = normalizeIrParams({ presetId, decaySec, preDelayMs });
  if (!normalized) return null;

  fs.mkdirSync(cacheDir, { recursive: true });
  const filePath = path.join(cacheDir, normalized.fileName);
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_CACHE_FILES;

  if (fs.existsSync(filePath)) {
    touchFileMtime(filePath);
    return filePath;
  }

  const { left, right, sampleRate } = generateStereoIrSamples({
    presetId: normalized.presetId,
    decaySec: normalized.decaySec,
    preDelayMs: normalized.preDelayMs,
  });
  const wavBuf = encodeStereoWav32Float(left, right, sampleRate);
  writeAtomicSync(filePath, wavBuf);
  pruneIrCacheDir(cacheDir, { maxFiles, keepPath: filePath });
  return filePath;
}

async function ensureIrWavFileAsync(cacheDir, { presetId = 'plate', decaySec, preDelayMs } = {}, options = {}) {
  const normalized = normalizeIrParams({ presetId, decaySec, preDelayMs });
  if (!normalized) return null;

  await fs.promises.mkdir(cacheDir, { recursive: true });
  const filePath = path.join(cacheDir, normalized.fileName);
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_CACHE_FILES;

  if (fs.existsSync(filePath)) {
    touchFileMtime(filePath);
    return filePath;
  }

  const inFlightKey = path.resolve(filePath);
  if (_inFlightIrWrites.has(inFlightKey)) {
    return _inFlightIrWrites.get(inFlightKey);
  }

  const task = (async () => {
    // Yield once so HTTP request routing/timers stay responsive before synthesis
    await new Promise((resolve) => setImmediate(resolve));
    if (fs.existsSync(filePath)) {
      touchFileMtime(filePath);
      return filePath;
    }
    const { left, right, sampleRate } = generateStereoIrSamples({
      presetId: normalized.presetId,
      decaySec: normalized.decaySec,
      preDelayMs: normalized.preDelayMs,
    });
    await new Promise((resolve) => setImmediate(resolve));
    const wavBuf = encodeStereoWav32Float(left, right, sampleRate);
    await writeAtomicAsync(filePath, wavBuf);
    pruneIrCacheDir(cacheDir, { maxFiles, keepPath: filePath });
    return filePath;
  })();

  _inFlightIrWrites.set(inFlightKey, task);
  try {
    return await task;
  } finally {
    if (_inFlightIrWrites.get(inFlightKey) === task) {
      _inFlightIrWrites.delete(inFlightKey);
    }
  }
}

module.exports = {
  REVERB_PRESETS,
  SAMPLE_RATE,
  DEFAULT_MAX_CACHE_FILES,
  normalizeIrParams,
  generateStereoIrSamples,
  encodeStereoWav32Float,
  pruneIrCacheDir,
  ensureIrWavFile,
  ensureIrWavFileAsync,
};
