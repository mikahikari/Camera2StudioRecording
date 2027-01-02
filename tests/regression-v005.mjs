/**
 * Comprehensive regression test suite for Requirements #1, #2, and #3 (v0.0.5):
 *   #1: Streamlined Desktop UI (FX rack removed, 2 tabs, zero null-DOM refs, lossless bypass)
 *   #2: HTTPS WebCam-only mobile companion + HTTP handoff with Root CA download link
 *   #3: Custom videoUploadDir end-to-end (settings validation, UNC/null-byte rejection,
 *       Electron/standalone trust checks, dynamic switching across multipart/resumable/raw uploads,
 *       media/reveal whitelist for active + historical + default dirs, symlink escape blocking,
 *       and Windows cross-drive EXDEV safe move + copy-failure cleanup).
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { initApp } from '../renderer/app.js';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const { ToneSyncCore } = require('../server/appCore');
const { ProjectStore } = require('../server/projectStore');
const { LanCompanionServer } = require('../server/lanServer');
const { renderMobileCompanionHtml } = require('../server/mobilePage');
const { moveFileAcrossFs, moveFileCrossDevice } = require('../server/uploadEngine');
const {
  sanitizeSettingsPatch,
  resolveAllowedMediaPath,
  resolveAllowedRevealPath,
  createLocalMediaRequestHandler,
} = require('../server/security');
const ffmpegPath = require('ffmpeg-static');
const { runProcess } = require('../server/ffmpeg');

function httpReq({ port, method = 'GET', reqPath = '/', headers = {}, body = null, useHttps = false }) {
  return new Promise((resolve, reject) => {
    const mod = useHttps ? https : http;
    const req = mod.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers,
        ...(useHttps ? { rejectUnauthorized: false } : {}),
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          const text = buf.toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch {}
          resolve({ status: res.statusCode, headers: res.headers, buf, text, json });
        });
      }
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function generateTinyValidMp4(outPath) {
  await runProcess(ffmpegPath, [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'color=c=black:s=320x240:r=30:d=1.2',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1.2',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '96k',
    '-movflags', '+faststart',
    outPath,
  ]);
}

function extractInlineScript(html) {
  const m = /<script[^>]*>([\s\S]*?)<\/script>/i.exec(html);
  assert.ok(m && m[1], 'HTML must contain an inline <script> block');
  return m[1];
}

function extractHtmlIds(html) {
  const counts = new Map();
  const re = /\bid="([^"]+)"/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    counts.set(m[1], (counts.get(m[1]) || 0) + 1);
  }
  return counts;
}

// ============================================================================
// GROUP A: Requirement #1 — Streamlined Desktop UI & Zero Null-DOM Bugs
// ============================================================================
async function testReq1_StreamlinedDesktopUi() {
  console.log('\n=== [v0.0.5 #1] Streamlined Desktop UI, Removed FX Rack & DOM ID Integrity ===');
  const html = fs.readFileSync(path.join(REPO_ROOT, 'renderer', 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(REPO_ROOT, 'renderer', 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(REPO_ROOT, 'renderer', 'styles.css'), 'utf8');

  // 1.1 FX tab & panel completely removed; 2 clean inspector tabs remain
  assert.ok(!html.includes('data-tab="fx"'), '音频处理 tab button must be removed');
  assert.ok(!html.includes('id="pane-fx"'), '#pane-fx panel must be removed');
  assert.ok(!html.includes('chkFxEnabled'), 'FX checkbox must be removed from index.html');
  assert.ok(!html.includes('id="qrModeSeg"'), '#qrModeSeg HTTP/HTTPS switcher must be removed');
  assert.ok(!html.includes('原生 4K 相机'), 'Native 4K HTTP mode copy must be removed from index.html');
  const tabMatches = [...html.matchAll(/class="tab-btn[^"]*"[^>]*data-tab="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(tabMatches, ['capture', 'export'], 'Inspector must expose strictly [capture, export] tabs');

  // 1.2 Raw audio source label updated & required #1/#3 elements present
  assert.ok(html.includes('原始 DAW 干声（无损直通）'), '#selAudioSource raw label must be updated');
  assert.ok(html.includes('id="inpVideoUploadDir"'), '#inpVideoUploadDir must exist');
  assert.ok(html.includes('id="btnPickVideoUploadDir"'), '#btnPickVideoUploadDir must exist');
  assert.ok(html.includes('id="btnOpenVideoUploadDir"'), '#btnOpenVideoUploadDir must exist');
  assert.ok(html.includes('id="caGuideCard"'), '#caGuideCard must remain present');
  assert.ok(html.includes('id="advancedDawCard"'), '#advancedDawCard fold card must exist');
  assert.ok(html.includes('id="advancedExportCard"'), '#advancedExportCard fold card must exist');
  assert.ok(css.includes('grid-template-columns: repeat(2, 1fr)'), '.inspector-tabs must use 2-column grid');

  // 1.3 Zero duplicate HTML IDs & every literal $('id') in renderer/app.js exists in renderer/index.html
  const htmlIds = extractHtmlIds(html);
  const duplicates = [...htmlIds.entries()].filter(([, n]) => n > 1).map(([id]) => id);
  assert.deepEqual(duplicates, [], `Duplicate IDs in renderer/index.html: ${duplicates.join(', ')}`);

  const jsIds = new Set();
  for (const m of appJs.matchAll(/\$\(\s*'([^']+)'\s*\)/g)) jsIds.add(m[1]);
  for (const m of appJs.matchAll(/getElementById\(\s*'([^']+)'\s*\)/g)) jsIds.add(m[1]);
  const missingInHtml = [...jsIds].filter((id) => !htmlIds.has(id));
  assert.deepEqual(missingInHtml, [], `IDs referenced by renderer/app.js missing from renderer/index.html: ${missingInHtml.join(', ')}`);

  // 1.4 Zero stale FX / qrMode references in renderer/app.js
  for (const forbidden of ['chkFxEnabled', 'rngReverbMix', 'pendingFxByTake', 'flushPendingFx', 'qrModeSeg', 'qrHttpSvg']) {
    assert.ok(!appJs.includes(forbidden), `renderer/app.js must not reference removed symbol ${forbidden}`);
  }

  // 1.5 Boot initApp against a mock DOM built strictly from real renderer/index.html IDs
  const byId = new Map();
  const makeEl = (id) => {
    const classSet = new Set();
    const attrs = new Map();
    const el = {
      id,
      value: '',
      checked: false,
      disabled: false,
      textContent: '',
      _innerHTML: '',
      get innerHTML() { return this._innerHTML; },
      set innerHTML(v) { this._innerHTML = String(v); if (!v) this.options = []; },
      style: {},
      dataset: {},
      options: [],
      children: [],
      paused: true,
      currentTime: 0,
      muted: false,
      volume: 1,
      src: '',
      pause() { this.paused = true; },
      play() { this.paused = false; return Promise.resolve(); },
      load() {},
      removeAttribute(k) { attrs.delete(k); if (k === 'src') this.src = ''; },
      setAttribute(k, v) { attrs.set(k, v); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      appendChild(child) {
        this.children.push(child);
        if (child.tagName === 'OPTION') this.options.push(child);
        return child;
      },
      addEventListener() {},
      removeEventListener() {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 600, height: 120 }),
      getContext: () => ({
        setTransform() {}, clearRect() {}, fillRect() {}, beginPath() {}, moveTo() {}, lineTo() {},
        stroke() {}, fillText() {}, save() {}, restore() {},
      }),
      classList: {
        add: (c) => classSet.add(c),
        remove: (c) => classSet.delete(c),
        contains: (c) => classSet.has(c),
        toggle: (c, f) => {
          if (f === undefined) {
            if (classSet.has(c)) classSet.delete(c);
            else classSet.add(c);
          } else if (f) classSet.add(c);
          else classSet.delete(c);
        },
      },
    };
    byId.set(id, el);
    return el;
  };
  for (const id of htmlIds.keys()) makeEl(id);
  for (const v of ['raw', 'processed_pre_aligned', 'processed_apply_offset']) {
    byId.get('selAudioSource').appendChild({ tagName: 'OPTION', value: v, disabled: false, textContent: v });
  }

  const tabBtns = ['capture', 'export'].map((tab) => ({ dataset: { tab }, classList: { toggle() {} }, onclick: null }));
  const segMap = new Map([
    ['.tab-btn', tabBtns],
    ['#monitorModeSeg .seg-btn', ['guitar', 'camera', 'both'].map((mode) => ({ dataset: { mode }, classList: { toggle() {} }, onclick: null }))],
    ['.btn-nudge', [-10, -1, 1, 10].map((d) => ({ dataset: { delta: String(d) }, onclick: null }))],
    ['#exportModeSeg .seg-btn', ['copy', 'trim_encode'].map((m) => ({ dataset: { exportmode: m }, classList: { toggle() {} }, onclick: null }))],
  ]);

  const appliedFx = [];
  const fakeAudioEngine = {
    applyFx(cfg) { appliedFx.push(cfg); },
    setMediaAuth() {},
    setMonitorMode() {},
    setOffsetMs() {},
    setDriftPpm() {},
    setVideoElement() {},
    async loadAudioUrl() {},
    clearAudio() {},
    stop() {},
    pause() {},
    isPlaying: false,
    hasAudio: false,
    loadedAudioUrl: null,
    getMeterLevels: () => ({ left: 0, right: 0 }),
    getCurrentTime: () => 0,
    dispose() {},
  };

  const doc = {
    activeElement: null,
    getElementById: (id) => byId.get(id) || null,
    querySelectorAll: (sel) => segMap.get(sel) || [],
    createElement: (tag) => ({
      tagName: String(tag).toUpperCase(),
      value: '',
      textContent: '',
      className: '',
      style: {},
      children: [],
      appendChild(c) { this.children.push(c); return c; },
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    }),
    addEventListener() {},
    removeEventListener() {},
  };
  const win = {
    devicePixelRatio: 1,
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    navigator: { clipboard: { writeText: async () => {} } },
  };

  let curUploadDir = 'C:\\DefaultUploads';
  const revealed = [];
  const makeSnap = () => ({
    mediaBaseUrl: 'http://127.0.0.1:41234',
    mediaToken: 'tok_v005',
    settings: {
      studioOneSongDir: '',
      roundTripWatchDir: 'C:\\rt',
      videoUploadDir: curUploadDir,
      exportDir: 'C:\\exports',
      recordHotkey: 'numpad_multiply',
      stopHotkey: 'numpad_0',
      countdownSec: 3,
      syncBeepEnabled: true,
      preferredLanIp: '192.168.1.20',
    },
    activeTakeId: 't1',
    activeTake: {
      id: 't1',
      name: 'Take 1',
      videoPath: null,
      rawAudioPath: null,
      processedAudioPath: null,
      activeAudioSource: 'raw',
      alignment: { offsetMs: 0, manualNudgeMs: 0, postAlignNudgeMs: 0, locked: false },
      trim: { startSec: 0, endSec: null },
      fx: { enabled: true, reverbMix: 0.4 },
      exports: [],
    },
    takes: [{ id: 't1', name: 'Take 1' }],
    studioOne: { running: false, windowTitle: '' },
    lan: {
      ip: '192.168.1.20',
      httpPort: 38470,
      httpsPort: 38471,
      mode: 'https',
      httpUrl: 'http://192.168.1.20:38470/?token=abc',
      httpsUrl: 'https://192.168.1.20:38471/?token=abc',
      targetUrl: 'https://192.168.1.20:38471/?token=abc',
      qrSvg: '<svg data-mode="https"/>',
      httpsQrSvg: '<svg data-mode="https"/>',
      qrHttpsSvg: '<svg data-mode="https"/>',
      mdnsHostname: 'studio.local',
      mdnsActive: true,
      interfaces: [{ address: '192.168.1.20', name: 'Wi-Fi' }],
    },
    recentStudioOneFiles: [],
    hotkeys: { numpad_multiply: { label: 'Numpad *' }, numpad_0: { label: 'Numpad 0' } },
    isRecording: false,
  });

  const app = initApp({
    window: win,
    document: doc,
    audioEngine: fakeAudioEngine,
    autoTick: false,
    api: {
      getBootstrap: async () => makeSnap(),
      getWaveforms: async () => ({ takeId: 't1', videoWaveform: null, audioWaveform: null }),
      pickDirectory: async () => 'E:\\CustomVideoUploads',
      updateSettings: async (patch) => {
        if (patch.videoUploadDir) curUploadDir = patch.videoUploadDir;
        return makeSnap();
      },
      revealPath: async (p) => { revealed.push(p); return true; },
      onEvent: () => () => {},
    },
  });
  await app.ready;
  assert.ok(!byId.get('toast').textContent.includes('初始化失败'), `Bootstrap failed: ${byId.get('toast').textContent}`);

  assert.ok(appliedFx.length >= 1 && appliedFx.every((f) => f && f.enabled === false), 'Playback must enforce clean bypass { enabled: false }');
  assert.equal(byId.get('qrBox').innerHTML, '<svg data-mode="https"/>');
  assert.equal(byId.get('txtQrUrl').textContent, 'https://192.168.1.20:38471/?token=abc');
  assert.ok(byId.get('txtMdnsUrl').textContent.includes('https://studio.local:38471'), 'mDNS display must use https + httpsPort');
  assert.equal(byId.get('inpVideoUploadDir').value, 'C:\\DefaultUploads');

  await byId.get('btnPickVideoUploadDir').onclick();
  assert.equal(byId.get('inpVideoUploadDir').value, 'E:\\CustomVideoUploads');
  await byId.get('btnOpenVideoUploadDir').onclick();
  assert.deepEqual(revealed, ['E:\\CustomVideoUploads']);

  tabBtns[1].onclick();
  assert.equal(byId.get('pane-export').classList.contains('hidden'), false);
  assert.equal(byId.get('pane-capture').classList.contains('hidden'), true);
  app.destroy();
  console.log('  [v0.0.5 #1] PASSED');
}

// ============================================================================
// GROUP B: Requirement #2 — HTTPS WebCam Only & HTTP Handoff + Root CA
// ============================================================================
async function testReq2_MobileHttpsOnlyAndHttpHandoff() {
  console.log('\n=== [v0.0.5 #2] HTTPS WebCam-Only Companion, HTTP Handoff & Root CA ===');

  const httpsHtml = renderMobileCompanionHtml({
    httpsUrl: 'https://192.168.1.20:38471/?token=secret123',
    httpUrl: 'http://192.168.1.20:38470/?token=secret123',
    isHttps: true,
    pairingToken: 'secret123',
    cspNonce: 'nonce123',
    caCertUrl: '/api/ca.cer?token=secret123',
    caFingerprintSha256: 'AA:BB:CC',
    mdnsHostname: 'studio.local',
  });
  const httpsScript = extractInlineScript(httpsHtml);
  new vm.Script(httpsScript);
  new Function(httpsScript);

  // Verify Native 4K Camera tab/inputs/handlers are completely gone
  for (const removed of ['tabNative', 'panelNative', 'panelUpload', 'fileCapture', 'capture="environment"', 'btnShootNative']) {
    assert.ok(!httpsHtml.includes(removed), `HTTPS mobile page must not contain removed native marker: ${removed}`);
  }
  for (const kept of ['panelWebCam', 'camPreview', 'btnSyncCamToggle', 'btnOpenTally', 'chkHidFootPedal', 'btnWebCamNgRestart', 'caGuideDetails', '/api/ca.cer?token=secret123']) {
    assert.ok(httpsHtml.includes(kept), `HTTPS mobile page must retain WebCam feature: ${kept}`);
  }

  // Every literal $('id') in HTTPS mobile script must exist in HTTPS mobile HTML
  const mobHtmlIds = extractHtmlIds(httpsHtml);
  const mobScriptIds = new Set();
  for (const m of httpsScript.matchAll(/\$\(\s*'([^']+)'\s*\)/g)) mobScriptIds.add(m[1]);
  const mobMissing = [...mobScriptIds].filter((id) => !mobHtmlIds.has(id));
  assert.deepEqual(mobMissing, [], `HTTPS mobile script references missing HTML IDs: ${mobMissing.join(', ')}`);

  // Verify plain HTTP renders minimal HTTPS-only handoff + Root CA download link
  const httpHtml = renderMobileCompanionHtml({
    httpsUrl: 'https://192.168.1.20:38471/?token=secret123',
    httpUrl: 'http://192.168.1.20:38470/?token=secret123',
    isHttps: false,
    pairingToken: 'secret123',
    cspNonce: 'nonce456',
    caCertUrl: '/api/ca.cer?token=secret123',
    caFingerprintSha256: 'AA:BB:CC',
    mdnsHostname: 'studio.local',
  });
  const httpScript = extractInlineScript(httpHtml);
  new vm.Script(httpScript);
  new Function(httpScript);
  assert.ok(httpHtml.includes('id="panelHttpsHandoff"'), 'HTTP handoff must render #panelHttpsHandoff');
  assert.ok(httpHtml.includes('id="linkSwitchHttps"') && httpHtml.includes('https://192.168.1.20:38471/?token=secret123'), 'HTTP handoff must link directly to httpsUrl with token');
  assert.ok(httpHtml.includes('id="linkDownloadCa"') && httpHtml.includes('/api/ca.cer?token=secret123'), 'HTTP handoff must include Root CA download link');
  assert.ok(!httpHtml.includes('panelNative') && !httpHtml.includes('fileCapture') && !httpHtml.includes('getUserMedia'), 'HTTP handoff must NOT include native capture or webcam JS');

  // Verify stop via triggerWebCamSyncToggle works even when camera stream has died while isRemoteRecording=true
  const stopSent = [];
  const fakeDoc = {
    visibilityState: 'visible',
    getElementById: () => ({
      value: '1080p60', checked: true, disabled: false, textContent: '', innerHTML: '', style: {},
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      addEventListener() {}, play: () => Promise.resolve(),
    }),
    addEventListener() {},
  };
  const ctx = {
    window: { addEventListener() {}, history: { replaceState() {} }, location: { protocol: 'https:', host: '127.0.0.1:38471', search: '', pathname: '/', hash: '' }, AudioContext: undefined },
    document: fakeDoc,
    location: { protocol: 'https:', host: '127.0.0.1:38471', search: '', pathname: '/', hash: '' },
    navigator: { mediaDevices: { getUserMedia: async () => { throw new Error('camera dead'); } } },
    performance: { now: () => Date.now() },
    URLSearchParams,
    setTimeout, clearTimeout, setInterval, clearInterval,
    WebSocket: class {
      constructor() { this.readyState = 1; }
      send(s) { stopSent.push(JSON.parse(s)); }
      close() {}
    },
  };
  ctx.WebSocket.OPEN = 1;
  ctx.WebSocket.CLOSED = 3;
  ctx.WebSocket.CLOSING = 2;
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(httpsScript, ctx);
  vm.runInContext('isRemoteRecording = true; camStream = null;', ctx);
  await vm.runInContext('triggerWebCamSyncToggle()', ctx);
  assert.ok(stopSent.some((m) => m.type === 'mobile_request_stop'), 'Stopping active remote recording must succeed even if camStream died');

  // Live LanCompanionServer probe: getQrData(), HTTP handoff, HTTP /api/ca.cer, HTTPS companion
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-v005-req2-'));
  const lan = new LanCompanionServer({
    uploadsDir: path.join(tmp, 'uploads'),
    stagingDir: path.join(tmp, 'staging'),
    certDir: path.join(tmp, 'certs'),
    httpPort: 0,
    httpsPort: 0,
  });
  await lan.start();
  try {
    const qr = await lan.getQrData();
    assert.equal(qr.mode, 'https');
    assert.equal(qr.targetUrl, qr.httpsUrl);
    assert.ok(qr.qrSvg.includes('<svg') && qr.qrSvg === qr.httpsQrSvg);

    const tokParam = encodeURIComponent(lan.pairingToken);
    const httpRes = await httpReq({ port: lan.httpPort, reqPath: `/?token=${tokParam}` });
    assert.equal(httpRes.status, 200);
    assert.ok(httpRes.text.includes('panelHttpsHandoff') && httpRes.text.includes('/api/ca.cer'));

    const caRes = await httpReq({ port: lan.httpPort, reqPath: `/api/ca.cer?token=${tokParam}` });
    assert.equal(caRes.status, 200);
    assert.equal(caRes.headers['content-type'], 'application/pkix-cert');
    const caCert = new crypto.X509Certificate(caRes.buf);
    assert.equal(caCert.ca, true, 'HTTP /api/ca.cer must serve valid Root CA certificate');

    const httpsRes = await httpReq({ port: lan.httpsPort, reqPath: `/?token=${tokParam}`, useHttps: true });
    assert.equal(httpsRes.status, 200);
    assert.ok(httpsRes.text.includes('panelWebCam') && !httpsRes.text.includes('panelNative'));
  } finally {
    await lan.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log('  [v0.0.5 #2] PASSED');
}

// ============================================================================
// GROUP C: Requirement #3 — Custom videoUploadDir, Whitelist & Cross-Drive EXDEV
// ============================================================================
async function testReq3_CustomVideoUploadDirAndExdev() {
  console.log('\n=== [v0.0.5 #3] Custom videoUploadDir, Security Whitelist & Cross-Drive EXDEV ===');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-v005-req3-'));
  const baseDir = path.join(tmp, 'app');
  const customDirA = path.join(tmp, 'custom_uploads_A');
  const customDirB = path.join(tmp, 'custom_uploads_B');
  const outsideDir = path.join(tmp, 'outside_forbidden');
  fs.mkdirSync(outsideDir, { recursive: true });

  try {
    // 3.1 Settings schema validation & UNC / empty / null-byte rejection
    assert.throws(() => sanitizeSettingsPatch({ videoUploadDir: '' }), /不能为空/);
    assert.throws(() => sanitizeSettingsPatch({ videoUploadDir: '   ' }), /不能为空/);
    assert.throws(() => sanitizeSettingsPatch({ videoUploadDir: '\\\\evil-server\\share\\uploads' }), /UNC/);
    assert.throws(() => sanitizeSettingsPatch({ videoUploadDir: '//evil-server/share' }), /UNC/);
    assert.throws(() => sanitizeSettingsPatch({ videoUploadDir: 'C:\\good\0bad' }), /非法空字符/);
    const clean = sanitizeSettingsPatch({ videoUploadDir: customDirA });
    assert.equal(clean.videoUploadDir, customDirA);

    // 3.2 Static Electron & Standalone security boundary checks
    const electronMainSrc = fs.readFileSync(path.join(REPO_ROOT, 'electron', 'main.js'), 'utf8');
    assert.ok(electronMainSrc.includes("'videoUploadDir'"), 'electron/main.js must enforce trustedDirs on videoUploadDir');
    assert.ok(electronMainSrc.includes('recordTrustedDir(settings.videoUploadDir)'), 'electron/main.js must seed settings.videoUploadDir');
    const standaloneSrc = fs.readFileSync(path.join(REPO_ROOT, 'server', 'standalone.js'), 'utf8');
    assert.ok(standaloneSrc.includes("'videoUploadDir'"), 'server/standalone.js must enforce workspace containment on videoUploadDir');

    // 3.3 ProjectStore default videoUploadDir resolves to <baseDir>/uploads
    const storeCheckDir = path.join(tmp, 'store_only', 'data');
    const ps = new ProjectStore(storeCheckDir);
    assert.equal(path.resolve(ps.getState().settings.videoUploadDir), path.resolve(storeCheckDir, '..', 'uploads'));
    assert.equal(fs.existsSync(ps.getState().settings.videoUploadDir), true, 'Default videoUploadDir must be auto-created');

    // 3.4 Cross-drive EXDEV safe move: success path + copy failure atomic cleanup + non-EXDEV passthrough
    const exdevSrcDir = path.join(tmp, 'exdev_src');
    const exdevDestDir = path.join(tmp, 'exdev_dest');
    fs.mkdirSync(exdevSrcDir, { recursive: true });
    fs.mkdirSync(exdevDestDir, { recursive: true });

    const payload = crypto.randomBytes(64 * 1024);
    const src1 = path.join(exdevSrcDir, 'clip1.mp4');
    const dest1 = path.join(exdevDestDir, 'clip1.mp4');
    fs.writeFileSync(src1, payload);

    let renameAttempted = 0;
    await moveFileCrossDevice(src1, dest1, {
      renameFn: async () => {
        renameAttempted += 1;
        const e = new Error('Cross-device link not permitted');
        e.code = 'EXDEV';
        throw e;
      },
    });
    assert.equal(renameAttempted, 1);
    assert.equal(fs.existsSync(src1), false, 'Source must be unlinked after EXDEV move');
    assert.equal(fs.existsSync(dest1), true, 'Destination must exist after EXDEV move');
    assert.equal(Buffer.compare(fs.readFileSync(dest1), payload), 0, 'EXDEV-moved bytes must match exactly');
    assert.deepEqual(fs.readdirSync(exdevDestDir).filter((n) => n.endsWith('.tmp')), [], 'No temp files may remain in dest dir');

    // Copy failure during EXDEV must clean temp file, never create dest, and keep source intact!
    const src2 = path.join(exdevSrcDir, 'clip2.mp4');
    const dest2 = path.join(exdevDestDir, 'clip2.mp4');
    fs.writeFileSync(src2, payload);
    await assert.rejects(
      () => moveFileAcrossFs(src2, dest2, {
        renameFn: async () => { const e = new Error('EXDEV'); e.code = 'EXDEV'; throw e; },
        copyFileFn: async (_s, tmpPath) => {
          fs.writeFileSync(tmpPath, Buffer.from('partial-corrupt'));
          throw new Error('ENOSPC simulated mid-copy');
        },
      }),
      /ENOSPC simulated/
    );
    assert.equal(fs.existsSync(dest2), false, 'Failed EXDEV copy must NEVER leave partial dest file');
    assert.equal(fs.existsSync(src2), true, 'Failed EXDEV copy must preserve source file');
    assert.deepEqual(fs.readdirSync(exdevDestDir).filter((n) => n.endsWith('.tmp')), [], 'Failed EXDEV copy must clean hidden .tmp file');

    // Non-EXDEV error propagates without copy fallback
    let copyCalled = false;
    await assert.rejects(
      () => moveFileAcrossFs(src2, dest2, {
        renameFn: async () => { const e = new Error('EACCES'); e.code = 'EACCES'; throw e; },
        copyFileFn: async () => { copyCalled = true; },
      }),
      /EACCES/
    );
    assert.equal(copyCalled, false, 'Non-EXDEV error must not trigger copy fallback');

    // 3.5 End-to-end ToneSyncCore custom videoUploadDir switching across multipart, resumable, and raw uploads
    const sampleMp4 = path.join(tmp, 'sample.mp4');
    await generateTinyValidMp4(sampleMp4);
    const mp4Buf = fs.readFileSync(sampleMp4);

    const core = new ToneSyncCore({ baseDir, httpPort: 0, httpsPort: 0 });
    await core.init();
    let mediaServer = null;
    try {
      const defaultDir = path.resolve(baseDir, 'uploads');
      assert.equal(core.getVideoUploadDir(), defaultDir);
      const port = core.lan.httpPort;
      const tok = core.lan.pairingToken;
      const origin = `http://127.0.0.1:${port}`;

      // Helper: multipart upload
      const uploadMultipart = async (filename) => {
        const boundary = '----V005UploadBoundary';
        const body = Buffer.concat([
          Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="video"; filename="${filename}"\r\nContent-Type: video/mp4\r\n\r\n`),
          mp4Buf,
          Buffer.from(`\r\n--${boundary}--\r\n`),
        ]);
        const res = await httpReq({
          port,
          method: 'POST',
          reqPath: '/api/upload-video',
          headers: {
            'X-ToneSync-Token': tok,
            Origin: origin,
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
            'Content-Length': body.length,
          },
          body,
        });
        assert.equal(res.status, 200, `Multipart upload failed: ${res.text}`);
        return res.json;
      };

      // Upload #1 -> goes to default uploads dir
      await uploadMultipart('clip_default.mp4');
      const defaultFiles = fs.readdirSync(defaultDir).filter((f) => f.endsWith('.mp4'));
      assert.equal(defaultFiles.length, 1, 'Upload #1 must land in default uploads dir');
      const fileInDefault = path.join(defaultDir, defaultFiles[0]);

      // Switch to customDirA
      await core.updateSettings({ videoUploadDir: customDirA });
      assert.equal(core.getVideoUploadDir(), path.resolve(customDirA));
      assert.equal(core.lan.uploadsDir, path.resolve(customDirA));
      assert.equal(core.lan.uploadEngine.uploadsDir, path.resolve(customDirA));
      assert.equal(fs.existsSync(customDirA), true);

      // Upload #2 (resumable /api/v1/uploads/*) -> must land in customDirA
      const initR = await httpReq({
        port,
        method: 'POST',
        reqPath: '/api/v1/uploads/init',
        headers: { 'X-ToneSync-Token': tok, Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileName: 'clip_resumable_A.mp4', totalSize: mp4Buf.length, mode: 'resumable' }),
      });
      assert.equal(initR.status, 200);
      const uid = initR.json.uploadId;
      const chunkR = await httpReq({
        port,
        method: 'PUT',
        reqPath: `/api/v1/uploads/${uid}/chunk?seq=0&offset=0`,
        headers: { 'X-ToneSync-Token': tok, Origin: origin, 'Content-Type': 'application/octet-stream' },
        body: mp4Buf,
      });
      assert.equal(chunkR.status, 200);
      const doneR = await httpReq({
        port,
        method: 'POST',
        reqPath: `/api/v1/uploads/${uid}/complete`,
        headers: { 'X-ToneSync-Token': tok, Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ salvage: false }),
      });
      assert.equal(doneR.status, 200);

      // Upload #3 (raw /api/v1/upload-video) -> must land in customDirA
      const rawR = await httpReq({
        port,
        method: 'POST',
        reqPath: '/api/v1/upload-video?filename=clip_raw_A.mp4',
        headers: { 'X-ToneSync-Token': tok, Origin: origin, 'Content-Type': 'video/mp4', 'Content-Length': mp4Buf.length },
        body: mp4Buf,
      });
      assert.equal(rawR.status, 200);

      // Upload #4 (multipart /api/upload-video) -> must land in customDirA
      await uploadMultipart('clip_multipart_A.mp4');

      const filesInA = fs.readdirSync(customDirA).filter((f) => f.endsWith('.mp4'));
      assert.equal(filesInA.length, 3, `All 3 post-switch uploads must land in customDirA, got: ${filesInA.join(', ')}`);
      assert.equal(fs.readdirSync(defaultDir).filter((f) => f.endsWith('.mp4')).length, 1, 'Default dir must not receive new uploads after switch');
      const fileInA = path.join(customDirA, filesInA[0]);

      // Switch again to customDirB & verify media/reveal whitelist covers active (B), historical (A), AND default dir
      await core.updateSettings({ videoUploadDir: customDirB });
      const fileInB = path.join(customDirB, 'clip_B_manual.mp4');
      fs.copyFileSync(sampleMp4, fileInB);
      const forbiddenFile = path.join(outsideDir, 'secret.mp4');
      fs.copyFileSync(sampleMp4, forbiddenFile);

      // Direct security resolver checks
      assert.ok(resolveAllowedMediaPath(core, fileInDefault), 'Default uploads dir file must remain playable');
      assert.ok(resolveAllowedMediaPath(core, fileInA), 'Historical customDirA file must remain playable');
      assert.ok(resolveAllowedMediaPath(core, fileInB), 'Active customDirB file must be playable');
      assert.equal(resolveAllowedMediaPath(core, forbiddenFile), null, 'Unregistered file outside upload dirs must be blocked');
      assert.equal(resolveAllowedMediaPath(core, '\\\\server\\share\\video.mp4'), null, 'UNC path must be blocked');

      assert.ok(resolveAllowedRevealPath(core, customDirB), 'Revealing active videoUploadDir itself must be allowed');
      assert.ok(resolveAllowedRevealPath(core, fileInA), 'Revealing file in historical customDirA must be allowed');
      assert.ok(resolveAllowedRevealPath(core, fileInDefault), 'Revealing file in default uploadsDir must be allowed');
      assert.throws(() => resolveAllowedRevealPath(core, forbiddenFile), /拒绝打开/);
      assert.throws(() => resolveAllowedRevealPath(core, '\\\\server\\share\\dir'), /UNC/);

      // Symlink escape inside customDirB pointing to outsideDir must be rejected if symlink creation is permitted
      const symlinkPath = path.join(customDirB, 'escape_link.mp4');
      let symlinkCreated = false;
      try {
        fs.symlinkSync(forbiddenFile, symlinkPath);
        symlinkCreated = true;
      } catch {
        // Windows without Developer Mode may disallow file symlinks; skip gracefully
      }
      if (symlinkCreated) {
        assert.equal(resolveAllowedMediaPath(core, symlinkPath), null, 'Symlink escaping videoUploadDir must be rejected');
        assert.throws(() => resolveAllowedRevealPath(core, symlinkPath), /拒绝打开/);
      }

      // Live HTTP Local Media Request Handler check (active, historical, default -> 200; outside -> 403)
      const mediaToken = crypto.randomBytes(16).toString('hex');
      const handler = createLocalMediaRequestHandler({ core, mediaToken });
      mediaServer = http.createServer(handler);
      await new Promise((r) => mediaServer.listen(0, '127.0.0.1', r));
      const mPort = mediaServer.address().port;

      for (const allowedFile of [fileInDefault, fileInA, fileInB]) {
        const res = await httpReq({
          port: mPort,
          reqPath: `/media?token=${mediaToken}&path=${encodeURIComponent(allowedFile)}`,
        });
        assert.equal(res.status, 200, `Local media server must serve ${allowedFile}, got ${res.status}`);
        assert.equal(res.buf.length, mp4Buf.length);
      }
      const blockedRes = await httpReq({
        port: mPort,
        reqPath: `/media?token=${mediaToken}&path=${encodeURIComponent(forbiddenFile)}`,
      });
      assert.equal(blockedRes.status, 403, 'Local media server must reject outside files with 403');
    } finally {
      if (mediaServer) await new Promise((r) => mediaServer.close(r));
      await core.shutdown();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log('  [v0.0.5 #3] PASSED');
}

export async function runV005Regressions() {
  await testReq1_StreamlinedDesktopUi();
  await testReq2_MobileHttpsOnlyAndHttpHandoff();
  await testReq3_CustomVideoUploadDirAndExdev();
  console.log('\nALL v0.0.5 REGRESSION TESTS (#1, #2, #3) PASSED 100%!');
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(__filename).toLowerCase();

if (isDirectRun) {
  runV005Regressions().catch((err) => {
    console.error('\nv0.0.5 REGRESSION SUITE FAILED:', err);
    process.exit(1);
  });
}
