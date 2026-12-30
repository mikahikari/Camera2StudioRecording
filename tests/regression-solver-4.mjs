import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const WebSocket = require('ws');
const { ToneSyncCore } = require('../server/appCore');
const {
  HOTKEY_MAP,
  isSupportedDawProcessName,
  getDawDisplayName,
  buildTriggerHotkeyScript,
  runPowerShell,
  warmStudioOneHelper,
  shutdownStudioOneWorker,
  probeWin32KeyMapping,
  detectStudioOne,
  triggerStudioOneHotkey,
  checkAudioHeaderComplete,
  DirectoryAudioWatcher,
} = require('../server/studioOne');
const {
  CERT_VALIDITY_DAYS,
  CERT_MIN_REMAINING_DAYS,
  LanCompanionServer,
  normalizeIpList,
  extractSanIpsFromX509,
  isCertValidForIps,
  ensureSelfSignedCert,
} = require('../server/lanServer');
const { renderMobileCompanionHtml } = require('../server/mobilePage');
const { encodeStereoWav32Float } = require('../server/reverbIr');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function buildValidWavBuffer(durationSec = 0.05, sampleRate = 48000) {
  const len = Math.max(512, Math.floor(durationSec * sampleRate));
  const pcm = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    pcm[i] = Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 0.25;
  }
  return encodeStereoWav32Float(pcm, pcm, sampleRate);
}

function buildIncompleteRiffWavBuffer(declaredRiffSize = 0, payloadBytes = 2048) {
  const buf = Buffer.alloc(44 + payloadBytes, 0x11);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(declaredRiffSize >>> 0, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(48000, 24);
  buf.writeUInt32LE(192000, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(declaredRiffSize === 0 ? 0 : payloadBytes, 40);
  return buf;
}

/**
 * Helper to execute the real inline <script> rendered by renderMobileCompanionHtml()
 * inside a Node vm sandbox with controllable DOM, AudioContext, MediaRecorder, WebSocket, and XHR mocks.
 */
function bootMobilePageSandbox(options = {}) {
  const html = renderMobileCompanionHtml({
    httpUrl: options.httpUrl || 'http://192.168.137.1:38470',
    httpsUrl: options.httpsUrl || 'https://192.168.137.1:38471',
    isHttps: options.isHttps !== undefined ? options.isHttps : true,
  });

  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'Mobile page must contain inline <script>');

  const elements = new Map();
  function makeEl(id, initialClasses = []) {
    const classSet = new Set(initialClasses);
    const el = {
      id,
      textContent: '',
      value: '',
      disabled: false,
      srcObject: null,
      style: { width: '' },
      files: [],
      onclick: null,
      onchange: null,
      playCalls: 0,
      clickCalls: 0,
      play() {
        this.playCalls += 1;
        return Promise.resolve();
      },
      click() {
        this.clickCalls += 1;
      },
      classList: {
        add: (...cls) => cls.forEach((c) => classSet.add(c)),
        remove: (...cls) => cls.forEach((c) => classSet.delete(c)),
        contains: (c) => classSet.has(c),
        toggle: (c, force) => {
          if (force === undefined) {
            if (classSet.has(c)) classSet.delete(c);
            else classSet.add(c);
          } else if (force) {
            classSet.add(c);
          } else {
            classSet.delete(c);
          }
        },
      },
      get className() {
        return Array.from(classSet).join(' ');
      },
      set className(val) {
        classSet.clear();
        for (const part of String(val || '').split(/\s+/)) {
          if (part) classSet.add(part);
        }
      },
    };
    elements.set(id, el);
    return el;
  }

  // Register all elements referenced in mobilePage.js
  [
    ['wsDot', []],
    ['wsText', []],
    ['tabNative', ['active']],
    ['tabWebCam', []],
    ['panelNative', []],
    ['panelUpload', []],
    ['panelWebCam', ['hidden']],
    ['remoteTimer', []],
    ['btnRemoteToggle', []],
    ['fileCapture', []],
    ['fileLibrary', []],
    ['btnShootNative', []],
    ['btnPickLibrary', []],
    ['uploadWrap', ['hidden']],
    ['uploadBar', []],
    ['uploadActionRow', ['hidden']],
    ['btnRetryUpload', ['hidden']],
    ['btnCancelUpload', ['hidden']],
    ['uploadStatus', []],
    ['httpsNotice', options.isHttps === false ? [] : ['hidden']],
    ['webCamControls', options.isHttps === false ? ['hidden'] : []],
    ['camPreview', []],
    ['btnStartCam', []],
    ['btnFlipCam', []],
    ['webCamTimer', []],
    ['btnSyncCamToggle', []],
    ['webCamUploadWrap', ['hidden']],
    ['webCamUploadBar', []],
    ['webCamActionRow', ['hidden']],
    ['btnWebCamRetryUpload', ['hidden']],
    ['btnWebCamCancelUpload', ['hidden']],
    ['webCamStatus', []],
    ['countdownOverlay', ['hidden']],
    ['countdownNum', []],
    ['countdownSub', []],
  ].forEach(([id, cls]) => makeEl(id, cls));

  const docListeners = new Map();
  const winListeners = new Map();
  const doc = {
    visibilityState: 'visible',
    getElementById: (id) => elements.get(id) || null,
    addEventListener: (ev, fn) => {
      if (!docListeners.has(ev)) docListeners.set(ev, []);
      docListeners.get(ev).push(fn);
    },
    dispatch(ev) {
      for (const fn of docListeners.get(ev) || []) fn();
    },
  };

  // Mock AudioContext tracking construction count, resume calls, oscillators, disconnects
  const audioStats = {
    ctxCreated: 0,
    resumeCalls: 0,
    silentUnlockCalls: 0,
    oscCreated: 0,
    oscDisconnected: 0,
    gainDisconnected: 0,
  };

  class MockAudioContext {
    constructor() {
      audioStats.ctxCreated += 1;
      this.state = 'suspended';
      this.currentTime = 0;
      this.sampleRate = 48000;
      this.destination = { id: 'dest' };
    }
    resume() {
      audioStats.resumeCalls += 1;
      this.state = 'running';
      return Promise.resolve();
    }
    createBuffer(ch, len, sr) {
      return { ch, len, sr };
    }
    createBufferSource() {
      return {
        buffer: null,
        onended: null,
        connect() {},
        disconnect() {},
        start() {
          audioStats.silentUnlockCalls += 1;
          if (this.onended) this.onended();
        },
      };
    }
    createOscillator() {
      audioStats.oscCreated += 1;
      return {
        type: 'sine',
        frequency: { setValueAtTime() {}, value: 0 },
        onended: null,
        connect() {},
        disconnect() {
          audioStats.oscDisconnected += 1;
        },
        start() {},
        stop() {
          if (this.onended) this.onended();
        },
      };
    }
    createGain() {
      return {
        gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
        connect() {},
        disconnect() {
          audioStats.gainDisconnected += 1;
        },
      };
    }
  }

  // Mock WebSocket
  const wsInstances = [];
  class MockWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor(url) {
      this.url = url;
      this.readyState = MockWebSocket.CONNECTING;
      this.sent = [];
      this.closed = false;
      wsInstances.push(this);
    }
    openNow() {
      this.readyState = MockWebSocket.OPEN;
      if (this.onopen) this.onopen();
    }
    receiveJson(obj) {
      if (this.onmessage) {
        return this.onmessage({ data: JSON.stringify(obj) });
      }
      return undefined;
    }
    send(str) {
      this.sent.push(JSON.parse(str));
    }
    close() {
      this.closed = true;
      this.readyState = MockWebSocket.CLOSED;
      if (this.onclose) this.onclose();
    }
  }

  // Mock XMLHttpRequest
  const xhrInstances = [];
  class MockFormData {
    constructor() {
      this.entries = [];
    }
    append(name, value, filename) {
      this.entries.push({ name, value, filename });
    }
  }
  class MockXMLHttpRequest {
    constructor() {
      this.method = null;
      this.url = null;
      this.headers = {};
      this.timeout = 0;
      this.status = 0;
      this.responseText = '';
      this.body = null;
      this.aborted = false;
      this.upload = { onprogress: null };
      xhrInstances.push(this);
    }
    open(method, url) {
      this.method = method;
      this.url = url;
    }
    setRequestHeader(k, v) {
      this.headers[k] = v;
    }
    send(body) {
      this.body = body;
    }
    abort() {
      this.aborted = true;
      if (this.onabort) this.onabort();
    }
    emitProgress(loaded, total) {
      if (this.upload.onprogress) this.upload.onprogress({ lengthComputable: true, loaded, total });
    }
    emitLoad(status, responseText = '{}') {
      this.status = status;
      this.responseText = responseText;
      if (this.onload) this.onload();
    }
    emitError() {
      if (this.onerror) this.onerror();
    }
    emitTimeout() {
      if (this.ontimeout) this.ontimeout();
    }
  }

  // Mock Blob & File
  class MockBlob {
    constructor(parts, opts = {}) {
      this.parts = parts || [];
      this.type = opts.type || '';
      this.size = this.parts.reduce((acc, p) => acc + (p?.size || p?.length || 0), 0);
    }
  }
  class MockFile extends MockBlob {
    constructor(parts, name, opts = {}) {
      super(parts, opts);
      this.name = name;
    }
  }

  // Controllable MediaDevices & MediaRecorder
  const mediaCalls = [];
  let nextStreamShouldFail = false;
  const createdStreams = [];
  function makeMockStream() {
    const tracks = [
      { kind: 'video', readyState: 'live', stop() { this.readyState = 'ended'; } },
      { kind: 'audio', readyState: 'live', stop() { this.readyState = 'ended'; } },
    ];
    const s = { tracks, getTracks: () => tracks };
    createdStreams.push(s);
    return s;
  }

  const recorderInstances = [];
  let supportedMimeSet = new Set(options.supportedMimes || []);
  let defaultRecorderMime = options.defaultRecorderMime || '';
  class MockMediaRecorder {
    static isTypeSupported(m) {
      return supportedMimeSet.has(m);
    }
    constructor(stream, opts = {}) {
      this.stream = stream;
      this.mimeType = opts.mimeType || defaultRecorderMime;
      this.state = 'inactive';
      this.ondataavailable = null;
      this.onstop = null;
      this.onerror = null;
      recorderInstances.push(this);
    }
    start() {
      this.state = 'recording';
    }
    pushChunk(size = 4096, type = '') {
      if (this.ondataavailable) {
        this.ondataavailable({ data: new MockBlob([Buffer.alloc(size)], { type }) });
      }
    }
    stop() {
      this.state = 'inactive';
      if (this.onstop) this.onstop();
    }
  }

  // Track timers so we can verify independent handles and avoid hanging node exit
  const activeIntervals = new Set();
  const activeTimeouts = new Set();
  const sandboxSetInterval = (fn, ms) => {
    const h = setInterval(fn, ms);
    activeIntervals.add(h);
    return h;
  };
  const sandboxClearInterval = (h) => {
    activeIntervals.delete(h);
    clearInterval(h);
  };
  const sandboxSetTimeout = (fn, ms) => {
    const h = setTimeout(() => {
      activeTimeouts.delete(h);
      fn();
    }, ms);
    activeTimeouts.add(h);
    return h;
  };
  const sandboxClearTimeout = (h) => {
    activeTimeouts.delete(h);
    clearTimeout(h);
  };

  const sandbox = {
    console,
    document: doc,
    URLSearchParams,
    location: {
      protocol: options.isHttps === false ? 'http:' : 'https:',
      host: '192.168.137.1:38471',
      pathname: '/',
      search: '',
      hash: '',
    },
    navigator: {
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1',
      mediaDevices: {
        getUserMedia: async (constraints) => {
          mediaCalls.push(constraints);
          if (nextStreamShouldFail) {
            throw new Error('Permission denied');
          }
          return makeMockStream();
        },
      },
    },
    performance: { now: () => performance.now() },
    setTimeout: sandboxSetTimeout,
    clearTimeout: sandboxClearTimeout,
    setInterval: sandboxSetInterval,
    clearInterval: sandboxClearInterval,
    WebSocket: MockWebSocket,
    XMLHttpRequest: MockXMLHttpRequest,
    FormData: MockFormData,
    Blob: MockBlob,
    File: MockFile,
    AudioContext: MockAudioContext,
    MediaRecorder: options.omitMediaRecorder ? undefined : MockMediaRecorder,
    addEventListener: (ev, fn) => {
      if (!winListeners.has(ev)) winListeners.set(ev, []);
      winListeners.get(ev).push(fn);
    },
  };
  sandbox.window = sandbox;

  const ctx = vm.createContext(sandbox);
  vm.runInContext(scriptMatch[1], ctx);

  return {
    html,
    sandbox,
    elements,
    doc,
    audioStats,
    wsInstances,
    xhrInstances,
    mediaCalls,
    createdStreams,
    recorderInstances,
    MockFile,
    MockBlob,
    setNextStreamFail(v) { nextStreamShouldFail = v; },
    setSupportedMimes(arr) { supportedMimeSet = new Set(arr); },
    setDefaultRecorderMime(m) { defaultRecorderMime = m; },
    dispatchWindow(ev) {
      for (const fn of winListeners.get(ev) || []) fn();
    },
    evalInPage(expr) {
      return vm.runInContext(expr, ctx);
    },
    cleanup() {
      for (const h of activeIntervals) clearInterval(h);
      for (const h of activeTimeouts) clearTimeout(h);
    },
  };
}

// ============================================================================
// ISSUE #13 REGRESSION TESTS
// ============================================================================
async function testIssue13() {
  console.log('\n=== [Issue #13] Studio One Win32 Focus/SendInput/UTF-8 & DirectoryAudioWatcher ===');

  // 13.0 Dual DAW compatibility (Studio Pro 8 + Studio One Pro) without false positives
  assert.equal(isSupportedDawProcessName('Studio Pro'), true, 'Must recognize Studio Pro (Studio Pro 8)');
  assert.equal(isSupportedDawProcessName('Studio Pro 8'), true, 'Must recognize versioned Studio Pro process name');
  assert.equal(isSupportedDawProcessName('Studio One'), true, 'Must recognize legacy Studio One');
  assert.equal(isSupportedDawProcessName('Studio One 7'), true, 'Must recognize versioned Studio One process name');
  assert.equal(isSupportedDawProcessName('PlugInScanner'), false, 'Must ignore PlugInScanner helper');
  assert.equal(isSupportedDawProcessName('Studio Project Manager'), false, 'Must not false-match Studio Project*');
  assert.equal(isSupportedDawProcessName('Studio OneNote'), false, 'Must not false-match Studio OneNote');
  assert.equal(getDawDisplayName('Studio Pro'), 'Studio Pro');
  assert.equal(getDawDisplayName('Studio One'), 'Studio One');
  const { script: hotkeyScript } = buildTriggerHotkeyScript('numpad_multiply');
  assert.ok(hotkeyScript.includes('^Studio (?:Pro|One)'), 'PowerShell hotkey script must match both Studio Pro and Studio One');

  // 13.1 PowerShell UTF-8 output encoding (zero mojibake on Chinese messages & titles)
  const psTitleTest = await runPowerShell(
    '[PSCustomObject]@{ running = $true; windowTitle = "Studio Pro - 吉他录制测试.song" } | ConvertTo-Json -Compress'
  );
  const parsedTitle = JSON.parse(psTitleTest.stdout);
  assert.equal(parsedTitle.windowTitle, 'Studio Pro - 吉他录制测试.song', 'UTF-8 Chinese window title must not be corrupted');
  assert.ok(!psTitleTest.stdout.includes('\uFFFD'), 'UTF-8 output must never contain replacement char');

  const notRunningRes = await triggerStudioOneHotkey('numpad_multiply');
  if (!notRunningRes.ok && notRunningRes.reason === 'not_running') {
    assert.equal(notRunningRes.message, '未检测到正在运行的 Studio Pro / Studio One 窗口');
    assert.ok(!notRunningRes.message.includes('\uFFFD'), 'triggerStudioOneHotkey message must be valid UTF-8');
  }

  // 13.2 Win32 SendInput INPUT struct size, MapVirtualKey scan codes, and warm latency
  const warmInfo = await warmStudioOneHelper();
  assert.equal(warmInfo.warmed, true, 'Win32 helper must warm up cleanly');
  const expectedStructSize = process.arch === 'x64' || process.arch === 'arm64' ? 40 : 28;
  assert.equal(warmInfo.inputStructSize, expectedStructSize, `Win32 INPUT struct size must be ${expectedStructSize}`);

  for (const [keyId, spec] of Object.entries(HOTKEY_MAP)) {
    const mapped = await probeWin32KeyMapping(spec.vk);
    assert.equal(mapped.inputStructSize, expectedStructSize);
    assert.ok(mapped.scanCode > 0, `Hotkey ${keyId} (vk=0x${spec.vk.toString(16)}) must map to non-zero hardware scan code`);
  }

  const tWarm0 = Date.now();
  await triggerStudioOneHotkey('space');
  const warmElapsed = Date.now() - tWarm0;
  console.log(`  [13.1-13.2] UTF-8 clean, INPUT=${warmInfo.inputStructSize}B, warm trigger latency=${warmElapsed}ms`);
  assert.ok(warmElapsed < 300, `Warm hotkey trigger should avoid Add-Type cold compile jitter, got ${warmElapsed}ms`);

  // 13.3 SetForegroundWindow failure verification: invalid/unfocusable HWND must NEVER send keys
  const focusFailRes = await triggerStudioOneHotkey('space', { targetHwnd: 0x1234567 });
  assert.equal(focusFailRes.ok, false, 'Unfocusable target HWND must return ok=false');
  assert.equal(focusFailRes.reason, 'focus_failed', 'Unfocusable target HWND must report focus_failed');
  assert.equal(focusFailRes.sentInputs, 0, 'Must send ZERO keys when foreground focus fails');
  assert.ok(!focusFailRes.message.includes('\uFFFD'), 'focus_failed message must be valid UTF-8');
  console.log(`  [13.3] focus_failed guard verified: reason=${focusFailRes.reason}, sentInputs=${focusFailRes.sentInputs}`);

  // 13.4 detectStudioOne uses consistent MainWindowHandle filter
  const detectRes = await detectStudioOne();
  assert.equal(typeof detectRes.running, 'boolean');

  // 13.5 DirectoryAudioWatcher: >500 pre-existing files must produce ZERO false positives
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-reg13-'));
  try {
    const dir505 = path.join(tmpRoot, 'song505');
    fs.mkdirSync(dir505, { recursive: true });
    const dummyWav = buildValidWavBuffer(0.02);
    for (let i = 0; i < 505; i++) {
      fs.writeFileSync(path.join(dir505, `old_${String(i).padStart(4, '0')}.wav`), dummyWav);
    }

    const watcher505 = new DirectoryAudioWatcher({ pollIntervalMs: 80 });
    const falseEvents = [];
    watcher505.on('new-raw-audio', (ev) => falseEvents.push(ev));
    watcher505.configure({ songDir: dir505, roundTripDir: null });
    assert.equal(watcher505.knownRaw.size, 505, '_snapshotDir must record all 505 pre-existing files without 500-file truncation');
    await sleep(400);
    watcher505.stop();
    assert.equal(falseEvents.length, 0, `Expected 0 false positives on 505 pre-existing files, got ${falseEvents.length}`);
    console.log('  [13.5] 505 pre-existing WAV files -> 0 false positives');

    // 13.6 _poll() must NOT increment stableCount on the discovery tick (full 2-cycle stability)
    const dirTicks = path.join(tmpRoot, 'ticks');
    fs.mkdirSync(dirTicks, { recursive: true });
    const watcherTicks = new DirectoryAudioWatcher({ pollIntervalMs: 60000 });
    watcherTicks.configure({ songDir: dirTicks, roundTripDir: null });
    const tickEvents = [];
    watcherTicks.on('new-raw-audio', (ev) => tickEvents.push(ev));

    const newFile = path.join(dirTicks, 'fresh_take.wav');
    fs.writeFileSync(newFile, dummyWav);
    watcherTicks._poll(); // Discovery tick
    const pKey = `raw::${newFile}`;
    assert.ok(watcherTicks.pending.has(pKey), 'Pending map must use kind::fullPath key');
    assert.equal(watcherTicks.pending.get(pKey).stableCount, 0, 'Discovery tick must leave stableCount at 0 (not 1)');
    watcherTicks._poll(); // Cycle 1
    assert.equal(watcherTicks.pending.get(pKey).stableCount, 1, 'After 1 full poll cycle, stableCount must be 1');
    assert.equal(tickEvents.length, 0, 'Must not emit after only 1 cycle');
    watcherTicks._poll(); // Cycle 2 -> triggers async verify & emit
    await sleep(300);
    assert.equal(tickEvents.length, 1, 'Must emit after 2 full stable cycles');
    watcherTicks.stop();
    console.log('  [13.6] Multi-cycle stability verified (tick 0 -> stableCount=0, tick 1 -> 1, tick 2 -> emit)');

    // 13.7 Open write handle on Windows + incomplete RIFF header must block premature capture
    const incompleteRiffPath = path.join(tmpRoot, 'incomplete_riff.wav');
    fs.writeFileSync(incompleteRiffPath, buildIncompleteRiffWavBuffer(0, 2048));
    assert.equal(
      checkAudioHeaderComplete(incompleteRiffPath, fs.statSync(incompleteRiffPath).size),
      false,
      'WAV with RIFF size=0 must be rejected as incomplete'
    );
    const truncatedRiffPath = path.join(tmpRoot, 'truncated_riff.wav');
    fs.writeFileSync(truncatedRiffPath, buildIncompleteRiffWavBuffer(100000, 2048));
    assert.equal(
      checkAudioHeaderComplete(truncatedRiffPath, fs.statSync(truncatedRiffPath).size),
      false,
      'WAV whose file size < riffSize+8 must be rejected as incomplete'
    );
    const garbageWavPath = path.join(tmpRoot, 'garbage_non_riff.wav');
    fs.writeFileSync(garbageWavPath, Buffer.alloc(4096, 0x58));
    assert.equal(
      checkAudioHeaderComplete(garbageWavPath, 4096),
      false,
      'Non-RIFF/RF64/BW64 garbage .wav file must be rejected as incomplete'
    );
    const wrongMagicWavPath = path.join(tmpRoot, 'wrong_magic.wav');
    const wrongMagicBuf = Buffer.alloc(4096, 0x20);
    wrongMagicBuf.write('JUNK', 0, 'ascii');
    fs.writeFileSync(wrongMagicWavPath, wrongMagicBuf);
    assert.equal(
      checkAudioHeaderComplete(wrongMagicWavPath, 4096),
      false,
      'WAV file with invalid leading magic bytes must return false'
    );

    const dirWrite = path.join(tmpRoot, 'open_write');
    fs.mkdirSync(dirWrite, { recursive: true });
    const watcherWrite = new DirectoryAudioWatcher({ pollIntervalMs: 120 });
    const writeEvents = [];
    watcherWrite.on('new-raw-audio', (ev) => writeEvents.push(ev));
    watcherWrite.configure({ songDir: dirWrite, roundTripDir: null });

    const writingFile = path.join(dirWrite, 'recording_in_progress.wav');
    const fd = fs.openSync(writingFile, 'w');
    const validBuf = buildValidWavBuffer(0.05);
    fs.writeSync(fd, validBuf.subarray(0, 4096));
    // Keep handle open for > 600ms (5+ poll cycles!)
    await sleep(650);
    assert.equal(writeEvents.length, 0, 'Must NOT emit while write handle is still open on Windows');
    // Finish writing complete valid WAV and close handle
    fs.writeSync(fd, validBuf.subarray(4096));
    fs.closeSync(fd);
    await sleep(750);
    watcherWrite.stop();
    assert.equal(writeEvents.length, 1, `Must emit exactly ONCE after write handle closes, got ${writeEvents.length}`);
    assert.equal(writeEvents[0].sizeBytes, validBuf.length, 'Emitted size must match final flushed WAV size');
    console.log(`  [13.7] Open write handle & unflushed RIFF blocked; single emit after close (${writeEvents[0].sizeBytes}B)`);

    // 13.8 configure() switching or clearing directory clears pending entries
    const dirClear = path.join(tmpRoot, 'clear_pending');
    fs.mkdirSync(dirClear, { recursive: true });
    const watcherClear = new DirectoryAudioWatcher({ pollIntervalMs: 60000 });
    const clearEvents = [];
    watcherClear.on('new-raw-audio', (ev) => clearEvents.push(ev));
    watcherClear.configure({ songDir: dirClear, roundTripDir: null });
    fs.writeFileSync(path.join(dirClear, 'stale.wav'), dummyWav);
    watcherClear._poll();
    assert.equal(watcherClear.pending.size, 1);
    watcherClear.configure({ songDir: '', roundTripDir: null });
    assert.equal(watcherClear.pending.size, 0, 'configure({ songDir: "" }) must clear pending raw entries');
    watcherClear._poll();
    watcherClear._poll();
    await sleep(150);
    watcherClear.stop();
    assert.equal(clearEvents.length, 0, 'Cleared directory must never emit stale events');
    console.log('  [13.8] configure() pending cleanup verified');

    // 13.9 Dynamic <songDir>/Media/ creation + same-dir raw/roundTrip key isolation
    const dirDynamic = path.join(tmpRoot, 'dynamic_song');
    fs.mkdirSync(dirDynamic, { recursive: true });
    const watcherDyn = new DirectoryAudioWatcher({ pollIntervalMs: 100 });
    const dynRawEvents = [];
    watcherDyn.on('new-raw-audio', (ev) => dynRawEvents.push(ev));
    watcherDyn.configure({ songDir: dirDynamic, roundTripDir: null });
    assert.equal(watcherDyn.rawDir, dirDynamic, 'Initially watches songDir before Media/ exists');

    const mediaDir = path.join(dirDynamic, 'Media');
    fs.mkdirSync(mediaDir, { recursive: true });
    fs.writeFileSync(path.join(mediaDir, 'First_Media_Take.wav'), dummyWav);
    await sleep(750);
    assert.equal(watcherDyn.rawDir, mediaDir, 'Watcher must dynamically switch to newly created <songDir>/Media/');
    assert.equal(dynRawEvents.length, 1, 'First WAV created alongside Media/ must be captured');
    assert.equal(dynRawEvents[0].fileName, 'First_Media_Take.wav');
    watcherDyn.stop();

    const dirSame = path.join(tmpRoot, 'same_raw_rt');
    fs.mkdirSync(dirSame, { recursive: true });
    const watcherSame = new DirectoryAudioWatcher({ pollIntervalMs: 100 });
    const sameRaw = [];
    const sameRt = [];
    watcherSame.on('new-raw-audio', (e) => sameRaw.push(e));
    watcherSame.on('new-processed-audio', (e) => sameRt.push(e));
    watcherSame.configure({ songDir: dirSame, roundTripDir: dirSame });
    fs.writeFileSync(path.join(dirSame, 'shared.wav'), dummyWav);
    await sleep(750);
    watcherSame.stop();
    assert.equal(sameRaw.length, 1, 'Same-dir raw event must fire without key collision');
    assert.equal(sameRt.length, 1, 'Same-dir roundtrip event must fire without key collision');
    console.log('  [13.9] Dynamic Media/ detection & kind::path key isolation verified');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

// ============================================================================
// ISSUE #14 REGRESSION TESTS
// ============================================================================
async function testIssue14() {
  console.log('\n=== [Issue #14] Cert Lifecycle/Hot-Reload, WS Heartbeat/State Sync/Race, Upload Cleanup ===');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-reg14-'));

  try {
    // 14.1 Self-signed cert: sorted IP deduplication, 365-day validity, expiry check (<30d regenerates)
    const certDir = path.join(tmpRoot, 'certs');
    const c1 = await ensureSelfSignedCert(certDir, ['192.168.137.1', '192.168.1.20']);
    assert.equal(c1.regenerated, true);
    assert.deepEqual(c1.ips, ['127.0.0.1', '192.168.1.20', '192.168.137.1']);

    const x509 = new crypto.X509Certificate(c1.cert);
    const validityDays = (x509.validToDate.getTime() - x509.validFromDate.getTime()) / (86400 * 1000);
    assert.ok(validityDays >= 360 && validityDays <= 370, `Expected ~365d cert validity, got ${validityDays.toFixed(1)}d`);
    assert.equal(CERT_VALIDITY_DAYS, 365);

    // Reversed IP order must REUSE cached cert without regenerating
    const c2 = await ensureSelfSignedCert(certDir, ['192.168.1.20', '192.168.137.1']);
    assert.equal(c2.regenerated, false, 'Changing NIC IP order must NOT regenerate cert');
    assert.equal(c2.cert, c1.cert);

    // Simulate clock advancing to 20 days before expiry (< 30d threshold) -> must regenerate!
    const nearExpiryNow = x509.validToDate.getTime() - (CERT_MIN_REMAINING_DAYS - 10) * 86400 * 1000;
    assert.equal(
      isCertValidForIps(c1.cert, c1.key, c1.ips, { nowMs: nearExpiryNow }),
      false,
      'Cert with < 30 days remaining must be marked invalid'
    );
    const c3 = await ensureSelfSignedCert(certDir, ['192.168.1.20', '192.168.137.1'], { nowMs: nearExpiryNow });
    assert.equal(c3.regenerated, true, 'Near-expiry cert must automatically regenerate');
    assert.notEqual(c3.cert, c1.cert);
    console.log(`  [14.1] Cert sorted reuse, ${validityDays.toFixed(0)}d validity & <30d expiry renewal verified`);

    // 14.2 Runtime IP change -> setSecureContext hot-reload + Host-header-aware HTTPS link
    const lan = new LanCompanionServer({
      uploadsDir: path.join(tmpRoot, 'uploads'),
      certDir: path.join(tmpRoot, 'lan-certs'),
      httpPort: 0,
      httpsPort: 0,
      heartbeatIntervalMs: 120,
    });
    await lan.start();

    const readPeerSan = () =>
      new Promise((resolve, reject) => {
        const sock = tls.connect(
          { host: '127.0.0.1', port: lan.httpsPort, rejectUnauthorized: false },
          () => {
            const peer = sock.getPeerCertificate();
            sock.end();
            resolve(peer.subjectaltname || '');
          }
        );
        sock.on('error', reject);
      });

    const newRuntimeIp = '192.168.137.99';
    const sanBefore = await readPeerSan();
    assert.ok(!sanBefore.includes(newRuntimeIp), 'Sanity: new runtime IP should not yet be in initial SAN');

    await lan.setPreferredIp(newRuntimeIp);
    const sanAfter = await readPeerSan();
    assert.ok(sanAfter.includes(`IP Address:${newRuntimeIp}`), `Hot-reloaded TLS cert must include ${newRuntimeIp}, got: ${sanAfter}`);

    // Host header on HTTP -> HTTPS link must preserve request Host IP (e.g. secondary hotspot IP) & pairing token
    const hotspotIp = '192.168.137.1';
    const lanTokenParam = encodeURIComponent(lan.pairingToken);
    const lanOrigin = `http://127.0.0.1:${lan.httpPort}`;
    const mobileHtmlRes = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: lan.httpPort,
          path: `/?token=${lanTokenParam}`,
          method: 'GET',
          headers: { Host: `${hotspotIp}:${lan.httpPort}` },
        },
        (res) => {
          let body = '';
          res.on('data', (c) => (body += c));
          res.on('end', () => resolve({ status: res.statusCode, body }));
        }
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(mobileHtmlRes.status, 200);
    assert.ok(
      mobileHtmlRes.body.includes(`href="https://${hotspotIp}:${lan.httpsPort}/?token=${lanTokenParam}"`),
      'HTTPS switch link must use current request Host IP rather than hardcoded primary IP'
    );
    const sanAfterHostVisit = await readPeerSan();
    assert.ok(
      sanAfterHostVisit.includes(`IP Address:${hotspotIp}`),
      'Visiting mobile page via secondary NIC IP must hot-reload HTTPS cert SAN to cover it'
    );
    console.log(`  [14.2] Runtime setSecureContext hot-reload & Host-aware HTTPS URL verified`);

    // 14.3 WebSocket error handler safety, broadcast resilience & ping/pong zombie eviction
    let clientCountUpdates = [];
    lan.on('clients-changed', (n) => clientCountUpdates.push(n));

    const ws1 = new WebSocket(`ws://127.0.0.1:${lan.httpPort}/ws?token=${lanTokenParam}`, {
      headers: { Origin: lanOrigin },
    });
    await new Promise((r) => ws1.once('open', r));
    assert.equal(lan.clients.size, 1);

    // Trigger an artificial server-side socket error -> must NOT crash process, must remove client cleanly
    const serverWs1 = Array.from(lan.clients)[0];
    serverWs1.emit('error', new Error('Simulated ECONNRESET'));
    await sleep(60);
    assert.equal(lan.clients.size, 0, 'Client error must cleanly remove socket without crashing');
    ws1.terminate();

    // Zombie client that never responds to pings must be evicted by heartbeat
    const wsZombie = new WebSocket(`ws://127.0.0.1:${lan.httpPort}/ws?token=${lanTokenParam}`, {
      headers: { Origin: lanOrigin },
    });
    await new Promise((r) => wsZombie.once('open', r));
    assert.equal(lan.clients.size, 1);
    // Freeze client's TCP reader so it stops answering WS ping frames (simulates iOS Safari suspended tab!)
    wsZombie._socket.pause();
    await sleep(420); // > 2 heartbeat cycles (120ms * 2 = 240ms)
    assert.equal(lan.clients.size, 0, 'Unresponsive zombie WebSocket client must be evicted by ping/pong heartbeat');
    wsZombie.terminate();
    console.log('  [14.3] WS error resilience & zombie ping/pong eviction verified');

    // 14.4 Upload abort cleanup & zero UnhandledPromiseRejection
    const unhandledRejections = [];
    const onUnhandled = (reason) => unhandledRejections.push(reason);
    process.on('unhandledRejection', onUnhandled);

    try {
      const uploadsDir = lan.uploadsDir;
      const beforeFiles = fs.readdirSync(uploadsDir);
      const boundary = '----AbortTestBoundary';
      const partialHead = Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="video"; filename="aborted_4k.mp4"\r\nContent-Type: video/mp4\r\n\r\n`
      );
      const partialPayload = Buffer.alloc(128 * 1024, 0x55);

      await new Promise((resolve) => {
        const req = http.request({
          host: '127.0.0.1',
          port: lan.httpPort,
          path: '/api/upload-video',
          method: 'POST',
          headers: {
            'X-ToneSync-Token': lan.pairingToken,
            Origin: lanOrigin,
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
            'Content-Length': partialHead.length + partialPayload.length * 4,
          },
        });
        req.on('error', () => resolve());
        req.write(partialHead);
        req.write(partialPayload);
        setTimeout(() => {
          req.destroy();
          resolve();
        }, 40);
      });

      await sleep(250);
      const afterAbortFiles = fs.readdirSync(uploadsDir);
      assert.deepEqual(afterAbortFiles, beforeFiles, 'Aborted upload must leave ZERO partial files in uploadsDir');
      assert.equal(unhandledRejections.length, 0, 'Aborted upload must cause ZERO unhandledRejection');

      // 14.5 stop() must not block on idle HTTP keep-alive connections
      const keepAliveAgent = new http.Agent({ keepAlive: true, keepAliveMsecs: 30000 });
      await new Promise((resolve, reject) => {
        http.get(`http://127.0.0.1:${lan.httpPort}/api/health?token=${lanTokenParam}`, { agent: keepAliveAgent }, (res) => {
          res.resume();
          res.on('end', resolve);
        }).on('error', reject);
      });
      const stopStart = Date.now();
      await lan.stop();
      const stopMs = Date.now() - stopStart;
      keepAliveAgent.destroy();
      assert.ok(stopMs < 1000, `lan.stop() with keep-alive socket must finish quickly, took ${stopMs}ms`);
      console.log(`  [14.4-14.5] Upload abort cleanup (0 residual files, 0 unhandledRejection) & fast stop (${stopMs}ms) verified`);

      // 14.6 End-to-end with ToneSyncCore: client-hello state_sync, countdown cancellation race, invalid video 422 cleanup
      const coreDir = path.join(tmpRoot, 'core');
      const core = new ToneSyncCore({ baseDir: coreDir, httpPort: 0, httpsPort: 0 });
      await core.init();
      try {
        await core.updateSettings({ countdownSec: 3, syncBeepEnabled: true });
        const coreTokenParam = encodeURIComponent(core.lan.pairingToken);
        const coreOrigin = `http://127.0.0.1:${core.lan.httpPort}`;

        // Test countdown cancellation race: start recording (3s countdown = 2400ms), then stop after 150ms
        const tRace0 = Date.now();
        const startPromise = core.startSyncedRecording('desktop');
        await sleep(150);
        assert.equal(core.isRecording, true);

        // Connect a new WS client mid-recording and send `hello` -> must receive `state_sync` with isRecording=true!
        const wsSync = new WebSocket(`ws://127.0.0.1:${core.lan.httpPort}/ws?token=${coreTokenParam}`, {
          headers: { Origin: coreOrigin },
        });
        await new Promise((r) => wsSync.once('open', r));
        const syncMsg1Promise = new Promise((r) => wsSync.once('message', (raw) => r(JSON.parse(raw.toString()))));
        wsSync.send(JSON.stringify({ type: 'hello', client: 'iphone' }));
        const syncMsg1 = await syncMsg1Promise;
        assert.equal(syncMsg1.type, 'state_sync');
        assert.equal(syncMsg1.isRecording, true, 'Reconnecting client during recording must receive isRecording=true');
        assert.ok(typeof syncMsg1.startedAt === 'number', 'state_sync must include startedAt');

        // Now cancel during countdown!
        const stopRes = await core.stopSyncedRecording('desktop');
        const startRes = await startPromise;
        const raceElapsed = Date.now() - tRace0;

        assert.equal(startRes.cancelled, true, 'startSyncedRecording cancelled during countdown must return cancelled=true');
        assert.equal(startRes.studioOne.reason, 'cancelled', 'Must NOT send Studio One record hotkey after cancel');
        assert.equal(stopRes.cancelledCountdown, true, 'stopSyncedRecording during countdown must skip sending stop hotkey');
        assert.equal(core.isRecording, false);
        assert.ok(raceElapsed < 1200, `Cancelling countdown should return promptly, took ${raceElapsed}ms`);

        // Re-verify state_sync after stopping -> isRecording=false
        const syncMsg2Promise = new Promise((r) => {
          const handler = (raw) => {
            const m = JSON.parse(raw.toString());
            if (m.type === 'state_sync') {
              wsSync.off('message', handler);
              r(m);
            }
          };
          wsSync.on('message', handler);
        });
        wsSync.send(JSON.stringify({ type: 'hello', client: 'iphone', resume: true }));
        const syncMsg2 = await syncMsg2Promise;
        assert.equal(syncMsg2.isRecording, false, 'state_sync after stop must report isRecording=false');
        wsSync.close();

        // Test corrupted non-video upload rejected BEFORE 200 OK and deleted from uploads/
        const corruptBoundary = '----CorruptUploadBoundary';
        const corruptBody = Buffer.concat([
          Buffer.from(
            `--${corruptBoundary}\r\nContent-Disposition: form-data; name="video"; filename="corrupt_video.mp4"\r\nContent-Type: video/mp4\r\n\r\n`
          ),
          Buffer.from('THIS_IS_NOT_A_VALID_MP4_FILE_PAYLOAD_1234567890'),
          Buffer.from(`\r\n--${corruptBoundary}--\r\n`),
        ]);
        const corruptRes = await new Promise((resolve, reject) => {
          const req = http.request(
            {
              host: '127.0.0.1',
              port: core.lan.httpPort,
              path: '/api/upload-video',
              method: 'POST',
              headers: {
                'X-ToneSync-Token': core.lan.pairingToken,
                Origin: coreOrigin,
                'Content-Type': `multipart/form-data; boundary=${corruptBoundary}`,
                'Content-Length': corruptBody.length,
              },
            },
            (res) => {
              let data = '';
              res.on('data', (c) => (data += c));
              res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
            }
          );
          req.on('error', reject);
          req.write(corruptBody);
          req.end();
        });
        assert.ok(corruptRes.status >= 400, `Corrupted video upload must fail with 4xx/5xx, got ${corruptRes.status}`);
        assert.equal(corruptRes.body.ok, false);
        await sleep(150);
        assert.equal(fs.readdirSync(core.uploadsDir).length, 0, 'Corrupted rejected upload must be removed from uploads/');
        console.log(`  [14.6] Core state_sync, countdown cancel (${raceElapsed}ms), & corrupt upload HTTP ${corruptRes.status} cleanup verified`);
      } finally {
        await core.shutdown();
      }
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

// ============================================================================
// ISSUE #15 REGRESSION TESTS (Live VM execution of mobilePage.js client script)
// ============================================================================
async function testIssue15() {
  console.log('\n=== [Issue #15] Mobile AudioContext Gesture/Leak, WebCam MediaRecorder, Native Retry Cache ===');

  // 15.1 Singleton AudioContext, gesture unlock, zero leak across multiple countdowns, syncBeep flag
  const page = bootMobilePageSandbox({
    isHttps: true,
    supportedMimes: [], // Test iOS fallback where chosen === ''
    defaultRecorderMime: '',
  });
  try {
    const ws = page.wsInstances[0];
    assert.ok(ws, 'Mobile page must connect WebSocket on boot');
    ws.openNow();
    assert.equal(ws.sent[0].type, 'hello');

    // User taps remote toggle -> synchronous AudioContext gesture unlock!
    assert.equal(page.audioStats.ctxCreated, 0, 'AudioContext should not be created before gesture');
    page.elements.get('btnRemoteToggle').onclick();
    assert.equal(page.audioStats.ctxCreated, 1, 'Gesture click must create singleton AudioContext');
    assert.equal(page.audioStats.resumeCalls, 1, 'Gesture click must call ctx.resume()');
    assert.equal(page.audioStats.silentUnlockCalls, 1, 'Gesture click must play 1-sample silent unlock buffer');
    assert.equal(ws.sent[1].type, 'mobile_request_start');

    // Trigger sync_start with countdownSec=0, syncBeep=true -> MUST play 1 GO chirp!
    await ws.receiveJson({ type: 'sync_start', countdownSec: 0, syncBeep: true });
    assert.equal(page.audioStats.ctxCreated, 1, 'Must reuse singleton AudioContext (no leak)');
    assert.equal(page.audioStats.oscCreated, 1, 'countdownSec=0 with syncBeep=true must play GO sync chirp');
    assert.equal(page.audioStats.oscDisconnected, 1, 'Oscillator must disconnect onended');
    assert.equal(page.audioStats.gainDisconnected, 1, 'GainNode must disconnect onended');

    // Trigger sync_stop, then sync_start with countdownSec=1, syncBeep=false -> MUST be silent!
    await ws.receiveJson({ type: 'sync_stop' });
    await ws.receiveJson({ type: 'sync_start', countdownSec: 1, syncBeep: false });
    assert.equal(page.audioStats.oscCreated, 1, 'syncBeep=false must produce ZERO beeps');
    assert.equal(page.audioStats.ctxCreated, 1, 'Still only 1 singleton AudioContext');

    // Trigger sync_stop, then sync_start with countdownSec=1, syncBeep=true -> 2 beeps (1 + GO)
    await ws.receiveJson({ type: 'sync_stop' });
    await ws.receiveJson({ type: 'sync_start', countdownSec: 1, syncBeep: true });
    assert.equal(page.audioStats.oscCreated, 3, 'countdownSec=1 with syncBeep=true must play 2 beeps (1 + GO)');
    assert.equal(page.audioStats.ctxCreated, 1, 'Still only 1 singleton AudioContext after repeated takes');
    console.log('  [15.1] Singleton gesture-unlocked AudioContext, 0 leak, & syncBeep flag verified');

    // 15.2 Mobile countdown cancellation race (sync_stop during countdown must NOT start recording!)
    await ws.receiveJson({ type: 'sync_stop' });
    const pendingStart = ws.receiveJson({ type: 'sync_start', countdownSec: 3, syncBeep: true });
    await sleep(60);
    assert.equal(page.elements.get('countdownOverlay').classList.contains('hidden'), false, 'Countdown overlay visible');
    await ws.receiveJson({ type: 'sync_stop' });
    await pendingStart;
    assert.equal(page.elements.get('countdownOverlay').classList.contains('hidden'), true, 'Countdown overlay dismissed immediately');
    assert.equal(page.evalInPage('isRemoteRecording'), false, 'Must remain false after sync_stop cancels countdown');
    assert.equal(page.elements.get('remoteTimer').classList.contains('recording'), false);
    assert.equal(page.recorderInstances.length, 0, 'Must NOT start WebCam recorder after cancelled countdown');

    // 15.2b Reconnect state_sync & wakeup ping/pong
    await ws.receiveJson({ type: 'state_sync', isRecording: true, startedAt: Date.now() - 4500, serverTimeMs: Date.now() });
    assert.equal(page.evalInPage('isRemoteRecording'), true);
    assert.equal(page.elements.get('remoteTimer').classList.contains('recording'), true);
    page.doc.visibilityState = 'visible';
    page.doc.dispatch('visibilitychange');
    assert.equal(ws.sent[ws.sent.length - 1].type, 'ping', 'Wakeup must actively ping open WS');
    await ws.receiveJson({ type: 'pong', ts: Date.now() });
    assert.equal(ws.sent[ws.sent.length - 1].type, 'hello', 'Pong response must request state_sync via hello');
    await ws.receiveJson({ type: 'state_sync', isRecording: false });
    assert.equal(page.evalInPage('isRemoteRecording'), false);
    console.log('  [15.2] Mobile countdown cancel race, state_sync, & wakeup probe verified');

    // 15.3 WebCam init, raw guitar audio constraints, preview.play(), flip guard, failed init camStream=null
    page.elements.get('tabWebCam').onclick();
    assert.equal(page.elements.get('panelUpload').classList.contains('hidden'), true);
    assert.equal(page.elements.get('panelWebCam').classList.contains('hidden'), false);

    const okCam = await page.evalInPage('initWebCam()');
    assert.equal(okCam, true);
    const lastConstraints = page.mediaCalls[page.mediaCalls.length - 1];
    assert.deepEqual(
      { ...lastConstraints.audio },
      { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      'WebCam audio constraints must disable speech DSP for guitar alignment'
    );
    assert.equal(page.elements.get('camPreview').playCalls, 1, 'Must call camPreview.play() after setting srcObject');

    // Start recording simultaneously via sync_start -> verifies dual independent clocks & flip blocked!
    await ws.receiveJson({ type: 'sync_start', countdownSec: 0, syncBeep: false });
    assert.equal(page.recorderInstances.length, 1);
    assert.equal(page.recorderInstances[0].state, 'recording');
    assert.equal(page.elements.get('remoteTimer').classList.contains('recording'), true);
    assert.equal(page.elements.get('webCamTimer').classList.contains('recording'), true);
    const remoteHandle = page.evalInPage('clocks.remote.handle');
    const webcamHandle = page.evalInPage('clocks.webcam.handle');
    assert.ok(remoteHandle && webcamHandle && remoteHandle !== webcamHandle, 'Remote and WebCam timers must have independent handles');

    // Attempt camera flip during active recording -> MUST be blocked without stopping active tracks!
    await page.elements.get('btnFlipCam').onclick();
    assert.equal(page.createdStreams[0].tracks[0].readyState, 'live', 'Flip during recording must NOT kill live tracks');
    assert.equal(page.recorderInstances[0].state, 'recording');

    // Push chunk and stop -> tests chosen === '' defaulting to .mp4 (NOT .webm!) + WebCam progress bar visible!
    page.recorderInstances[0].pushChunk(8192, '');
    await ws.receiveJson({ type: 'sync_stop' });
    assert.equal(page.elements.get('remoteTimer').classList.contains('recording'), false);
    assert.equal(page.elements.get('webCamTimer').classList.contains('recording'), false);
    assert.equal(page.xhrInstances.length, 1);
    const uploadedEntry = page.xhrInstances[0].body.entries[0];
    assert.ok(uploadedEntry.filename.endsWith('.mp4'), `When chosen === '', default iOS MP4 must use .mp4 ext, got ${uploadedEntry.filename}`);
    assert.equal(uploadedEntry.value.type, 'video/mp4');
    // WebCam upload progress bar must be visible inside #panelWebCam (not hidden #panelUpload!)
    assert.equal(page.elements.get('webCamUploadWrap').classList.contains('hidden'), false, 'WebCam progress bar must be visible');
    page.xhrInstances[0].emitProgress(4096, 8192);
    assert.equal(page.elements.get('webCamUploadBar').style.width, '50%');
    page.xhrInstances[0].emitLoad(200, JSON.stringify({ ok: true }));
    assert.equal(page.elements.get('webCamUploadBar').style.width, '100%');

    // WebM codec candidate check: when MediaRecorder reports video/webm, extension must be .webm
    page.setSupportedMimes(['video/webm;codecs=vp9,opus']);
    await ws.receiveJson({ type: 'sync_start', countdownSec: 0, syncBeep: false });
    page.recorderInstances[1].pushChunk(4096, 'video/webm;codecs=vp9,opus');
    await ws.receiveJson({ type: 'sync_stop' });
    const webmEntry = page.xhrInstances[1].body.entries[0];
    assert.ok(webmEntry.filename.endsWith('.webm'), `WebM recording must use .webm ext, got ${webmEntry.filename}`);
    page.xhrInstances[1].emitLoad(200, JSON.stringify({ ok: true }));

    // Failed initWebCam() must set camStream = null (never leave ended tracks!)
    page.setNextStreamFail(true);
    const failCam = await page.evalInPage('initWebCam()');
    assert.equal(failCam, false);
    assert.equal(page.evalInPage('camStream'), null, 'Failed initWebCam() must reset camStream to null');
    assert.equal(page.createdStreams[0].tracks[0].readyState, 'ended', 'Old stream tracks must be stopped');
    // Clicking btnSyncCamToggle with failed initWebCam must NOT feed dead stream into MediaRecorder
    const recCountBefore = page.recorderInstances.length;
    await page.elements.get('btnSyncCamToggle').onclick();
    assert.equal(page.recorderInstances.length, recCountBefore, 'Must not construct MediaRecorder with dead/null camStream');
    console.log('  [15.3] WebCam MediaRecorder mime/ext, raw audio constraints, flip guard, dual clocks, & progress bar verified');

    // 15.4 Native capture anti-loss retry cache, concurrency lock, cancel, & timeout
    page.elements.get('tabNative').onclick();
    const nativeFile = new page.MockFile([Buffer.alloc(1024 * 1024)], 'IMG_4K_GUITAR.MOV', { type: 'video/quicktime' });
    const fileInput = page.elements.get('fileCapture');
    fileInput.value = 'C:\\fakepath\\IMG_4K_GUITAR.MOV';
    fileInput.files = [nativeFile];
    fileInput.onchange({ target: fileInput });

    assert.equal(fileInput.value, '', 'Input value cleared cleanly');
    const xhrStartCount = page.xhrInstances.length;
    const xhr1 = page.xhrInstances[xhrStartCount - 1];
    assert.ok(xhr1.timeout >= 60000, 'Upload XHR must configure non-zero timeout');
    assert.equal(page.elements.get('btnCancelUpload').classList.contains('hidden'), false, 'Cancel button visible during upload');

    // Concurrent upload attempt while uploading must be blocked by isUploading lock
    const secondFile = new page.MockFile([Buffer.alloc(2048)], 'SECOND.MOV', { type: 'video/quicktime' });
    const blocked = page.evalInPage('uploadVideoFile')(secondFile, 'native');
    assert.equal(blocked, false, 'Concurrent upload must be rejected while upload is in flight');
    assert.equal(page.xhrInstances.length, xhrStartCount, 'No concurrent XHR should be spawned');

    // Network error -> file retained in memory, retry button visible!
    xhr1.emitError();
    assert.equal(page.elements.get('btnRetryUpload').classList.contains('hidden'), false, 'Retry button must appear after network error');
    assert.equal(page.evalInPage('lastUploadFile === null'), false, 'Failed native capture File must be retained in cache');

    // Retry #1 -> simulate HTTP 422 error -> still retained!
    page.elements.get('btnRetryUpload').onclick();
    assert.equal(page.xhrInstances.length, xhrStartCount + 1);
    const xhr2 = page.xhrInstances[page.xhrInstances.length - 1];
    assert.equal(xhr2.body.entries[0].value, nativeFile, 'Retry must re-send exact cached native File');
    xhr2.emitLoad(422, JSON.stringify({ ok: false, error: '损坏的视频' }));
    assert.equal(page.elements.get('btnRetryUpload').classList.contains('hidden'), false, 'Retry button must stay visible on HTTP 422');
    assert.ok(page.elements.get('uploadStatus').textContent.includes('损坏的视频'));

    // Retry #2 -> test cancel button (abort) -> still retained!
    page.elements.get('btnRetryUpload').onclick();
    const xhr3 = page.xhrInstances[page.xhrInstances.length - 1];
    page.elements.get('btnCancelUpload').onclick();
    assert.equal(xhr3.aborted, true, 'Cancel button must abort active XHR');
    assert.equal(page.elements.get('btnRetryUpload').classList.contains('hidden'), false, 'Aborted upload must still allow retry');

    // Retry #3 -> simulate timeout -> still retained!
    page.elements.get('btnRetryUpload').onclick();
    const xhr4 = page.xhrInstances[page.xhrInstances.length - 1];
    xhr4.emitTimeout();
    assert.equal(page.elements.get('btnRetryUpload').classList.contains('hidden'), false, 'Timed-out upload must still allow retry');

    // Retry #4 -> succeeds (HTTP 200) -> cache cleared & retry button hidden!
    page.elements.get('btnRetryUpload').onclick();
    const xhr5 = page.xhrInstances[page.xhrInstances.length - 1];
    xhr5.emitLoad(200, JSON.stringify({ ok: true }));
    assert.equal(page.elements.get('btnRetryUpload').classList.contains('hidden'), true, 'Retry button hides after successful upload');
    assert.equal(page.evalInPage('lastUploadFile'), null, 'Cached file released after successful upload');
    console.log('  [15.4] Native capture retry cache, concurrency lock, cancel, timeout, & recovery verified');
  } finally {
    page.cleanup();
  }

  // 15.5 Missing MediaRecorder (e.g. WeChat/Feishu WKWebView) must degrade gracefully without throwing
  const noMrPage = bootMobilePageSandbox({ isHttps: true, omitMediaRecorder: true });
  try {
    await noMrPage.evalInPage('initWebCam()');
    const started = noMrPage.evalInPage('startWebCamRecording()');
    assert.equal(started, false, 'Missing MediaRecorder must return false gracefully without ReferenceError');
    assert.ok(noMrPage.elements.get('webCamStatus').textContent.includes('Safari'), 'Must guide user to system Safari');
    console.log('  [15.5] Missing MediaRecorder WKWebView fallback verified');
  } finally {
    noMrPage.cleanup();
  }
}

async function main() {
  try {
    await testIssue13();
    await testIssue14();
    await testIssue15();
    console.log('\nALL SOLVER-4 REGRESSION TESTS (#13, #14, #15) PASSED!');
  } finally {
    shutdownStudioOneWorker();
  }
}

main().catch((err) => {
  console.error('SOLVER-4 REGRESSION FAILED:', err);
  shutdownStudioOneWorker();
  process.exit(1);
});
