import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { SyncAudioEngine } from '../renderer/audioEngine.js';

const require = createRequire(import.meta.url);
const {
  getBinaryPaths,
  runProcess,
  buildFxFilterSteps,
  renderAlignedAudioWav,
} = require('../server/ffmpeg');
const {
  nextPow2,
  highPassFilter,
  crossCorrelate,
  alignAudioTracks,
  computeWaveformPeaks,
} = require('../server/aligner');
const {
  generateStereoIrSamples,
  encodeStereoWav32Float,
  ensureIrWavFile,
  ensureIrWavFileAsync,
} = require('../server/reverbIr');
const { startStandaloneServer } = require('../server/standalone');

const { ffmpegPath } = getBinaryPaths();

function encodeMonoWav32Float(samples, sampleRate) {
  const dataSize = samples.length * 4;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(3, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(32, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < samples.length; i++) {
    buf.writeFloatLE(samples[i], 44 + i * 4);
  }
  return buf;
}

async function decodeStereoFloat32(filePath, sr = 48000) {
  const { stdout } = await runProcess(
    ffmpegPath,
    ['-v', 'error', '-i', filePath, '-f', 'f32le', '-ac', '2', '-ar', String(sr), 'pipe:1'],
    { collectStdoutBuffer: true }
  );
  const byteLen = stdout.byteLength - (stdout.byteLength % 8);
  const copy = new Uint8Array(byteLen);
  copy.set(stdout.subarray(0, byteLen));
  const interleaved = new Float32Array(copy.buffer);
  const frames = interleaved.length / 2;
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    left[i] = interleaved[2 * i];
    right[i] = interleaved[2 * i + 1];
  }
  return { left, right, frames };
}

function rmsSlice(arr, start = 0, end = arr.length) {
  let sumSq = 0;
  const s = Math.max(0, start);
  const e = Math.min(arr.length, end);
  for (let i = s; i < e; i++) sumSq += arr[i] * arr[i];
  return Math.sqrt(sumSq / Math.max(1, e - s));
}

function peakSlice(arr, start = 0, end = arr.length) {
  let peak = 0;
  const s = Math.max(0, start);
  const e = Math.min(arr.length, end);
  for (let i = s; i < e; i++) {
    const a = Math.abs(arr[i]);
    if (a > peak) peak = a;
  }
  return peak;
}

function synthesizeGuitarLike(durationSec, sr = 16000) {
  const n = Math.floor(durationSec * sr);
  const out = new Float32Array(n);
  let seed = 1337;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296 - 0.5;
  };
  const notes = [0.3, 0.9, 1.55, 2.3, 3.1, 3.85, 4.6, 5.5, 6.4, 7.2];
  for (let idx = 0; idx < notes.length; idx++) {
    const start = Math.floor(notes[idx] * sr);
    const freq = 110 + (idx % 5) * 44;
    const len = Math.floor(0.45 * sr);
    for (let i = 0; i < len && start + i < n; i++) {
      const t = i / sr;
      const env = Math.min(1, i / (0.003 * sr)) * Math.exp(-t / 0.16);
      const click = i < 0.01 * sr ? rand() * 0.65 * Math.exp(-t / 0.003) : 0;
      const tone = 0.6 * Math.sin(2 * Math.PI * freq * t) + 0.3 * Math.sin(2 * Math.PI * freq * 2 * t);
      out[start + i] += (tone * env + click) * 0.7;
    }
  }
  return out;
}

function shiftPcm(sig, shiftSamples, outLen) {
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const src = i - shiftSamples;
    if (src >= 0 && src < sig.length) out[i] = sig[src];
  }
  return out;
}

function createMockAudioEnv() {
  class MockParam {
    constructor(val = 0) {
      this.value = val;
      this.target = val;
      this.history = [];
    }
    setTargetAtTime(val, t, tc) {
      this.target = val;
      this.value = val;
      this.history.push({ val, t, tc });
    }
  }

  class MockNode {
    constructor(type) {
      this.nodeType = type;
      this.connections = [];
    }
    connect(dest, outputIndex = 0) {
      this.connections.push({ dest, outputIndex });
    }
    disconnect() {
      this.connections = [];
    }
  }

  class MockAudioContext {
    constructor(opts = {}) {
      this.sampleRate = opts.sampleRate || 48000;
      this.state = 'running';
      this.currentTime = 0;
      this.closed = false;
      this.destination = new MockNode('destination');
      this.createdSources = [];
      this.resumeHook = null;
      this.decodeHook = null;
    }
    async resume() {
      if (this.resumeHook) await this.resumeHook();
      this.state = 'running';
    }
    async close() {
      this.closed = true;
      this.state = 'closed';
    }
    createBuffer(channels, length, sr) {
      return { numberOfChannels: channels, length, sampleRate: sr, duration: length / sr };
    }
    createGain() {
      const n = new MockNode('gain');
      n.gain = new MockParam(1);
      return n;
    }
    createBiquadFilter() {
      const n = new MockNode('biquad');
      n.type = 'lowpass';
      n.frequency = new MockParam(350);
      n.Q = new MockParam(1);
      n.gain = new MockParam(0);
      return n;
    }
    createDynamicsCompressor() {
      const n = new MockNode('compressor');
      n.threshold = new MockParam(-24);
      n.knee = new MockParam(30);
      n.ratio = new MockParam(12);
      n.attack = new MockParam(0.003);
      n.release = new MockParam(0.25);
      return n;
    }
    createConvolver() {
      const n = new MockNode('convolver');
      n.normalize = true;
      n.buffer = null;
      return n;
    }
    createChannelSplitter() {
      return new MockNode('splitter');
    }
    createAnalyser() {
      const n = new MockNode('analyser');
      n.fftSize = 2048;
      n.getFloatTimeDomainData = (buf) => buf.fill(0);
      return n;
    }
    createBufferSource() {
      const n = new MockNode('bufferSource');
      n.buffer = null;
      n.playbackRate = new MockParam(1);
      n.startedAt = null;
      n.startOffset = null;
      n.stopped = false;
      n.onended = null;
      n.start = (when = 0, offset = 0) => {
        n.startedAt = when;
        n.startOffset = offset;
      };
      n.stop = () => {
        n.stopped = true;
      };
      this.createdSources.push(n);
      return n;
    }
    async decodeAudioData(arrBuf) {
      if (this.decodeHook) return this.decodeHook(arrBuf);
      const tag = new TextDecoder().decode(new Uint8Array(arrBuf));
      return { duration: 10.0, sampleRate: 48000, tag };
    }
  }

  class MockVideoElement {
    constructor() {
      this.currentTime = 0;
      this.duration = 20;
      this.paused = true;
      this.ended = false;
      this.muted = false;
      this.volume = 1;
      this.playbackRate = 1;
      this.listeners = new Map();
      this.playHook = null;
    }
    addEventListener(ev, fn) {
      if (!this.listeners.has(ev)) this.listeners.set(ev, new Set());
      this.listeners.get(ev).add(fn);
    }
    removeEventListener(ev, fn) {
      this.listeners.get(ev)?.delete(fn);
    }
    dispatch(ev) {
      for (const fn of this.listeners.get(ev) || []) fn();
    }
    async play() {
      if (this.playHook) await this.playHook();
      this.paused = false;
    }
    pause() {
      this.paused = true;
    }
  }

  return { MockAudioContext, MockVideoElement };
}

function httpGetRaw(url) {
  return new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      })
      .on('error', reject);
  });
}

async function runIssue7Tests(tmpRoot) {
  console.log('\n=== [Issue #7] FFmpeg afir Convolution Reverb & Web Audio Parity ===');

  const sr = 48000;
  // 2s test pulse: 150ms 220Hz decaying pulse + 1.85s silence (same protocol as Issue #7)
  const pulse = new Float32Array(sr * 2);
  for (let i = 0; i < Math.floor(0.15 * sr); i++) {
    const t = i / sr;
    pulse[i] = 0.6 * Math.sin(2 * Math.PI * 220 * t) * Math.exp(-t / 0.045);
  }
  const pulseWav = path.join(tmpRoot, 'pulse_2s.wav');
  fs.writeFileSync(pulseWav, encodeStereoWav32Float(pulse, pulse, sr));

  const irDir = path.join(tmpRoot, 'ir_issue7');
  const plateIrPath = ensureIrWavFile(irDir, { presetId: 'plate', decaySec: 1.8, preDelayMs: 14 });
  const plateIr = generateStereoIrSamples({ presetId: 'plate', decaySec: 1.8, preDelayMs: 14, sampleRate: sr });

  // 7.1 Exact linear convolution parity (Web Audio ConvolverNode(normalize=false) vs FFmpeg afir=dry=1:wet=1:gtype=none)
  // Compute exact linear convolution on left channel for 2s output
  const convRef = new Float32Array(pulse.length);
  const pulseActiveLen = Math.floor(0.15 * sr);
  for (let n = 0; n < convRef.length; n++) {
    let acc = 0;
    const kMax = Math.min(n, pulseActiveLen - 1);
    for (let k = 0; k <= kMax; k++) {
      const irIdx = n - k;
      if (irIdx < plateIr.left.length) acc += pulse[k] * plateIr.left[irIdx];
    }
    convRef[n] = acc;
  }

  const wetOnlyWav = path.join(tmpRoot, 'afir_wet_only.wav');
  await runProcess(ffmpegPath, [
    '-y', '-v', 'error',
    '-i', pulseWav,
    '-i', plateIrPath,
    '-filter_complex', '[0:a][1:a]afir=dry=1:wet=1:gtype=none[out]',
    '-map', '[out]',
    '-t', '2.0',
    '-c:a', 'pcm_f32le', '-ar', '48000', '-ac', '2',
    wetOnlyWav,
  ]);
  const wetOnly = await decodeStereoFloat32(wetOnlyWav, sr);
  const refTotalRms = rmsSlice(convRef, 0, pulse.length);
  const refTailRms = rmsSlice(convRef, Math.floor(0.5 * sr), pulse.length);
  const ffTotalRms = rmsSlice(wetOnly.left, 0, pulse.length);
  const ffTailRms = rmsSlice(wetOnly.left, Math.floor(0.5 * sr), pulse.length);
  const totalDbDiff = 20 * Math.log10(ffTotalRms / refTotalRms);
  const tailDbDiff = 20 * Math.log10(ffTailRms / refTailRms);
  console.log(
    `[7.1] Linear conv vs afir(gtype=none): refTotalRMS=${refTotalRms.toFixed(6)}, ffTotalRMS=${ffTotalRms.toFixed(6)} (${totalDbDiff.toFixed(4)} dB); ` +
      `refTailRMS=${refTailRms.toFixed(6)}, ffTailRMS=${ffTailRms.toFixed(6)} (${tailDbDiff.toFixed(4)} dB)`
  );
  assert.ok(Math.abs(totalDbDiff) < 0.02, `Expected total RMS match within 0.02 dB, got ${totalDbDiff} dB`);
  assert.ok(Math.abs(tailDbDiff) < 0.02, `Expected tail RMS match within 0.02 dB, got ${tailDbDiff} dB`);

  // 7.2 Full renderAlignedAudioWav dry vs reverbMix=0.5 tail energy verification
  const dryOut = path.join(tmpRoot, 'render_dry.wav');
  const wetOut = path.join(tmpRoot, 'render_reverb.wav');
  await renderAlignedAudioWav({
    audioPath: pulseWav,
    videoDurationSec: 2.0,
    offsetMs: 0,
    fx: { enabled: true, reverbPreset: 'plate', reverbMix: 0, reverbDecay: 1.8, preDelayMs: 14 },
    outputWavPath: dryOut,
    irCacheDir: irDir,
  });
  await renderAlignedAudioWav({
    audioPath: pulseWav,
    videoDurationSec: 2.0,
    offsetMs: 0,
    fx: { enabled: true, reverbPreset: 'plate', reverbMix: 0.5, reverbDecay: 1.8, preDelayMs: 14 },
    outputWavPath: wetOut,
    irCacheDir: irDir,
  });
  const dryPcm = await decodeStereoFloat32(dryOut, sr);
  const wetPcm = await decodeStereoFloat32(wetOut, sr);
  const dryTailRms = rmsSlice(dryPcm.left, Math.floor(0.5 * sr), sr * 2);
  const wetTailRms = rmsSlice(wetPcm.left, Math.floor(0.5 * sr), sr * 2);
  const wetTailPeak = peakSlice(wetPcm.left, Math.floor(0.5 * sr), sr * 2);
  console.log(
    `[7.2] renderAlignedAudioWav(reverbMix=0.5): dryTailRMS=${dryTailRms.toFixed(6)}, wetTailRMS=${wetTailRms.toFixed(6)}, wetTailPeak=${wetTailPeak.toFixed(6)}`
  );
  assert.ok(dryTailRms < 1e-4, `Dry tail should be silent, got ${dryTailRms}`);
  assert.ok(wetTailRms > 0.004, `Reverb tail RMS must be clearly audible (> 0.004), got ${wetTailRms}`);
  assert.ok(wetTailPeak > 0.02, `Reverb tail peak must be > 0.02, got ${wetTailPeak}`);

  // 7.3 Custom mono IR (48 kHz & 44.1 kHz) parity vs duplicated stereo IR (0.00 dB, fixing -3 dB mono upmix attenuation)
  const monoIr48Path = path.join(tmpRoot, 'custom_mono_48k.wav');
  const stereoDupIr48Path = path.join(tmpRoot, 'custom_stereo_dup_48k.wav');
  const monoIr44Path = path.join(tmpRoot, 'custom_mono_44k.wav');
  fs.writeFileSync(monoIr48Path, encodeMonoWav32Float(plateIr.left, sr));
  fs.writeFileSync(stereoDupIr48Path, encodeStereoWav32Float(plateIr.left, plateIr.left, sr));
  await runProcess(ffmpegPath, ['-y', '-v', 'error', '-i', monoIr48Path, '-ar', '44100', '-ac', '1', '-c:a', 'pcm_f32le', monoIr44Path]);

  const outMono48 = path.join(tmpRoot, 'render_mono48_ir.wav');
  const outStereoDup48 = path.join(tmpRoot, 'render_stereodup48_ir.wav');
  const outMono44 = path.join(tmpRoot, 'render_mono44_ir.wav');
  for (const [customIrPath, outputWavPath] of [
    [monoIr48Path, outMono48],
    [stereoDupIr48Path, outStereoDup48],
    [monoIr44Path, outMono44],
  ]) {
    await renderAlignedAudioWav({
      audioPath: pulseWav,
      videoDurationSec: 2.0,
      offsetMs: 0,
      fx: { enabled: true, reverbPreset: 'custom', customIrPath, reverbMix: 0.6 },
      outputWavPath,
      irCacheDir: irDir,
    });
  }
  const pcmMono48 = await decodeStereoFloat32(outMono48, sr);
  const pcmStereoDup48 = await decodeStereoFloat32(outStereoDup48, sr);
  const pcmMono44 = await decodeStereoFloat32(outMono44, sr);
  const rmsMono48 = rmsSlice(pcmMono48.left, Math.floor(0.5 * sr), sr * 2);
  const rmsStereoDup48 = rmsSlice(pcmStereoDup48.left, Math.floor(0.5 * sr), sr * 2);
  const rmsMono44 = rmsSlice(pcmMono44.left, Math.floor(0.5 * sr), sr * 2);
  const mono48DiffDb = 20 * Math.log10(rmsMono48 / rmsStereoDup48);
  const mono44DiffDb = 20 * Math.log10(rmsMono44 / rmsStereoDup48);
  console.log(
    `[7.3] Custom Mono IR parity: stereoDup=${rmsStereoDup48.toFixed(6)}, mono48k=${rmsMono48.toFixed(6)} (${mono48DiffDb.toFixed(4)} dB), ` +
      `mono44.1k=${rmsMono44.toFixed(6)} (${mono44DiffDb.toFixed(4)} dB)`
  );
  assert.ok(Math.abs(mono48DiffDb) < 0.05, `Mono 48k IR must match stereo L=R IR within 0.05 dB, got ${mono48DiffDb} dB`);
  assert.ok(Math.abs(mono44DiffDb) < 0.25, `Mono 44.1k resampled IR must match within 0.25 dB, got ${mono44DiffDb} dB`);

  // 7.4 Filter graph inspection + Web Audio SyncAudioEngine FX parameter parity
  const filterMono = buildFxFilterSteps({
    inputLabel: '0:a',
    irInputIndex: 1,
    irChannels: 1,
    fx: { enabled: true, reverbPreset: 'custom', reverbMix: 0.5, highPassHz: 900, compEnabled: true, compThresholdDb: 0, compRatio: 4 },
  }).join(';');
  assert.ok(filterMono.includes('afir=dry=1:wet=1:gtype=none:irfmt=mono'), 'Mono IR must use afir=dry=1:wet=1:gtype=none:irfmt=mono');
  assert.ok(!filterMono.includes('dry=0'), 'Must never emit afir dry=0');
  assert.ok(filterMono.includes('highpass=f=400'), 'HPF must clamp to 400 Hz');
  assert.ok(filterMono.includes('acompressor=threshold=1.00000:ratio=4.00:attack=8:release=120:knee=2.8284:makeup=1.5'), 'Compressor must honor 0 dB threshold, knee=2.8284, makeup=1.5');

  const { MockAudioContext, MockVideoElement } = createMockAudioEnv();
  const prevAudioCtx = globalThis.AudioContext;
  globalThis.AudioContext = MockAudioContext;
  try {
    const vid = new MockVideoElement();
    const engine = new SyncAudioEngine(vid, { irDebounceMs: 0 });
    engine.ensureContext();

    // Butterworth Q = Math.SQRT1_2
    assert.ok(Math.abs(engine.hpf.Q.value - Math.SQRT1_2) < 1e-6, 'HPF Q must be Butterworth SQRT1_2');
    assert.ok(Math.abs(engine.lpf.Q.value - Math.SQRT1_2) < 1e-6, 'LPF Q must be Butterworth SQRT1_2');
    // Compressor knee = 9 dB & Limiter configured at 0.96 (-0.3546 dB)
    assert.equal(engine.compressor.knee.value, 9, 'Compressor knee must be 9 dB');
    assert.ok(engine.limiter, 'Output limiter node must exist');
    assert.ok(Math.abs(engine.limiter.threshold.value - 20 * Math.log10(0.96)) < 1e-4, 'Limiter threshold must match 0.96');
    assert.equal(engine.limiter.knee.value, 0);
    assert.equal(engine.limiter.ratio.value, 20);

    // When fx.enabled === false, HPF and LPF must be truly bypassed
    engine.applyFx({ enabled: false, highPassHz: 120, lowPassHz: 8000, compEnabled: true });
    assert.equal(engine.hpfActiveGain.gain.value, 0, 'HPF must be bypassed when fx.enabled=false');
    assert.equal(engine.hpfBypassGain.gain.value, 1, 'HPF bypass gain must be 1 when fx.enabled=false');
    assert.equal(engine.lpfActiveGain.gain.value, 0, 'LPF must be bypassed when fx.enabled=false');
    assert.equal(engine.lpfBypassGain.gain.value, 1, 'LPF bypass gain must be 1 when fx.enabled=false');
    assert.equal(engine.compActiveGain.gain.value, 0);
    assert.equal(engine.compBypassGain.gain.value, 1);

    // When fx.enabled === true: HPF clamped at 400 Hz, compThresholdDb=0 honored (not -18), makeup=1.5
    engine.applyFx({
      enabled: true,
      highPassHz: 950,
      lowPassHz: 12000,
      compEnabled: true,
      compThresholdDb: 0,
      compRatio: 4,
      reverbPreset: 'none',
    });
    assert.equal(engine.hpfActiveGain.gain.value, 1);
    assert.equal(engine.hpfBypassGain.gain.value, 0);
    assert.equal(engine.hpf.frequency.value, 400, 'Web Audio HPF must clamp at 400 Hz matching FFmpeg');
    assert.equal(engine.lpfActiveGain.gain.value, 1);
    assert.equal(engine.lpf.frequency.value, 12000);
    assert.equal(engine.compressor.threshold.value, 0, 'compThresholdDb=0 must NOT fall back to -18');
    assert.equal(engine.compressor.ratio.value, 4);
    assert.equal(engine.compActiveGain.gain.value, 1.5, 'compActiveGain must match FFmpeg makeup=1.5');
    assert.equal(engine.compBypassGain.gain.value, 0);

    // LPF >= 19500 or HPF < 20 must bypass just like FFmpeg
    engine.applyFx({ enabled: true, highPassHz: 10, lowPassHz: 19500, reverbPreset: 'none' });
    assert.equal(engine.hpfActiveGain.gain.value, 0);
    assert.equal(engine.hpfBypassGain.gain.value, 1);
    assert.equal(engine.lpfActiveGain.gain.value, 0);
    assert.equal(engine.lpfBypassGain.gain.value, 1);

    await engine.dispose();
    console.log('[7.4] Web Audio FX chain parity assertions passed!');
  } finally {
    globalThis.AudioContext = prevAudioCtx;
  }
}

async function runIssue8Tests() {
  console.log('\n=== [Issue #8] Aligner Silence/DC/NaN Rejection & Stage 2 Ranking/Peaking ===');
  const sr = 16000;
  const guitar = synthesizeGuitarLike(10, sr);

  // 8.1 All-zero silence (10s & 180s) must be rejected with Chinese error (never -minLag)
  const silence10s = new Float32Array(10 * sr);
  assert.throws(
    () => alignAudioTracks(silence10s, guitar, { sampleRate: sr }),
    /静音|无有效音频/,
    '10s silent video track must throw'
  );
  assert.throws(
    () => alignAudioTracks(guitar, silence10s, { sampleRate: sr }),
    /静音|无有效音频/,
    '10s silent audio track must throw'
  );
  const silence180s = new Float32Array(180 * sr);
  assert.throws(
    () => alignAudioTracks(silence180s, guitar, { sampleRate: sr }),
    /静音|无有效音频/,
    '180s silent track must throw instead of returning -120000 ms'
  );
  console.log('[8.1] 10s & 180s silence tracks cleanly rejected');

  // 8.2 Constant DC bias (1e-4 = -80 dBFS & 0.5): HPF has zero turn-on impulse & aligner rejects
  const dcWeak = new Float32Array(10 * sr).fill(1e-4);
  const hpDcWeak = highPassFilter(dcWeak, sr, 180);
  assert.equal(peakSlice(hpDcWeak), 0, 'highPassFilter on constant 1e-4 DC must produce exact 0 (no i=0 step impulse)');
  const dcStrong = new Float32Array(10 * sr).fill(0.5);
  const hpDcStrong = highPassFilter(dcStrong, sr, 180);
  assert.equal(peakSlice(hpDcStrong), 0, 'highPassFilter on constant 0.5 DC must produce exact 0');
  assert.throws(
    () => alignAudioTracks(dcWeak, guitar, { sampleRate: sr }),
    /静音|无有效音频/,
    'Constant 1e-4 DC track must be rejected (no fake reliability=high)'
  );
  assert.throws(
    () => alignAudioTracks(guitar, dcStrong, { sampleRate: sr }),
    /静音|无有效音频/,
    'Constant 0.5 DC track must be rejected'
  );
  console.log('[8.2] Constant DC bias (1e-4 & 0.5) produces 0 HPF impulse and is cleanly rejected');

  // 8.3 NaN / Infinity rejection (no silent zeroing)
  const nanTrack = guitar.slice();
  nanTrack[100] = Number.NaN;
  assert.throws(() => highPassFilter(nanTrack, sr), /NaN|Infinity|无效/, 'highPassFilter must reject NaN');
  assert.throws(() => alignAudioTracks(nanTrack, guitar, { sampleRate: sr }), /NaN|Infinity|无效/, 'alignAudioTracks must reject NaN');
  const infTrack = guitar.slice();
  infTrack[500] = Number.POSITIVE_INFINITY;
  assert.throws(() => alignAudioTracks(guitar, infTrack, { sampleRate: sr }), /NaN|Infinity|无效/, 'alignAudioTracks must reject Infinity');
  const wfPeaks = computeWaveformPeaks(nanTrack, 200);
  assert.ok(wfPeaks.every((v) => Number.isFinite(v)), 'computeWaveformPeaks must never output NaN');
  console.log('[8.3] NaN & Infinity cleanly rejected by aligner/HPF and guarded in waveform peaks');

  // 8.4 Wide triangle pulse topPeaks: must reject shoulder slope points at ±41 / 82 & never invert parabola
  const triLen = 2000;
  const tri = new Float64Array(triLen);
  const center = 1000;
  const halfW = 100;
  for (let i = -halfW; i <= halfW; i++) {
    tri[center + i] = 1 - Math.abs(i) / halfW;
  }
  const triCorr = crossCorrelate(tri, tri, { maxLagSamples: 400, exclusionRadius: 40 });
  console.log(`[8.4] Wide triangle topPeaks: ${JSON.stringify(triCorr.topPeaks.map((p) => ({ bestLag: p.bestLag, lag: Number(p.lag.toFixed(3)) })))}`);
  assert.equal(triCorr.bestLag, 0);
  assert.equal(triCorr.topPeaks.length, 1, 'Wide triangle pulse must only report 1 true local peak at lag=0 (no shoulder points at ±41 / 82)');
  assert.equal(triCorr.topPeaks[0].bestLag, 0);
  assert.ok(Math.abs(triCorr.topPeaks[0].lag) < 1e-6);

  // Flat all-zero direct crossCorrelate must return neutral lag=0, not -minLag
  const flatCorr = crossCorrelate(new Float64Array(256), new Float64Array(256), { maxLagSamples: 100 });
  assert.equal(flatCorr.bestLag, 0, 'Flat crossCorrelate must return neutral lag 0');
  assert.equal(flatCorr.zScore, 0);
  assert.equal(flatCorr.topPeaks.length, 0);

  // 8.5 Asymmetric [minLagSamples, maxLagSamples] & Stage 2 centered search vs -400ms distractor
  const sigA = new Float64Array(1000);
  const sigV = new Float64Array(1000);
  sigA[400] = 1;
  sigV[400 + 250] = 1.0;  // true peak at lag = +250
  sigV[400 - 150] = 2.5;  // stronger distractor at lag = -150 (-400 relative to +250)
  const centeredCorr = crossCorrelate(sigV, sigA, { minLagSamples: 250 - 100, maxLagSamples: 250 + 100, exclusionRadius: 10 });
  assert.equal(centeredCorr.bestLag, 250, 'Interval-bounded crossCorrelate must lock onto +250 ignoring -150 distractor');

  // Repeating riff alignment test (two similar bars 2.0s apart, with unique acoustic phase/variation on true bar)
  const riffBar = synthesizeGuitarLike(2.0, sr);
  const fullA = new Float32Array(sr * 10);
  // Bar 1 at 1.0s, Bar 2 at 3.0s (similar rhythm), Bar 3 at 5.0s (slightly different phrasing)
  fullA.set(riffBar, Math.floor(1.0 * sr));
  fullA.set(riffBar, Math.floor(3.0 * sr));
  const riffUnique = synthesizeGuitarLike(2.0, sr);
  for (let i = 0; i < riffUnique.length; i++) riffUnique[i] *= 0.85;
  fullA.set(riffUnique, Math.floor(5.0 * sr));
  const trueOffsetMs = 642.5;
  const shiftSamples = Math.round((trueOffsetMs / 1000) * sr);
  const fullV = shiftPcm(fullA, shiftSamples, fullA.length + shiftSamples + sr);
  const riffRes = alignAudioTracks(fullV, fullA, { sampleRate: sr });
  console.log(`[8.5] Repeating riff alignment: estimated=${riffRes.offsetMs} ms (true=${trueOffsetMs} ms, method=${riffRes.method}, conf=${riffRes.confidence}%)`);
  assert.ok(Math.abs(riffRes.offsetMs - trueOffsetMs) < 1.5, `Expected repeating riff alignment within 1.5ms, got ${riffRes.offsetMs} ms`);

  // Stage 2 candidate ranking contamination regression:
  // Primary peak at offset=+3600ms has only 0.4s overlap (< 0.5s -> skipped in Stage 2).
  // A much weaker unrelated secondary rhythm echo in the overlapping interior must NOT steal coarse.peakRatio and override it.
  const burstLen = Math.floor(0.38 * sr);
  const uniqueBurst = synthesizeGuitarLike(1.0, sr).subarray(Math.floor(0.28 * sr), Math.floor(0.28 * sr) + burstLen);
  const rankA = new Float32Array(4 * sr);
  const rankV = new Float32Array(4 * sr);
  // Put unique burst at start of rankA (0..0.38s) and end of rankV (3.6..3.98s) => true lag = +3600 ms (overlap = 0.4s < 0.5s)
  rankA.set(uniqueBurst, 0);
  rankV.set(uniqueBurst, Math.floor(3.6 * sr));
  // Add tiny uncorrelated low-amplitude background texture in the interior so Stage 1 has a secondary candidate
  for (let i = Math.floor(1.0 * sr); i < Math.floor(3.0 * sr); i++) {
    const t = i / sr;
    rankA[i] += 0.015 * Math.sin(2 * Math.PI * 330 * t);
    rankV[i] += 0.015 * Math.sin(2 * Math.PI * 415 * t);
  }
  const rankRes = alignAudioTracks(rankV, rankA, { sampleRate: sr });
  console.log(`[8.5b] Short-overlap primary preservation: estimated=${rankRes.offsetMs} ms (coarse=${rankRes.coarseOffsetMs} ms, method=${rankRes.method})`);
  assert.ok(
    Math.abs(rankRes.offsetMs - 3600) < 25,
    `Weak secondary candidate must NOT steal coarse.peakRatio and overwrite primary coarse peak (~3600ms), got ${rankRes.offsetMs} ms`
  );

  // 8.6 nextPow2 32-bit overflow protection
  assert.equal(nextPow2(1), 1);
  assert.equal(nextPow2(1000), 1024);
  assert.throws(() => nextPow2(2 ** 30 + 1), RangeError, 'nextPow2 must throw RangeError above safe limit (no 32-bit shift infinite loop)');
  assert.throws(() => nextPow2(0), RangeError);
  assert.throws(() => nextPow2(Number.NaN), RangeError);
  console.log('[8.6] nextPow2 overflow guards passed');

  // 8.7 Headphone silent-attenuator scenario: -50 dBFS unplugged pick bleed + accidental -2 dBFS screen tap / stand bump
  {
    const durSec = 45;
    const len = durSec * sr;
    const ampTrack = new Float32Array(len);
    const pickBleed = new Float32Array(len);
    let rng = 20261230;
    const nextRand = () => {
      rng = (rng * 1664525 + 1013904223) >>> 0;
      return rng / 4294967296 - 0.5;
    };
    const freqs = [110, 130.8, 146.8, 164.8, 196, 220, 246.9, 293.7];
    let cursor = 0.8;
    let idx = 0;
    while (cursor < durSec - 1.5) {
      const s = Math.floor(cursor * sr);
      const f = freqs[idx % freqs.length];
      const nLen = Math.floor(0.42 * sr);
      for (let i = 0; i < nLen && s + i < len; i++) {
        const t = i / sr;
        const env = Math.min(1, i / (0.002 * sr)) * Math.exp(-t / 0.19);
        const body = Math.sin(2 * Math.PI * f * t) + 0.5 * Math.sin(2 * Math.PI * f * 2 * t);
        ampTrack[s + i] += Math.tanh(body * 4.5 * env) * 0.65;
        if (i < Math.floor(0.025 * sr)) {
          // -50 dBFS (~0.00316) quiet unplugged string pick click
          pickBleed[s + i] += (nextRand() * 0.6 + Math.sin(2 * Math.PI * 2300 * t) * 0.4) * Math.exp(-t / 0.007) * 0.0032;
        }
      }
      cursor += 0.48 + ((idx * 17) % 5) * 0.09;
      idx++;
    }
    // Add -55 dBFS (~0.0018) room noise + mild room reflections + one loud -2 dBFS (~0.79) accidental phone screen tap
    const pickWithRoom = new Float32Array(len);
    const r1 = Math.round(0.013 * sr);
    const r2 = Math.round(0.029 * sr);
    for (let i = 0; i < len; i++) {
      const n = nextRand() * 0.0018;
      pickBleed[i] += n;
      pickWithRoom[i] = pickBleed[i] + (i >= r1 ? pickBleed[i - r1] * 0.35 : 0) + (i >= r2 ? pickBleed[i - r2] * 0.2 : 0);
    }
    // Inject a single -2 dBFS stand-bump / screen-tap transient at t=18.2s
    const tapIdx = Math.floor(18.2 * sr);
    for (let i = 0; i < Math.floor(0.02 * sr); i++) {
      const bump = Math.sin(2 * Math.PI * 420 * (i / sr)) * Math.exp(-i / (0.004 * sr)) * 0.79;
      pickBleed[tapIdx + i] += bump;
      pickWithRoom[tapIdx + i] += bump;
    }

    const trueOffsetMs = -1680.0;
    const shift = Math.round((Math.abs(trueOffsetMs) / 1000) * sr);
    const shiftedAmp = shiftPcm(ampTrack, shift, ampTrack.length + shift + sr);

    const resDry = alignAudioTracks(pickBleed, shiftedAmp, { sampleRate: sr });
    const resRoom = alignAudioTracks(pickWithRoom, shiftedAmp, { sampleRate: sr });
    console.log(`[8.7] Headphone -50dBFS + -2dBFS bump: dry=${resDry.offsetMs}ms (err=${Math.abs(resDry.offsetMs - trueOffsetMs).toFixed(2)}ms), room=${resRoom.offsetMs}ms (err=${Math.abs(resRoom.offsetMs - trueOffsetMs).toFixed(2)}ms)`);
    assert.ok(Math.abs(resDry.offsetMs - trueOffsetMs) < 5.0, `Headphone + bump (dry) drifted: ${resDry.offsetMs} ms`);
    assert.ok(Math.abs(resRoom.offsetMs - trueOffsetMs) < 5.0, `Headphone + bump (room) drifted: ${resRoom.offsetMs} ms`);
  }
}

async function runIssue9Tests(tmpRoot) {
  console.log('\n=== [Issue #9] Reverb IR Cache Governance & SyncAudioEngine Lifecycle ===');

  // 9.1 reverbIr clamp-before-naming & none preset interception
  const irDir = path.join(tmpRoot, 'ir_cache_test');
  const clampedPath = ensureIrWavFile(irDir, { presetId: 'plate', decaySec: 999, preDelayMs: -50 });
  assert.equal(path.basename(clampedPath), 'ir_plate_d6_p0.wav', 'Out-of-range params must be clamped BEFORE filename construction');
  const exactMaxPath = ensureIrWavFile(irDir, { presetId: 'plate', decaySec: 6.0, preDelayMs: 0 });
  assert.equal(clampedPath, exactMaxPath, 'Clamped and exact boundary params must share the same cache file');

  const defaultPath = ensureIrWavFile(irDir, { presetId: 'plate', decaySec: null, preDelayMs: '' });
  assert.equal(path.basename(defaultPath), 'ir_plate_d1.8_p14.wav', 'Null/empty params must fall back to preset defaults, NOT 0');

  const nonePath = ensureIrWavFile(irDir, { presetId: 'none', decaySec: 0, preDelayMs: 0 });
  assert.equal(nonePath, null, 'presetId=none must return null without creating a file');
  const noneSamples = generateStereoIrSamples({ presetId: 'none' });
  assert.equal(noneSamples.totalSamples, 0, 'generateStereoIrSamples(none) must return 0 frames (no noise)');
  assert.equal(noneSamples.left.length, 0);
  const filesNow = fs.readdirSync(irDir);
  assert.ok(!filesNow.some((f) => f.includes('ir_none')), 'No ir_none*.wav file may ever be written');
  console.log('[9.1] reverbIr clamp-before-naming, null fallback, and none interception passed');

  // 9.2 Atomic concurrent writes & disk LRU eviction
  const lruDir = path.join(tmpRoot, 'ir_lru_test');
  const concurrentPaths = await Promise.all(
    Array.from({ length: 6 }, () => ensureIrWavFileAsync(lruDir, { presetId: 'room', decaySec: 0.95, preDelayMs: 8 }, { maxFiles: 5 }))
  );
  assert.ok(concurrentPaths.every((p) => p === concurrentPaths[0]));
  const wavHeader = fs.readFileSync(concurrentPaths[0]).subarray(0, 12).toString('ascii');
  assert.ok(wavHeader.startsWith('RIFF') && wavHeader.includes('WAVE'), 'Atomic WAV must have valid RIFF/WAVE header');
  assert.ok(!fs.readdirSync(lruDir).some((f) => f.endsWith('.tmp')), 'No leftover .tmp files after atomic write');

  // Generate 8 distinct files with maxFiles=4, touching the first file before adding the rest
  const firstFile = ensureIrWavFile(lruDir, { presetId: 'plate', decaySec: 0.3, preDelayMs: 1 }, { maxFiles: 4 });
  const pastTime = new Date(Date.now() - 10_000);
  fs.utimesSync(firstFile, pastTime, pastTime);
  for (let i = 2; i <= 5; i++) {
    const fp = ensureIrWavFile(lruDir, { presetId: 'plate', decaySec: 0.3 + i * 0.1, preDelayMs: i }, { maxFiles: 4 });
    const t = new Date(Date.now() - (8 - i) * 1000);
    fs.utimesSync(fp, t, t);
  }
  const survivingBefore = fs.readdirSync(lruDir).filter((f) => f.endsWith('.wav'));
  assert.equal(survivingBefore.length, 4, `Disk IR cache must enforce maxFiles=4, got ${survivingBefore.length}`);
  assert.ok(!fs.existsSync(firstFile), 'Oldest untouched IR file must be evicted by LRU');

  // Now touch oldest remaining file via cache hit and create one more; touched file must survive!
  const oldestSurviving = survivingBefore
    .map((f) => ({ name: f, full: path.join(lruDir, f), mtimeMs: fs.statSync(path.join(lruDir, f)).mtimeMs }))
    .sort((a, b) => a.mtimeMs - b.mtimeMs)[0];
  const m = /^ir_plate_d([\d.]+)_p(\d+)\.wav$/.exec(oldestSurviving.name);
  assert.ok(m, `Unexpected IR filename: ${oldestSurviving.name}`);
  ensureIrWavFile(lruDir, { presetId: 'plate', decaySec: Number(m[1]), preDelayMs: Number(m[2]) }, { maxFiles: 4 });
  ensureIrWavFile(lruDir, { presetId: 'plate', decaySec: 2.5, preDelayMs: 30 }, { maxFiles: 4 });
  assert.equal(fs.readdirSync(lruDir).filter((f) => f.endsWith('.wav')).length, 4);
  assert.ok(fs.existsSync(oldestSurviving.full), 'Recently hit IR file must be preserved by LRU touch');
  console.log('[9.2] Atomic concurrent writes & disk LRU cache eviction passed');

  // 9.3 Standalone HTTP /reverb-ir query param handling (missing decay/preDelay -> preset defaults, none/missing custom -> 404, unauthorized custom -> 403)
  const serverBase = path.join(tmpRoot, 'standalone_test');
  const { server, core, url, sessionToken } = await startStandaloneServer({
    port: 0,
    baseDir: serverBase,
    httpPort: 0,
    httpsPort: 0,
  });
  const tokQ = `token=${encodeURIComponent(sessionToken)}`;
  try {
    const resHallDefault = await httpGetRaw(`${url}/reverb-ir?${tokQ}&preset=hall`);
    assert.equal(resHallDefault.status, 200);
    assert.ok(fs.existsSync(path.join(core.irCacheDir, 'ir_hall_d2.9_p28.wav')), 'Missing decay/preDelay must use hall preset defaults (2.9s / 28ms), NOT 0');
    assert.ok(!fs.existsSync(path.join(core.irCacheDir, 'ir_hall_d0.25_p0.wav')), 'Missing query params must NOT collapse to 0 -> 0.25s/0ms');

    const resNone = await httpGetRaw(`${url}/reverb-ir?${tokQ}&preset=none`);
    assert.equal(resNone.status, 404, '/reverb-ir?preset=none must return 404');

    const resEmptyCustom = await httpGetRaw(`${url}/reverb-ir?${tokQ}&preset=custom`);
    assert.equal(resEmptyCustom.status, 404, '/reverb-ir?preset=custom without customPath must return 404 (not fallback to plate)');

    // Unregistered customPath must be blocked with 403 (never fall back to plate)
    const resUnregCustom = await httpGetRaw(`${url}/reverb-ir?${tokQ}&preset=custom&customPath=${encodeURIComponent(path.join(tmpRoot, 'missing.wav'))}`);
    assert.equal(resUnregCustom.status, 403, '/reverb-ir?preset=custom with unregistered path must return 403');

    // Registered custom IR that is subsequently deleted from disk must return 404 (not fallback to plate)
    const tempCustomIr = path.join(tmpRoot, 'temp_registered_custom_ir.wav');
    const tinyIr = new Float32Array(1024);
    tinyIr[0] = 1.0;
    fs.writeFileSync(tempCustomIr, encodeStereoWav32Float(tinyIr, tinyIr, 48000));
    const activeTake = core.store.getActiveTake();
    core.updateFx(activeTake.id, { enabled: true, reverbPreset: 'custom', customIrPath: tempCustomIr });
    fs.unlinkSync(tempCustomIr);
    const resDeletedCustom = await httpGetRaw(`${url}/reverb-ir?${tokQ}&preset=custom&customPath=${encodeURIComponent(tempCustomIr)}`);
    assert.equal(resDeletedCustom.status, 404, '/reverb-ir?preset=custom with deleted registered file must return 404 (not fallback to plate)');
    console.log('[9.3] HTTP /reverb-ir query default fallback, auth, & 404/403 checks passed');
  } finally {
    await new Promise((r) => server.close(r));
    await core.shutdown();
  }

  // 9.4 SyncAudioEngine sync scheduling, async races, same-name WAV reload, IR cleanup, LRU & dispose
  const { MockAudioContext, MockVideoElement } = createMockAudioEnv();
  const prevAudioCtx = globalThis.AudioContext;
  const prevFetch = globalThis.fetch;
  globalThis.AudioContext = MockAudioContext;

  try {
    // (a) Positive-offset pre-wait runaway detection & rescheduling
    const vid = new MockVideoElement();
    const engine = new SyncAudioEngine(vid, { maxIrCacheEntries: 4, irDebounceMs: 25 });
    engine.setMediaAuth('http://local', 'tok');
    const ctx = engine.ensureContext();
    engine.audioBuffer = { duration: 10.0, sampleRate: 48000 };
    engine.offsetMs = 3000; // +3.0s
    vid.currentTime = 1.0;
    vid.paused = false;
    engine.isPlaying = true;
    engine.startSourceAtVideoTime(1.0);
    const firstSrc = engine.sourceNode;
    assert.equal(firstSrc.startedAt, 2.0, 'Scheduled future start at ctx.currentTime(0) + waitSec(2.0)');
    assert.equal(engine.audioStartCtxTime, 2.0);

    // Simulate <video> stalled at 1.0s while AudioContext advances past 2.0s (runaway!)
    ctx.currentTime = 2.15;
    engine.checkDrift();
    assert.equal(firstSrc.stopped, true, 'Runaway source during positive-offset pre-wait must be stopped immediately');
    assert.notEqual(engine.sourceNode, firstSrc, 'New rescheduled source must replace runaway source');
    assert.ok(Math.abs(engine.sourceNode.startedAt - 4.15) < 1e-6, `Rescheduled start must be 2.15 + 2.0 = 4.15, got ${engine.sourceNode.startedAt}`);

    // (b) Past-end recovery when seeking back into [0, duration)
    vid.currentTime = 15.0; // expectedAudioTime = 12.0 >= 10.0
    engine.checkDrift();
    assert.equal(engine.sourceNode, null, 'Source must stop once past audio duration');
    vid.currentTime = 5.0; // expectedAudioTime = 2.0 in [0, 10)
    engine.checkDrift();
    assert.ok(engine.sourceNode !== null, 'checkDrift must recover playback when expectedAudioTime returns to [0, duration)');
    assert.ok(Math.abs(engine.sourceNode.startOffset - 2.0) < 1e-6);

    // (c) <video> waiting / playing / seeking / seeked / ratechange events
    const srcBeforeWait = engine.sourceNode;
    vid.dispatch('waiting');
    assert.equal(srcBeforeWait.stopped, true, 'waiting event must immediately stop source to prevent runaway');
    assert.equal(engine.sourceNode, null);
    vid.dispatch('playing');
    assert.ok(engine.sourceNode !== null, 'playing event must resume source');
    vid.playbackRate = 1.5;
    vid.dispatch('ratechange');
    assert.equal(engine.sourceNode.playbackRate.value, 1.5, 'ratechange must update playbackRate');

    // (d) play() failure rollback & pause()-during-play() ghost-playback prevention
    engine.pause();
    vid.playHook = async () => {
      throw new Error('AbortError: corrupt video');
    };
    await assert.rejects(() => engine.play(), /AbortError/);
    assert.equal(engine.isPlaying, false, 'play() error must keep isPlaying=false');
    assert.equal(engine.sourceNode, null, 'play() error must not start audio source');

    let releasePlay;
    vid.playHook = () => new Promise((r) => { releasePlay = r; });
    const pendingPlay = engine.play();
    await new Promise((r) => setTimeout(r, 5));
    engine.pause(); // User pauses while video.play() is pending
    releasePlay();
    const playResult = await pendingPlay;
    assert.equal(playResult, false, 'Cancelled play() must return false');
    assert.equal(engine.isPlaying, false, 'isPlaying must remain false after mid-play pause');
    assert.equal(engine.sourceNode, null, 'Zero ghost audio source when paused mid-play');
    vid.playHook = null;

    // (e) loadAudioUrl concurrency & same-name WAV versionKey reload
    let fetchCount = 0;
    const resolvers = new Map();
    globalThis.fetch = (reqUrl, opts = {}) => {
      fetchCount++;
      return new Promise((resolve, reject) => {
        if (opts.signal) {
          opts.signal.addEventListener('abort', () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }
        const finish = (tag, status = 200) => {
          resolve({
            ok: status >= 200 && status < 300,
            status,
            async arrayBuffer() {
              return new TextEncoder().encode(tag).buffer;
            },
          });
        };
        if (reqUrl.includes('slow_old')) {
          resolvers.set('slow_old', () => finish('OLD_SLOW'));
        } else if (reqUrl.includes('fast_new')) {
          setTimeout(() => finish('NEW_FAST'), 5);
        } else if (reqUrl.includes('_v=1001')) {
          finish('SAME_NAME_V1');
        } else if (reqUrl.includes('_v=2002')) {
          finish('SAME_NAME_V2');
        } else if (reqUrl.includes('preset=custom') && reqUrl.includes('bad.wav')) {
          finish('not found', 404);
        } else if (reqUrl.includes('/reverb-ir')) {
          const u = new URL(reqUrl);
          const tag = `${u.searchParams.get('preset')}_${u.searchParams.get('decay')}_${u.searchParams.get('preDelay')}`;
          if (reqUrl.includes('decay=5.5')) {
            resolvers.set('slow_ir', () => finish(tag));
          } else {
            setTimeout(() => finish(tag), 5);
          }
        } else {
          finish('DEFAULT');
        }
      });
    };

    const pSlow = engine.loadAudioUrl('http://local/media?path=slow_old.wav', '1');
    const pFast = engine.loadAudioUrl('http://local/media?path=fast_new.wav', '2');
    await pFast;
    if (resolvers.has('slow_old')) resolvers.get('slow_old')();
    await pSlow;
    assert.equal(engine.audioBuffer.tag, 'NEW_FAST', 'Slow stale loadAudioUrl must NOT overwrite newer audioBuffer');

    // Same-name WAV overwritten with new versionKey (mtimeMs)
    const beforeSameCount = fetchCount;
    await engine.loadAudioUrl('http://local/media?path=guitar.wav', 1001);
    assert.equal(engine.audioBuffer.tag, 'SAME_NAME_V1');
    await engine.loadAudioUrl('http://local/media?path=guitar.wav', 1001);
    assert.equal(fetchCount, beforeSameCount + 1, 'Identical URL + versionKey must hit cache');
    await engine.loadAudioUrl('http://local/media?path=guitar.wav', 2002);
    assert.equal(engine.audioBuffer.tag, 'SAME_NAME_V2', 'Same URL with new versionKey (mtimeMs) must reload updated WAV');

    // (f) IR debounce, out-of-order concurrency guard, 404/custom stale reverb cleanup, LRU cache & dispose
    const irFetchBefore = fetchCount;
    for (let d = 1.0; d <= 1.9; d += 0.1) {
      engine.applyFx({ enabled: true, reverbPreset: 'plate', reverbMix: 0.3, reverbDecay: Number(d.toFixed(1)), preDelayMs: 14 });
    }
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(fetchCount - irFetchBefore, 1, '10 rapid slider updates must debounce to 1 IR fetch');

    // Concurrent slow IR vs fast IR
    const pSlowIr = engine.ensureReverbIr({ enabled: true, reverbPreset: 'hall', reverbMix: 0.4, reverbDecay: 5.5, preDelayMs: 28 });
    const pFastIr = engine.ensureReverbIr({ enabled: true, reverbPreset: 'room', reverbMix: 0.4, reverbDecay: 0.95, preDelayMs: 8 });
    await pFastIr;
    if (resolvers.has('slow_ir')) resolvers.get('slow_ir')();
    await pSlowIr;
    assert.equal(engine.convolver.buffer.tag, 'room_0.95_8', 'Slow stale IR must NOT overwrite newer IR');

    // Switch to custom without path -> must immediately clear stale IR & zero wetGain
    engine.applyFx({ enabled: true, reverbPreset: 'custom', customIrPath: '', reverbMix: 0.5 });
    assert.equal(engine.convolver.buffer, null, 'Empty customIrPath must clear old convolver.buffer');
    assert.equal(engine.wetGain.gain.value, 0, 'Empty customIrPath must zero wetGain');
    assert.equal(engine.dryGain.gain.value, 1, 'Empty customIrPath must restore dryGain=1');

    // Load hall, then switch to custom with 404 -> must clear old hall IR & zero wetGain
    engine.fx = { enabled: true, reverbPreset: 'hall', reverbMix: 0.4, reverbDecay: 2.9, preDelayMs: 28 };
    await engine.ensureReverbIr(engine.fx);
    assert.equal(engine.convolver.buffer.tag, 'hall_2.9_28');
    engine.fx = { enabled: true, reverbPreset: 'custom', customIrPath: 'bad.wav', reverbMix: 0.4 };
    const badOk = await engine.ensureReverbIr(engine.fx);
    assert.equal(badOk, false);
    assert.equal(engine.convolver.buffer, null, 'HTTP 404 custom IR must clear old hall convolver.buffer');
    assert.equal(engine.wetGain.gain.value, 0, 'HTTP 404 custom IR must zero wetGain');
    assert.equal(engine.dryGain.gain.value, 1, 'HTTP 404 custom IR must restore dryGain=1');

    // LRU cap enforcement (maxIrCacheEntries = 4)
    engine.irCache.clear();
    const keys = [];
    for (let i = 1; i <= 5; i++) {
      const fx = { enabled: true, reverbPreset: 'plate', reverbMix: 0.3, reverbDecay: Number((1 + i * 0.2).toFixed(1)), preDelayMs: 10 };
      await engine.ensureReverbIr(fx);
      keys.push(engine._buildIrKey(fx));
      if (i === 4) {
        // Touch key[0] before inserting key[4] so key[1] becomes LRU instead of key[0]
        await engine.ensureReverbIr({ enabled: true, reverbPreset: 'plate', reverbMix: 0.3, reverbDecay: 1.2, preDelayMs: 10 });
      }
    }
    assert.equal(engine.irCache.size, 4, 'irCache must enforce maxIrCacheEntries=4');
    assert.ok(engine.irCache.has(keys[0]), 'Recently touched IR key must stay in LRU cache');
    assert.ok(!engine.irCache.has(keys[1]), 'Least recently used IR key must be evicted');

    // dispose() must close AudioContext, clear caches, and unbind video listeners
    await engine.dispose();
    assert.equal(ctx.closed, true, 'dispose() must close AudioContext');
    assert.equal(engine.ctx, null);
    assert.equal(engine.irCache.size, 0, 'dispose() must clear irCache');
    assert.equal(engine.audioBuffer, null);
    for (const [ev, set] of vid.listeners.entries()) {
      assert.equal(set.size, 0, `dispose() must remove <video> ${ev} listener`);
    }
    console.log('[9.4] SyncAudioEngine sync, races, reload, IR cleanup, LRU & dispose passed');
  } finally {
    globalThis.AudioContext = prevAudioCtx;
    globalThis.fetch = prevFetch;
  }
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tonesync-reg-solver2-'));
  try {
    await runIssue7Tests(tmpRoot);
    await runIssue8Tests();
    await runIssue9Tests(tmpRoot);
    console.log('\nALL REGRESSION TESTS FOR ISSUES #7, #8, #9 PASSED 100%!');
  } finally {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
  }
}

main().catch((err) => {
  console.error('REGRESSION TEST FAILED:', err);
  process.exit(1);
});
