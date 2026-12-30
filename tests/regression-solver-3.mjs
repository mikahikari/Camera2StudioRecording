import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { ToneSyncCore } = require('../server/appCore');
const { ProjectStore } = require('../server/projectStore');
const { alignAudioTracks } = require('../server/aligner');
const {
  getBinaryPaths,
  getActiveProcessCount,
  runProcess,
  probeMedia,
  extractMonoPcm,
  renderAlignedAudioWav,
  exportAlignedVideo,
  exportAlignedStemsBundle,
} = require('../server/ffmpeg');
const { encodeStereoWav32Float, ensureIrWavFile } = require('../server/reverbIr');

const { ffmpegPath } = getBinaryPaths();

function synthesizeGuitarSignals(durationSec = 9.0, sampleRate = 48000) {
  const total = Math.floor(durationSec * sampleRate);
  const dry = new Float32Array(total);
  const notes = [
    { t: 0.40, freq: 110.0, len: 0.65, amp: 0.90 },
    { t: 1.05, freq: 146.8, len: 0.55, amp: 0.85 },
    { t: 1.65, freq: 164.8, len: 0.70, amp: 0.95 },
    { t: 2.50, freq: 220.0, len: 0.45, amp: 0.80 },
    { t: 2.95, freq: 196.0, len: 0.50, amp: 0.88 },
    { t: 3.55, freq: 164.8, len: 0.85, amp: 0.92 },
    { t: 4.70, freq: 130.8, len: 0.40, amp: 0.82 },
    { t: 5.15, freq: 146.8, len: 0.55, amp: 0.90 },
    { t: 5.85, freq: 220.0, len: 1.10, amp: 0.95 },
    { t: 7.20, freq: 164.8, len: 0.90, amp: 0.86 },
  ];

  let seed = 42;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296 - 0.5;
  };

  for (const n of notes) {
    const startIdx = Math.floor(n.t * sampleRate);
    const lenIdx = Math.floor(n.len * sampleRate);
    for (let i = 0; i < lenIdx && startIdx + i < total; i++) {
      const t = i / sampleRate;
      const env = Math.min(1, i / (0.0025 * sampleRate)) * Math.exp(-t / (n.len * 0.42));
      const pickBurst = i < 0.012 * sampleRate ? rand() * Math.exp(-t / 0.003) * 0.75 : 0;
      const tone =
        0.55 * Math.sin(2 * Math.PI * n.freq * t) +
        0.28 * Math.sin(2 * Math.PI * n.freq * 2 * t + 0.4) +
        0.14 * Math.sin(2 * Math.PI * n.freq * 3 * t + 0.9) +
        0.08 * Math.sin(2 * Math.PI * n.freq * 5 * t);
      dry[startIdx + i] += n.amp * (tone * env + pickBurst);
    }
  }

  const amp = new Float32Array(total);
  for (let i = 0; i < total; i++) {
    amp[i] = Math.tanh(dry[i] * 3.4) * 0.72;
  }

  const room = new Float32Array(total);
  const d1 = Math.round(0.011 * sampleRate);
  const d2 = Math.round(0.027 * sampleRate);
  for (let i = 0; i < total; i++) {
    const r1 = i >= d1 ? amp[i - d1] * 0.28 : 0;
    const r2 = i >= d2 ? amp[i - d2] * 0.16 : 0;
    const noise = rand() * 0.018;
    room[i] = Math.max(-0.95, Math.min(0.95, amp[i] * 0.42 + r1 + r2 + noise));
  }

  return { amp, room, sampleRate };
}

function shiftSignal(sig, shiftSamples, outLen) {
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const src = i - shiftSamples;
    if (src >= 0 && src < sig.length) out[i] = sig[src];
  }
  return out;
}

async function createSyntheticPair(tmpDir, label, offsetMs, baseDurationSec = 9.0) {
  const sr = 48000;
  const { amp, room } = synthesizeGuitarSignals(baseDurationSec, sr);
  const shiftSamples = Math.round((offsetMs / 1000) * sr);

  const audioLen = amp.length + (offsetMs < 0 ? Math.abs(shiftSamples) + sr : sr);
  const videoLen = room.length + (offsetMs > 0 ? shiftSamples + sr : sr);

  const studioOneSig =
    offsetMs < 0 ? shiftSignal(amp, Math.abs(shiftSamples), audioLen) : shiftSignal(amp, 0, audioLen);
  const videoMicSig =
    offsetMs > 0 ? shiftSignal(room, shiftSamples, videoLen) : shiftSignal(room, 0, videoLen);

  const wavPath = path.join(tmpDir, `${label}_studio_one.wav`);
  const refWavPath = path.join(tmpDir, `${label}_iphone_ref.wav`);
  const videoPath = path.join(tmpDir, `${label}_iphone.mp4`);

  fs.writeFileSync(wavPath, encodeStereoWav32Float(studioOneSig, studioOneSig, sr));
  fs.writeFileSync(refWavPath, encodeStereoWav32Float(videoMicSig, videoMicSig, sr));

  const videoDur = (videoLen / sr).toFixed(3);
  await runProcess(ffmpegPath, [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', `color=c=0x161920:s=320x180:r=25:d=${videoDur}`,
    '-i', refWavPath,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '128k',
    '-shortest',
    videoPath,
  ]);

  return { wavPath, videoPath, videoDurSec: videoLen / sr };
}

async function measureAudioStreamDurationSec(mediaPath) {
  const pcm = await extractMonoPcm(mediaPath, 16000);
  return pcm.length / 16000;
}

/**
 * Spawns a Windows PowerShell process holding FileAccess.Read / FileShare.Read on targetPath
 * for `holdMs` milliseconds, resolving once the file lock is actively held.
 */
function holdWindowsReadLock(targetPath, holdMs) {
  const escaped = targetPath.replace(/'/g, "''");
  const script = `
    $fs = [System.IO.File]::Open('${escaped}', [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read)
    [Console]::Out.WriteLine('LOCKED')
    [Console]::Out.Flush()
    Start-Sleep -Milliseconds ${Math.max(50, Math.round(holdMs))}
    $fs.Close()
  `;
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true,
    });
    let stderr = '';
    let locked = false;
    child.stdout.on('data', (chunk) => {
      if (!locked && chunk.toString('utf8').includes('LOCKED')) {
        locked = true;
        resolve(child);
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (!locked) {
        reject(new Error(`Lock helper exited before locking (code ${code}): ${stderr}`));
      }
    });
  });
}

async function runIssue3Tests(tmpRoot, irCacheDir) {
  console.log('\n================ ISSUE #3: loudnorm 192kHz -> 48kHz Resample ================\n');

  const pairNeg = await createSyntheticPair(tmpRoot, 'i3_neg', -1425.0);
  const origNegPcm = await extractMonoPcm(pairNeg.videoPath, 16000);
  const negMeta = await probeMedia(pairNeg.videoPath);

  // 3.1 Negative offset + normalizeLufs (no reverb) -> MP4 & WAV
  console.log('[3.1] Negative offset (-1425 ms) + normalizeLufs (no reverb)');
  const outMp4NoRev = path.join(tmpRoot, 'i3_neg_loudnorm_norev.mp4');
  await exportAlignedVideo({
    videoPath: pairNeg.videoPath,
    audioPath: pairNeg.wavPath,
    offsetMs: -1425.0,
    videoMode: 'copy',
    fx: { enabled: true, reverbPreset: 'none', normalizeLufs: true },
    outputPath: outMp4NoRev,
    irCacheDir,
  });
  const mp4NoRevAudioDur = await measureAudioStreamDurationSec(outMp4NoRev);
  const mp4NoRevPcm = await extractMonoPcm(outMp4NoRev, 16000);
  const mp4NoRevSync = alignAudioTracks(origNegPcm, mp4NoRevPcm, { sampleRate: 16000 });
  const mp4NoRevMeta = await probeMedia(outMp4NoRev);
  console.log(`  MP4 audioDur=${mp4NoRevAudioDur.toFixed(3)}s (vid=${negMeta.durationSec}s), sr=${mp4NoRevMeta.audio.sampleRate}, residual=${mp4NoRevSync.offsetMs}ms`);
  assert.ok(Math.abs(mp4NoRevAudioDur - negMeta.durationSec) < 0.25, `Expected full audio duration ~${negMeta.durationSec}s, got ${mp4NoRevAudioDur}s`);
  assert.equal(mp4NoRevMeta.audio.sampleRate, 48000);
  assert.ok(Math.abs(mp4NoRevSync.offsetMs) < 10.0, `Expected residual sync < 10ms, got ${mp4NoRevSync.offsetMs}ms`);

  const outWavNoRev = path.join(tmpRoot, 'i3_neg_loudnorm_norev.wav');
  await renderAlignedAudioWav({
    audioPath: pairNeg.wavPath,
    videoDurationSec: negMeta.durationSec,
    offsetMs: -1425.0,
    fx: { enabled: true, reverbPreset: 'none', normalizeLufs: true },
    outputWavPath: outWavNoRev,
    irCacheDir,
  });
  const wavNoRevMeta = await probeMedia(outWavNoRev);
  const wavNoRevPcm = await extractMonoPcm(outWavNoRev, 16000);
  const wavNoRevSync = alignAudioTracks(origNegPcm, wavNoRevPcm, { sampleRate: 16000 });
  console.log(`  WAV dur=${wavNoRevMeta.durationSec}s, sr=${wavNoRevMeta.audio.sampleRate}, residual=${wavNoRevSync.offsetMs}ms`);
  assert.ok(Math.abs(wavNoRevMeta.durationSec - negMeta.durationSec) < 0.15, `Expected WAV ~${negMeta.durationSec}s, got ${wavNoRevMeta.durationSec}s`);
  assert.equal(wavNoRevMeta.audio.sampleRate, 48000);
  assert.ok(Math.abs(wavNoRevSync.offsetMs) < 8.0, `Expected WAV residual < 8ms, got ${wavNoRevSync.offsetMs}ms`);

  // 3.2 Negative offset + normalizeLufs WITH plate convolution reverb
  console.log('[3.2] Negative offset (-1425 ms) + normalizeLufs + plate reverb');
  const outMp4Rev = path.join(tmpRoot, 'i3_neg_loudnorm_rev.mp4');
  await exportAlignedVideo({
    videoPath: pairNeg.videoPath,
    audioPath: pairNeg.wavPath,
    offsetMs: -1425.0,
    videoMode: 'copy',
    fx: { enabled: true, reverbPreset: 'plate', reverbMix: 0.22, reverbDecay: 1.5, preDelayMs: 12, normalizeLufs: true },
    outputPath: outMp4Rev,
    irCacheDir,
  });
  const mp4RevAudioDur = await measureAudioStreamDurationSec(outMp4Rev);
  const mp4RevPcm = await extractMonoPcm(outMp4Rev, 16000);
  const mp4RevSync = alignAudioTracks(origNegPcm, mp4RevPcm, { sampleRate: 16000 });
  console.log(`  MP4+Reverb audioDur=${mp4RevAudioDur.toFixed(3)}s, residual=${mp4RevSync.offsetMs}ms`);
  assert.ok(Math.abs(mp4RevAudioDur - negMeta.durationSec) < 0.25, `Expected full audio duration with reverb, got ${mp4RevAudioDur}s`);
  assert.ok(Math.abs(mp4RevSync.offsetMs) < 12.0, `Expected reverb residual < 12ms, got ${mp4RevSync.offsetMs}ms`);

  // 3.3 Zero offset + normalizeLufs + ambientBleedPct=30
  console.log('[3.3] Zero offset (0 ms) + normalizeLufs + ambientBleedPct=30');
  const pairZero = await createSyntheticPair(tmpRoot, 'i3_zero', 0);
  const zeroMeta = await probeMedia(pairZero.videoPath);
  const origZeroPcm = await extractMonoPcm(pairZero.videoPath, 16000);
  const outMp4Zero = path.join(tmpRoot, 'i3_zero_loudnorm_amb.mp4');
  await exportAlignedVideo({
    videoPath: pairZero.videoPath,
    audioPath: pairZero.wavPath,
    offsetMs: 0,
    videoMode: 'copy',
    fx: { enabled: true, reverbPreset: 'none', normalizeLufs: true },
    ambientBleedPct: 30,
    outputPath: outMp4Zero,
    irCacheDir,
  });
  const zeroAudioDur = await measureAudioStreamDurationSec(outMp4Zero);
  const zeroOutPcm = await extractMonoPcm(outMp4Zero, 16000);
  const zeroSync = alignAudioTracks(origZeroPcm, zeroOutPcm, { sampleRate: 16000 });
  console.log(`  Zero+Ambient audioDur=${zeroAudioDur.toFixed(3)}s (vid=${zeroMeta.durationSec}s), residual=${zeroSync.offsetMs}ms`);
  assert.ok(Math.abs(zeroAudioDur - zeroMeta.durationSec) < 0.25, `Zero offset audio truncated: ${zeroAudioDur}s`);
  assert.ok(Math.abs(zeroSync.offsetMs) < 10.0, `Zero offset residual drift: ${zeroSync.offsetMs}ms`);

  // 3.4 Positive offset (+1000 ms) + trim_encode [2.0s, 8.0s] -> adjustedOffsetMs = -1000ms + normalizeLufs
  console.log('[3.4] Positive offset (+1000 ms) + trim_encode [2.0s, 8.0s] + normalizeLufs');
  const pairPos = await createSyntheticPair(tmpRoot, 'i3_pos_trim', 1000.0);
  const outMp4Trim = path.join(tmpRoot, 'i3_pos_trim_loudnorm.mp4');
  await exportAlignedVideo({
    videoPath: pairPos.videoPath,
    audioPath: pairPos.wavPath,
    offsetMs: 1000.0,
    videoMode: 'trim_encode',
    trimStartSec: 2.0,
    trimEndSec: 8.0,
    fx: { enabled: true, reverbPreset: 'none', normalizeLufs: true },
    outputPath: outMp4Trim,
    irCacheDir,
  });
  const trimMeta = await probeMedia(outMp4Trim);
  const trimAudioDur = await measureAudioStreamDurationSec(outMp4Trim);
  console.log(`  Trimmed MP4 dur=${trimMeta.durationSec}s, audioDur=${trimAudioDur.toFixed(3)}s (expected ~6.0s)`);
  assert.ok(Math.abs(trimMeta.durationSec - 6.0) < 0.25, `Expected ~6.0s video, got ${trimMeta.durationSec}s`);
  assert.ok(Math.abs(trimAudioDur - 6.0) < 0.25, `Expected ~6.0s audio (not 1.5s!), got ${trimAudioDur}s`);

  console.log('ISSUE #3 ALL SUB-TESTS PASSED!');
}

async function runIssue5Tests(tmpRoot) {
  console.log('\n================ ISSUE #5: Studio One Round-Trip Orchestration ================\n');

  const coreBase = path.join(tmpRoot, 'i5_core');
  const core = new ToneSyncCore({ baseDir: coreBase, httpPort: 0, httpsPort: 0 });
  await core.init();

  try {
    // 5.1 manualNudgeMs double-application & independent postAlignNudgeMs
    console.log('[5.1] Verify manualNudgeMs is NOT double-applied in processed_pre_aligned & postAlignNudgeMs works');
    const pair1600 = await createSyntheticPair(tmpRoot, 'i5_1600', 1600.0);
    const origVidPcm = await extractMonoPcm(pair1600.videoPath, 16000);

    let take = core.createTake('Issue5_Nudge');
    await core.attachVideo(pair1600.videoPath, take.id);
    await core.attachRawAudio(pair1600.wavPath, take.id);
    take = core.updateAlignment(take.id, { offsetMs: 1400.0, manualNudgeMs: 200.0 });

    const stemsRes = await core.exportAlignedStems(take.id, { trimMode: 'copy' });
    assert.equal(stemsRes.bundle.bakedOffsetMs, 1600);
    assert.equal(stemsRes.bundle.sourceVideoPath, pair1600.videoPath);
    assert.equal(stemsRes.bundle.sourceAudioPath, pair1600.wavPath);
    assert.equal(stemsRes.bundle.trimMode, 'copy');
    assert.equal(stemsRes.bundle.trimStartSec, 0);
    assert.equal(stemsRes.take.alignment.postAlignNudgeMs, 0);

    // Verify aligned_guitar.wav is ~0ms aligned
    const stemPcm = await extractMonoPcm(stemsRes.bundle.alignedWavPath, 16000);
    const stemSync = alignAudioTracks(origVidPcm, stemPcm, { sampleRate: 16000 });
    console.log(`  Aligned stem residual vs video: ${stemSync.offsetMs}ms`);
    assert.ok(Math.abs(stemSync.offsetMs) < 5.0, `Aligned stem should be ~0ms, got ${stemSync.offsetMs}ms`);

    // Copy stem as "processed" WAV and round-trip it
    const procExactWav = path.join(tmpRoot, 'i5_processed_exact.wav');
    fs.copyFileSync(stemsRes.bundle.alignedWavPath, procExactWav);
    take = await core.attachProcessedAudio(procExactWav, take.id);
    assert.equal(take.activeAudioSource, 'processed_pre_aligned');
    assert.equal(take.alignment.manualNudgeMs, 200, 'Original manualNudgeMs must be preserved for raw mode');
    assert.equal(take.alignment.postAlignNudgeMs, 0, 'postAlignNudgeMs must start at 0');

    const effPre = core.getEffectiveAudioAndOffset(take);
    assert.equal(effPre.offsetMs, 0, 'processed_pre_aligned must NOT re-apply manualNudgeMs=200');

    const expNoDouble = await core.exportFinalVideo(take.id, { videoMode: 'copy' });
    assert.equal(expNoDouble.exportRecord.effectiveOffsetMs, 0);
    const expNoDoublePcm = await extractMonoPcm(expNoDouble.exportRecord.outputPath, 16000);
    const expNoDoubleSync = alignAudioTracks(origVidPcm, expNoDoublePcm, { sampleRate: 16000 });
    console.log(`  Round-trip MP4 residual sync: ${expNoDoubleSync.offsetMs}ms (expected ~0ms, NOT -200ms)`);
    assert.ok(Math.abs(expNoDoubleSync.offsetMs) < 12.0, `Expected ~0ms sync, got ${expNoDoubleSync.offsetMs}ms`);

    // Verify independent postAlignNudgeMs works and doesn't touch manualNudgeMs
    take = core.updateAlignment(take.id, { postAlignNudgeMs: 35 });
    assert.equal(core.getEffectiveAudioAndOffset(take).offsetMs, 35);
    take = core.setActiveAudioSource(take.id, 'raw');
    assert.equal(core.getEffectiveAudioAndOffset(take).offsetMs, 1600, 'Switching back to raw restores offsetMs + manualNudgeMs');
    take = core.setActiveAudioSource(take.id, 'processed_pre_aligned');
    take = core.updateAlignment(take.id, { postAlignNudgeMs: 0 });

    // 5.2 trim_encode must NOT be silently downgraded to copy
    console.log('[5.2] Verify trim_encode is respected on processed_pre_aligned after copy stems export');
    take = core.updateTrim(take.id, { startSec: 2.0, endSec: 6.0 });
    const trimExp = await core.exportFinalVideo(take.id, { videoMode: 'trim_encode' });
    const trimExpMeta = await probeMedia(trimExp.exportRecord.outputPath);
    console.log(`  Export videoMode=${trimExp.exportRecord.videoMode}, dur=${trimExpMeta.durationSec}s (expected ~4.0s)`);
    assert.equal(trimExp.exportRecord.videoMode, 'trim_encode', 'videoMode must remain trim_encode');
    assert.ok(Math.abs(trimExpMeta.durationSec - 4.0) < 0.25, `Expected ~4.0s trimmed MP4, got ${trimExpMeta.durationSec}s`);

    // Also verify pre-trimmed stems bundle does NOT double-trim when exported with matching trim
    const trimmedStemsTake = core.createTake('Issue5_PreTrimmedStems');
    await core.attachVideo(pair1600.videoPath, trimmedStemsTake.id);
    await core.attachRawAudio(pair1600.wavPath, trimmedStemsTake.id);
    core.updateAlignment(trimmedStemsTake.id, { offsetMs: 1600.0, manualNudgeMs: 0 });
    core.updateTrim(trimmedStemsTake.id, { startSec: 2.0, endSec: 6.0 });
    const preTrimStems = await core.exportAlignedStems(trimmedStemsTake.id, { trimMode: 'trim_encode' });
    assert.equal(preTrimStems.bundle.trimMode, 'trim_encode');
    assert.equal(preTrimStems.bundle.trimStartSec, 2);
    assert.equal(preTrimStems.bundle.trimEndSec, 6);
    const procPreTrimWav = path.join(tmpRoot, 'i5_pretrim_proc.wav');
    fs.copyFileSync(preTrimStems.bundle.alignedWavPath, procPreTrimWav);
    await core.attachProcessedAudio(procPreTrimWav, trimmedStemsTake.id);
    const preTrimExport = await core.exportFinalVideo(trimmedStemsTake.id, { videoMode: 'trim_encode' });
    const preTrimMeta = await probeMedia(preTrimExport.exportRecord.outputPath);
    console.log(`  Pre-trimmed stems re-export dur=${preTrimMeta.durationSec}s, mode=${preTrimExport.exportRecord.videoMode}`);
    assert.ok(Math.abs(preTrimMeta.durationSec - 4.0) < 0.25, `Pre-trimmed re-export should stay ~4.0s, got ${preTrimMeta.durationSec}s`);

    // 5.3 Replacing video / raw audio invalidates stale stemsBundle, locked flag, and pre-aligned source
    console.log('[5.3] Verify replacing video or raw audio clears stale stemsBundle & unlocks alignment');
    const short5sVideo = path.join(tmpRoot, 'i5_short_5s.mp4');
    await runProcess(ffmpegPath, [
      '-y', '-v', 'error',
      '-f', 'lavfi', '-i', 'color=c=0x223344:s=320x180:r=25:d=5.0',
      '-f', 'lavfi', '-i', 'sine=f=330:r=48000:d=5.0',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '128k',
      '-shortest',
      short5sVideo,
    ]);
    const afterVideoReplace = await core.attachVideo(short5sVideo, take.id);
    assert.equal(afterVideoReplace.stemsBundle, null, 'Replacing video must clear stale stemsBundle');
    assert.equal(afterVideoReplace.alignment.locked, false, 'Replacing video must reset alignment.locked');
    assert.equal(afterVideoReplace.alignment.postAlignNudgeMs, 0);
    assert.equal(afterVideoReplace.activeAudioSource, 'raw', 'Replacing video must invalidate old processed_pre_aligned');
    assert.equal(afterVideoReplace.processedAudioPath, null);

    const newVidExp = await core.exportFinalVideo(take.id, { videoMode: 'copy' });
    const newVidMeta = await probeMedia(newVidExp.exportRecord.outputPath);
    console.log(`  After video replacement, exported MP4 dur=${newVidMeta.durationSec}s (expected ~5.0s, NOT old 11.6s)`);
    assert.ok(Math.abs(newVidMeta.durationSec - 5.0) < 0.25, `Must export new 5s video, got ${newVidMeta.durationSec}s`);

    // Replace raw audio on trimmedStemsTake (which currently has stemsBundle + processed_pre_aligned + locked=true)
    const otherWav = path.join(tmpRoot, 'i5_other_raw.wav');
    fs.copyFileSync(pair1600.wavPath, otherWav);
    const afterRawReplace = await core.attachRawAudio(otherWav, trimmedStemsTake.id);
    assert.equal(afterRawReplace.stemsBundle, null, 'Replacing raw audio must clear stale stemsBundle');
    assert.equal(afterRawReplace.processedAudioPath, null, 'Replacing raw audio must clear stale processedAudioPath');
    assert.equal(afterRawReplace.activeAudioSource, 'raw', 'Replacing raw audio must switch activeAudioSource to raw');
    assert.equal(afterRawReplace.alignment.locked, false, 'Replacing raw audio must unlock alignment');

    // 5.4 attachProcessedAudio heuristic fixes
    console.log('[5.4] Verify attachProcessedAudio auto-detection with reverb tail & without stemsBundle');
    // Case A: Exported stems + 1.8s reverb tail -> MUST detect processed_pre_aligned
    const tailTake = core.createTake('Issue5_ReverbTail');
    await core.attachVideo(pair1600.videoPath, tailTake.id);
    await core.attachRawAudio(pair1600.wavPath, tailTake.id);
    core.updateAlignment(tailTake.id, { offsetMs: 1600.0, manualNudgeMs: 0 });
    const tailStems = await core.exportAlignedStems(tailTake.id, { trimMode: 'copy' });
    const tailWav = path.join(tmpRoot, 'i5_reverb_tail_plus_1_8s.wav');
    const hallIr = ensureIrWavFile(core.irCacheDir, { presetId: 'hall', decaySec: 2.0, preDelayMs: 18 });
    await runProcess(ffmpegPath, [
      '-y', '-v', 'error',
      '-i', tailStems.bundle.alignedWavPath,
      '-i', hallIr,
      '-filter_complex', '[0:a]apad=pad_dur=1.8[p];[p]asplit=2[d][w];[w][1:a]afir=dry=1:wet=1:gtype=none,volume=0.25[wr];[d][wr]amix=inputs=2:duration=first:normalize=0[out]',
      '-map', '[out]',
      '-c:a', 'pcm_s24le', '-ar', '48000',
      tailWav,
    ]);
    const tailMeta = await probeMedia(tailWav);
    const attachedTail = await core.attachProcessedAudio(tailWav, tailTake.id);
    console.log(`  Stem dur=${tailStems.bundle.durationSec}s, tail WAV dur=${tailMeta.durationSec}s -> mode=${attachedTail.activeAudioSource}`);
    assert.equal(attachedTail.activeAudioSource, 'processed_pre_aligned', 'Reverb-tailed stem WAV must detect processed_pre_aligned');

    // Case B: Exported stems, but user attaches processed UNALIGNED raw audio -> correlation catches processed_apply_offset
    const unalignedProcWav = path.join(tmpRoot, 'i5_unaligned_raw_processed.wav');
    await runProcess(ffmpegPath, [
      '-y', '-v', 'error',
      '-i', pair1600.wavPath,
      '-af', `apad,atrim=0:${tailStems.bundle.durationSec.toFixed(3)},volume=0.9`,
      '-c:a', 'pcm_s24le', '-ar', '48000',
      unalignedProcWav,
    ]);
    const attachedUnaligned = await core.attachProcessedAudio(unalignedProcWav, tailTake.id);
    console.log(`  Same-length unaligned raw WAV attached -> mode=${attachedUnaligned.activeAudioSource}`);
    assert.equal(attachedUnaligned.activeAudioSource, 'processed_apply_offset', 'Unaligned raw WAV must be disambiguated to processed_apply_offset');

    // Case C: NO stemsBundle exported, vidDur=10.0s, rawDur=9.7s, processed=9.9s -> MUST detect processed_apply_offset
    const noStemsTake = core.createTake('Issue5_NoStems');
    const vid10 = path.join(tmpRoot, 'i5_vid10.mp4');
    const raw97 = path.join(tmpRoot, 'i5_raw97.wav');
    const proc99 = path.join(tmpRoot, 'i5_proc99.wav');
    await runProcess(ffmpegPath, [
      '-y', '-v', 'error',
      '-f', 'lavfi', '-i', 'color=c=black:s=320x180:r=25:d=10.0',
      '-f', 'lavfi', '-i', 'sine=f=220:r=48000:d=10.0',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest',
      vid10,
    ]);
    await runProcess(ffmpegPath, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=f=220:r=48000:d=9.7', '-c:a', 'pcm_s16le', raw97]);
    await runProcess(ffmpegPath, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=f=220:r=48000:d=9.9', '-c:a', 'pcm_s16le', proc99]);
    await core.attachVideo(vid10, noStemsTake.id);
    await core.attachRawAudio(raw97, noStemsTake.id);
    const attachedNoStems = await core.attachProcessedAudio(proc99, noStemsTake.id);
    console.log(`  No stemsBundle (vid=10.0s, raw=9.7s, proc=9.9s) -> mode=${attachedNoStems.activeAudioSource}`);
    assert.equal(attachedNoStems.activeAudioSource, 'processed_apply_offset', 'Without stemsBundle, must default to processed_apply_offset');

    // 5.5 Frontend consistency check
    const appJsSrc = fs.readFileSync(path.join(process.cwd(), 'renderer', 'app.js'), 'utf8');
    assert.ok(appJsSrc.includes('postAlignNudgeMs'), 'renderer/app.js must use postAlignNudgeMs for processed_pre_aligned');

    console.log('ISSUE #5 ALL SUB-TESTS PASSED!');
  } finally {
    await core.shutdown();
  }
}

async function runIssue6Tests(tmpRoot, irCacheDir) {
  console.log('\n================ ISSUE #6: Media Compat, Lifecycle, Cache & ProjectStore ================\n');

  const testAudioWav = path.join(tmpRoot, 'i6_audio_5s.wav');
  await runProcess(ffmpegPath, [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'sine=f=440:r=48000:d=5.0',
    '-c:a', 'pcm_s16le', '-ac', '2',
    testAudioWav,
  ]);

  // 6.1 Live streaming VP9 WebM without header duration
  console.log('[6.1] Streaming VP9 WebM (-live 1, no header duration) probe & export');
  const liveVp9Webm = path.join(tmpRoot, 'i6_live_vp9.webm');
  await runProcess(ffmpegPath, [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'color=c=0x112233:s=320x180:r=25:d=5.0',
    '-f', 'lavfi', '-i', 'sine=f=330:r=48000:d=5.0',
    '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8',
    '-c:a', 'libopus',
    '-f', 'webm', '-live', '1',
    liveVp9Webm,
  ]);
  const liveMeta = await probeMedia(liveVp9Webm);
  console.log(`  Probed live VP9 WebM duration=${liveMeta.durationSec}s (expected ~5.0s, NOT 0)`);
  assert.ok(Math.abs(liveMeta.durationSec - 5.0) < 0.3, `Expected ~5.0s duration, got ${liveMeta.durationSec}s`);
  assert.equal(liveMeta.hasVideo, true);
  assert.equal(liveMeta.hasAudio, true);

  const liveCopyMp4 = path.join(tmpRoot, 'i6_live_vp9_copy.mp4');
  await exportAlignedVideo({
    videoPath: liveVp9Webm,
    audioPath: testAudioWav,
    offsetMs: 0,
    videoMode: 'copy',
    outputPath: liveCopyMp4,
    irCacheDir,
  });
  const liveCopyAudioDur = await measureAudioStreamDurationSec(liveCopyMp4);
  console.log(`  Live VP9 copy MP4 audioDur=${liveCopyAudioDur.toFixed(3)}s (expected ~5.0s, NOT 0.1s)`);
  assert.ok(Math.abs(liveCopyAudioDur - 5.0) < 0.35, `Live WebM copy audio truncated to ${liveCopyAudioDur}s`);

  const liveTrimMp4 = path.join(tmpRoot, 'i6_live_vp9_trim.mp4');
  await exportAlignedVideo({
    videoPath: liveVp9Webm,
    audioPath: testAudioWav,
    offsetMs: 0,
    videoMode: 'trim_encode',
    trimStartSec: 1.0,
    trimEndSec: 4.0,
    outputPath: liveTrimMp4,
    irCacheDir,
  });
  const liveTrimMeta = await probeMedia(liveTrimMp4);
  console.log(`  Live VP9 trim_encode [1..4] MP4 dur=${liveTrimMeta.durationSec}s (expected ~3.0s)`);
  assert.ok(Math.abs(liveTrimMeta.durationSec - 3.0) < 0.3, `Live WebM trim_encode truncated to ${liveTrimMeta.durationSec}s`);

  // 6.2 VP8 WebM & Apple ProRes MOV default copy -> MP4 auto-transcode fallback
  console.log('[6.2] VP8 WebM & ProRes MOV in copy mode -> .mp4 auto-transcode fallback');
  const vp8Webm = path.join(tmpRoot, 'i6_vp8.webm');
  await runProcess(ffmpegPath, [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'color=c=0x442211:s=320x180:r=25:d=2.5',
    '-f', 'lavfi', '-i', 'sine=f=440:r=48000:d=2.5',
    '-c:v', 'libvpx', '-c:a', 'libopus',
    vp8Webm,
  ]);
  const vp8OutMp4 = path.join(tmpRoot, 'i6_vp8_out.mp4');
  const vp8Res = await exportAlignedVideo({
    videoPath: vp8Webm,
    audioPath: testAudioWav,
    offsetMs: 0,
    videoMode: 'copy',
    outputPath: vp8OutMp4,
    irCacheDir,
  });
  const vp8OutMeta = await probeMedia(vp8OutMp4);
  console.log(`  VP8->MP4: videoTranscoded=${vp8Res.videoTranscoded}, codec=${vp8OutMeta.video.codec}, dur=${vp8OutMeta.durationSec}s`);
  assert.equal(vp8Res.videoTranscoded, true);
  assert.ok(vp8Res.notice && vp8Res.notice.includes('vp8'));
  assert.equal(vp8OutMeta.video.codec, 'h264');
  assert.ok(Math.abs(vp8OutMeta.durationSec - 2.5) < 0.3);

  const proresMov = path.join(tmpRoot, 'i6_prores.mov');
  await runProcess(ffmpegPath, [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'color=c=0x114422:s=320x180:r=25:d=2.5',
    '-f', 'lavfi', '-i', 'sine=f=440:r=48000:d=2.5',
    '-c:v', 'prores', '-profile:v', '0', '-c:a', 'pcm_s16le',
    proresMov,
  ]);
  const proresOutMp4 = path.join(tmpRoot, 'i6_prores_out.mp4');
  const proresRes = await exportAlignedVideo({
    videoPath: proresMov,
    audioPath: testAudioWav,
    offsetMs: 0,
    videoMode: 'copy',
    outputPath: proresOutMp4,
    irCacheDir,
  });
  const proresOutMeta = await probeMedia(proresOutMp4);
  console.log(`  ProRes->MP4: videoTranscoded=${proresRes.videoTranscoded}, codec=${proresOutMeta.video.codec}, dur=${proresOutMeta.durationSec}s`);
  assert.equal(proresRes.videoTranscoded, true);
  assert.ok(proresRes.notice && proresRes.notice.includes('prores'));
  assert.equal(proresOutMeta.video.codec, 'h264');
  assert.ok(Math.abs(proresOutMeta.durationSec - 2.5) < 0.3);

  // Also test exportAlignedStemsBundle with ProRes in copy mode
  const proresBundle = await exportAlignedStemsBundle({
    videoPath: proresMov,
    audioPath: testAudioWav,
    offsetMs: 0,
    trimMode: 'copy',
    bundleDir: path.join(tmpRoot, 'i6_prores_stems'),
    baseName: 'ProResTake',
    irCacheDir,
  });
  assert.equal(proresBundle.videoTranscoded, true);
  assert.equal((await probeMedia(proresBundle.alignedVideoPath)).video.codec, 'h264');

  // 6.3 attached_pic exclusion on cover-art MP3
  console.log('[6.3] Embedded cover art (attached_pic) excluded from hasVideo');
  const coverPng = path.join(tmpRoot, 'i6_cover.png');
  const coverMp3 = path.join(tmpRoot, 'i6_cover.mp3');
  await runProcess(ffmpegPath, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=128x128:d=1', '-frames:v', '1', coverPng]);
  await runProcess(ffmpegPath, [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'sine=f=440:r=48000:d=2.0',
    '-i', coverPng,
    '-map', '0:a', '-map', '1:v',
    '-c:a', 'libmp3lame', '-c:v', 'png',
    '-disposition:v:0', 'attached_pic',
    coverMp3,
  ]);
  const coverMeta = await probeMedia(coverMp3);
  console.log(`  Cover MP3 probe: hasVideo=${coverMeta.hasVideo}, hasAudio=${coverMeta.hasAudio}`);
  assert.equal(coverMeta.hasVideo, false, 'Cover art attached_pic must NOT be detected as video');
  assert.equal(coverMeta.video, null);
  assert.equal(coverMeta.hasAudio, true);

  // 6.4 Audio-less video validation & out-of-bounds trim validation
  console.log('[6.4] Audio-less video & out-of-bounds trim validation');
  const silentMp4 = path.join(tmpRoot, 'i6_silent_video.mp4');
  await runProcess(ffmpegPath, [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'color=c=0x000000:s=320x180:r=25:d=4.0',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-an',
    silentMp4,
  ]);

  const coreBase6 = path.join(tmpRoot, 'i6_core');
  const core6 = new ToneSyncCore({ baseDir: coreBase6, httpPort: 0, httpsPort: 0, waveformCacheMaxEntries: 4 });
  await core6.init();

  try {
    // Cover MP3 rejected by attachVideo
    await assert.rejects(() => core6.attachVideo(coverMp3), /不包含视频轨道/);

    const tSilent = core6.createTake('SilentVideoTake');
    await core6.attachVideo(silentMp4, tSilent.id);
    await core6.attachRawAudio(testAudioWav, tSilent.id);
    await assert.rejects(() => core6.runAutoAlign(tSilent.id), /不包含音频轨道/);

    // LAN video-uploaded event with audio-less video must skip auto-align cleanly (emit info, NOT error)
    const silentUploadEv = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for silent video-uploaded info event')), 5000);
      const onEv = (ev) => {
        if (ev.type === 'info' || ev.type === 'error') {
          clearTimeout(timer);
          core6.off('event', onEv);
          resolve(ev);
        }
      };
      core6.on('event', onEv);
      core6.lan.emit('video-uploaded', { path: silentMp4, originalName: 'silent_screen_capture.mp4' });
    });
    assert.equal(silentUploadEv.type, 'info', `Expected clean info event on audio-less LAN upload, got ${JSON.stringify(silentUploadEv)}`);

    // Out-of-bounds trim checks in updateTrim & exportAlignedVideo
    assert.throws(() => core6.updateTrim(tSilent.id, { startSec: 5.0, endSec: 7.0 }), /不能大于或等于视频总时长/);
    assert.throws(() => core6.updateTrim(tSilent.id, { startSec: 3.0, endSec: 2.0 }), /必须大于起始时间/);
    assert.throws(() => core6.updateTrim(tSilent.id, { startSec: -1.0, endSec: 2.0 }), /裁切起始时间无效/);

    const oobOut = path.join(tmpRoot, 'i6_oob_should_not_succeed.mp4');
    await assert.rejects(
      () =>
        exportAlignedVideo({
          videoPath: silentMp4,
          audioPath: testAudioWav,
          offsetMs: 0,
          videoMode: 'trim_encode',
          trimStartSec: 12.0,
          trimEndSec: 15.0,
          outputPath: oobOut,
          irCacheDir,
        }),
      /不能大于或等于视频总时长/
    );
    await assert.rejects(
      () =>
        exportAlignedVideo({
          videoPath: silentMp4,
          audioPath: testAudioWav,
          offsetMs: 0,
          videoMode: 'trim_encode',
          trimStartSec: 3.0,
          trimEndSec: 1.5,
          outputPath: oobOut,
          irCacheDir,
        }),
      /必须大于起始时间/
    );

    // 6.5 LRU waveformCache eviction & deleteTake cleanup
    console.log('[6.5] Bounded LRU waveformCache & deleteTake() cleanup');
    const wavFiles = [];
    for (let i = 0; i < 6; i++) {
      const wf = path.join(tmpRoot, `i6_wf_${i}.wav`);
      fs.copyFileSync(testAudioWav, wf);
      wavFiles.push(wf);
      await core6.getWaveformData(wf, 200);
    }
    assert.equal(core6.waveformCache.size, 4, `Expected LRU cap of 4, got ${core6.waveformCache.size}`);
    assert.equal(core6.waveformCache.has(`${wavFiles[0]}::200`), false, 'Oldest entry must be evicted');
    assert.equal(core6.waveformCache.has(`${wavFiles[5]}::200`), true, 'Newest entry must remain cached');

    const tDel = core6.createTake('ToDeleteCache');
    await core6.attachRawAudio(wavFiles[5], tDel.id);
    await core6.getWaveformData(wavFiles[5], 1400);
    assert.equal(core6.waveformCache.has(`${wavFiles[5]}::1400`), true);
    core6.deleteTake(tDel.id);
    assert.equal(core6.waveformCache.has(`${wavFiles[5]}::1400`), false, 'deleteTake must evict unreferenced waveform cache entries');

    // 6.6 Child process lifecycle: timeout, AbortSignal, stderr bound, and core.shutdown() termination
    console.log('[6.6] FFmpeg child process timeout, AbortSignal, stderr cap & shutdown() cleanup');
    await assert.rejects(
      () => runProcess(ffmpegPath, ['-f', 'lavfi', '-i', 'anullsrc=r=48000', '-f', 'null', '-'], { timeoutMs: 250 }),
      (err) => err.code === 'ETIMEDOUT'
    );
    assert.equal(getActiveProcessCount(), 0, 'Active process count must return to 0 after timeout');

    const ac = new AbortController();
    const abortP = runProcess(ffmpegPath, ['-f', 'lavfi', '-i', 'anullsrc=r=48000', '-f', 'null', '-'], { signal: ac.signal });
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(getActiveProcessCount() >= 1, 'Running ffmpeg process must be tracked');
    ac.abort();
    await assert.rejects(() => abortP, (err) => err.code === 'ABORT_ERR');
    assert.equal(getActiveProcessCount(), 0, 'Active process count must return to 0 after abort');

    // Bounded stderr test
    const verboseRes = await runProcess(
      ffmpegPath,
      ['-v', 'debug', '-f', 'lavfi', '-i', 'sine=f=440:d=0.5', '-f', 'null', '-'],
      { maxStderrBytes: 2048 }
    );
    assert.ok(verboseRes.stderr.length <= 2048, `Expected stderr capped <= 2048, got ${verboseRes.stderr.length}`);

    // Shutdown kills in-flight ffmpeg processes!
    const longProc = runProcess(ffmpegPath, ['-f', 'lavfi', '-i', 'anullsrc=r=48000', '-f', 'null', '-']);
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(getActiveProcessCount() >= 1, 'Long process must be active before shutdown');
    await core6.shutdown();
    await assert.rejects(() => longProc, (err) => err.code === 'ABORT_ERR');
    assert.equal(getActiveProcessCount(), 0, 'core.shutdown() must terminate all active FFmpeg child processes');
  } finally {
    await core6.shutdown();
  }

  // 6.7 Windows ProjectStore atomic write retry, rollback, corrupt backup, double-save coalescing, updateSettings rollback
  console.log('[6.7] Windows ProjectStore retry, rollback, corrupt backup, single-save deleteTake & settings rollback');
  const storeDir = path.join(tmpRoot, 'i6_store');
  const store = new ProjectStore(storeDir);
  const initialTake = store.getActiveTake();
  assert.ok(fs.existsSync(store.storePath));

  // Transient Windows FileShare.Read lock (160ms) -> must retry & succeed with no .tmp leftovers!
  if (process.platform === 'win32') {
    const transientLock = await holdWindowsReadLock(store.storePath, 180);
    const recoveredTake = store.createTake('RecoveredAfterTransientLock');
    await new Promise((r) => transientLock.once('exit', r));
    assert.equal(recoveredTake.name, 'RecoveredAfterTransientLock');
    const diskAfterRecover = JSON.parse(fs.readFileSync(store.storePath, 'utf8'));
    assert.ok(diskAfterRecover.takes.some((t) => t.name === 'RecoveredAfterTransientLock'));
    const leftoverTmps1 = fs.readdirSync(storeDir).filter((f) => f.endsWith('.tmp'));
    assert.equal(leftoverTmps1.length, 0, 'No .tmp files should remain after transient lock recovery');

    // Permanent lock exceeding retry budget -> must throw, rollback memory, leave 0 .tmp files
    const fastFailStore = new ProjectStore(storeDir, { renameRetries: 2, retryDelaysMs: [20, 20] });
    const countBeforeFail = fastFailStore.getState().takes.length;
    const longLock = await holdWindowsReadLock(fastFailStore.storePath, 800);
    let threwLockErr = false;
    try {
      fastFailStore.createTake('ShouldRollbackOnLock');
    } catch (err) {
      threwLockErr = true;
      assert.ok(['EPERM', 'EBUSY', 'EACCES'].includes(err.code), `Expected lock error, got ${err.code}`);
    } finally {
      try { longLock.kill(); } catch {}
      await new Promise((r) => longLock.once('exit', r));
    }
    assert.equal(threwLockErr, true, 'Permanent lock must throw error');
    assert.equal(fastFailStore.getState().takes.length, countBeforeFail, 'In-memory state must NOT be polluted on save failure');
    assert.equal(
      fastFailStore.getState().takes.some((t) => t.name === 'ShouldRollbackOnLock'),
      false,
      'Failed take must not remain in memory'
    );
    const leftoverTmps2 = fs.readdirSync(storeDir).filter((f) => f.endsWith('.tmp'));
    assert.equal(leftoverTmps2.length, 0, 'Temp file must be cleaned up when rename fails');
  }

  // deleteTake() deleting the last remaining take must save ONCE (not twice!)
  const singleStoreDir = path.join(tmpRoot, 'i6_single_save');
  const singleStore = new ProjectStore(singleStoreDir);
  const onlyTake = singleStore.getActiveTake();
  let persistCount = 0;
  const origPersist = singleStore._persistState.bind(singleStore);
  singleStore._persistState = (...args) => {
    persistCount++;
    return origPersist(...args);
  };
  const replacementTake = singleStore.deleteTake(onlyTake.id);
  assert.equal(persistCount, 1, `Deleting last take must persist once, got ${persistCount}`);
  assert.notEqual(replacementTake.id, onlyTake.id);
  assert.equal(singleStore.getState().takes.length, 1);

  // Corrupt sessions.json backup preservation
  const corruptDir = path.join(tmpRoot, 'i6_corrupt');
  fs.mkdirSync(corruptDir, { recursive: true });
  const corruptPayload = '{"settings":{},"takes":[{"id":"precious_take_123"';
  fs.writeFileSync(path.join(corruptDir, 'sessions.json'), corruptPayload, 'utf8');
  const recoveredStore = new ProjectStore(corruptDir);
  recoveredStore.getActiveTake(); // triggers save of fresh default state
  assert.ok(recoveredStore.lastCorruptBackupPath && fs.existsSync(recoveredStore.lastCorruptBackupPath), 'Corrupt backup file must be created');
  assert.equal(fs.readFileSync(recoveredStore.lastCorruptBackupPath, 'utf8'), corruptPayload, 'Corrupt backup must preserve original bytes');
  const freshDisk = JSON.parse(fs.readFileSync(recoveredStore.storePath, 'utf8'));
  assert.equal(freshDisk.takes.length, 1);

  // Normal load must ensure roundTripWatchDir & exportDir exist
  const normState = recoveredStore.getState();
  fs.rmSync(normState.settings.roundTripWatchDir, { recursive: true, force: true });
  fs.rmSync(normState.settings.exportDir, { recursive: true, force: true });
  const reloadedStore = new ProjectStore(corruptDir);
  assert.ok(fs.existsSync(reloadedStore.getState().settings.roundTripWatchDir), 'roundTripWatchDir must exist after normal load');
  assert.ok(fs.existsSync(reloadedStore.getState().settings.exportDir), 'exportDir must exist after normal load');

  // updateSettings() invalid dir (existing file path) must throw WITHOUT mutating in-memory settings
  const blockingFile = path.join(tmpRoot, 'i6_not_a_dir.txt');
  fs.writeFileSync(blockingFile, 'file-content', 'utf8');
  const prevExportDir = reloadedStore.getState().settings.exportDir;
  assert.throws(() => reloadedStore.updateSettings({ exportDir: blockingFile }));
  assert.equal(reloadedStore.getState().settings.exportDir, prevExportDir, 'Invalid updateSettings must not pollute in-memory state');

  // 6.7 ToneSyncCore.exportFinalVideo must forward options.audioCodec (e.g. 'pcm' -> pcm_s24le in .mov)
  console.log('[6.7] ToneSyncCore.exportFinalVideo audioCodec forwarding check');
  const codecCore = new ToneSyncCore({ baseDir: path.join(tmpRoot, 'i6_codec_core'), httpPort: 0, httpsPort: 0 });
  try {
    const codecVid = path.join(tmpRoot, 'i6_codec_src.mp4');
    await runProcess(ffmpegPath, [
      '-y', '-v', 'error',
      '-f', 'lavfi', '-i', 'color=c=0x102030:s=320x180:r=25:d=2.0',
      '-f', 'lavfi', '-i', 'sine=f=330:r=48000:d=2.0',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest',
      codecVid,
    ]);
    const cTake = codecCore.createTake('AudioCodecForward');
    await codecCore.attachVideo(codecVid, cTake.id);
    await codecCore.attachRawAudio(testAudioWav, cTake.id);
    const pcmOutMov = path.join(tmpRoot, 'i6_codec_out.mov');
    await codecCore.exportFinalVideo(cTake.id, {
      videoMode: 'copy',
      audioCodec: 'pcm',
      outputPath: pcmOutMov,
    });
    const pcmMeta = await probeMedia(pcmOutMov);
    assert.equal(
      pcmMeta.audio?.codec,
      'pcm_s24le',
      `exportFinalVideo({ audioCodec: 'pcm' }) to .mov must encode pcm_s24le, got ${pcmMeta.audio?.codec}`
    );
  } finally {
    await codecCore.shutdown();
  }

  console.log('ISSUE #6 ALL SUB-TESTS PASSED!');
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tonesync-reg-s3-'));
  const irCacheDir = path.join(tmpRoot, 'ir_cache');
  fs.mkdirSync(irCacheDir, { recursive: true });

  try {
    await runIssue3Tests(tmpRoot, irCacheDir);
    await runIssue5Tests(tmpRoot);
    await runIssue6Tests(tmpRoot, irCacheDir);
    console.log('\n============================================================');
    console.log('ALL SOLVER-3 REGRESSION TESTS (#3, #5, #6) PASSED 100%!');
    console.log('============================================================');
  } finally {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
  }
}

main().catch((err) => {
  console.error('SOLVER-3 REGRESSION SUITE FAILED:', err);
  process.exit(1);
});
