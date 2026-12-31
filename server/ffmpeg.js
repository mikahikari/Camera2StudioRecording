const { spawn } = require('child_process');
const crypto = require('crypto');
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

function parseRateExpr(expr) {
  if (!expr || typeof expr !== 'string' || expr === '0/0') return null;
  if (expr.includes('/')) {
    const [num, den] = expr.split('/').map(Number);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0 && num > 0) {
      return Number((num / den).toFixed(4));
    }
    return null;
  }
  const n = Number(expr);
  return Number.isFinite(n) && n > 0 ? Number(n.toFixed(4)) : null;
}

function nearestStandardFps(fps) {
  const standards = [23.976, 24, 25, 29.97, 30, 50, 59.94, 60];
  const val = Number(fps);
  if (!Number.isFinite(val) || val <= 0) return 30;
  let best = 30;
  let minDiff = Infinity;
  for (const s of standards) {
    const d = Math.abs(val - s);
    if (d < minDiff) {
      minDiff = d;
      best = s;
    }
  }
  return best;
}

function extractVideoRotation(videoStream) {
  if (!videoStream) return 0;
  let raw = null;
  if (Array.isArray(videoStream.side_data_list)) {
    for (const sd of videoStream.side_data_list) {
      if (sd && sd.rotation !== undefined && sd.rotation !== null) {
        raw = Number(sd.rotation);
        break;
      }
    }
  }
  if (raw === null && videoStream.tags && videoStream.tags.rotate !== undefined) {
    raw = Number(videoStream.tags.rotate);
  }
  if (!Number.isFinite(raw)) return 0;
  const norm = ((Math.round(raw) % 360) + 360) % 360;
  if (norm === 90 || norm === 180 || norm === 270) return norm;
  return 0;
}

function detectHdrFormat(videoStream) {
  if (!videoStream) return 'sdr';
  const sideData = Array.isArray(videoStream.side_data_list) ? videoStream.side_data_list : [];
  const hasDovi = sideData.some((sd) => {
    const t = String(sd?.side_data_type || '').toLowerCase();
    return t.includes('dovi') || t.includes('dolby vision');
  });
  if (hasDovi) return 'dolby_vision';
  const trc = String(videoStream.color_transfer || '').toLowerCase();
  if (trc === 'arib-std-b67') return 'hlg';
  if (trc === 'smpte2084') return 'pq';
  return 'sdr';
}

function parseIsoTimestampMs(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const ms = Date.parse(raw.trim());
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

let cachedFfmpegCapabilities = null;

async function detectFfmpegCapabilities({ forceRefresh = false } = {}) {
  if (cachedFfmpegCapabilities && !forceRefresh) {
    return cachedFfmpegCapabilities;
  }
  const caps = {
    h264Hw: null,
    hevcHw: null,
    encoders: {
      h264_nvenc: false,
      h264_qsv: false,
      h264_amf: false,
      hevc_nvenc: false,
      hevc_qsv: false,
      hevc_amf: false,
      libx264: false,
      libx265: false,
    },
    filters: {
      zscale: false,
      tonemap: false,
      soxr: false,
    },
  };

  try {
    const { stdout: encOut } = await runProcess(ffmpegPath, ['-hide_banner', '-encoders'], { timeoutMs: 8000 });
    for (const name of Object.keys(caps.encoders)) {
      caps.encoders[name] = new RegExp(`\\b${name}\\b`).test(encOut);
    }
    if (caps.encoders.h264_nvenc) caps.h264Hw = 'h264_nvenc';
    else if (caps.encoders.h264_qsv) caps.h264Hw = 'h264_qsv';
    else if (caps.encoders.h264_amf) caps.h264Hw = 'h264_amf';

    if (caps.encoders.hevc_nvenc) caps.hevcHw = 'hevc_nvenc';
    else if (caps.encoders.hevc_qsv) caps.hevcHw = 'hevc_qsv';
    else if (caps.encoders.hevc_amf) caps.hevcHw = 'hevc_amf';
  } catch {
    // Non-fatal
  }

  try {
    const { stdout: fltOut } = await runProcess(ffmpegPath, ['-hide_banner', '-filters'], { timeoutMs: 8000 });
    caps.filters.zscale = /\bzscale\b/.test(fltOut);
    caps.filters.tonemap = /\btonemap\b/.test(fltOut);
  } catch {
    // Non-fatal
  }

  try {
    const { stdout: verOut } = await runProcess(ffmpegPath, ['-version'], { timeoutMs: 6000 });
    caps.filters.soxr = /--enable-libsoxr\b/.test(verOut);
  } catch {
    // Non-fatal
  }

  cachedFfmpegCapabilities = caps;
  return caps;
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

  const avgFps = parseRateExpr(videoStream?.avg_frame_rate);
  const rFps = parseRateExpr(videoStream?.r_frame_rate);
  const rawFps = avgFps || rFps || null;
  const fps = rawFps !== null ? Number(rawFps.toFixed(2)) : null;
  const isVfrSuspected = Boolean(
    avgFps &&
    rFps &&
    (Math.abs(avgFps - rFps) / Math.max(avgFps, rFps) > 0.015 || (rFps > 100 && avgFps < 70))
  );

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
  const rotation = extractVideoRotation(videoStream);
  const width = videoStream ? Number(videoStream.width) || 0 : 0;
  const height = videoStream ? Number(videoStream.height) || 0 : 0;
  const swapDims = rotation === 90 || rotation === 270;
  const displayWidth = swapDims ? height : width;
  const displayHeight = swapDims ? width : height;

  const videoStartSec = Number.isFinite(Number(videoStream?.start_time)) ? Number(videoStream.start_time) : 0;
  const audioStartSec = Number.isFinite(Number(audioStream?.start_time)) ? Number(audioStream.start_time) : 0;
  const avStartSkewMs =
    videoStream && audioStream
      ? Number(((audioStartSec - videoStartSec) * 1000).toFixed(2))
      : 0;

  const formatTags = info.format?.tags || {};
  const capturedAtMs =
    parseIsoTimestampMs(formatTags['com.apple.quicktime.creationdate']) ||
    parseIsoTimestampMs(formatTags.creation_time) ||
    parseIsoTimestampMs(videoStream?.tags?.creation_time) ||
    Math.max(0, Math.round(stat.mtimeMs - durationSec * 1000));

  return {
    path: filePath,
    fileName: path.basename(filePath),
    sizeBytes: stat.size,
    mtimeMs: stat.mtimeMs,
    capturedAtMs,
    durationSec: Number(durationSec.toFixed(4)),
    hasVideo: Boolean(videoStream),
    hasAudio: Boolean(audioStream),
    avStartSkewMs,
    video: videoStream
      ? {
          codec: videoStream.codec_name,
          codecTag: videoStream.codec_tag_string || null,
          profile: videoStream.profile || null,
          pixFmt: videoStream.pix_fmt || null,
          colorPrimaries: videoStream.color_primaries || null,
          colorTrc: videoStream.color_transfer || null,
          colorSpace: videoStream.color_space || null,
          hdrFormat: detectHdrFormat(videoStream),
          width,
          height,
          rotation,
          displayWidth,
          displayHeight,
          fps,
          avgFps,
          rFps,
          isVfrSuspected,
          startTimeSec: Number(videoStartSec.toFixed(6)),
        }
      : null,
    audio: audioStream
      ? {
          codec: audioStream.codec_name,
          sampleRate: Number(audioStream.sample_rate) || 48000,
          channels: Number(audioStream.channels) || 2,
          bitDepth: audioStream.bits_per_raw_sample || audioStream.bits_per_sample || null,
          startTimeSec: Number(audioStartSec.toFixed(6)),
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

function buildDriftCompSteps({ inputLabel, driftPpm = 0, useSoxr = false, outputLabel = 'g_drift' }) {
  const ppm = Number(driftPpm) || 0;
  if (!Number.isFinite(ppm) || Math.abs(ppm) < 0.5) {
    return { steps: [], outputLabel: inputLabel };
  }
  const clampedPpm = Math.max(-500, Math.min(500, ppm));
  const sr = 48000;
  const adjustedRate = (sr * (1 - clampedPpm * 1e-6)).toFixed(6);
  const resampler = useSoxr ? `aresample=${sr}:resampler=soxr:precision=28` : `aresample=${sr}`;
  return {
    steps: [
      `[${inputLabel}]aformat=sample_fmts=fltp:sample_rates=${sr}:channel_layouts=stereo,asetrate=${adjustedRate},${resampler},aformat=sample_fmts=fltp:sample_rates=${sr}:channel_layouts=stereo[${outputLabel}]`,
    ],
    outputLabel,
  };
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

/**
 * Losslessly remuxes a streamed MediaRecorder recording into a clean faststart container
 * without `-shortest` (preserving full audio/video tails). Supports `salvage: true` for
 * interrupted recordings and enforces `-tag:v hvc1` for HEVC streams.
 */
async function remuxStreamRecording({
  inputPath,
  outputPath,
  salvage = false,
  codecHint = '',
  signal = null,
  timeoutMs = 120000,
}) {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  let isHevc = /hvc1|hevc|h265/i.test(String(codecHint || ''));
  if (!isHevc) {
    try {
      const meta = await probeMedia(inputPath, { signal, timeoutMs: 20000 });
      isHevc = String(meta.video?.codec || '').toLowerCase() === 'hevc';
    } catch {
      // Salvage streams may fail initial probe; continue with remux
    }
  }

  const args = ['-y', '-v', 'error'];
  if (salvage) {
    args.push('-err_detect', 'ignore_err');
  }
  args.push('-i', inputPath, '-map', '0', '-c', 'copy');
  if (isHevc) {
    args.push('-tag:v', 'hvc1');
  }
  const outExt = path.extname(outputPath).toLowerCase();
  if (outExt === '.mp4' || outExt === '.mov' || outExt === '.m4v') {
    args.push('-movflags', '+faststart');
  }
  args.push(outputPath);

  await runProcess(ffmpegPath, args, { signal, timeoutMs });
  return { outputPath, salvage: Boolean(salvage), isHevc };
}

function shouldGenerateProxy(videoMeta) {
  if (!videoMeta || !videoMeta.hasVideo || !videoMeta.video) return false;
  const codec = String(videoMeta.video.codec || '').toLowerCase();
  const hdrFormat = String(videoMeta.video.hdrFormat || 'sdr').toLowerCase();
  const pixFmt = String(videoMeta.video.pixFmt || '').toLowerCase();
  const maxDim = Math.max(Number(videoMeta.video.width) || 0, Number(videoMeta.video.height) || 0);
  const fps = Number(videoMeta.video.fps) || 0;

  if (codec === 'prores') return true;
  if (hdrFormat && hdrFormat !== 'sdr') return true;
  if (codec === 'hevc' && (maxDim >= 3840 || fps >= 50 || /10|12/.test(pixFmt))) return true;
  return false;
}

function pruneProxyCache(proxiesDir, maxCacheBytes = 4 * 1024 * 1024 * 1024) {
  if (!proxiesDir || !fs.existsSync(proxiesDir)) return { removedCount: 0, totalBytes: 0 };
  const limit = Math.max(1024 * 1024, Number(maxCacheBytes) || 4 * 1024 * 1024 * 1024);
  let entries;
  try {
    entries = fs.readdirSync(proxiesDir, { withFileTypes: true });
  } catch {
    return { removedCount: 0, totalBytes: 0 };
  }
  const files = [];
  let totalBytes = 0;
  for (const e of entries) {
    if (!e.isFile() || !e.name.endsWith('.mp4')) continue;
    const full = path.join(proxiesDir, e.name);
    try {
      const st = fs.statSync(full);
      files.push({ full, size: st.size, mtimeMs: st.mtimeMs });
      totalBytes += st.size;
    } catch {}
  }
  files.sort((a, b) => a.mtimeMs - b.mtimeMs); // Oldest first (LRU)
  let removedCount = 0;
  for (const f of files) {
    if (totalBytes <= limit) break;
    try {
      fs.unlinkSync(f.full);
      totalBytes -= f.size;
      removedCount += 1;
    } catch {}
  }
  return { removedCount, totalBytes };
}

/**
 * Generates a fast 8-bit SDR H.264 short-GOP preview proxy for ProRes / 10-bit HDR / high-spec HEVC
 * videos so Electron <video> playback and scrubbing stay smooth while exports keep the 4K master.
 */
async function generateSdrProxy({
  videoPath,
  proxiesDir,
  maxHeight = 720,
  maxCacheBytes = 4 * 1024 * 1024 * 1024,
  signal = null,
  timeoutMs = 300000,
}) {
  if (!videoPath || !fs.existsSync(videoPath)) {
    throw new Error(`找不到视频文件: ${videoPath}`);
  }
  fs.mkdirSync(proxiesDir, { recursive: true });
  const stat = fs.statSync(videoPath);
  const meta = await probeMedia(videoPath, { signal });
  if (!meta.hasVideo) {
    throw new Error('源文件不包含有效视频轨道，无法生成代理');
  }

  const keyStr = `${path.resolve(videoPath)}|${stat.size}|${stat.mtimeMs}|${maxHeight}`;
  const hash = crypto.createHash('sha1').update(keyStr).digest('hex').slice(0, 16);
  const proxyPath = path.join(proxiesDir, `proxy_${hash}.mp4`);

  if (fs.existsSync(proxyPath)) {
    try {
      const st = fs.statSync(proxyPath);
      if (st.size > 1024) {
        const now = new Date();
        try { fs.utimesSync(proxyPath, now, now); } catch {}
        return { proxyPath, cached: true, hdrTonemapped: meta.video?.hdrFormat !== 'sdr' };
      }
    } catch {}
  }

  const caps = await detectFfmpegCapabilities();
  const isHdr = Boolean(meta.video?.hdrFormat && meta.video.hdrFormat !== 'sdr');
  const safeMaxH = Math.max(360, Math.min(1080, Math.round(Number(maxHeight) || 720)));
  const scaleExpr = `scale=-2:'min(ih,${safeMaxH})',scale=trunc(iw/2)*2:trunc(ih/2)*2`;
  const tmpPath = `${proxyPath}.${process.pid}.${Date.now()}.tmp.mp4`;

  const runEncode = async (vfExpr) => {
    const args = [
      '-y', '-v', 'error',
      '-i', videoPath,
      '-map', '0:V:0',
      '-vf', vfExpr,
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-crf', '23',
      '-pix_fmt', 'yuv420p',
      '-color_primaries', 'bt709',
      '-color_trc', 'bt709',
      '-colorspace', 'bt709',
      '-g', '30',
      '-keyint_min', '15',
      '-an',
      '-movflags', '+faststart',
      tmpPath,
    ];
    await runProcess(ffmpegPath, args, { signal, timeoutMs });
  };

  let hdrTonemapped = false;
  try {
    if (isHdr && caps.filters.zscale && caps.filters.tonemap) {
      const toneVf = `${scaleExpr},zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p`;
      try {
        await runEncode(toneVf);
        hdrTonemapped = true;
      } catch {
        // Fallback when source transfer/matrix metadata is incomplete for zscale
        await runEncode(`${scaleExpr},format=yuv420p`);
      }
    } else {
      await runEncode(`${scaleExpr},format=yuv420p`);
    }
    fs.renameSync(tmpPath, proxyPath);
  } finally {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
  }

  pruneProxyCache(proxiesDir, maxCacheBytes);
  return { proxyPath, cached: false, hdrTonemapped };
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
  driftPpm = 0,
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
  const caps = Math.abs(Number(driftPpm) || 0) >= 0.5 ? await detectFfmpegCapabilities() : null;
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
  const drift = buildDriftCompSteps({
    inputLabel: 'g_fx',
    driftPpm,
    useSoxr: Boolean(caps?.filters?.soxr),
    outputLabel: 'g_drift',
  });
  filterParts.push(...drift.steps);
  filterParts.push(
    ...buildTimeAlignSteps({
      inputLabel: drift.outputLabel,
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

function buildHardwareOrSoftwareVideoEncodeArgs({
  encoder,
  isHdrPreserve = false,
  hdrFormat = 'sdr',
}) {
  if (isHdrPreserve) {
    const trc = hdrFormat === 'pq' ? 'smpte2084' : 'arib-std-b67';
    const colorArgs = [
      '-color_primaries', 'bt2020',
      '-color_trc', trc,
      '-colorspace', 'bt2020nc',
      '-tag:v', 'hvc1',
    ];
    if (encoder === 'hevc_nvenc') {
      return ['-c:v', 'hevc_nvenc', '-preset', 'p4', '-cq', '20', '-pix_fmt', 'p010le', ...colorArgs];
    }
    if (encoder === 'hevc_qsv') {
      return ['-c:v', 'hevc_qsv', '-global_quality', '20', '-pix_fmt', 'p010le', ...colorArgs];
    }
    if (encoder === 'hevc_amf') {
      return ['-c:v', 'hevc_amf', '-quality', 'balanced', '-pix_fmt', 'p010le', ...colorArgs];
    }
    return ['-c:v', 'libx265', '-preset', 'fast', '-crf', '18', '-pix_fmt', 'yuv420p10le', ...colorArgs];
  }

  if (encoder === 'h264_nvenc') {
    return ['-c:v', 'h264_nvenc', '-preset', 'p4', '-cq', '18', '-pix_fmt', 'yuv420p'];
  }
  if (encoder === 'h264_qsv') {
    return ['-c:v', 'h264_qsv', '-global_quality', '18', '-pix_fmt', 'yuv420p'];
  }
  if (encoder === 'h264_amf') {
    return ['-c:v', 'h264_amf', '-quality', 'balanced', '-pix_fmt', 'yuv420p'];
  }
  return ['-c:v', 'libx264', '-preset', 'fast', '-crf', '16', '-pix_fmt', 'yuv420p'];
}

/**
 * Exports a native-aligned final video combining iPhone video + Studio Pro / Studio One guitar audio
 * (either raw+built-in FX or round-tripped externally mixed WAV).
 *
 * Modes:
 *  - videoMode = 'copy': 100% lossless `-c:v copy` (with `-tag:v hvc1 -map_metadata 0` for HEVC,
 *    auto-transcoding if codec is incompatible with target container).
 *  - videoMode = 'trim_encode': Frame-accurate encode trimmed strictly to [trimStartSec, trimEndSec]
 *    with optional HDR preservation/tonemapping, VFR->CFR normalization, and crystal drift compensation.
 */
async function exportAlignedVideo({
  videoPath,
  audioPath,
  offsetMs,
  driftPpm = 0,
  videoMode = 'copy',
  trimStartSec = 0,
  trimEndSec = null,
  fx = { enabled: false },
  ambientBleedPct = 0,
  audioCodec = 'aac',
  hdrPolicy = 'auto',
  cfrNormalize = false,
  useHardwareEncoder = false,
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
  const caps = await detectFfmpegCapabilities();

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

  const codecName = String(videoMeta.video?.codec || '').toLowerCase();
  const hdrFormat = String(videoMeta.video?.hdrFormat || 'sdr').toLowerCase();
  const isSourceHdr = hdrFormat !== 'sdr';
  const containerExt = path.extname(outputPath).toLowerCase() || '.mp4';
  const codecCompatible = isVideoCodecCompatibleWithContainer(codecName, outputPath);
  const videoTranscoded = !isTrimEncode && !codecCompatible;
  const wantTonemapSdr = hdrPolicy === 'tonemap_sdr' && isSourceHdr;
  const wantPreserveHdr = hdrPolicy === 'preserve_hdr' && isSourceHdr;
  const shouldEncodeVideo = isTrimEncode || videoTranscoded || Boolean(cfrNormalize) || wantTonemapSdr || wantPreserveHdr;

  const notices = [];
  if (videoTranscoded) {
    notices.push(`源视频编码 ${codecName || 'unknown'} 不兼容 ${containerExt} 容器的无损直拷贝，已自动转码为 H.264 (libx264)`);
  }
  if (shouldEncodeVideo && wantPreserveHdr && hdrFormat === 'dolby_vision') {
    notices.push('Dolby Vision 8.4 重编码已保留 10-bit HLG/BT.2020 HDR 基础层（无损直通模式可保留完整 RPU 元数据）');
  }

  const adjustedOffsetMs = offsetMs - startSec * 1000;
  const useTwoStageSeek = isTrimEncode && startSec > 3.0;
  const coarseSeekSec = useTwoStageSeek ? Math.max(0, startSec - 2.0) : (isTrimEncode && startSec > 0 ? startSec : 0);
  const fineSeekSec = useTwoStageSeek ? startSec - coarseSeekSec : 0;

  const effectivePreserveHdr = shouldEncodeVideo && !videoTranscoded && isSourceHdr && (wantPreserveHdr || (hdrPolicy === 'auto' && isTrimEncode && !wantTonemapSdr && caps.encoders.libx265));
  const effectiveTonemapSdr = shouldEncodeVideo && isSourceHdr && (wantTonemapSdr || !effectivePreserveHdr);

  const buildCommandArgs = ({ encoderName, useToneFilter = true } = {}) => {
    const args = ['-y', '-v', 'warning', '-stats'];
    if (coarseSeekSec > 0) {
      args.push('-ss', coarseSeekSec.toFixed(4));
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
    const drift = buildDriftCompSteps({
      inputLabel: 'g_fx',
      driftPpm,
      useSoxr: Boolean(caps.filters.soxr),
      outputLabel: 'g_drift',
    });
    filterParts.push(...drift.steps);
    filterParts.push(
      ...buildTimeAlignSteps({
        inputLabel: drift.outputLabel,
        offsetMs: adjustedOffsetMs,
        targetDurationSec: targetDur,
        outputLabel: 'g_aligned',
      })
    );

    const bleed = Math.max(0, Math.min(0.5, (Number(ambientBleedPct) || 0) / 100));
    let finalAudioLabel = 'g_aligned';
    if (bleed > 0.005 && videoMeta.hasAudio) {
      const camTrim = fineSeekSec > 0
        ? `atrim=start=${fineSeekSec.toFixed(4)}:duration=${targetDur.toFixed(4)}`
        : `atrim=0:${targetDur.toFixed(4)}`;
      filterParts.push(
        `[0:a]aresample=48000,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,${camTrim},asetpts=PTS-STARTPTS,volume=${bleed.toFixed(3)}[cam_amb]`
      );
      filterParts.push(
        `[g_aligned][cam_amb]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.96[a_mixed]`
      );
      finalAudioLabel = 'a_mixed';
    }

    let videoMapSpec = '0:V:0';
    if (shouldEncodeVideo) {
      const vSteps = [];
      if (fineSeekSec > 0) {
        vSteps.push(`trim=start=${fineSeekSec.toFixed(4)}:duration=${targetDur.toFixed(4)}`, 'setpts=PTS-STARTPTS');
      }
      const w = Number(videoMeta.video?.width) || 0;
      const h = Number(videoMeta.video?.height) || 0;
      if ((w > 0 && w % 2 !== 0) || (h > 0 && h % 2 !== 0)) {
        vSteps.push('scale=trunc(iw/2)*2:trunc(ih/2)*2');
      }
      if (effectiveTonemapSdr) {
        if (useToneFilter && caps.filters.zscale && caps.filters.tonemap) {
          vSteps.push(
            'zscale=t=linear:npl=100',
            'format=gbrpf32le',
            'zscale=p=bt709',
            'tonemap=tonemap=hable:desat=0',
            'zscale=t=bt709:m=bt709:r=tv',
            'format=yuv420p'
          );
        } else {
          vSteps.push('format=yuv420p');
        }
      }
      if (vSteps.length > 0) {
        filterParts.push(`[0:V:0]${vSteps.join(',')}[v_out]`);
        videoMapSpec = '[v_out]';
      }
    }

    args.push('-filter_complex', filterParts.join(';'));
    args.push('-map', videoMapSpec, '-map', `[${finalAudioLabel}]`);

    if (shouldEncodeVideo) {
      if (isTrimEncode && fineSeekSec <= 0) {
        args.push('-t', targetDur.toFixed(4));
      }
      if (cfrNormalize) {
        const stdFps = nearestStandardFps(videoMeta.video?.avgFps || videoMeta.video?.fps || 30);
        args.push('-fps_mode', 'cfr', '-r', String(stdFps));
      }
      const encArgs = buildHardwareOrSoftwareVideoEncodeArgs({
        encoder: encoderName,
        isHdrPreserve: effectivePreserveHdr,
        hdrFormat,
      });
      args.push(...encArgs);
      if (effectiveTonemapSdr) {
        args.push('-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709');
      }
    } else {
      args.push('-c:v', 'copy');
      if (codecName === 'hevc') {
        args.push('-tag:v', 'hvc1');
      }
      args.push('-map_metadata', '0');
    }

    if (audioCodec === 'flac' || audioCodec === 'pcm') {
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
    return args;
  };

  const preferredEncoder = effectivePreserveHdr
    ? (useHardwareEncoder && caps.hevcHw ? caps.hevcHw : 'libx265')
    : (useHardwareEncoder && caps.h264Hw ? caps.h264Hw : 'libx264');
  const softwareFallbackEncoder = effectivePreserveHdr ? 'libx265' : 'libx264';

  const progressCb = (sec) => {
    if (onProgress && targetDur > 0) {
      onProgress(Math.min(100, Math.round((sec / targetDur) * 100)));
    }
  };

  let usedEncoder = shouldEncodeVideo ? preferredEncoder : 'copy';
  try {
    await runProcess(ffmpegPath, buildCommandArgs({ encoderName: preferredEncoder, useToneFilter: true }), {
      signal,
      timeoutMs,
      onProgress: progressCb,
    });
  } catch (err) {
    if (signal?.aborted || err?.name === 'AbortError') throw err;
    if (shouldEncodeVideo && (preferredEncoder !== softwareFallbackEncoder || effectiveTonemapSdr)) {
      usedEncoder = softwareFallbackEncoder;
      await runProcess(
        ffmpegPath,
        buildCommandArgs({ encoderName: softwareFallbackEncoder, useToneFilter: false }),
        { signal, timeoutMs, onProgress: progressCb }
      );
    } else {
      throw err;
    }
  }

  const actualVideoMode = isTrimEncode
    ? 'trim_encode'
    : videoTranscoded
      ? 'transcode_fallback'
      : shouldEncodeVideo
        ? 'reencode'
        : 'copy';

  return {
    outputPath,
    durationSec: Number(targetDur.toFixed(3)),
    videoMode: actualVideoMode,
    requestedVideoMode: videoMode,
    videoTranscoded,
    videoEncoder: usedEncoder,
    hdrFormat,
    hdrPolicy,
    cfrNormalized: Boolean(cfrNormalize && shouldEncodeVideo),
    driftPpmApplied: Math.abs(Number(driftPpm) || 0) >= 0.5 ? Number(driftPpm) : 0,
    notice: notices.length > 0 ? notices.join('；') : null,
    effectiveOffsetMs: Number(adjustedOffsetMs.toFixed(2)),
  };
}

/**
 * Exports a Studio One Pro / NLE Native-Aligned Stems Bundle:
 *   1. `<name>_aligned_video.mp4` (or `.mov` when `preserveProResMov: true` with ProRes source)
 *   2. `<name>_aligned_guitar.wav` (48kHz 24-bit WAV sample-accurately aligned to video 00:00.000)
 *   3. `sync_manifest.json` (metadata for zero-realign round-trip back into Camera2StudioRecording)
 */
async function exportAlignedStemsBundle({
  videoPath,
  audioPath,
  offsetMs,
  driftPpm = 0,
  trimMode = 'copy',
  trimStartSec = 0,
  trimEndSec = null,
  cfrNormalize = false,
  preserveProResMov = false,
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

  const codecName = String(videoMeta.video?.codec || '').toLowerCase();
  const useMovExt = Boolean(preserveProResMov && codecName === 'prores' && !isTrim && !cfrNormalize);
  const videoExt = useMovExt ? '.mov' : '.mp4';
  const alignedVideoPath = path.join(bundleDir, `${safeBase}_aligned_video${videoExt}`);
  const alignedWavPath = path.join(bundleDir, `${safeBase}_aligned_guitar.wav`);
  const manifestPath = path.join(bundleDir, 'sync_manifest.json');

  const codecCompatible = isVideoCodecCompatibleWithContainer(codecName, alignedVideoPath);
  const videoTranscoded = !isTrim && !codecCompatible;
  const shouldEncodeVideo = isTrim || videoTranscoded || Boolean(cfrNormalize);
  const notice = videoTranscoded
    ? `源视频编码 ${codecName || 'unknown'} 不兼容 ${videoExt} 容器的无损直拷贝，分轨视频已自动转码为 H.264 (libx264)`
    : null;

  // 1. Export aligned video track (starting cleanly at 00:00.000)
  const vArgs = ['-y', '-v', 'error'];
  if (isTrim && startSec > 0) vArgs.push('-ss', startSec.toFixed(4));
  vArgs.push('-i', videoPath, '-map', '0:V:0');
  if (shouldEncodeVideo) {
    if (isTrim) vArgs.push('-t', clipDur.toFixed(4));
    if (cfrNormalize) {
      const stdFps = nearestStandardFps(videoMeta.video?.avgFps || videoMeta.video?.fps || 30);
      vArgs.push('-fps_mode', 'cfr', '-r', String(stdFps));
    }
    const w = Number(videoMeta.video?.width) || 0;
    const h = Number(videoMeta.video?.height) || 0;
    if ((w > 0 && w % 2 !== 0) || (h > 0 && h % 2 !== 0)) {
      vArgs.push('-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2');
    }
    vArgs.push('-c:v', 'libx264', '-preset', 'fast', '-crf', '16', '-pix_fmt', 'yuv420p', '-an');
  } else {
    vArgs.push('-c:v', 'copy', '-an');
    if (codecName === 'hevc') {
      vArgs.push('-tag:v', 'hvc1');
    }
    vArgs.push('-map_metadata', '0');
  }
  vArgs.push('-movflags', '+faststart', alignedVideoPath);
  await runProcess(ffmpegPath, vArgs, { signal, timeoutMs });

  // 2. Export sample-accurately aligned 48kHz 24-bit WAV matching alignedVideoPath 00:00.000
  await renderAlignedAudioWav({
    audioPath,
    videoDurationSec: videoMeta.durationSec,
    offsetMs,
    driftPpm,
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
    driftPpm: Number(Number(driftPpm || 0).toFixed(3)),
    trimMode,
    trimStartSec: Number(startSec.toFixed(4)),
    trimEndSec: Number(endSec.toFixed(4)),
    alignedDurationSec: Number(clipDur.toFixed(4)),
    videoTranscoded,
    cfrNormalized: Boolean(cfrNormalize && shouldEncodeVideo),
    notice,
    note: 'aligned_video 与 aligned_guitar.wav 已严格从 00:00.000 原生对齐。将 aligned_guitar.wav 拖入 Studio Pro / Studio One Pro 添加混响/EQ 并导出等长或带混响尾音的 WAV 后，直接回填到 Camera2StudioRecording 即可零对轨无损合成。',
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
    cfrNormalized: manifest.cfrNormalized,
    notice,
  };
}

module.exports = {
  getBinaryPaths,
  getActiveProcessCount,
  killAllActiveProcesses,
  isVideoCodecCompatibleWithContainer,
  validateTrimRange,
  nearestStandardFps,
  detectFfmpegCapabilities,
  runProcess,
  probeMedia,
  extractMonoPcm,
  buildFxFilterSteps,
  buildDriftCompSteps,
  buildTimeAlignSteps,
  remuxStreamRecording,
  shouldGenerateProxy,
  pruneProxyCache,
  generateSdrProxy,
  renderAlignedAudioWav,
  exportAlignedVideo,
  exportAlignedStemsBundle,
};
