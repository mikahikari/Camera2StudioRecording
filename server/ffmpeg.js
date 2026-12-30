const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const ffmpegStaticPath = require('ffmpeg-static');
const ffprobeStatic = require('ffprobe-static');
const { ensureIrWavFile } = require('./reverbIr');

/**
 * Resolves binary paths unpacked outside Electron's read-only app.asar archive.
 */
function resolveUnpackedAsarPath(binaryPath) {
  if (typeof binaryPath !== 'string') return binaryPath;
  if (binaryPath.includes('app.asar') && !binaryPath.includes('app.asar.unpacked')) {
    const unpacked = binaryPath.replace(/app\.asar([\\/])/i, 'app.asar.unpacked$1');
    if (fs.existsSync(unpacked)) return unpacked;
  }
  return binaryPath;
}

const ffmpegPath = resolveUnpackedAsarPath(ffmpegStaticPath);
const ffprobePath = resolveUnpackedAsarPath(ffprobeStatic.path);
const DEFAULT_MAX_STDERR_BYTES = 256 * 1024;
const activeProcesses = new Set();

const CONTAINER_VIDEO_CODECS = {
  '.mp4': new Set(['h264', 'hevc', 'mpeg4', 'av1', 'vp9']),
  '.m4v': new Set(['h264', 'hevc', 'mpeg4', 'av1', 'vp9']),
  '.mov': new Set(['h264', 'hevc', 'mpeg4', 'prores', 'dnxhd', 'mjpeg', 'av1']),
  '.mkv': new Set(['h264', 'hevc', 'mpeg4', 'vp8', 'vp9', 'av1', 'prores', 'theora', 'mjpeg']),
  '.webm': new Set(['vp8', 'vp9', 'av1']),
};

function getBinaryPaths() {
  return { ffmpegPath, ffprobePath };
}

function getActiveProcessCount() {
  return activeProcesses.size;
}

function isVideoCodecCompatibleWithContainer(codecName, outputPath) {
  const ext = path.extname(String(outputPath || '')).toLowerCase() || '.mp4';
  const supported = CONTAINER_VIDEO_CODECS[ext];
  if (!supported) return true;
  const normalized = String(codecName || '').toLowerCase();
  if (!normalized) return false;
  return supported.has(normalized);
}

function validateTrimRange(trimStartSec, trimEndSec, videoDur) {
  if (!Number.isFinite(videoDur) || videoDur <= 0) {
    throw new Error('无法获取有效的视频时长，请检查媒体文件是否完整');
  }
  const startSec = Number(trimStartSec ?? 0);
  if (!Number.isFinite(startSec) || startSec < 0) {
    throw new Error(`裁切起始时间无效: ${trimStartSec}`);
  }
  if (startSec >= videoDur) {
    throw new Error(`裁切起始时间 (${startSec.toFixed(2)}s) 不能大于或等于视频总时长 (${videoDur.toFixed(2)}s)`);
  }

  let endSec;
  if (trimEndSec === null || trimEndSec === undefined || trimEndSec === '') {
    endSec = videoDur;
  } else {
    endSec = Number(trimEndSec);
    if (!Number.isFinite(endSec)) {
      throw new Error(`裁切结束时间无效: ${trimEndSec}`);
    }
    if (endSec <= startSec) {
      throw new Error(`裁切结束时间 (${endSec.toFixed(2)}s) 必须大于起始时间 (${startSec.toFixed(2)}s)`);
    }
    endSec = Math.min(videoDur, endSec);
  }

  const targetDur = endSec - startSec;
  if (targetDur <= 0.05) {
    throw new Error(`裁切有效时长过短 (${targetDur.toFixed(3)}s)，请调整入出点`);
  }
  return { startSec, endSec, targetDur };
}

function terminateChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill('SIGKILL');
  } catch {
    try {
      child.kill();
    } catch {}
  }
}

function killAllActiveProcesses(reason = 'shutdown') {
  const entries = Array.from(activeProcesses);
  if (entries.length === 0) return Promise.resolve(0);
  const waitPromises = entries.map((entry) => {
    entry.terminateReason = reason;
    terminateChild(entry.child);
    return entry.closedPromise;
  });
  return Promise.race([
    Promise.allSettled(waitPromises).then(() => entries.length),
    new Promise((resolve) => {
      const timer = setTimeout(() => resolve(entries.length), 2500);
      if (timer.unref) timer.unref();
    }),
  ]);
}

function createAbortError(message) {
  const err = new Error(message);
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

function runProcess(
  bin,
  args,
  {
    collectStdoutBuffer = false,
    onStdoutChunk = null,
    onProgress = null,
    timeoutMs = 0,
    signal = null,
    maxStderrBytes = DEFAULT_MAX_STDERR_BYTES,
  } = {}
) {
  if (signal && signal.aborted) {
    return Promise.reject(createAbortError('命令执行前已取消'));
  }

  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(bin, args, { windowsHide: true });
    } catch (spawnErr) {
      reject(spawnErr);
      return;
    }

    let settled = false;
    let timedOut = false;
    let aborted = false;
    let resolveClosed = null;
    const closedPromise = new Promise((r) => {
      resolveClosed = r;
    });
    const entry = { child, terminateReason: null, closedPromise };
    activeProcesses.add(entry);

    const stdoutChunks = [];
    let stderrTail = '';
    const stderrLimit = Math.max(1024, Number(maxStderrBytes) || DEFAULT_MAX_STDERR_BYTES);
    let timeoutTimer = null;
    let forceSettleTimer = null;

    const cleanup = () => {
      activeProcesses.delete(entry);
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (forceSettleTimer) {
        clearTimeout(forceSettleTimer);
        forceSettleTimer = null;
      }
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
      if (resolveClosed) {
        const fn = resolveClosed;
        resolveClosed = null;
        fn();
      }
    };

    const failOnce = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const scheduleForceSettle = (err) => {
      if (forceSettleTimer) return;
      forceSettleTimer = setTimeout(() => {
        cleanup();
        failOnce(err);
      }, 1500);
      if (forceSettleTimer.unref) forceSettleTimer.unref();
    };

    const onAbort = () => {
      if (aborted) return;
      aborted = true;
      entry.terminateReason = 'aborted';
      terminateChild(child);
      scheduleForceSettle(createAbortError('命令执行已取消'));
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    if (timeoutMs && timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        entry.terminateReason = 'timeout';
        terminateChild(child);
        const err = new Error(`命令执行超时 (${timeoutMs} ms)`);
        err.code = 'ETIMEDOUT';
        scheduleForceSettle(err);
      }, timeoutMs);
      if (timeoutTimer.unref) timeoutTimer.unref();
    }

    child.stdout.on('data', (chunk) => {
      if (onStdoutChunk) {
        onStdoutChunk(chunk);
      } else if (collectStdoutBuffer) {
        stdoutChunks.push(chunk);
      } else {
        stdoutChunks.push(chunk.toString('utf8'));
      }
    });

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stderrTail += text;
      if (stderrTail.length > stderrLimit * 2) {
        stderrTail = stderrTail.slice(stderrTail.length - stderrLimit);
      }
      if (onProgress) {
        const match = text.match(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/);
        if (match) {
          const secs = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
          onProgress(secs);
        }
      }
    });

    child.on('error', (err) => {
      cleanup();
      failOnce(err);
    });

    child.on('close', (code) => {
      cleanup();
      if (stderrTail.length > stderrLimit) {
        stderrTail = stderrTail.slice(stderrTail.length - stderrLimit);
      }
      if (settled) return;

      if (aborted || entry.terminateReason === 'shutdown' || entry.terminateReason === 'aborted') {
        failOnce(createAbortError(`进程已终止 (${entry.terminateReason || 'aborted'})`));
        return;
      }
      if (timedOut) {
        const err = new Error(`命令执行超时 (${timeoutMs} ms)`);
        err.code = 'ETIMEDOUT';
        failOnce(err);
        return;
      }
      if (code !== 0) {
        const tail = stderrTail.split(/\r?\n/).slice(-12).join('\n');
        failOnce(new Error(`命令执行失败 (exit ${code}): ${tail}`));
        return;
      }
      settled = true;
      resolve({
        stdout: onStdoutChunk
          ? ''
          : collectStdoutBuffer
            ? Buffer.concat(stdoutChunks)
            : stdoutChunks.join(''),
        stderr: stderrTail,
      });
    });
  });
}

function parsePositiveNumber(val) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function parseDurationTag(tags) {
  if (!tags || typeof tags !== 'object') return 0;
  for (const [k, v] of Object.entries(tags)) {
    if (String(k).toLowerCase() !== 'duration' || typeof v !== 'string') continue;
    const match = v.trim().match(/^(\d+):(\d+):(\d+(?:\.\d+)?)$/);
    if (match) {
      const secs = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
      if (Number.isFinite(secs) && secs > 0) return secs;
    }
    const numeric = parsePositiveNumber(v);
    if (numeric > 0) return numeric;
  }
  return 0;
}

async function probeDurationByDemux(filePath, { signal = null, timeoutMs = 30000, videoFps = null, hasAudio = false } = {}) {
  try {
    const { stdout } = await runProcess(
      ffmpegPath,
      [
        '-v', 'error',
        '-i', filePath,
        '-map', '0',
        '-c', 'copy',
        '-f', 'null',
        '-progress', 'pipe:1',
        '-',
      ],
      { signal, timeoutMs }
    );
    let maxSec = 0;
    for (const m of stdout.matchAll(/out_time_us=(\d+)/g)) {
      const sec = Number(m[1]) / 1e6;
      if (Number.isFinite(sec) && sec > maxSec) maxSec = sec;
    }
    if (maxSec <= 0) {
      for (const m of stdout.matchAll(/out_time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)) {
        const sec = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
        if (Number.isFinite(sec) && sec > maxSec) maxSec = sec;
      }
    }
    if (maxSec > 0 && !hasAudio && videoFps && videoFps > 0) {
      maxSec += 1 / videoFps;
    }
    return maxSec;
  } catch {
    return 0;
  }
}

async function probeMedia(filePath, { signal = null, timeoutMs = 60000 } = {}) {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error(`找不到媒体文件: ${filePath}`);
  }
  const { stdout } = await runProcess(
    ffprobePath,
    [
      '-v', 'quiet',
      '-print_format', 'json',
      '-show_format',
      '-show_streams',
      filePath,
    ],
    { signal, timeoutMs }
  );
  const info = JSON.parse(stdout);
  const streams = info.streams || [];
  // Exclude embedded cover art streams (disposition.attached_pic === 1)
  const videoStream =
    streams.find((s) => s.codec_type === 'video' && Number(s.disposition?.attached_pic) !== 1) || null;
  const audioStream = streams.find((s) => s.codec_type === 'audio') || null;

  let fps = null;
  const rateExpr =
    (videoStream?.avg_frame_rate && videoStream.avg_frame_rate !== '0/0' && videoStream.avg_frame_rate) ||
    (videoStream?.r_frame_rate && videoStream.r_frame_rate !== '0/0' && videoStream.r_frame_rate) ||
    null;
  if (rateExpr && rateExpr.includes('/')) {
    const [num, den] = rateExpr.split('/').map(Number);
    if (den > 0 && num > 0) fps = Number((num / den).toFixed(2));
  }

  const formatDur = parsePositiveNumber(info.format?.duration);
  const streamDur = Math.max(
    parsePositiveNumber(videoStream?.duration),
    parsePositiveNumber(audioStream?.duration)
  );
  const tagDur = Math.max(
    parseDurationTag(info.format?.tags),
    parseDurationTag(videoStream?.tags),
    parseDurationTag(audioStream?.tags)
  );
  let durationSec = formatDur || streamDur || tagDur || 0;

  // Streaming WebM / MediaRecorder files often omit header duration; recover via zero-decode demux scan
  if (durationSec <= 0 && (videoStream || audioStream)) {
    durationSec = await probeDurationByDemux(filePath, {
      signal,
      timeoutMs: Math.min(timeoutMs || 30000, 30000),
      videoFps: fps,
      hasAudio: Boolean(audioStream),
    });
  }

  const stat = fs.statSync(filePath);
  return {
    path: filePath,
    fileName: path.basename(filePath),
    sizeBytes: stat.size,
    mtimeMs: stat.mtimeMs,
    durationSec: Number(durationSec.toFixed(4)),
    hasVideo: Boolean(videoStream),
    hasAudio: Boolean(audioStream),
    video: videoStream
      ? {
          codec: videoStream.codec_name,
          width: videoStream.width,
          height: videoStream.height,
          fps,
        }
      : null,
    audio: audioStream
      ? {
          codec: audioStream.codec_name,
          sampleRate: Number(audioStream.sample_rate) || 48000,
          channels: Number(audioStream.channels) || 2,
          bitDepth: audioStream.bits_per_raw_sample || audioStream.bits_per_sample || null,
        }
      : null,
  };
}

/**
 * Extracts mono Float32Array PCM at targetSampleRate (default 16000 Hz) from any video or audio file.
 * Copies streamed chunks directly into a single aligned ArrayBuffer to avoid redundant PCM copies.
 */
async function extractMonoPcm(filePath, targetSampleRate = 16000, { maxDurationSec = null, signal = null, timeoutMs = 0 } = {}) {
  const chunks = [];
  let totalBytes = 0;

  const args = ['-v', 'error', '-i', filePath];
  if (Number.isFinite(Number(maxDurationSec)) && Number(maxDurationSec) > 0) {
    args.push('-t', Number(maxDurationSec).toFixed(4));
  }
  args.push(
    '-vn',
    '-ac', '1',
    '-ar', String(targetSampleRate),
    '-f', 'f32le',
    'pipe:1'
  );

  await runProcess(ffmpegPath, args, {
    signal,
    timeoutMs,
    onStdoutChunk: (chunk) => {
      chunks.push(chunk);
      totalBytes += chunk.byteLength;
    },
  });

  const byteLength = totalBytes - (totalBytes % 4);
  const ab = new ArrayBuffer(byteLength);
  const out = new Uint8Array(ab);
  let offset = 0;
  for (let i = 0; i < chunks.length && offset < byteLength; i++) {
    const chunk = chunks[i];
    const remaining = byteLength - offset;
    if (chunk.byteLength <= remaining) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    } else {
      out.set(chunk.subarray(0, remaining), offset);
      offset += remaining;
    }
    chunks[i] = null; // Release chunk reference promptly
  }
  chunks.length = 0;
  return new Float32Array(ab);
}

function parseFiniteNumber(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

const COMP_MAKEUP_GAIN = 1.5;

/**
 * Builds the FFmpeg audio filter graph for aligned guitar processing:
 *  - High-pass & low-pass (Butterworth 2nd-order Q = 0.7071)
 *  - 3-band musical EQ (Low 110Hz, Mid 950Hz, High 4200Hz)
 *  - Optional dynamics compressor (matching Web Audio knee ≈ 9 dB & makeup = 1.5)
 *  - Optional true stereo convolution reverb (using `afir=dry=1:wet=1:gtype=none` + matching IR WAV)
 *  - Output gain, optional EBU R128 loudness normalization (-14 LUFS + 48 kHz resample) & output limiter (0.96)
 */
function buildFxFilterSteps({
  inputLabel,
  irInputIndex = null,
  irChannels = 2,
  fx = {},
  outputLabel = 'g_fx',
}) {
  const parts = [];
  const chain = [];

  // Always work in 48 kHz stereo float pipeline for studio consistency
  chain.push('aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo');

  if (fx.enabled) {
    const hpHz = parseFiniteNumber(fx.highPassHz, 0);
    if (hpHz >= 20) chain.push(`highpass=f=${Math.min(400, hpHz)}`);

    const lpHz = parseFiniteNumber(fx.lowPassHz, 0);
    if (lpHz >= 1500 && lpHz < 19500) chain.push(`lowpass=f=${lpHz}`);

    const lowDb = parseFiniteNumber(fx.lowGainDb, 0);
    if (Math.abs(lowDb) >= 0.1) chain.push(`equalizer=f=110:t=q:w=0.8:g=${lowDb.toFixed(2)}`);

    const midDb = parseFiniteNumber(fx.midGainDb, 0);
    if (Math.abs(midDb) >= 0.1) chain.push(`equalizer=f=950:t=q:w=1.0:g=${midDb.toFixed(2)}`);

    const highDb = parseFiniteNumber(fx.highGainDb, 0);
    if (Math.abs(highDb) >= 0.1) chain.push(`equalizer=f=4200:t=q:w=0.9:g=${highDb.toFixed(2)}`);

    if (fx.compEnabled) {
      const threshDb = Math.max(-48, Math.min(0, parseFiniteNumber(fx.compThresholdDb, -18)));
      const threshLin = Math.min(1, Math.pow(10, threshDb / 20));
      const ratio = Math.max(1.2, Math.min(12, parseFiniteNumber(fx.compRatio, 3)));
      chain.push(`acompressor=threshold=${threshLin.toFixed(5)}:ratio=${ratio.toFixed(2)}:attack=8:release=120:knee=2.8284:makeup=${COMP_MAKEUP_GAIN}`);
    }
  }

  const rawWetMix = parseFiniteNumber(fx.reverbMix, 0);
  const useReverb = Boolean(
    fx.enabled &&
    irInputIndex !== null &&
    fx.reverbPreset &&
    fx.reverbPreset !== 'none' &&
    rawWetMix > 0.005
  );

  if (useReverb) {
    const preLabel = `${outputLabel}_pre`;
    parts.push(`[${inputLabel}]${chain.join(',')}[${preLabel}]`);

    const dryLabel = `${outputLabel}_dry`;
    const wetSrcLabel = `${outputLabel}_wetsrc`;
    const wetConvLabel = `${outputLabel}_wetconv`;
    const irLabel = `${outputLabel}_ir`;
    const wetMix = Math.max(0, Math.min(0.85, rawWetMix));
    const dryGain = Math.cos(wetMix * Math.PI * 0.5);
    const wetGain = Math.sin(wetMix * Math.PI * 0.5) * 1.15;
    const isMonoIr = Number(irChannels) === 1;

    parts.push(`[${preLabel}]asplit=2[${dryLabel}][${wetSrcLabel}]`);
    if (isMonoIr) {
      parts.push(`[${irInputIndex}:a]aresample=48000,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=mono[${irLabel}]`);
      parts.push(`[${wetSrcLabel}][${irLabel}]afir=dry=1:wet=1:gtype=none:irfmt=mono[afir_raw_${outputLabel}]`);
    } else {
      parts.push(`[${irInputIndex}:a]aresample=48000,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[${irLabel}]`);
      parts.push(`[${wetSrcLabel}][${irLabel}]afir=dry=1:wet=1:gtype=none[afir_raw_${outputLabel}]`);
    }
    parts.push(`[afir_raw_${outputLabel}]volume=${wetGain.toFixed(4)}[${wetConvLabel}]`);
    parts.push(`[${dryLabel}]volume=${dryGain.toFixed(4)}[${dryLabel}_g]`);

    const postChain = [];
    const gainDb = parseFiniteNumber(fx.gainDb, 0);
    if (Math.abs(gainDb) >= 0.1) postChain.push(`volume=${gainDb.toFixed(2)}dB`);
    if (fx.normalizeLufs) {
      // loudnorm upsamples internally to 192 kHz; explicitly resample back to 48 kHz before limiter & sample-indexed trims
      postChain.push('loudnorm=I=-14:TP=-1.5:LRA=11');
      postChain.push('aresample=48000');
      postChain.push('aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo');
    }
    postChain.push('alimiter=limit=0.96:attack=0.5:release=40');
    postChain.push('asetpts=N/SR/TB');

    parts.push(
      `[${dryLabel}_g][${wetConvLabel}]amix=inputs=2:duration=longest:normalize=0,${postChain.join(',')}[${outputLabel}]`
    );
  } else {
    if (fx.enabled) {
      const gainDb = parseFiniteNumber(fx.gainDb, 0);
      if (Math.abs(gainDb) >= 0.1) chain.push(`volume=${gainDb.toFixed(2)}dB`);
      if (fx.normalizeLufs) {
        chain.push('loudnorm=I=-14:TP=-1.5:LRA=11');
        chain.push('aresample=48000');
        chain.push('aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo');
      }
    }
    chain.push('alimiter=limit=0.96:attack=0.5:release=40');
    chain.push('asetpts=N/SR/TB');
    parts.push(`[${inputLabel}]${chain.join(',')}[${outputLabel}]`);
  }

  return parts;
}

/**
 * Sample-accurately shifts a 48 kHz stereo audio stream to align with video t=0.000:
 *   - offsetMs > 0: prepend exact sample count of digital silence via anullsrc + concat
 *   - offsetMs < 0: slice exact starting sample via atrim=start_sample=...
 * Always enforces 48 kHz stereo float before sample-count indexing and normalizes PTS via `asetpts=N/SR/TB`.
 */
function buildTimeAlignSteps({ inputLabel, offsetMs, targetDurationSec, outputLabel }) {
  const sr = 48000;
  const normLabel = `norm_${outputLabel}`;
  const normStep = `[${inputLabel}]aresample=${sr},aformat=sample_fmts=fltp:sample_rates=${sr}:channel_layouts=stereo[${normLabel}]`;

  const totalSamples = targetDurationSec && targetDurationSec > 0
    ? Math.max(4800, Math.round(targetDurationSec * sr))
    : null;
  const padAndTrim = totalSamples
    ? `,apad,atrim=end_sample=${totalSamples},asetpts=N/SR/TB`
    : ',asetpts=N/SR/TB';

  if (offsetMs > 0.05) {
    const delaySamples = Math.max(1, Math.round((offsetMs / 1000) * sr));
    const silLabel = `sil_${outputLabel}`;
    return [
      normStep,
      `anullsrc=r=${sr}:cl=stereo,aformat=sample_fmts=fltp:sample_rates=${sr}:channel_layouts=stereo,atrim=end_sample=${delaySamples},asetpts=N/SR/TB[${silLabel}]`,
      `[${silLabel}][${normLabel}]concat=n=2:v=0:a=1${padAndTrim}[${outputLabel}]`,
    ];
  }

  if (offsetMs < -0.05) {
    const startSample = Math.max(1, Math.round((Math.abs(offsetMs) / 1000) * sr));
    return [
      normStep,
      `[${normLabel}]atrim=start_sample=${startSample},asetpts=N/SR/TB${padAndTrim}[${outputLabel}]`,
    ];
  }

  return [
    normStep,
    `[${normLabel}]asetpts=N/SR/TB${padAndTrim}[${outputLabel}]`,
  ];
}

function resolveIrPath(fx, irCacheDir) {
  if (!fx || !fx.enabled || !fx.reverbPreset || fx.reverbPreset === 'none') return null;
  if (fx.reverbPreset === 'custom') {
    if (fx.customIrPath && fs.existsSync(fx.customIrPath)) return fx.customIrPath;
    return null;
  }
  return ensureIrWavFile(irCacheDir, {
    presetId: fx.reverbPreset,
    decaySec: fx.reverbDecay,
    preDelayMs: fx.preDelayMs,
  });
}

async function resolveIrInput(fx, irCacheDir, { signal = null } = {}) {
  const irPath = resolveIrPath(fx, irCacheDir);
  if (!irPath) return { irPath: null, irChannels: 2 };
  if (fx.reverbPreset === 'custom') {
    try {
      const meta = await probeMedia(irPath, { signal });
      return { irPath, irChannels: meta.audio?.channels || 2 };
    } catch {
      return { irPath, irChannels: 2 };
    }
  }
  return { irPath, irChannels: 2 };
}

/**
 * Renders a sample-accurately aligned standalone 48kHz 24-bit WAV (matching video 00:00.000 start).
 * Used both for "Export Aligned Stems for Studio One Pro" and standalone audio renders.
 */
async function renderAlignedAudioWav({
  audioPath,
  videoDurationSec,
  offsetMs,
  trimStartSec = 0,
  trimEndSec = null,
  fx = { enabled: false },
  outputWavPath,
  irCacheDir,
  signal = null,
  timeoutMs = 0,
}) {
  fs.mkdirSync(path.dirname(outputWavPath), { recursive: true });
  const { irPath, irChannels } = await resolveIrInput(fx, irCacheDir, { signal });
  const args = ['-y', '-v', 'error', '-i', audioPath];
  let irInputIndex = null;
  if (irPath) {
    irInputIndex = 1;
    args.push('-i', irPath);
  }

  let startSec = 0;
  let clipDur = null;
  if (Number.isFinite(Number(videoDurationSec)) && Number(videoDurationSec) > 0) {
    const range = validateTrimRange(trimStartSec, trimEndSec, Number(videoDurationSec));
    startSec = range.startSec;
    clipDur = range.targetDur;
  } else if (Number(trimStartSec) > 0 || trimEndSec != null) {
    throw new Error('缺少有效的目标视频时长，无法执行裁切渲染');
  }

  // Shift relative to the trimmed video start: newVideoTime = videoTime - startSec
  // => alignedAudioOffsetMs = offsetMs - startSec * 1000
  const adjustedOffsetMs = offsetMs - startSec * 1000;

  const filterParts = [];
  filterParts.push(...buildFxFilterSteps({ inputLabel: '0:a', irInputIndex, irChannels, fx, outputLabel: 'g_fx' }));
  filterParts.push(
    ...buildTimeAlignSteps({
      inputLabel: 'g_fx',
      offsetMs: adjustedOffsetMs,
      targetDurationSec: clipDur,
      outputLabel: 'a_out',
    })
  );

  args.push(
    '-filter_complex', filterParts.join(';'),
    '-map', '[a_out]',
    '-c:a', 'pcm_s24le',
    '-ar', '48000',
    '-ac', '2',
    outputWavPath
  );

  await runProcess(ffmpegPath, args, { signal, timeoutMs });
  return outputWavPath;
}

/**
 * Exports a native-aligned final MP4 video combining iPhone video + Studio One Pro guitar audio
 * (either raw+built-in FX or round-tripped externally mixed WAV from Studio One Pro).
 *
 * Modes:
 *  - videoMode = 'copy': 100% lossless `-c:v copy` keeping video intact from 00:00.000,
 *    with sample-accurate aligned audio (auto-transcodes if codec is incompatible with container).
 *  - videoMode = 'trim_encode': Frame-accurate H.264 high-quality encode trimmed strictly
 *    to [trimStartSec, trimEndSec] (removes dead silence before/after playing with 0ms sync drift).
 */
async function exportAlignedVideo({
  videoPath,
  audioPath,
  offsetMs,
  videoMode = 'copy',
  trimStartSec = 0,
  trimEndSec = null,
  fx = { enabled: false },
  ambientBleedPct = 0,
  audioCodec = 'aac',
  outputPath,
  irCacheDir,
  onProgress = null,
  signal = null,
  timeoutMs = 0,
}) {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const videoMeta = await probeMedia(videoPath, { signal });
  if (!videoMeta.hasVideo) {
    throw new Error('源视频文件不包含有效视频轨道');
  }
  const videoDur = videoMeta.durationSec;
  if (!Number.isFinite(videoDur) || videoDur <= 0) {
    throw new Error('无法确定源视频有效时长，文件可能为空或已损坏');
  }
  const { irPath, irChannels } = await resolveIrInput(fx, irCacheDir, { signal });

  const isTrimEncode = videoMode === 'trim_encode';
  let startSec = 0;
  let endSec = videoDur;
  let targetDur = videoDur;
  if (isTrimEncode) {
    const validated = validateTrimRange(trimStartSec, trimEndSec, videoDur);
    startSec = validated.startSec;
    endSec = validated.endSec;
    targetDur = validated.targetDur;
  }

  const codecName = videoMeta.video?.codec || '';
  const containerExt = path.extname(outputPath).toLowerCase() || '.mp4';
  const codecCompatible = isVideoCodecCompatibleWithContainer(codecName, outputPath);
  const videoTranscoded = !isTrimEncode && !codecCompatible;
  const shouldEncodeVideo = isTrimEncode || videoTranscoded;
  const notice = videoTranscoded
    ? `源视频编码 ${codecName || 'unknown'} 不兼容 ${containerExt} 容器的无损直拷贝，已自动转码为 H.264 (libx264)`
    : null;

  const adjustedOffsetMs = offsetMs - startSec * 1000;

  const args = ['-y', '-v', 'warning', '-stats'];
  if (isTrimEncode && startSec > 0) {
    args.push('-ss', startSec.toFixed(4));
  }
  args.push('-i', videoPath);
  args.push('-i', audioPath);

  let irInputIndex = null;
  if (irPath) {
    irInputIndex = 2;
    args.push('-i', irPath);
  }

  const filterParts = [];
  filterParts.push(...buildFxFilterSteps({ inputLabel: '1:a', irInputIndex, irChannels, fx, outputLabel: 'g_fx' }));
  filterParts.push(
    ...buildTimeAlignSteps({
      inputLabel: 'g_fx',
      offsetMs: adjustedOffsetMs,
      targetDurationSec: targetDur,
      outputLabel: 'g_aligned',
    })
  );

  const bleed = Math.max(0, Math.min(0.5, (Number(ambientBleedPct) || 0) / 100));
  let finalAudioLabel = 'g_aligned';
  if (bleed > 0.005 && videoMeta.hasAudio) {
    filterParts.push(
      `[0:a]aresample=48000,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,atrim=0:${targetDur.toFixed(4)},asetpts=PTS-STARTPTS,volume=${bleed.toFixed(3)}[cam_amb]`
    );
    filterParts.push(
      `[g_aligned][cam_amb]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.96[a_mixed]`
    );
    finalAudioLabel = 'a_mixed';
  }

  args.push('-filter_complex', filterParts.join(';'));
  args.push('-map', '0:V:0', '-map', `[${finalAudioLabel}]`);

  if (shouldEncodeVideo) {
    if (isTrimEncode) {
      args.push('-t', targetDur.toFixed(4));
    }
    const w = Number(videoMeta.video?.width) || 0;
    const h = Number(videoMeta.video?.height) || 0;
    if ((w > 0 && w % 2 !== 0) || (h > 0 && h % 2 !== 0)) {
      args.push('-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2');
    }
    args.push(
      '-c:v', 'libx264',
      '-preset', 'fast',
      '-crf', '16',
      '-pix_fmt', 'yuv420p'
    );
  } else {
    args.push('-c:v', 'copy');
  }

  if (audioCodec === 'flac' || audioCodec === 'pcm') {
    // MP4 supports ALAC or PCM inside MOV; keep AAC 320k for universal MP4 or PCM if .mov
    const ext = path.extname(outputPath).toLowerCase();
    if (ext === '.mov') {
      args.push('-c:a', 'pcm_s24le', '-ar', '48000');
    } else {
      args.push('-c:a', 'aac', '-b:a', '320k', '-ar', '48000');
    }
  } else {
    args.push('-c:a', 'aac', '-b:a', '320k', '-ar', '48000');
  }

  args.push('-movflags', '+faststart', outputPath);

  await runProcess(ffmpegPath, args, {
    signal,
    timeoutMs,
    onProgress: (sec) => {
      if (onProgress && targetDur > 0) {
        onProgress(Math.min(100, Math.round((sec / targetDur) * 100)));
      }
    },
  });

  const actualVideoMode = isTrimEncode
    ? 'trim_encode'
    : videoTranscoded
      ? 'transcode_fallback'
      : 'copy';

  return {
    outputPath,
    durationSec: Number(targetDur.toFixed(3)),
    videoMode: actualVideoMode,
    requestedVideoMode: videoMode,
    videoTranscoded,
    notice,
    effectiveOffsetMs: Number(adjustedOffsetMs.toFixed(2)),
  };
}

/**
 * Exports a Studio One Pro / NLE Native-Aligned Stems Bundle:
 *   1. `<name>_aligned_video.mp4` (lossless or H.264 fallback video starting at 00:00.000)
 *   2. `<name>_aligned_guitar.wav` (48kHz 24-bit WAV sample-accurately aligned to video 00:00.000)
 *   3. `sync_manifest.json` (metadata for zero-realign round-trip back into Camera2StudioRecording)
 */
async function exportAlignedStemsBundle({
  videoPath,
  audioPath,
  offsetMs,
  trimMode = 'copy',
  trimStartSec = 0,
  trimEndSec = null,
  fx = { enabled: false },
  bundleDir,
  baseName = 'Take',
  irCacheDir,
  signal = null,
  timeoutMs = 0,
}) {
  fs.mkdirSync(bundleDir, { recursive: true });
  const videoMeta = await probeMedia(videoPath, { signal });
  if (!videoMeta.hasVideo) {
    throw new Error('源视频文件不包含有效视频轨道');
  }
  if (!Number.isFinite(videoMeta.durationSec) || videoMeta.durationSec <= 0) {
    throw new Error('无法确定源视频有效时长，文件可能为空或已损坏');
  }
  const safeBase = baseName.replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, '_') || 'Take';

  const isTrim = trimMode === 'trim_encode';
  let startSec = 0;
  let endSec = videoMeta.durationSec;
  let clipDur = videoMeta.durationSec;
  if (isTrim) {
    const validated = validateTrimRange(trimStartSec, trimEndSec, videoMeta.durationSec);
    startSec = validated.startSec;
    endSec = validated.endSec;
    clipDur = validated.targetDur;
  }

  const alignedVideoPath = path.join(bundleDir, `${safeBase}_aligned_video.mp4`);
  const alignedWavPath = path.join(bundleDir, `${safeBase}_aligned_guitar.wav`);
  const manifestPath = path.join(bundleDir, 'sync_manifest.json');

  const codecName = videoMeta.video?.codec || '';
  const codecCompatible = isVideoCodecCompatibleWithContainer(codecName, alignedVideoPath);
  const videoTranscoded = !isTrim && !codecCompatible;
  const shouldEncodeVideo = isTrim || videoTranscoded;
  const notice = videoTranscoded
    ? `源视频编码 ${codecName || 'unknown'} 不兼容 .mp4 容器的无损直拷贝，分轨视频已自动转码为 H.264 (libx264)`
    : null;

  // 1. Export aligned video track (starting cleanly at 00:00.000)
  const vArgs = ['-y', '-v', 'error'];
  if (isTrim && startSec > 0) vArgs.push('-ss', startSec.toFixed(4));
  vArgs.push('-i', videoPath, '-map', '0:V:0');
  if (shouldEncodeVideo) {
    if (isTrim) vArgs.push('-t', clipDur.toFixed(4));
    const w = Number(videoMeta.video?.width) || 0;
    const h = Number(videoMeta.video?.height) || 0;
    if ((w > 0 && w % 2 !== 0) || (h > 0 && h % 2 !== 0)) {
      vArgs.push('-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2');
    }
    vArgs.push('-c:v', 'libx264', '-preset', 'fast', '-crf', '16', '-pix_fmt', 'yuv420p', '-an');
  } else {
    vArgs.push('-c:v', 'copy', '-an');
  }
  vArgs.push('-movflags', '+faststart', alignedVideoPath);
  await runProcess(ffmpegPath, vArgs, { signal, timeoutMs });

  // 2. Export sample-accurately aligned 48kHz 24-bit WAV matching alignedVideoPath 00:00.000
  await renderAlignedAudioWav({
    audioPath,
    videoDurationSec: videoMeta.durationSec,
    offsetMs,
    trimStartSec: startSec,
    trimEndSec: endSec,
    fx,
    outputWavPath: alignedWavPath,
    irCacheDir,
    signal,
    timeoutMs,
  });

  const bakedOffsetMs = Number(Number(offsetMs || 0).toFixed(2));
  const manifest = {
    createdAt: new Date().toISOString(),
    baseName: safeBase,
    originalVideoPath: videoPath,
    originalAudioPath: audioPath,
    alignedVideoPath,
    alignedWavPath,
    lockedOffsetMs: bakedOffsetMs,
    bakedOffsetMs,
    trimMode,
    trimStartSec: Number(startSec.toFixed(4)),
    trimEndSec: Number(endSec.toFixed(4)),
    alignedDurationSec: Number(clipDur.toFixed(4)),
    videoTranscoded,
    notice,
    note: 'aligned_video.mp4 与 aligned_guitar.wav 已严格从 00:00.000 原生对齐。将 aligned_guitar.wav 拖入 Studio Pro / Studio One Pro 添加混响/EQ 并导出等长或带混响尾音的 WAV 后，直接回填到 Camera2StudioRecording 即可零对轨无损合成。',
  };
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

  return {
    bundleDir,
    alignedVideoPath,
    alignedWavPath,
    manifestPath,
    durationSec: manifest.alignedDurationSec,
    sourceVideoPath: videoPath,
    sourceAudioPath: audioPath,
    bakedOffsetMs,
    trimMode,
    trimStartSec: manifest.trimStartSec,
    trimEndSec: manifest.trimEndSec,
    videoTranscoded,
    notice,
  };
}

module.exports = {
  getBinaryPaths,
  getActiveProcessCount,
  killAllActiveProcesses,
  isVideoCodecCompatibleWithContainer,
  validateTrimRange,
  runProcess,
  probeMedia,
  extractMonoPcm,
  buildFxFilterSteps,
  renderAlignedAudioWav,
  exportAlignedVideo,
  exportAlignedStemsBundle,
};
