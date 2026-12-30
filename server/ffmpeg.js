const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const ffmpegPath = require('ffmpeg-static');
const ffprobeStatic = require('ffprobe-static');
const { ensureIrWavFile } = require('./reverbIr');

const ffprobePath = ffprobeStatic.path;

function getBinaryPaths() {
  return { ffmpegPath, ffprobePath };
}

function runProcess(bin, args, { collectStdoutBuffer = false, onProgress = null } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { windowsHide: true });
    const stdoutChunks = [];
    const stderrChunks = [];

    child.stdout.on('data', (chunk) => {
      if (collectStdoutBuffer) {
        stdoutChunks.push(chunk);
      } else {
        stdoutChunks.push(chunk.toString('utf8'));
      }
    });

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stderrChunks.push(text);
      if (onProgress) {
        const match = text.match(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/);
        if (match) {
          const secs = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
          onProgress(secs);
        }
      }
    });

    child.on('error', (err) => reject(err));
    child.on('close', (code) => {
      const stderr = stderrChunks.join('');
      if (code !== 0) {
        const tail = stderr.split(/\r?\n/).slice(-12).join('\n');
        reject(new Error(`命令执行失败 (exit ${code}): ${tail}`));
        return;
      }
      resolve({
        stdout: collectStdoutBuffer ? Buffer.concat(stdoutChunks) : stdoutChunks.join(''),
        stderr,
      });
    });
  });
}

async function probeMedia(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error(`找不到媒体文件: ${filePath}`);
  }
  const { stdout } = await runProcess(ffprobePath, [
    '-v', 'quiet',
    '-print_format', 'json',
    '-show_format',
    '-show_streams',
    filePath,
  ]);
  const info = JSON.parse(stdout);
  const streams = info.streams || [];
  const videoStream = streams.find((s) => s.codec_type === 'video') || null;
  const audioStream = streams.find((s) => s.codec_type === 'audio') || null;
  const formatDur = Number(info.format?.duration) || 0;
  const streamDur = Number(videoStream?.duration || audioStream?.duration) || 0;
  const durationSec = formatDur || streamDur;

  let fps = null;
  if (videoStream?.avg_frame_rate && videoStream.avg_frame_rate.includes('/')) {
    const [num, den] = videoStream.avg_frame_rate.split('/').map(Number);
    if (den > 0 && num > 0) fps = Number((num / den).toFixed(2));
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
 */
async function extractMonoPcm(filePath, targetSampleRate = 16000) {
  const { stdout } = await runProcess(
    ffmpegPath,
    [
      '-v', 'error',
      '-i', filePath,
      '-vn',
      '-ac', '1',
      '-ar', String(targetSampleRate),
      '-f', 'f32le',
      'pipe:1',
    ],
    { collectStdoutBuffer: true }
  );

  // Align buffer byte offset safely
  const byteLength = stdout.byteLength - (stdout.byteLength % 4);
  const copy = new Uint8Array(byteLength);
  copy.set(stdout.subarray(0, byteLength));
  return new Float32Array(copy.buffer);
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
 *  - Output gain & optional EBU R128 loudness normalization (-14 LUFS) & output limiter (0.96)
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
    if (fx.normalizeLufs) postChain.push('loudnorm=I=-14:TP=-1.5:LRA=11');
    postChain.push('alimiter=limit=0.96:attack=0.5:release=40');
    postChain.push('asetpts=N/SR/TB');

    parts.push(
      `[${dryLabel}_g][${wetConvLabel}]amix=inputs=2:duration=longest:normalize=0,${postChain.join(',')}[${outputLabel}]`
    );
  } else {
    if (fx.enabled) {
      const gainDb = parseFiniteNumber(fx.gainDb, 0);
      if (Math.abs(gainDb) >= 0.1) chain.push(`volume=${gainDb.toFixed(2)}dB`);
      if (fx.normalizeLufs) chain.push('loudnorm=I=-14:TP=-1.5:LRA=11');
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
 * Always normalizes PTS via `asetpts=N/SR/TB` (never loses delay to PTS-STARTPTS resets!).
 */
function buildTimeAlignSteps({ inputLabel, offsetMs, targetDurationSec, outputLabel }) {
  const sr = 48000;
  const totalSamples = targetDurationSec && targetDurationSec > 0
    ? Math.max(4800, Math.round(targetDurationSec * sr))
    : null;
  const padAndTrim = totalSamples
    ? `,apad,atrim=end_sample=${totalSamples},asetpts=N/SR/TB`
    : ',asetpts=N/SR/TB';

  if (offsetMs > 0.05) {
    const delaySamples = Math.round((offsetMs / 1000) * sr);
    const silLabel = `sil_${outputLabel}`;
    return [
      `anullsrc=r=${sr}:cl=stereo,atrim=end_sample=${delaySamples},asetpts=N/SR/TB[${silLabel}]`,
      `[${silLabel}][${inputLabel}]concat=n=2:v=0:a=1${padAndTrim}[${outputLabel}]`,
    ];
  }

  if (offsetMs < -0.05) {
    const startSample = Math.round((Math.abs(offsetMs) / 1000) * sr);
    return [
      `[${inputLabel}]atrim=start_sample=${startSample},asetpts=N/SR/TB${padAndTrim}[${outputLabel}]`,
    ];
  }

  return [
    `[${inputLabel}]asetpts=N/SR/TB${padAndTrim}[${outputLabel}]`,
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

async function resolveIrInput(fx, irCacheDir) {
  const irPath = resolveIrPath(fx, irCacheDir);
  if (!irPath) return { irPath: null, irChannels: 2 };
  if (fx.reverbPreset === 'custom') {
    try {
      const meta = await probeMedia(irPath);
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
}) {
  fs.mkdirSync(path.dirname(outputWavPath), { recursive: true });
  const { irPath, irChannels } = await resolveIrInput(fx, irCacheDir);
  const args = ['-y', '-v', 'error', '-i', audioPath];
  let irInputIndex = null;
  if (irPath) {
    irInputIndex = 1;
    args.push('-i', irPath);
  }

  const effectiveEnd = trimEndSec && trimEndSec > trimStartSec ? trimEndSec : videoDurationSec;
  const clipDur = Math.max(0.1, effectiveEnd - trimStartSec);
  // Shift relative to the trimmed video start: newVideoTime = videoTime - trimStartSec
  // => alignedAudioOffsetMs = offsetMs - trimStartSec * 1000
  const adjustedOffsetMs = offsetMs - trimStartSec * 1000;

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

  await runProcess(ffmpegPath, args);
  return outputWavPath;
}

/**
 * Exports a native-aligned final MP4 video combining iPhone video + Studio One Pro guitar audio
 * (either raw+built-in FX or round-tripped externally mixed WAV from Studio One Pro).
 *
 * Modes:
 *  - videoMode = 'copy': 100% lossless `-c:v copy` keeping video intact from 00:00.000,
 *    with sample-accurate aligned audio (ZERO keyframe drift, ultra-fast export!).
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
}) {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const videoMeta = await probeMedia(videoPath);
  const videoDur = videoMeta.durationSec;
  const { irPath, irChannels } = await resolveIrInput(fx, irCacheDir);

  const isTrimEncode = videoMode === 'trim_encode';
  const startSec = isTrimEncode ? Math.max(0, Number(trimStartSec) || 0) : 0;
  const endSec = isTrimEncode && trimEndSec && trimEndSec > startSec
    ? Math.min(videoDur, Number(trimEndSec))
    : videoDur;
  const targetDur = Math.max(0.1, endSec - startSec);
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
      `[0:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,atrim=0:${targetDur.toFixed(4)},asetpts=PTS-STARTPTS,volume=${bleed.toFixed(3)}[cam_amb]`
    );
    filterParts.push(
      `[g_aligned][cam_amb]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.96[a_mixed]`
    );
    finalAudioLabel = 'a_mixed';
  }

  args.push('-filter_complex', filterParts.join(';'));
  args.push('-map', '0:v:0', '-map', `[${finalAudioLabel}]`);

  if (isTrimEncode) {
    args.push(
      '-t', targetDur.toFixed(4),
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
    onProgress: (sec) => {
      if (onProgress && targetDur > 0) {
        onProgress(Math.min(100, Math.round((sec / targetDur) * 100)));
      }
    },
  });

  return {
    outputPath,
    durationSec: Number(targetDur.toFixed(3)),
    videoMode,
    effectiveOffsetMs: Number(adjustedOffsetMs.toFixed(2)),
  };
}

/**
 * Exports a Studio One Pro / NLE Native-Aligned Stems Bundle:
 *   1. `<name>_aligned_video.mp4` (lossless video starting at 00:00.000)
 *   2. `<name>_aligned_guitar.wav` (48kHz 24-bit WAV sample-accurately aligned to video 00:00.000)
 *   3. `sync_manifest.json` (metadata for zero-realign round-trip back into ToneSync Studio)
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
}) {
  fs.mkdirSync(bundleDir, { recursive: true });
  const videoMeta = await probeMedia(videoPath);
  const safeBase = baseName.replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, '_') || 'Take';

  const isTrim = trimMode === 'trim_encode';
  const startSec = isTrim ? Math.max(0, Number(trimStartSec) || 0) : 0;
  const endSec = isTrim && trimEndSec && trimEndSec > startSec
    ? Math.min(videoMeta.durationSec, Number(trimEndSec))
    : videoMeta.durationSec;
  const clipDur = Math.max(0.1, endSec - startSec);

  const alignedVideoPath = path.join(bundleDir, `${safeBase}_aligned_video.mp4`);
  const alignedWavPath = path.join(bundleDir, `${safeBase}_aligned_guitar.wav`);
  const manifestPath = path.join(bundleDir, 'sync_manifest.json');

  // 1. Export aligned video track (video-only or with camera ref audio intact, starting cleanly at 00:00.000)
  const vArgs = ['-y', '-v', 'error'];
  if (isTrim && startSec > 0) vArgs.push('-ss', startSec.toFixed(4));
  vArgs.push('-i', videoPath);
  if (isTrim) {
    vArgs.push('-t', clipDur.toFixed(4), '-c:v', 'libx264', '-preset', 'fast', '-crf', '16', '-pix_fmt', 'yuv420p', '-an');
  } else {
    vArgs.push('-c:v', 'copy', '-an');
  }
  vArgs.push('-movflags', '+faststart', alignedVideoPath);
  await runProcess(ffmpegPath, vArgs);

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
  });

  const manifest = {
    createdAt: new Date().toISOString(),
    baseName: safeBase,
    originalVideoPath: videoPath,
    originalAudioPath: audioPath,
    alignedVideoPath,
    alignedWavPath,
    lockedOffsetMs: offsetMs,
    trimMode,
    trimStartSec: startSec,
    trimEndSec: endSec,
    alignedDurationSec: Number(clipDur.toFixed(4)),
    note: 'aligned_video.mp4 与 aligned_guitar.wav 已严格从 00:00.000 原生对齐。将 aligned_guitar.wav 拖入 Studio One Pro 添加混响/EQ 并导出等长 WAV 后，直接回填到 ToneSync Studio 即可零对轨无损合成。',
  };
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

  return {
    bundleDir,
    alignedVideoPath,
    alignedWavPath,
    manifestPath,
    durationSec: manifest.alignedDurationSec,
  };
}

module.exports = {
  getBinaryPaths,
  runProcess,
  probeMedia,
  extractMonoPcm,
  buildFxFilterSteps,
  renderAlignedAudioWav,
  exportAlignedVideo,
  exportAlignedStemsBundle,
};
