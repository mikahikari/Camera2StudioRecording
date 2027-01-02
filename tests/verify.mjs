import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const WebSocket = require('ws');
const { ToneSyncCore } = require('../server/appCore');
const { alignAudioTracks } = require('../server/aligner');
const {
  getBinaryPaths,
  runProcess,
  probeMedia,
  extractMonoPcm,
} = require('../server/ffmpeg');
const { encodeStereoWav32Float, ensureIrWavFile } = require('../server/reverbIr');

const { ffmpegPath } = getBinaryPaths();

/**
 * Generates a realistic plucked electric guitar riff (dry signal) with sharp pick transients
 * and harmonically rich decaying notes, then derives:
 *  - ampSignal: soft-clipped tube amp overdrive + attenuator compression (Studio One track)
 *  - roomSignal: bandpass room bleed + mild reverb + background noise (iPhone camera mic)
 */
function synthesizeGuitarSignals(durationSec = 9.0, sampleRate = 48000) {
  const total = Math.floor(durationSec * sampleRate);
  const dry = new Float32Array(total);
  const notes = [
    { t: 0.40, freq: 110.0, len: 0.65, amp: 0.9 },  // A2
    { t: 1.05, freq: 146.8, len: 0.55, amp: 0.85 }, // D3
    { t: 1.65, freq: 164.8, len: 0.70, amp: 0.95 }, // E3
    { t: 2.50, freq: 220.0, len: 0.45, amp: 0.80 }, // A3
    { t: 2.95, freq: 196.0, len: 0.50, amp: 0.88 }, // G3
    { t: 3.55, freq: 164.8, len: 0.85, amp: 0.92 }, // E3
    { t: 4.70, freq: 130.8, len: 0.40, amp: 0.82 }, // C3
    { t: 5.15, freq: 146.8, len: 0.55, amp: 0.90 }, // D3
    { t: 5.85, freq: 220.0, len: 1.10, amp: 0.95 }, // A3
    { t: 7.20, freq: 164.8, len: 0.90, amp: 0.86 }, // E3
  ];

  // Deterministic pseudo-random for pick attack click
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

  // Tube amp overdrive + power attenuator saturation (Studio One track)
  const amp = new Float32Array(total);
  for (let i = 0; i < total; i++) {
    amp[i] = Math.tanh(dry[i] * 3.4) * 0.72;
  }

  // Room acoustic bleed into iPhone microphone (delayed room reflections + noise + softer level)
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

async function createSyntheticPair(tmpDir, label, offsetMs) {
  // videoTime = audioTime + offsetMs / 1000
  const sr = 48000;
  const { amp, room } = synthesizeGuitarSignals(9.0, sr);
  const shiftSamples = Math.round((offsetMs / 1000) * sr);

  const audioLen = amp.length + (offsetMs < 0 ? Math.abs(shiftSamples) + sr : sr);
  const videoLen = room.length + (offsetMs > 0 ? shiftSamples + sr : sr);

  const studioOneSig = offsetMs < 0 ? shiftSignal(amp, Math.abs(shiftSamples), audioLen) : shiftSignal(amp, 0, audioLen);
  const videoMicSig = offsetMs > 0 ? shiftSignal(room, shiftSamples, videoLen) : shiftSignal(room, 0, videoLen);

  const wavPath = path.join(tmpDir, `${label}_studio_one.wav`);
  const refWavPath = path.join(tmpDir, `${label}_iphone_ref.wav`);
  const videoPath = path.join(tmpDir, `${label}_iphone.mp4`);

  fs.writeFileSync(wavPath, encodeStereoWav32Float(studioOneSig, studioOneSig, sr));
  fs.writeFileSync(refWavPath, encodeStereoWav32Float(videoMicSig, videoMicSig, sr));

  const videoDur = (videoLen / sr).toFixed(3);
  await runProcess(ffmpegPath, [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', `color=c=0x161920:s=640x360:r=30:d=${videoDur}`,
    '-i', refWavPath,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '128k',
    '-shortest',
    videoPath,
  ]);

  return { wavPath, videoPath, videoDurSec: videoLen / sr };
}

async function runTests() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tonesync-verify-'));
  const songDir = path.join(tmpRoot, 'StudioOneSong');
  const songMediaDir = path.join(songDir, 'Media');
  fs.mkdirSync(songMediaDir, { recursive: true });

  const core = new ToneSyncCore({ baseDir: tmpRoot, httpPort: 0, httpsPort: 0 });
  await core.init();

  try {
    console.log('=== [1/6] Positive Offset Alignment (+1847.5 ms) ===');
    const pairPos = await createSyntheticPair(tmpRoot, 'pos', 1847.5);
    await core.attachVideo(pairPos.videoPath);
    await core.attachRawAudio(pairPos.wavPath);
    const alignedPos = await core.runAutoAlign();
    const errPos = Math.abs(alignedPos.alignment.offsetMs - 1847.5);
    console.log(`Estimated: ${alignedPos.alignment.offsetMs} ms (err: ${errPos.toFixed(2)} ms, conf: ${alignedPos.alignment.confidence}%, method: ${alignedPos.alignment.method})`);
    assert.ok(errPos < 4.0, `Expected positive offset error < 4ms, got ${errPos.toFixed(2)}ms`);
    assert.ok(alignedPos.alignment.confidence >= 60, `Expected confidence >= 60, got ${alignedPos.alignment.confidence}`);

    console.log('=== [2/6] Negative Offset Alignment (-1425.0 ms) ===');
    const take2 = core.createTake('Take Negative');
    const pairNeg = await createSyntheticPair(tmpRoot, 'neg', -1425.0);
    await core.attachVideo(pairNeg.videoPath, take2.id);
    await core.attachRawAudio(pairNeg.wavPath, take2.id);
    const alignedNeg = await core.runAutoAlign(take2.id);
    const errNeg = Math.abs(alignedNeg.alignment.offsetMs - (-1425.0));
    console.log(`Estimated: ${alignedNeg.alignment.offsetMs} ms (err: ${errNeg.toFixed(2)} ms, conf: ${alignedNeg.alignment.confidence}%, method: ${alignedNeg.alignment.method})`);
    assert.ok(errNeg < 4.0, `Expected negative offset error < 4ms, got ${errNeg.toFixed(2)}ms`);

    console.log('=== [3/6] Built-in Stereo Convolution Reverb + Lossless -c:v copy Export ===');
    core.selectTake(alignedPos.id);
    core.updateFx(alignedPos.id, {
      enabled: true,
      reverbPreset: 'plate',
      reverbMix: 0.28,
      reverbDecay: 1.6,
      preDelayMs: 14,
      highPassHz: 80,
      midGainDb: 1.5,
      compEnabled: true,
      gainDb: 0,
    });
    const expRes = await core.exportFinalVideo(alignedPos.id, { videoMode: 'copy' });
    assert.ok(fs.existsSync(expRes.exportRecord.outputPath), 'Exported MP4 must exist');
    const expMeta = await probeMedia(expRes.exportRecord.outputPath);
    assert.equal(expMeta.hasVideo, true);
    assert.equal(expMeta.hasAudio, true);
    assert.equal(expMeta.audio.sampleRate, 48000);
    assert.equal(expMeta.audio.channels, 2);

    // Re-measure actual residual sync between exported MP4 audio and original iPhone reference audio!
    const origVidPcm = await extractMonoPcm(pairPos.videoPath, 16000);
    const exportedPcm = await extractMonoPcm(expRes.exportRecord.outputPath, 16000);
    const residualCheck = alignAudioTracks(origVidPcm, exportedPcm, { sampleRate: 16000 });
    console.log(`Exported MP4 residual sync error: ${residualCheck.offsetMs} ms (conf: ${residualCheck.confidence}%)`);
    assert.ok(Math.abs(residualCheck.offsetMs) < 12.0, `Exported MP4 residual drift too large: ${residualCheck.offsetMs} ms`);

    // Verify built-in convolution reverb actually produced audible tail energy after the last note (~10.1s..11.5s)
    const tailStart = Math.floor(10.15 * 16000);
    const tailEnd = Math.min(exportedPcm.length, Math.floor(11.4 * 16000));
    let tailSumSq = 0;
    for (let i = tailStart; i < tailEnd; i++) tailSumSq += exportedPcm[i] * exportedPcm[i];
    const reverbTailRms = Math.sqrt(tailSumSq / Math.max(1, tailEnd - tailStart));
    console.log(`Exported MP4 reverb tail RMS (10.15s..11.4s): ${reverbTailRms.toFixed(6)}`);
    assert.ok(reverbTailRms > 0.002, `Expected audible convolution reverb tail RMS > 0.002, got ${reverbTailRms.toFixed(6)}`);

    console.log('=== [4/6] Studio One Round-Trip Workflow (00:00 Aligned Stems -> External Reverb -> Zero-Realign Re-Export) ===');
    const stemsRes = await core.exportAlignedStems(alignedPos.id, { trimMode: 'copy' });
    assert.ok(fs.existsSync(stemsRes.bundle.alignedVideoPath), 'Aligned video stem missing');
    assert.ok(fs.existsSync(stemsRes.bundle.alignedWavPath), 'Aligned WAV stem missing');
    assert.ok(fs.existsSync(stemsRes.bundle.manifestPath), 'Sync manifest missing');

    const stemWavMeta = await probeMedia(stemsRes.bundle.alignedWavPath);
    assert.equal(stemWavMeta.audio.sampleRate, 48000);
    assert.equal(stemWavMeta.audio.codec, 'pcm_s24le');

    // Verify aligned_guitar.wav starts strictly at 00:00.000 relative to video!
    const stemPcm = await extractMonoPcm(stemsRes.bundle.alignedWavPath, 16000);
    const stemSyncCheck = alignAudioTracks(origVidPcm, stemPcm, { sampleRate: 16000 });
    console.log(`Aligned 24-bit WAV stem offset vs video 00:00: ${stemSyncCheck.offsetMs} ms`);
    assert.ok(Math.abs(stemSyncCheck.offsetMs) < 5.0, `Aligned stem WAV should be ~0ms aligned, got ${stemSyncCheck.offsetMs} ms`);

    // Simulate user taking aligned_guitar.wav into Studio One Pro, adding external Concert Hall reverb, and exporting!
    const hallIr = ensureIrWavFile(core.irCacheDir, { presetId: 'hall', decaySec: 2.2, preDelayMs: 20 });
    const studioOneProcessedWav = path.join(core.store.getState().settings.roundTripWatchDir, 'guitar_with_s1_reverb.wav');
    await runProcess(ffmpegPath, [
      '-y', '-v', 'error',
      '-i', stemsRes.bundle.alignedWavPath,
      '-i', hallIr,
      '-filter_complex', '[0:a]asplit=2[d][w];[w][1:a]afir=dry=1:wet=1:gtype=none,volume=0.35[wr];[d][wr]amix=inputs=2:duration=first:normalize=0[out]',
      '-map', '[out]',
      '-c:a', 'pcm_s24le', '-ar', '48000',
      studioOneProcessedWav,
    ]);

    // Wait for DirectoryAudioWatcher stability auto-capture!
    const capturedRt = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Round-trip watcher timed out')), 6000);
      core.on('event', (ev) => {
        if (ev.type === 'auto-captured-processed-audio') {
          clearTimeout(timeout);
          resolve(ev.take);
        }
      });
    });
    assert.equal(capturedRt.activeAudioSource, 'processed_pre_aligned', 'Auto-detected round-trip WAV must choose processed_pre_aligned');

    // Re-export final MP4 with zero re-alignment!
    const rtExport = await core.exportFinalVideo(alignedPos.id, { videoMode: 'copy' });
    const rtPcm = await extractMonoPcm(rtExport.exportRecord.outputPath, 16000);
    const rtSyncCheck = alignAudioTracks(origVidPcm, rtPcm, { sampleRate: 16000 });
    console.log(`Round-trip external-reverb MP4 residual sync error: ${rtSyncCheck.offsetMs} ms`);
    assert.ok(Math.abs(rtSyncCheck.offsetMs) < 12.0, `Round-trip MP4 sync drift too large: ${rtSyncCheck.offsetMs} ms`);

    console.log('=== [5/6] Frame-Accurate Trim Encode Export & Studio One Media/ Watcher ===');
    core.setActiveAudioSource(alignedPos.id, 'raw');
    core.updateTrim(alignedPos.id, { startSec: 2.0, endSec: 7.0 });
    const trimExp = await core.exportFinalVideo(alignedPos.id, { videoMode: 'trim_encode' });
    const trimMeta = await probeMedia(trimExp.exportRecord.outputPath);
    console.log(`Trimmed MP4 duration: ${trimMeta.durationSec}s (expected ~5.0s)`);
    assert.ok(Math.abs(trimMeta.durationSec - 5.0) < 0.25, `Expected ~5.0s duration, got ${trimMeta.durationSec}s`);

    // Test Studio One Media folder auto-watcher
    await core.updateSettings({ studioOneSongDir: songDir });
    const watchedWav = path.join(songMediaDir, 'Guitar_Amp_Take_01.wav');
    const capturedRawPromise = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Studio One Media watcher timed out')), 6000);
      core.on('event', (ev) => {
        if (ev.type === 'auto-captured-raw-audio') {
          clearTimeout(timeout);
          resolve(ev);
        }
      });
    });
    fs.copyFileSync(pairPos.wavPath, watchedWav);
    const rawEv = await capturedRawPromise;
    assert.equal(rawEv.fileName, 'Guitar_Amp_Take_01.wav');

    console.log('=== [6/6] iPhone LAN Server (HTTPS QR SVG, HTTP Handoff, WebSocket, Multipart Upload) ===');
    const snap = await core.getFullSnapshot();
    assert.equal(snap.lan.mode, 'https', 'LAN QR mode must default to https');
    assert.ok(snap.lan.qrSvg.includes('<svg'), 'Primary HTTPS QR SVG must render');
    assert.ok(snap.lan.httpsQrSvg.includes('<svg'), 'httpsQrSvg must render');
    assert.ok(snap.lan.qrHttpsSvg.includes('<svg'), 'HTTPS QR SVG must render');
    assert.equal(snap.lan.qrHttpSvg, undefined, 'HTTP Native 4K QR SVG must be removed');
    assert.ok(snap.lan.pairingToken && snap.lan.pairingToken.length >= 24, 'LAN pairingToken must be present');
    const lanTokenParam = encodeURIComponent(snap.lan.pairingToken);

    const httpHtml = await new Promise((resolve, reject) => {
      http.get(`http://127.0.0.1:${snap.lan.httpPort}/?token=${lanTokenParam}`, (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ status: res.statusCode, data }));
      }).on('error', reject);
    });
    assert.equal(httpHtml.status, 200);
    assert.ok(httpHtml.data.includes('Camera2StudioRecording'), 'HTTP handoff HTML must load');
    assert.ok(httpHtml.data.includes('panelHttpsHandoff') && httpHtml.data.includes('/api/ca.cer'), 'HTTP route must render HTTPS handoff + Root CA link');

    const httpsHtml = await new Promise((resolve, reject) => {
      https.get(
        `https://127.0.0.1:${snap.lan.httpsPort}/?token=${lanTokenParam}`,
        { rejectUnauthorized: false },
        (res) => {
          let data = '';
          res.on('data', (c) => (data += c));
          res.on('end', () => resolve({ status: res.statusCode, data }));
        }
      ).on('error', reject);
    });
    assert.equal(httpsHtml.status, 200);
    assert.ok(httpsHtml.data.includes('panelWebCam'), 'HTTPS route must render WebCam companion');
    assert.ok(!httpsHtml.data.includes('panelNative'), 'HTTPS route must not include removed Native 4K panel');

    const httpsHealth = await new Promise((resolve, reject) => {
      https.get(
        `https://127.0.0.1:${snap.lan.httpsPort}/api/health?token=${lanTokenParam}`,
        { rejectUnauthorized: false },
        (res) => {
          let data = '';
          res.on('data', (c) => (data += c));
          res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(data) }));
        }
      ).on('error', reject);
    });
    assert.equal(httpsHealth.status, 200);
    assert.equal(httpsHealth.data.ok, true);

    // WebSocket bidirectional sync check (authenticated with pairing token & same-origin)
    const ws = new WebSocket(`ws://127.0.0.1:${snap.lan.httpPort}/ws?token=${lanTokenParam}`, {
      headers: { Origin: `http://127.0.0.1:${snap.lan.httpPort}` },
    });
    await new Promise((resolve) => ws.once('open', resolve));
    const wsBroadcast = new Promise((resolve) => ws.once('message', (raw) => resolve(JSON.parse(raw.toString()))));
    core.lan.broadcast({ type: 'sync_start', countdownSec: 0 });
    const received = await wsBroadcast;
    assert.equal(received.type, 'sync_start');
    ws.close();

    // Multipart upload over LAN HTTP (authenticated with pairing token)
    const boundary = '----ToneSyncTestBoundary';
    const fileBuf = fs.readFileSync(pairPos.videoPath);
    const bodyHead = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="video"; filename="iphone_4k_test.mp4"\r\nContent-Type: video/mp4\r\n\r\n`
    );
    const bodyTail = Buffer.from(`\r\n--${boundary}--\r\n`);
    const multipartBody = Buffer.concat([bodyHead, fileBuf, bodyTail]);

    const uploadRes = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: snap.lan.httpPort,
          path: '/api/upload-video',
          method: 'POST',
          headers: {
            'X-ToneSync-Token': snap.lan.pairingToken,
            Origin: `http://127.0.0.1:${snap.lan.httpPort}`,
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
            'Content-Length': multipartBody.length,
          },
        },
        (res) => {
          let data = '';
          res.on('data', (c) => (data += c));
          res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
        }
      );
      req.on('error', reject);
      req.write(multipartBody);
      req.end();
    });
    assert.equal(uploadRes.status, 200);
    assert.equal(uploadRes.body.ok, true);
    assert.equal(uploadRes.body.path, undefined, 'Upload response must not leak server disk path');
    assert.ok(uploadRes.body.fileName, 'Upload response must return safe fileName');
    assert.ok(
      fs.existsSync(path.join(core.uploadsDir, uploadRes.body.fileName)),
      'Uploaded iPhone video must be written to disk'
    );

    console.log('\nALL 6 END-TO-END VERIFICATION TESTS PASSED!');
  } finally {
    await core.shutdown();
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
  }
}

runTests().catch((err) => {
  console.error('VERIFICATION FAILED:', err);
  process.exit(1);
});
