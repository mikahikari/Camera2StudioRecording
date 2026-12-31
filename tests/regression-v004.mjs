/**
 * Camera2StudioRecording v0.0.4 Comprehensive Cross-Platform Regression Test Suite (Issues #16–#27)
 * Runs cleanly on BOTH Linux and Windows CI (`windows-latest`).
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import EventEmitter from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const WebSocket = require('ws');
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const { ToneSyncCore } = require('../server/appCore');
const {
  DAW_PROCESS_REGEX_PS,
  DAW_PRO_NAME_REGEX_PS,
  WIN32_CSHARP_SOURCE,
  buildWorkerScript,
  buildTriggerHotkeyScript,
  isSupportedDawProcessName,
  getDawDisplayName,
  warmStudioOneHelper,
  checkAudioHeaderComplete,
  checkSongDirTitleConsistency,
  DirectoryAudioWatcher,
  DirectoryVideoWatcher,
} = require('../server/studioOne');
const {
  MCU_NOTE_STOP,
  MCU_NOTE_PLAY,
  MCU_NOTE_RECORD,
  WINMM_MIDI_CSHARP_SOURCE,
  packNoteOn,
  parseMcuMidiMessage,
  DawTransportController,
  listMidiPorts,
} = require('../server/dawMidi');
const {
  getBinaryPaths,
  runProcess,
  probeMedia,
  extractMonoPcm,
  shouldGenerateProxy,
  generateSdrProxy,
  pruneProxyCache,
  exportAlignedVideo,
} = require('../server/ffmpeg');
const { alignAudioTracks, scoreEnvelopeMatch } = require('../server/aligner');
const { encodeStereoWav32Float } = require('../server/reverbIr');
const {
  LanCompanionServer,
  scoreLanInterface,
  listLanIpv4Addresses,
} = require('../server/lanServer');
const {
  ensureTwoTierCert,
  getCaInfo,
  resetLocalCa,
  extractSanDnsFromX509,
} = require('../server/localPki');
const {
  buildMdnsResponsePacket,
  parseMdnsPacket,
  SERVICE_TYPE,
} = require('../server/mdnsService');
const { DeviceTokenStore } = require('../server/deviceTokens');
const { BlackmagicCameraAdapter, ExternalCameraManager } = require('../server/externalCamera');
const { renderMobileCompanionHtml } = require('../server/mobilePage');
const { resolveAllowedMediaPath } = require('../server/security');
const { SyncAudioEngine } = await import('../renderer/audioEngine.js');

const { ffmpegPath } = getBinaryPaths();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function generateGuitarSignal(durationSec, sampleRate = 48000, seed = 1) {
  const n = Math.floor(durationSec * sampleRate);
  const out = new Float32Array(n);
  let state = (seed >>> 0) || 1;
  const rand = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0xffffffff;
  };
  const freqs = [110, 146.83, 196, 246.94, 329.63, 440, 587.33];
  for (let t = 0.25; t < durationSec - 0.4; t += 0.38 + (rand() * 0.22)) {
    const start = Math.floor(t * sampleRate);
    const f = freqs[Math.floor(rand() * freqs.length)];
    const len = Math.min(n - start, Math.floor(0.32 * sampleRate));
    for (let i = 0; i < len; i++) {
      const env = Math.exp(-i / (0.08 * sampleRate)) * Math.min(1, i / 40);
      const pick = i < 120 ? (rand() * 2 - 1) * 0.45 * (1 - i / 120) : 0;
      const tone =
        Math.sin((2 * Math.PI * f * i) / sampleRate) * 0.55 +
        Math.sin((2 * Math.PI * f * 2 * i) / sampleRate) * 0.28 +
        Math.sin((2 * Math.PI * f * 3 * i) / sampleRate) * 0.14;
      out[start + i] += Math.tanh((tone + pick) * 1.4) * env * 0.5;
    }
  }
  return out;
}

function writeWavFromMono(filePath, monoPcm, sampleRate = 48000) {
  fs.writeFileSync(filePath, encodeStereoWav32Float(monoPcm, monoPcm, sampleRate));
}

function httpReq({ port, method = 'GET', reqPath = '/', headers = {}, body = null, useHttps = false }) {
  return new Promise((resolve, reject) => {
    const mod = useHttps ? https : http;
    const req = mod.request(
      {
        host: '127.0.0.1',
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
    if (body !== null && body !== undefined) req.write(body);
    req.end();
  });
}

async function generateMp4WithAudio(wavPath, mp4Path, durationSec = 4, extraVideoArgs = []) {
  await runProcess(ffmpegPath, [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', `testsrc2=size=320x180:rate=30:duration=${durationSec}`,
    '-i', wavPath,
    '-map', '0:v:0', '-map', '1:a:0',
    ...extraVideoArgs,
    '-c:a', 'aac', '-b:a', '128k',
    '-shortest',
    mp4Path,
  ]);
}

// Enhanced Mobile Page VM Sandbox supporting v0.0.4 Web APIs (#18, #24)
function bootEnhancedMobileSandbox({ supportedMimes = [], fetchHandler = null } = {}) {
  const html = renderMobileCompanionHtml({
    httpUrl: 'http://192.168.1.50:38470/?token=testtok',
    httpsUrl: 'https://192.168.1.50:38471/?token=testtok',
    isHttps: true,
    pairingToken: 'testtok',
    caCertUrl: '/api/ca.cer?token=testtok',
    caFingerprintSha256: 'AA:BB:CC',
    mdnsHostname: 'studio-pc.local',
  });

  const scriptMatches = html.match(/<script>([\s\S]*?)<\/script>/g);
  assert.equal(scriptMatches?.length, 1, 'Mobile page must contain strictly 1 <script> tag');
  const scriptCode = html.match(/<script>([\s\S]*?)<\/script>/)[1];

  const elements = new Map();
  function makeEl(id, cls = []) {
    const classSet = new Set(cls);
    const listeners = new Map();
    const el = {
      id,
      textContent: '',
      innerHTML: '',
      value: id === 'selCamPreset' ? '1080p30' : '',
      checked: id === 'chkHidFootPedal',
      disabled: false,
      srcObject: null,
      videoWidth: 1080,
      videoHeight: 1920,
      style: { width: '', aspectRatio: '' },
      files: [],
      options: [],
      children: [],
      onclick: null,
      onchange: null,
      oninput: null,
      play: () => Promise.resolve(),
      click: () => {},
      appendChild(child) {
        this.children.push(child);
        this.options.push(child);
      },
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      dispatch(ev, payload) {
        for (const fn of listeners.get(ev) || []) fn(payload);
      },
      classList: {
        add: (...c) => c.forEach((x) => classSet.add(x)),
        remove: (...c) => c.forEach((x) => classSet.delete(x)),
        contains: (c) => classSet.has(c),
        toggle: (c, f) => {
          if (f === undefined) {
            if (classSet.has(c)) classSet.delete(c);
            else classSet.add(c);
          } else if (f) classSet.add(c);
          else classSet.delete(c);
        },
      },
      get className() { return Array.from(classSet).join(' '); },
      set className(v) {
        classSet.clear();
        for (const p of String(v || '').split(/\s+/)) if (p) classSet.add(p);
      },
    };
    elements.set(id, el);
    return el;
  }

  [
    ['wsDot', []], ['wsText', []], ['tabNative', ['active']], ['tabWebCam', []],
    ['panelNative', []], ['panelUpload', []], ['panelWebCam', ['hidden']],
    ['remoteTimer', []], ['btnRemoteToggle', []], ['ngActionRow', ['hidden']], ['btnNgDiscardRestart', []],
    ['chkHidFootPedal', []], ['btnOpenTally', []], ['btnCloseTally', []],
    ['tallyOverlay', ['hidden']], ['tallyRecBadge', []], ['tallyDawBadge', []],
    ['tallyTimer', []], ['btnTallyStop', []], ['btnTallyNg', []],
    ['fileCapture', []], ['fileLibrary', []], ['fileRawFiles', []],
    ['btnShootNative', []], ['btnPickLibrary', []], ['btnPickRawFiles', []],
    ['uploadWrap', ['hidden']], ['uploadBar', []], ['uploadActionRow', ['hidden']],
    ['btnRetryUpload', ['hidden']], ['btnCancelUpload', ['hidden']], ['uploadStatus', []],
    ['httpsNotice', ['hidden']], ['webCamControls', []], ['camPreview', []],
    ['camActualInfo', []], ['camMeterFill', []], ['camClipBadge', ['hidden']],
    ['selCamPreset', []], ['selCamLens', ['hidden']], ['camZoomRow', ['hidden']],
    ['rngCamZoom', []], ['valCamZoom', []], ['chkCamHevc', []],
    ['btnStartCam', []], ['btnFlipCam', []], ['webCamTimer', []], ['btnSyncCamToggle', []],
    ['webCamNgRow', ['hidden']], ['btnWebCamNgRestart', []],
    ['webCamUploadWrap', ['hidden']], ['webCamUploadBar', []], ['webCamActionRow', ['hidden']],
    ['btnWebCamRetryUpload', ['hidden']], ['btnWebCamCancelUpload', ['hidden']],
    ['btnWebCamDownloadFallback', ['hidden']], ['webCamStatus', []],
    ['countdownOverlay', ['hidden']], ['countdownNum', []], ['countdownSub', []], ['btnCancelCountdown', []],
  ].forEach(([id, cls]) => makeEl(id, cls));

  const docListeners = new Map();
  const winListeners = new Map();
  const storage = new Map();
  const stats = {
    mediaCalls: [],
    recorderCalls: [],
    wakeLockRequests: 0,
    fetchCalls: [],
    analyserConnectedToDest: false,
    streamSourceConnectedToDest: false,
    streamSourceCreated: 0,
    streamSourceDisconnected: 0,
  };

  let curSupported = [...supportedMimes];
  const wsInstances = [];
  const recorderInstances = [];
  const streams = [];
  const activeTimers = new Set();

  class MockWS {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      wsInstances.push(this);
    }
    openNow() {
      this.readyState = 1;
      if (this.onopen) this.onopen();
    }
    send(d) { this.sent.push(JSON.parse(d)); }
    close() { this.readyState = 3; }
    async receiveJson(obj) {
      if (this.onmessage) await this.onmessage({ data: JSON.stringify(obj) });
    }
  }
  MockWS.OPEN = 1;
  MockWS.CLOSING = 2;
  MockWS.CLOSED = 3;

  class MockMediaRecorder {
    constructor(stream, opts = {}) {
      this.stream = stream;
      this.opts = opts;
      this.mimeType = opts.mimeType || 'video/mp4';
      this.state = 'inactive';
      stats.recorderCalls.push(opts);
      recorderInstances.push(this);
    }
    start() { this.state = 'recording'; }
    stop() {
      if (this.state !== 'recording') return;
      this.state = 'inactive';
      if (this.onstop) this.onstop();
    }
    pushChunk(size = 1024, type = 'video/mp4') {
      if (this.ondataavailable) {
        this.ondataavailable({ data: new MockBlob([Buffer.alloc(size)], { type }) });
      }
    }
  }
  MockMediaRecorder.isTypeSupported = (m) => curSupported.includes(m);

  class MockBlob {
    constructor(parts = [], opts = {}) {
      this.parts = parts;
      this.size = parts.reduce((acc, p) => acc + (p?.size || p?.length || 0), 0);
      this.type = opts.type || '';
    }
    slice(start = 0, end = this.size) {
      return new MockBlob([Buffer.alloc(Math.max(0, end - start))], { type: this.type });
    }
  }
  class MockFile extends MockBlob {
    constructor(parts, name, opts = {}) {
      super(parts, opts);
      this.name = name;
      this.lastModified = Date.now();
    }
  }

  const destMarker = { __isDestination: true };
  class MockAudioContext {
    constructor() {
      this.state = 'running';
      this.currentTime = 0;
      this.sampleRate = 48000;
      this.destination = destMarker;
    }
    resume() { return Promise.resolve(); }
    createBuffer() { return {}; }
    createBufferSource() {
      return { connect() {}, disconnect() {}, start() {}, onended: null };
    }
    createOscillator() {
      return {
        type: 'sine',
        frequency: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
        connect() {},
        disconnect() {},
        start() {},
        stop() {},
        onended: null,
      };
    }
    createGain() {
      return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {}, disconnect() {} };
    }
    createMediaStreamSource() {
      stats.streamSourceCreated += 1;
      return {
        connect(target) {
          if (target === destMarker) stats.streamSourceConnectedToDest = true;
        },
        disconnect() {
          stats.streamSourceDisconnected += 1;
        },
      };
    }
    createAnalyser() {
      return {
        fftSize: 256,
        connect(target) {
          if (target === destMarker) stats.analyserConnectedToDest = true;
        },
        disconnect() {},
        getFloatTimeDomainData(buf) { buf.fill(0.2); },
      };
    }
  }

  const doc = {
    visibilityState: 'visible',
    getElementById: (id) => elements.get(id) || null,
    createElement: (tag) => makeEl(`__dyn_${tag}_${Math.random()}`),
    addEventListener: (ev, fn) => {
      if (!docListeners.has(ev)) docListeners.set(ev, []);
      docListeners.get(ev).push(fn);
    },
    dispatch: (ev, payload) => {
      for (const fn of docListeners.get(ev) || []) fn(payload);
    },
  };

  const sandbox = {
    console,
    Math,
    Date,
    Number,
    String,
    Boolean,
    Array,
    Object,
    JSON,
    Promise,
    Error,
    Float32Array,
    Uint8Array,
    URLSearchParams,
    encodeURIComponent,
    performance: { now: () => Date.now() },
    setTimeout: (fn, ms) => {
      const h = setTimeout(() => { activeTimers.delete(h); fn(); }, ms);
      if (h.unref) h.unref();
      activeTimers.add(h);
      return h;
    },
    clearTimeout: (h) => { activeTimers.delete(h); clearTimeout(h); },
    setInterval: (fn, ms) => {
      const h = setInterval(fn, ms);
      if (h.unref) h.unref();
      activeTimers.add(h);
      return h;
    },
    clearInterval: (h) => { activeTimers.delete(h); clearInterval(h); },
    document: doc,
    location: { protocol: 'https:', host: '192.168.1.50:38471', pathname: '/', search: '', hash: '' },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
    },
    navigator: {
      userAgent: 'iPhone Safari',
      wakeLock: {
        request: async () => {
          stats.wakeLockRequests += 1;
          return { addEventListener() {}, release: async () => {} };
        },
      },
      mediaDevices: {
        getSupportedConstraints: () => ({ sampleRate: true }),
        enumerateDevices: async () => [
          { kind: 'videoinput', deviceId: 'back-wide', label: 'Back Camera' },
          { kind: 'videoinput', deviceId: 'back-ultra', label: 'Back Ultra Wide Camera' },
        ],
        getUserMedia: async (constraints) => {
          stats.mediaCalls.push(constraints);
          const vListeners = new Map();
          const vTrack = {
            kind: 'video',
            readyState: 'live',
            stop() { this.readyState = 'ended'; },
            getSettings: () => ({
              width: constraints.video?.width?.ideal || 1920,
              height: constraints.video?.height?.ideal || 1080,
              frameRate: constraints.video?.frameRate?.ideal || 30,
            }),
            getCapabilities: () => ({ zoom: { min: 1, max: 5, step: 0.1 } }),
            applyConstraints: async () => {},
            addEventListener(ev, fn) {
              if (!vListeners.has(ev)) vListeners.set(ev, []);
              vListeners.get(ev).push(fn);
            },
            emit(ev) {
              for (const fn of vListeners.get(ev) || []) fn();
            },
          };
          const aTrack = {
            kind: 'audio',
            readyState: 'live',
            stop() { this.readyState = 'ended'; },
            addEventListener() {},
          };
          const st = {
            vTrack,
            aTrack,
            getTracks: () => [vTrack, aTrack],
            getVideoTracks: () => [vTrack],
            getAudioTracks: () => [aTrack],
          };
          streams.push(st);
          return st;
        },
      },
    },
    WebSocket: MockWS,
    MediaRecorder: MockMediaRecorder,
    AudioContext: MockAudioContext,
    Blob: MockBlob,
    File: MockFile,
    AbortController,
    fetch: async (url, opts = {}) => {
      stats.fetchCalls.push({ url, method: opts.method || 'GET', body: opts.body, headers: opts.headers });
      if (fetchHandler) return fetchHandler(url, opts);
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, uploadId: 'a'.repeat(32), receivedBytes: 0, nextSeq: 0 }),
      };
    },
  };
  sandbox.window = sandbox;
  sandbox.window.history = { replaceState() {} };
  sandbox.window.addEventListener = (ev, fn) => {
    if (!winListeners.has(ev)) winListeners.set(ev, []);
    winListeners.get(ev).push(fn);
  };

  const ctx = vm.createContext(sandbox);
  vm.runInContext(scriptCode, ctx);

  return {
    elements,
    doc,
    stats,
    wsInstances,
    recorderInstances,
    streams,
    setSupportedMimes: (list) => { curSupported = [...list]; },
    evalInPage: (expr) => vm.runInContext(expr, ctx),
    cleanup: () => {
      for (const h of activeTimers) {
        clearTimeout(h);
        clearInterval(h);
      }
      activeTimers.clear();
    },
  };
}

// ============================================================================
// GROUP 1: Issue #16 (MCU MIDI + Fender Studio Pro + UIPI/Same-PID + Dual Worker)
// ============================================================================
async function testGroup1_DawMidiAndWin32() {
  console.log('\n=== [Group 1 / #16] DAW MCU MIDI, Fender Studio Pro Regex & Win32 Hardening ===');

  // 1.1 Fender Studio Pro regex + C2 literal compatibility
  assert.ok(DAW_PROCESS_REGEX_PS.includes('^Studio (?:Pro|One)'), 'C2: literal ^Studio (?:Pro|One) preserved');
  assert.equal(isSupportedDawProcessName('Fender Studio Pro'), true);
  assert.equal(isSupportedDawProcessName('Fender Studio Pro 8'), true);
  assert.equal(isSupportedDawProcessName('Studio Pro'), true);
  assert.equal(isSupportedDawProcessName('Studio One'), true);
  assert.equal(isSupportedDawProcessName('PlugInScanner'), false);
  assert.equal(getDawDisplayName('Fender Studio Pro 8'), 'Studio Pro');

  // 1.2 C# Source gates (D1 C# quote escaping, D2 PS regex escaping, UIPI, Same-PID, WinMM GCHandle)
  assert.ok(WIN32_CSHARP_SOURCE.includes('OpenProcessToken'), 'C# must inspect OpenProcessToken for UIPI');
  assert.ok(WIN32_CSHARP_SOURCE.includes('TokenElevation'), 'C# must check TokenElevation');
  assert.ok(WIN32_CSHARP_SOURCE.includes('IsForegroundSameProcess'), 'C# must allow same-PID floating windows');
  assert.ok(WINMM_MIDI_CSHARP_SOURCE.includes('GCHandle.Alloc'), 'WinMM C# must pin MidiInProc delegate via GCHandle');
  assert.ok(WINMM_MIDI_CSHARP_SOURCE.includes('midiOutShortMsg') && WINMM_MIDI_CSHARP_SOURCE.includes('midiInOpen'));

  // D1 adversarial: C# Console.Out.WriteLine JSON quotes must be escaped inside C# string literal
  const csEmitLine = WINMM_MIDI_CSHARP_SOURCE.split('\n').find((l) => l.includes('Console.Out.WriteLine'));
  assert.ok(csEmitLine && csEmitLine.includes('\\"dwMsg\\"'), `D1: C# source must contain escaped \\"dwMsg\\", got: ${csEmitLine}`);
  assert.ok(!csEmitLine.includes('{"dwMsg":'), `D1: C# source must NOT contain unescaped {"dwMsg":, got: ${csEmitLine}`);

  // D2 adversarial: buildWorkerScript() & buildTriggerHotkeyScript() must contain valid \s+ PS regex (never Fenders+)
  const expectedProRegex = '^(?:Fender\\s+)?Studio\\s+Pro(?:[\\s._-]|$)';
  assert.equal(DAW_PRO_NAME_REGEX_PS, expectedProRegex);
  const workerPs = buildWorkerScript();
  const triggerPs = buildTriggerHotkeyScript('numpad_multiply').script;
  assert.ok(workerPs.includes(expectedProRegex), 'D2: buildWorkerScript() must contain exact DAW_PRO_NAME_REGEX_PS');
  assert.ok(!workerPs.includes('Fenders+'), 'D2: buildWorkerScript() must NOT mangle \\s+ into Fenders+');
  assert.ok(triggerPs.includes(expectedProRegex), 'D2: buildTriggerHotkeyScript() must contain exact DAW_PRO_NAME_REGEX_PS');
  assert.ok(!triggerPs.includes('Fenders+'), 'D2: buildTriggerHotkeyScript() must NOT mangle \\s+ into Fenders+');

  // 1.3 MCU protocol encode/decode
  const recOn = packNoteOn(MCU_NOTE_RECORD, 0x7f);
  const parsedOn = parseMcuMidiMessage(recOn);
  assert.deepEqual(
    { note: parsedOn.note, led: parsedOn.led, active: parsedOn.active },
    { note: 0x5f, led: 'record', active: true }
  );
  const recOff = packNoteOn(MCU_NOTE_RECORD, 0x00);
  assert.equal(parseMcuMidiMessage(recOff).active, false);
  assert.equal(parseMcuMidiMessage(packNoteOn(MCU_NOTE_STOP, 0x7f)).led, 'stop');
  assert.equal(parseMcuMidiMessage(packNoteOn(MCU_NOTE_PLAY, 0x7f)).led, 'play');

  // 1.4 DawTransportController Mock MIDI round-trip, LED timeout warning, & auto fallback
  class MockMidiDriver extends EventEmitter {
    constructor() {
      super();
      this.platformSupported = true;
      this.sent = [];
      this.autoReplyRecordLed = true;
      this.openShouldSucceed = true;
    }
    async listPorts() { return { inputs: ['loopMIDI In'], outputs: ['loopMIDI Out'], platformSupported: true }; }
    async openPorts({ outPort, inPort }) {
      return {
        outConnected: this.openShouldSucceed && Boolean(outPort),
        inConnected: this.openShouldSucceed && Boolean(inPort),
      };
    }
    async sendShortMessage(dwMsg) {
      this.sent.push(dwMsg);
      const p = parseMcuMidiMessage(dwMsg);
      if (p?.led === 'record' && p.active && this.autoReplyRecordLed) {
        setTimeout(() => this.emit('midi-message', packNoteOn(MCU_NOTE_RECORD, 0x7f)), 10);
      }
      return { rc: 0 };
    }
    dispose() {}
  }

  const mockMidi = new MockMidiDriver();
  const hotkeyCalls = [];
  const ctrl = new DawTransportController({
    midiDriver: mockMidi,
    hotkeyTrigger: async (hk) => {
      hotkeyCalls.push(hk);
      return { ok: true, hotkey: hk };
    },
    ledTimeoutMs: 120,
  });

  await ctrl.configure({ mode: 'auto', midiOutPort: 'loopMIDI Out', midiInPort: 'loopMIDI In', stopHotkey: 'numpad_0' });
  const rStart = await ctrl.startRecording();
  assert.equal(rStart.ok, true);
  assert.equal(rStart.transport, 'mcu_midi');
  assert.equal(rStart.ledConfirmed, true);
  assert.equal(rStart.warning, undefined);

  // Stop sends deterministic 0x5D (press + release)
  const sentBeforeStop = mockMidi.sent.length;
  const rStop = await ctrl.stopRecording();
  assert.equal(rStop.ok, true);
  assert.equal(rStop.transport, 'mcu_midi');
  assert.equal((mockMidi.sent[sentBeforeStop] >> 8) & 0x7f, MCU_NOTE_STOP);

  // LED timeout warning when Record Arm is off
  mockMidi.emit('midi-message', packNoteOn(MCU_NOTE_RECORD, 0x00));
  mockMidi.autoReplyRecordLed = false;
  const rTimeout = await ctrl.startRecording();
  assert.equal(rTimeout.ok, true);
  assert.equal(rTimeout.warning, 'mcu_record_led_timeout');

  // Auto fallback to Win32 hotkey when MIDI port unavailable
  mockMidi.openShouldSucceed = false;
  await ctrl.configure({ mode: 'auto', midiOutPort: 'MissingPort', midiInPort: '', recordHotkey: 'numpad_multiply' });
  const rFallback = await ctrl.startRecording();
  assert.equal(rFallback.transport, 'win32_hotkey');
  assert.equal(hotkeyCalls[0], 'numpad_multiply');
  ctrl.dispose();

  if (process.platform === 'win32') {
    const warm = await warmStudioOneHelper();
    assert.equal(warm.warmed, true);
    const ports = await listMidiPorts();
    assert.equal(ports.platformSupported, true);
    assert.equal(ports.error, undefined, `D1: WinMM C# compilation/listPorts must succeed cleanly, got error: ${ports.error}`);
  }
  console.log('  [Group 1] PASSED');
}

// ============================================================================
// GROUP 2: Issue #17 (Unified FSM, Fail-Fast, Rollback, WS clientId 429 Immunity)
// ============================================================================
async function testGroup2_FsmAndWsResilience() {
  console.log('\n=== [Group 2 / #17] Recording FSM, Fail-Fast camReady, Rollback & WS clientId ===');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-v004-g2-'));
  let nextHotkeyResult = { ok: true, dawName: 'Studio Pro' };
  const core = new ToneSyncCore({
    baseDir: tmp,
    httpPort: 0,
    httpsPort: 0,
    maxWsClients: 2,
    hotkeyTrigger: async () => nextHotkeyResult,
  });
  await core.init();

  try {
    const port = core.lan.httpPort;
    const tok = encodeURIComponent(core.lan.pairingToken);
    const origin = `http://127.0.0.1:${port}`;

    // 2.1 Same clientId reconnects 10 times with maxWsClients=2 -> ZERO 429!
    let lastWs = null;
    for (let i = 0; i < 10; i++) {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${tok}&clientId=iphone_main_01`, {
        headers: { Origin: origin },
      });
      await new Promise((r, rej) => { ws.once('open', r); ws.once('error', rej); });
      if (lastWs && lastWs.readyState <= 1) {
        await sleep(15);
      }
      lastWs = ws;
    }
    assert.equal(core.lan.clients.size, 1, 'Same clientId must evict prior socket and keep count at 1');

    // Anonymous client #2 succeeds, anonymous client #3 still gets 429 (C5!)
    const anon2 = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${tok}`, { headers: { Origin: origin } });
    await new Promise((r) => anon2.once('open', r));
    assert.equal(core.lan.clients.size, 2);

    const anon3Status = await new Promise((resolve) => {
      const w = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${tok}`, { headers: { Origin: origin } });
      w.once('unexpected-response', (_req, res) => resolve(res.statusCode));
      w.once('open', () => { w.close(); resolve(200); });
    });
    assert.equal(anon3Status, 429, 'Exceeding maxWsClients for anonymous sockets must still return 429');
    anon2.close();
    await sleep(30);

    // 2.2 camReady: false Fail-Fast
    lastWs.send(JSON.stringify({ type: 'client_status', mode: 'webcam', camReady: false }));
    await sleep(30);
    const failFast = await core.startSession({ origin: 'desktop', countdownSec: 0, waitForCountdown: true });
    assert.equal(failFast.ok, false);
    assert.equal(failFast.reason, 'webcam_not_ready');
    assert.equal(core.recordingState.phase, 'idle');

    // Mark camReady: true -> DAW hard failure (UIPI) must rollback to idle + broadcast recording_error
    lastWs.send(JSON.stringify({ type: 'client_status', mode: 'webcam', camReady: true }));
    await sleep(30);
    const errPromise = new Promise((resolve) => {
      const onMsg = (raw) => {
        const m = JSON.parse(raw.toString());
        if (m.type === 'recording_error') {
          lastWs.off('message', onMsg);
          resolve(m);
        }
      };
      lastWs.on('message', onMsg);
    });
    nextHotkeyResult = { ok: false, reason: 'uipi_elevation_mismatch', message: 'UIPI mismatch' };
    const rbRes = await core.startSession({ origin: 'desktop', countdownSec: 0, waitForCountdown: true });
    assert.equal(rbRes.rolledBack, true);
    assert.equal(core.recordingState.phase, 'idle');
    const errMsg = await errPromise;
    assert.ok(errMsg.message.includes('UIPI'));

    // 2.3 Full happy-path FSM transitions & state_sync payload
    nextHotkeyResult = { ok: true, dawName: 'Studio Pro' };
    const okStart = await core.startSession({ origin: 'desktop', countdownSec: 0, waitForCountdown: true });
    assert.equal(okStart.ok, true);
    assert.equal(core.recordingState.phase, 'recording');

    const syncP = new Promise((resolve) => {
      const onMsg = (raw) => {
        const m = JSON.parse(raw.toString());
        if (m.type === 'state_sync') {
          lastWs.off('message', onMsg);
          resolve(m);
        }
      };
      lastWs.on('message', onMsg);
    });
    lastWs.send(JSON.stringify({ type: 'hello', clientId: 'iphone_main_01', mode: 'webcam', camReady: true }));
    const syncPayload = await syncP;
    assert.equal(syncPayload.phase, 'recording');
    assert.equal(syncPayload.isRecording, true);
    assert.ok(syncPayload.sessionId && syncPayload.takeId && syncPayload.daw);

    const stopRes = await core.stopSession({ origin: 'desktop' });
    assert.equal(stopRes.ok, true);
    assert.equal(core.recordingState.phase, 'idle');
    // Idempotent stop in idle skips DAW stop
    const idleStop = await core.stopSession({ origin: 'desktop' });
    assert.equal(idleStop.alreadyIdle, true);

    lastWs.close();

    // 2.4 D5 adversarial: cancel during async preroll MUST invoke stopRecording() strictly ONCE!
    const prerollTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-v004-d5-'));
    let stopCalls = 0;
    const coreD5 = new ToneSyncCore({ baseDir: prerollTmp, httpPort: 0, httpsPort: 0 });
    await coreD5.init();
    try {
      coreD5.dawController.startRecording = async () => {
        await sleep(80);
        return { ok: true, transport: 'mock' };
      };
      coreD5.dawController.stopRecording = async () => {
        stopCalls += 1;
        return { ok: true, transport: 'mock' };
      };
      const startP = coreD5.startSession({ origin: 'desktop', countdownSec: 0, waitForCountdown: true });
      await sleep(20);
      assert.equal(coreD5.recordingState.phase, 'preroll', 'Must be in preroll while startRecording is awaiting');
      const cancelStopRes = await coreD5.stopSession({ origin: 'desktop' });
      assert.equal(cancelStopRes.cancelledPreroll, true, 'D5: stopSession during preroll must report cancelledPreroll=true');
      const startAfterCancel = await startP;
      assert.equal(startAfterCancel.cancelled, true, 'D5: startSession cancelled during preroll must resolve cancelled=true');
      assert.equal(stopCalls, 1, `D5: stopRecording() must be invoked strictly ONCE on preroll cancel, got ${stopCalls}`);
    } finally {
      await coreD5.shutdown();
      fs.rmSync(prerollTmp, { recursive: true, force: true });
    }
  } finally {
    await core.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log('  [Group 2] PASSED');
}

// ============================================================================
// GROUP 3: Issue #18 (Enhanced Mobile Sandbox: 4K30/1080p60, Codec Priority, Wake Lock, Salvage)
// ============================================================================
async function testGroup3_MobileWebCam4K() {
  console.log('\n=== [Group 3 / #18] Mobile 4K30/1080p60 Presets, Codec Priority, Wake Lock & Salvage ===');
  const sb = bootEnhancedMobileSandbox({
    supportedMimes: [
      'video/mp4;codecs=hvc1.1.6.L150.B0,mp4a.40.2',
      'video/mp4;codecs=avc1.640033,mp4a.40.2',
      'video/mp4',
    ],
  });

  try {
    sb.wsInstances[0].openNow();
    sb.elements.get('tabWebCam').onclick();

    // 4K30 preset negotiation + 48kHz audio constraint when getSupportedConstraints().sampleRate === true
    sb.elements.get('selCamPreset').value = '4k30';
    assert.equal(await sb.evalInPage('initWebCam()'), true);
    const c4k = sb.stats.mediaCalls[sb.stats.mediaCalls.length - 1];
    assert.equal(c4k.video.width.ideal, 3840);
    assert.equal(c4k.video.height.ideal, 2160);
    assert.equal(c4k.video.frameRate.ideal, 30);
    assert.deepEqual({ ...c4k.audio.sampleRate }, { ideal: 48000 });
    assert.ok(sb.stats.wakeLockRequests >= 1, 'Wake Lock must be requested when camera starts');

    // 1080p60 preset negotiation
    sb.elements.get('selCamPreset').value = '1080p60';
    assert.equal(await sb.evalInPage('initWebCam()'), true);
    const c60 = sb.stats.mediaCalls[sb.stats.mediaCalls.length - 1];
    assert.equal(c60.video.width.ideal, 1920);
    assert.equal(c60.video.frameRate.ideal, 60);

    // Default codec priority: avc1.640033 FIRST when chkCamHevc is unchecked
    sb.elements.get('chkCamHevc').checked = false;
    assert.equal(sb.evalInPage('startWebCamRecording({ standalone: false })'), true);
    assert.equal(sb.stats.recorderCalls[0].mimeType, 'video/mp4;codecs=avc1.640033,mp4a.40.2');
    assert.equal(sb.stats.recorderCalls[0].videoBitsPerSecond, 20000000);

    // Simulate track ended interruption -> triggers salvage + mobile_webcam_interrupted!
    sb.recorderInstances[0].pushChunk(2048);
    sb.streams[sb.streams.length - 1].vTrack.emit('ended');
    await sleep(40);
    assert.ok(
      sb.wsInstances[0].sent.some((m) => m.type === 'mobile_webcam_interrupted' && m.reason === 'track_ended'),
      'Track ended during recording must emit mobile_webcam_interrupted'
    );
    const completeCall = sb.stats.fetchCalls.find((f) => f.url.endsWith('/complete'));
    assert.ok(completeCall && JSON.parse(completeCall.body).salvage === true, 'Interrupted stream must complete with salvage=true');

    // HEVC toggle enabled -> selects hvc1 first
    sb.elements.get('chkCamHevc').checked = true;
    assert.equal(await sb.evalInPage('initWebCam()'), true);
    assert.equal(sb.evalInPage('startWebCamRecording({ standalone: true })'), true);
    assert.equal(sb.stats.recorderCalls[1].mimeType, 'video/mp4;codecs=hvc1.1.6.L150.B0,mp4a.40.2');
  } finally {
    sb.cleanup();
  }
  console.log('  [Group 3] PASSED');
}

// ============================================================================
// GROUP 4: Issue #19 (Resumable Uploads, Stream 5s Auto-Commit, Raw Stream Sniffing, Video Watcher)
// ============================================================================
async function testGroup4_UploadEngineAndHotFolder() {
  console.log('\n=== [Group 4 / #19] Resumable Uploads, Stream Auto-Commit, Raw Sniffing & Hot-Folder ===');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-v004-g4-'));
  const sampleWav = path.join(tmp, 'src.wav');
  const sampleMp4 = path.join(tmp, 'src.mp4');
  writeWavFromMono(sampleWav, generateGuitarSignal(2.5, 48000, 7), 48000);
  await generateMp4WithAudio(sampleWav, sampleMp4, 2.5);
  const mp4Buf = fs.readFileSync(sampleMp4);

  const core = new ToneSyncCore({
    baseDir: path.join(tmp, 'core'),
    httpPort: 0,
    httpsPort: 0,
    maxConcurrentUploads: 2,
  });
  await core.init();

  try {
    assert.equal(core.lan.httpServer.requestTimeout, 0, 'HTTP requestTimeout must be disabled (0)');
    assert.equal(core.lan.httpsServer.requestTimeout, 0, 'HTTPS requestTimeout must be disabled (0)');
    assert.equal(fs.readdirSync(core.uploadsDir).length, 0, 'C4: uploadsDir must stay clean on init');

    const port = core.lan.httpPort;
    const tok = core.lan.pairingToken;
    const authHdr = { 'X-ToneSync-Token': tok };

    // 4.1 Resumable chunked upload with fingerprint resume
    const mid = Math.floor(mp4Buf.length / 2);
    const init1 = await httpReq({
      port,
      method: 'POST',
      reqPath: '/api/v1/uploads/init',
      headers: { ...authHdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileName: 'guitar_4k.mp4', totalSize: mp4Buf.length, mode: 'resumable', fingerprint: 'fp_clip_1' }),
    });
    assert.equal(init1.status, 200);
    const uid = init1.json.uploadId;

    const c0 = await httpReq({
      port,
      method: 'PUT',
      reqPath: `/api/v1/uploads/${uid}/chunk?seq=0&offset=0`,
      headers: { ...authHdr, 'Content-Type': 'application/octet-stream' },
      body: mp4Buf.subarray(0, mid),
    });
    assert.equal(c0.status, 200);
    assert.equal(c0.json.receivedBytes, mid);

    // Query status & re-init with same fingerprint -> resumes!
    const stRes = await httpReq({ port, reqPath: `/api/v1/uploads/${uid}/status`, headers: authHdr });
    assert.equal(stRes.json.receivedBytes, mid);
    const initResume = await httpReq({
      port,
      method: 'POST',
      reqPath: '/api/v1/uploads/init',
      headers: { ...authHdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileName: 'guitar_4k.mp4', totalSize: mp4Buf.length, mode: 'resumable', fingerprint: 'fp_clip_1' }),
    });
    assert.equal(initResume.json.uploadId, uid);
    assert.equal(initResume.json.resumed, true);

    const c1 = await httpReq({
      port,
      method: 'PUT',
      reqPath: `/api/v1/uploads/${uid}/chunk?seq=1&offset=${mid}`,
      headers: { ...authHdr, 'Content-Type': 'application/octet-stream' },
      body: mp4Buf.subarray(mid),
    });
    assert.equal(c1.status, 200);

    const done = await httpReq({
      port,
      method: 'POST',
      reqPath: `/api/v1/uploads/${uid}/complete`,
      headers: { ...authHdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({ salvage: false }),
    });
    assert.equal(done.status, 200);
    assert.equal(done.json.ok, true);
    assert.ok(core.store.getActiveTake().videoPath, 'Completed resumable upload must attach video');

    // 4.2 Stream mode server-side auto-commit after endOfStream=1
    const autoCommitEv = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Auto-commit timed out')), 5000);
      const onEv = (ev) => {
        if (ev.type === 'iphone-video-uploaded') {
          clearTimeout(t);
          core.off('event', onEv);
          resolve(ev);
        }
      };
      core.on('event', onEv);
    });
    const sInit = await httpReq({
      port,
      method: 'POST',
      reqPath: '/api/v1/uploads/init',
      headers: { ...authHdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileName: 'stream_take.mp4', mode: 'stream', deferCommitMs: 250 }),
    });
    assert.equal(sInit.status, 200);
    const sUid = sInit.json.uploadId;
    const sc = await httpReq({
      port,
      method: 'PUT',
      reqPath: `/api/v1/uploads/${sUid}/chunk?seq=0&endOfStream=1`,
      headers: { ...authHdr, 'Content-Type': 'application/octet-stream' },
      body: mp4Buf,
    });
    assert.equal(sc.json.autoCommitScheduled, true);
    await autoCommitEv;

    // 4.3 Concurrency cap (maxConcurrentUploads=2 -> 3rd returns 429) & DELETE abort
    const a1 = await httpReq({
      port, method: 'POST', reqPath: '/api/v1/uploads/init',
      headers: { ...authHdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileName: 'c1.mp4', totalSize: 1024 }),
    });
    const a2 = await httpReq({
      port, method: 'POST', reqPath: '/api/v1/uploads/init',
      headers: { ...authHdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileName: 'c2.mp4', totalSize: 1024 }),
    });
    const a3 = await httpReq({
      port, method: 'POST', reqPath: '/api/v1/uploads/init',
      headers: { ...authHdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileName: 'c3.mp4', totalSize: 1024 }),
    });
    assert.equal(a3.status, 429, '3rd concurrent upload must be rejected with 429');
    await httpReq({ port, method: 'DELETE', reqPath: `/api/v1/uploads/${a1.json.uploadId}`, headers: authHdr });
    await httpReq({ port, method: 'DELETE', reqPath: `/api/v1/uploads/${a2.json.uploadId}`, headers: authHdr });

    // 4.4 Shortcuts raw binary stream with magic sniffing (no X-File-Name, application/octet-stream)
    const rawRes = await httpReq({
      port,
      method: 'POST',
      reqPath: '/api/v1/upload-video',
      headers: { ...authHdr, 'Content-Type': 'application/octet-stream', 'Content-Length': mp4Buf.length },
      body: mp4Buf,
    });
    assert.equal(rawRes.status, 200);
    assert.equal(rawRes.json.ext, '.mp4');

    // 4.5 Stale staging GC
    fs.mkdirSync(core.stagingDir, { recursive: true });
    const oldFile = path.join(core.stagingDir, `${'b'.repeat(32)}.part`);
    fs.writeFileSync(oldFile, Buffer.from('stale'));
    const oldTime = new Date(Date.now() - 48 * 3600 * 1000);
    fs.utimesSync(oldFile, oldTime, oldTime);
    const gcRes = await core.lan.uploadEngine.cleanupStaleUploads({ maxAgeMs: 24 * 3600 * 1000 });
    assert.ok(gcRes.removedCount >= 1 && !fs.existsSync(oldFile));

    // 4.6 DirectoryVideoWatcher hot-folder auto-ingest
    const hotDir = path.join(tmp, 'video_hot');
    fs.mkdirSync(hotDir, { recursive: true });
    const vw = new DirectoryVideoWatcher({ pollIntervalMs: 80 });
    vw.configure(hotDir);
    const hotEvP = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('DirectoryVideoWatcher timed out')), 4000);
      vw.once('new-video', (info) => { clearTimeout(t); resolve(info); });
    });
    fs.copyFileSync(sampleMp4, path.join(hotDir, 'usb_drop_4k.mp4'));
    const hotInfo = await hotEvP;
    assert.equal(hotInfo.fileName, 'usb_drop_4k.mp4');
    vw.stop();
  } finally {
    await core.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log('  [Group 4] PASSED');
}

// ============================================================================
// GROUP 5: Issue #20 (Probe Rotation/HDR, HEVC hvc1, ProRes .mov+PCM, Tonemap SDR, SDR Proxy + LRU)
// ============================================================================
async function testGroup5_HdrProResAndProxy() {
  console.log('\n=== [Group 5 / #20] Probe Rotation/HDR, HEVC hvc1, ProRes .mov+PCM & SDR Proxy ===');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-v004-g5-'));
  const wavPath = path.join(tmp, 'g.wav');
  writeWavFromMono(wavPath, generateGuitarSignal(2.0, 48000, 11), 48000);

  const core = new ToneSyncCore({ baseDir: path.join(tmp, 'core'), httpPort: 0, httpsPort: 0 });
  await core.init();

  try {
    // 5.1 Rotation 90° -> displayWidth / displayHeight swapped
    const rotRawMp4 = path.join(tmp, 'rotated_raw.mp4');
    const rotMp4 = path.join(tmp, 'rotated.mp4');
    await runProcess(ffmpegPath, [
      '-y', '-v', 'error',
      '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30:duration=1.5',
      '-i', wavPath,
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
      '-shortest', rotRawMp4,
    ]);
    await runProcess(ffmpegPath, [
      '-y', '-v', 'error',
      '-display_rotation', '90',
      '-i', rotRawMp4,
      '-c', 'copy',
      rotMp4,
    ]);
    const rotMeta = await probeMedia(rotMp4);
    assert.equal(rotMeta.video.rotation, 90);
    assert.equal(rotMeta.video.displayWidth, 180);
    assert.equal(rotMeta.video.displayHeight, 320);

    // 5.2 HEVC copy forces codecTag === 'hvc1'
    const hevcMp4 = path.join(tmp, 'hevc_src.mp4');
    await runProcess(ffmpegPath, [
      '-y', '-v', 'error',
      '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30:duration=1.5',
      '-i', wavPath,
      '-c:v', 'libx265', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
      '-shortest', hevcMp4,
    ]);
    const hevcOut = path.join(tmp, 'hevc_copy_out.mp4');
    await exportAlignedVideo({
      videoPath: hevcMp4,
      audioPath: wavPath,
      offsetMs: 0,
      videoMode: 'copy',
      outputPath: hevcOut,
      irCacheDir: core.irCacheDir,
    });
    const hevcOutMeta = await probeMedia(hevcOut);
    assert.equal(hevcOutMeta.video.codec, 'hevc');
    assert.equal(hevcOutMeta.video.codecTag, 'hvc1', 'HEVC copy export must carry hvc1 tag');

    // 5.3 ProRes .mov auto-routing in ToneSyncCore.exportFinalVideo -> .mov + pcm_s24le (zero transcode!)
    const proresMov = path.join(tmp, 'prores_src.mov');
    await runProcess(ffmpegPath, [
      '-y', '-v', 'error',
      '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30:duration=1.5',
      '-i', wavPath,
      '-c:v', 'prores_ks', '-profile:v', '0', '-pix_fmt', 'yuv422p10le', '-c:a', 'pcm_s16le',
      '-shortest', proresMov,
    ]);
    await core.updateSettings({ autoGenerateSdrProxy: false });
    const tPro = core.createTake('ProResTake');
    await core.attachVideo(proresMov, tPro.id);
    await core.attachRawAudio(wavPath, tPro.id);
    const proResExp = await core.exportFinalVideo(tPro.id, { videoMode: 'copy' });
    assert.ok(proResExp.exportRecord.outputPath.endsWith('.mov'), 'ProRes copy export must auto-select .mov');
    assert.equal(proResExp.exportRecord.videoTranscoded, false, 'ProRes .mov copy must NOT transcode');
    const proOutMeta = await probeMedia(proResExp.exportRecord.outputPath);
    assert.equal(proOutMeta.video.codec, 'prores');
    assert.equal(proOutMeta.audio.codec, 'pcm_s24le');

    // 5.4 10-bit HLG probe + tonemap_sdr export + SDR Proxy generation + /media allowlist + LRU pruning
    const hlgMov = path.join(tmp, 'hlg_10bit.mov');
    await runProcess(ffmpegPath, [
      '-y', '-v', 'error',
      '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30:duration=1.5',
      '-i', wavPath,
      '-c:v', 'libx265', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p10le',
      '-color_primaries', 'bt2020', '-color_trc', 'arib-std-b67', '-colorspace', 'bt2020nc',
      '-tag:v', 'hvc1', '-c:a', 'aac', '-shortest', hlgMov,
    ]);
    const hlgMeta = await probeMedia(hlgMov);
    assert.equal(hlgMeta.video.hdrFormat, 'hlg');
    assert.equal(shouldGenerateProxy(hlgMeta), true);

    const sdrOut = path.join(tmp, 'hlg_tonemapped_sdr.mp4');
    await exportAlignedVideo({
      videoPath: hlgMov,
      audioPath: wavPath,
      offsetMs: 0,
      videoMode: 'trim_encode',
      hdrPolicy: 'tonemap_sdr',
      outputPath: sdrOut,
      irCacheDir: core.irCacheDir,
    });
    const sdrMeta = await probeMedia(sdrOut);
    assert.equal(sdrMeta.video.pixFmt, 'yuv420p');
    assert.equal(sdrMeta.video.hdrFormat, 'sdr');

    const tHlg = core.createTake('HlgTake');
    await core.attachVideo(hlgMov, tHlg.id);
    const withProxy = await core.generateTakeProxy(tHlg.id);
    assert.equal(withProxy.proxyStatus, 'ready');
    assert.ok(fs.existsSync(withProxy.proxyVideoPath));
    const proxyMeta = await probeMedia(withProxy.proxyVideoPath);
    assert.equal(proxyMeta.video.pixFmt, 'yuv420p');
    assert.equal(proxyMeta.video.hdrFormat, 'sdr');
    assert.ok(resolveAllowedMediaPath(core, withProxy.proxyVideoPath), 'security.js must allow proxyVideoPath');

    // LRU pruning
    const lruDir = path.join(tmp, 'lru');
    fs.mkdirSync(lruDir, { recursive: true });
    const fOld = path.join(lruDir, 'proxy_old.mp4');
    const fNew = path.join(lruDir, 'proxy_new.mp4');
    fs.writeFileSync(fOld, Buffer.alloc(600 * 1024));
    fs.writeFileSync(fNew, Buffer.alloc(600 * 1024));
    fs.utimesSync(fOld, new Date(Date.now() - 60000), new Date(Date.now() - 60000));
    const pr = pruneProxyCache(lruDir, 1024 * 1024);
    assert.equal(pr.removedCount, 1);
    assert.equal(fs.existsSync(fOld), false);
    assert.equal(fs.existsSync(fNew), true);
  } finally {
    await core.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log('  [Group 5] PASSED');
}

// ============================================================================
// GROUP 6: Issue #21 (Host Whitelist, No Cookie Writes, Scoped Device Tokens, v1 Control API)
// ============================================================================
async function testGroup6_SecurityAndShortcutsApi() {
  console.log('\n=== [Group 6 / #21] Host Hardening, Device Tokens (SHA-256 + Scope) & v1 API ===');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-v004-g6-'));
  const core = new ToneSyncCore({
    baseDir: tmp,
    httpPort: 0,
    httpsPort: 0,
    hotkeyTrigger: async () => ({ ok: true, dawName: 'Studio Pro' }),
  });
  await core.init();

  try {
    const port = core.lan.httpPort;
    const pairingTok = core.lan.pairingToken;

    // 6.1 Host header restrictions
    const evilHost = await httpReq({ port, reqPath: '/api/health', headers: { Host: `evil.example:${port}` } });
    assert.equal(evilHost.status, 403);
    const pubIpHost = await httpReq({ port, reqPath: '/api/health', headers: { Host: `8.8.8.8:${port}` } });
    assert.equal(pubIpHost.status, 403);

    // 6.2 Cookie-only writes MUST return 401
    const pageRes = await httpReq({ port, reqPath: `/?token=${encodeURIComponent(pairingTok)}` });
    const cookie = String(pageRes.headers['set-cookie'] || '').split(';')[0];
    const cookieStart = await httpReq({
      port, method: 'POST', reqPath: '/api/v1/recording/start',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(cookieStart.status, 401, 'Cookie alone must NEVER authorize POST /api/v1/recording/start');

    const cookieUpload = await httpReq({
      port, method: 'POST', reqPath: '/api/upload-video',
      headers: { Cookie: cookie, 'Content-Type': 'multipart/form-data; boundary=abc' },
      body: '--abc--\r\n',
    });
    assert.equal(cookieUpload.status, 401, 'Cookie alone must NEVER authorize POST /api/upload-video');

    // 6.3 Device tokens: zero plaintext on disk + strict scope separation + instant revocation
    const recTok = core.createDeviceToken({ name: 'Action Button', scopes: ['record:control'] });
    const upTok = core.createDeviceToken({ name: 'Share Sheet', scopes: ['upload:write'] });
    const diskRaw = fs.readFileSync(path.join(core.dataDir, 'lan-tokens.json'), 'utf8');
    assert.ok(!diskRaw.includes(recTok.token), 'Plaintext device token MUST NEVER be written to disk');
    assert.ok(!diskRaw.includes(upTok.token), 'Plaintext device token MUST NEVER be written to disk');

    // record:control token can start recording, blocked (403) on uploads/init
    const recOnUp = await httpReq({
      port, method: 'POST', reqPath: '/api/v1/uploads/init',
      headers: { Authorization: `Bearer ${recTok.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileName: 'x.mp4', totalSize: 100 }),
    });
    assert.equal(recOnUp.status, 403);

    // upload:write token blocked (403) on recording/start
    const upOnRec = await httpReq({
      port, method: 'POST', reqPath: '/api/v1/recording/start',
      headers: { Authorization: `Bearer ${upTok.token}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(upOnRec.status, 403);

    // 6.3b D3 adversarial: device tokens MUST be rejected with 403 on GET / and GET /mobile (zero pairingToken/cookie leak!)
    for (const targetPath of ['/', '/mobile']) {
      for (const devTok of [upTok.token, recTok.token]) {
        const res = await httpReq({
          port,
          reqPath: `${targetPath}?token=${encodeURIComponent(devTok)}`,
        });
        assert.equal(res.status, 403, `D3: device token on GET ${targetPath} must return 403, got ${res.status}`);
        assert.ok(!res.text.includes(pairingTok), `D3: GET ${targetPath} 403 body must never leak pairingToken`);
        assert.equal(res.headers['set-cookie'], undefined, `D3: GET ${targetPath} 403 must never set pairing cookie`);
      }
    }

    // D3 adversarial: upload:write-only token MUST be rejected with 403 on WS /ws upgrade,
    // while record:control token and main pairingToken upgrade cleanly (101)!
    const wsOrigin = `http://127.0.0.1:${port}`;
    const upWsStatus = await new Promise((resolve) => {
      const w = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(upTok.token)}`, {
        headers: { Origin: wsOrigin },
      });
      w.once('unexpected-response', (_req, res) => resolve(res.statusCode));
      w.once('open', () => { w.close(); resolve(101); });
    });
    assert.equal(upWsStatus, 403, `D3: upload:write-only token on WS /ws must return 403, got ${upWsStatus}`);

    const recWsStatus = await new Promise((resolve) => {
      const w = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(recTok.token)}`, {
        headers: { Origin: wsOrigin },
      });
      w.once('unexpected-response', (_req, res) => resolve(res.statusCode));
      w.once('open', () => { w.close(); resolve(101); });
    });
    assert.equal(recWsStatus, 101, `D3: record:control token on WS /ws must succeed (101), got ${recWsStatus}`);

    const pairWsStatus = await new Promise((resolve) => {
      const w = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(pairingTok)}`, {
        headers: { Origin: wsOrigin },
      });
      w.once('unexpected-response', (_req, res) => resolve(res.statusCode));
      w.once('open', () => { w.close(); resolve(101); });
    });
    assert.equal(pairWsStatus, 101, `D3: pairingToken on WS /ws must succeed (101), got ${pairWsStatus}`);

    // GET /api/v1/status & non-blocking start + Idempotency-Key + stop + toggle
    const st1 = await httpReq({ port, reqPath: '/api/v1/status', headers: { Authorization: `Bearer ${recTok.token}` } });
    assert.equal(st1.status, 200);
    assert.equal(st1.json.phase, 'idle');

    const start1 = await httpReq({
      port, method: 'POST', reqPath: '/api/v1/recording/start',
      headers: { Authorization: `Bearer ${recTok.token}`, 'Content-Type': 'application/json', 'Idempotency-Key': 'idem-key-1' },
      body: JSON.stringify({ countdownSec: 0 }),
    });
    assert.equal(start1.status, 200);
    assert.equal(start1.json.isRecording, true);

    // Replay same Idempotency-Key -> cached 200 replay (not 409!)
    const startReplay = await httpReq({
      port, method: 'POST', reqPath: '/api/v1/recording/start',
      headers: { Authorization: `Bearer ${recTok.token}`, 'Content-Type': 'application/json', 'Idempotency-Key': 'idem-key-1' },
      body: JSON.stringify({ countdownSec: 0 }),
    });
    assert.equal(startReplay.status, 200);
    assert.equal(startReplay.json.idempotentReplay, true);

    const stop1 = await httpReq({
      port, method: 'POST', reqPath: '/api/v1/recording/stop',
      headers: { Authorization: `Bearer ${recTok.token}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(stop1.status, 200);
    assert.equal(stop1.json.isRecording, false);

    // Revoke token -> immediate 401
    core.revokeDeviceToken(recTok.record.id);
    const afterRevoke = await httpReq({
      port, method: 'POST', reqPath: '/api/v1/recording/toggle',
      headers: { Authorization: `Bearer ${recTok.token}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(afterRevoke.status, 401);
  } finally {
    await core.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log('  [Group 6] PASSED');
}

// ============================================================================
// GROUP 7: Issue #22 (Symmetric Auto-Align, Anti-Overwrite, Multi-Track, Discarded Skip, 3-Tier Pairing, Batch)
// ============================================================================
async function testGroup7_MultiTakeAndPairing() {
  console.log('\n=== [Group 7 / #22] Symmetric Auto-Align, Multi-Track, NG Skip & 3-Tier Pairing ===');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-v004-g7-'));
  const wavA = path.join(tmp, 'takeA.wav');
  const wavB = path.join(tmp, 'takeB.wav');
  const vidA = path.join(tmp, 'vidA.mp4');
  const vidB = path.join(tmp, 'vidB.mp4');

  writeWavFromMono(wavA, generateGuitarSignal(3.5, 48000, 101), 48000);
  writeWavFromMono(wavB, generateGuitarSignal(3.5, 48000, 202), 48000);
  await generateMp4WithAudio(wavA, vidA, 3.5);
  await generateMp4WithAudio(wavB, vidB, 3.5);

  const core = new ToneSyncCore({
    baseDir: path.join(tmp, 'core'),
    httpPort: 0,
    httpsPort: 0,
    hotkeyTrigger: async () => ({ ok: true }),
  });
  await core.init();

  try {
    // 7.1 Symmetric auto-align: video arrives FIRST, WAV arrives SECOND via watcher -> triggers auto-aligned!
    const tSym = core.store.getActiveTake();
    await core.attachVideo(vidA, tSym.id);
    const alignedEvP = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Symmetric auto-align timed out')), 8000);
      const onEv = (ev) => {
        if (ev.type === 'auto-aligned' && ev.take?.id === tSym.id) {
          clearTimeout(timer);
          core.off('event', onEv);
          resolve(ev);
        }
      };
      core.on('event', onEv);
    });
    core.watcher.emit('new-raw-audio', { path: wavA, fileName: 'takeA.wav', sizeBytes: fs.statSync(wavA).size, mtimeMs: Date.now() });
    const alignedEv = await alignedEvP;
    assert.ok(alignedEv.take.alignment.alignedAt, 'WAV arriving after video must auto-align');

    // Lock tSym -> starting new recording MUST auto-create fresh Take without overwriting tSym
    core.updateAlignment(tSym.id, { locked: true });
    const startRec = await core.startSession({ origin: 'desktop', countdownSec: 0, waitForCountdown: true });
    assert.notEqual(startRec.takeId, tSym.id, 'Locked Take must never be overwritten on new recording');

    // Multi-track capture in same sessionId -> first is rawAudioPath, second queued in candidateRawAudioPaths
    const multi1 = path.join(tmp, 'track_amp.wav');
    const multi2 = path.join(tmp, 'track_di.wav');
    fs.copyFileSync(wavA, multi1);
    fs.copyFileSync(wavB, multi2);
    await core._handleWatchedRawAudio({ path: multi1, fileName: 'track_amp.wav', sizeBytes: fs.statSync(multi1).size, mtimeMs: Date.now() });
    await core._handleWatchedRawAudio({ path: multi2, fileName: 'track_di.wav', sizeBytes: fs.statSync(multi2).size, mtimeMs: Date.now() });
    const multiTake = core.store.getState().takes.find((t) => t.id === startRec.takeId);
    assert.equal(multiTake.rawAudioPath, multi1);
    assert.ok(multiTake.candidateRawAudioPaths.includes(multi2));

    const switched = await core.selectCandidateRawAudio(multiTake.id, multi2);
    assert.equal(switched.rawAudioPath, multi2);
    assert.ok(switched.candidateRawAudioPaths.includes(multi1));
    await core.stopSession({ origin: 'desktop' });

    // 7.2 Discarded session skips WAV arriving inside its window
    const ngNow = Date.now();
    core.store.upsertSession({
      sessionId: 'rec_ng_test',
      takeId: null,
      status: 'discarded',
      startedAtMs: ngNow - 5000,
      stoppedAtMs: ngNow - 1000,
    });
    const skipped = await core._handleWatchedRawAudio({ path: wavB, fileName: 'ng_skip.wav', sizeBytes: 4096, mtimeMs: ngNow });
    assert.equal(skipped, null, 'WAV within discarded session window must be skipped');

    // 7.3 Tier-1 (sessionId), Tier-2 (time/duration), and Tier-3 (500Hz acoustic envelope) pairing
    const t1 = core.createTake('Tier1Take');
    core.store.updateTake(t1.id, (t) => ({ ...t, sessionId: 'sess_tier1_exact' }));
    const r1 = await core._resolveTargetTakeForVideo(vidA, await probeMedia(vidA), { sessionId: 'sess_tier1_exact' });
    assert.equal(r1.takeId, t1.id);
    assert.equal(r1.tier, 1);

    // Tier-3: two unbound takes with identical timestamps/durations, disambiguated strictly by acoustic audio!
    const t3a = core.createTake('Tier3A');
    const t3b = core.createTake('Tier3B');
    await core.attachRawAudio(wavA, t3a.id);
    await core.attachRawAudio(wavB, t3b.id);
    const metaVidB = await probeMedia(vidB);
    metaVidB.capturedAtMs = Date.now() - 500 * 1000; // Far outside Tier-2 60s window -> forces Tier-3 acoustic match
    const r3 = await core._resolveTargetTakeForVideo(vidB, metaVidB);
    assert.equal(r3.takeId, t3b.id, 'Tier-3 500Hz envelope must pair vidB with wavB');
    assert.equal(r3.tier, 3);

    // 7.4 Batch media import
    const batchRes = await core.importMediaBatch([wavA, wavB, vidA, vidB]);
    assert.equal(batchRes.ok, true);
    assert.equal(batchRes.importedAudios.length, 2);
    assert.equal(batchRes.importedVideos.length, 2);
    await core._alignQueue;
  } finally {
    await core.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log('  [Group 7] PASSED');
}

// ============================================================================
// GROUP 8: Issue #23 (avStartSkewMs +45ms, 60ppm Drift Estimation & Comp, AudioEngine Drift, CFR)
// ============================================================================
async function testGroup8_SkewDriftAndCfr() {
  console.log('\n=== [Group 8 / #23] +45ms avStartSkewMs, 60ppm Crystal Drift Comp, AudioEngine & CFR ===');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-v004-g8-'));

  const core = new ToneSyncCore({ baseDir: path.join(tmp, 'core'), httpPort: 0, httpsPort: 0 });
  await core.init();

  try {
    // 8.1 Synthetic .mov with +45ms container audio start_time skew
    const sr = 48000;
    const baseSig = generateGuitarSignal(4.0, sr, 303);
    const dawWav = path.join(tmp, 'skew_daw.wav');
    writeWavFromMono(dawWav, baseSig, sr);

    // Camera audio starts at +0.045s in container: trim first 45ms of baseSig and tag audio with -itsoffset 0.045
    const skewSamples = Math.round(0.045 * sr);
    const camAudioWav = path.join(tmp, 'skew_cam_a.wav');
    writeWavFromMono(camAudioWav, baseSig.subarray(skewSamples), sr);
    const skewedMov = path.join(tmp, 'skewed_45ms.mov');
    await runProcess(ffmpegPath, [
      '-y', '-v', 'error',
      '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30:duration=4',
      '-itsoffset', '0.045', '-i', camAudioWav,
      '-map', '0:v:0', '-map', '1:a:0',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'pcm_s16le',
      skewedMov,
    ]);
    const skewedMeta = await probeMedia(skewedMov);
    assert.ok(skewedMeta.avStartSkewMs > 35 && skewedMeta.avStartSkewMs < 55, `Expected avStartSkewMs ~45ms, got ${skewedMeta.avStartSkewMs}`);

    const tSkew = core.createTake('SkewTake');
    await core.attachVideo(skewedMov, tSkew.id);
    await core.attachRawAudio(dawWav, tSkew.id);
    const alignedSkew = await core.runAutoAlign(tSkew.id);
    // True offset between video frame 0 and dawWav sample 0 is ~0ms!
    assert.ok(Math.abs(alignedSkew.alignment.offsetMs) < 4.0, `Compensated offsetMs should be ~0ms, got ${alignedSkew.alignment.offsetMs}`);

    // 8.2 Synthetic 100s guitar audio with +60 ppm clock drift (6.0ms total drift >= 5.0ms gate)
    const driftSr = 16000;
    const durSec = 100;
    const truePpm = 60;
    const nAud = durSec * driftSr;
    const aud16 = generateGuitarSignal(durSec, driftSr, 404);
    // Build drifted video reference audio: video(t_v) = audio(t_v * (1 - 60e-6)) -> offset(t) = +60e-6 * t
    const vid16 = new Float32Array(nAud);
    const rateFactor = 1 - truePpm * 1e-6;
    for (let i = 0; i < nAud; i++) {
      const srcPos = i * rateFactor;
      const idx = Math.floor(srcPos);
      const frac = srcPos - idx;
      if (idx + 1 < nAud) {
        vid16[i] = aud16[idx] * (1 - frac) + aud16[idx + 1] * frac;
      }
    }
    const driftRes = alignAudioTracks(vid16, aud16, { sampleRate: driftSr });
    assert.equal(driftRes.driftCompEnabled, true, `Expected driftCompEnabled=true, got ${JSON.stringify(driftRes)}`);
    assert.ok(Math.abs(driftRes.driftPpm - truePpm) < 4.0, `Expected driftPpm ~60ppm, got ${driftRes.driftPpm}`);
    assert.ok(driftRes.driftR2 >= 0.85, `Expected driftR2 >= 0.85, got ${driftRes.driftR2}`);

    // Verify FFmpeg drift compensation aligns BOTH start (first 12s) and end (85s..97s) within <3ms!
    const driftDaw48 = path.join(tmp, 'drift_daw.wav');
    const driftVidMp4 = path.join(tmp, 'drift_vid.mp4');
    const driftVidWav = path.join(tmp, 'drift_vid.wav');
    writeWavFromMono(driftDaw48, aud16, driftSr);
    writeWavFromMono(driftVidWav, vid16, driftSr);
    await runProcess(ffmpegPath, [
      '-y', '-v', 'error',
      '-f', 'lavfi', '-i', `color=c=black:s=160x90:r=10:d=${durSec}`,
      '-i', driftVidWav,
      '-map', '0:v:0', '-map', '1:a:0',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '128k', '-shortest', driftVidMp4,
    ]);
    const driftOutMp4 = path.join(tmp, 'drift_out.mp4');
    await exportAlignedVideo({
      videoPath: driftVidMp4,
      audioPath: driftDaw48,
      offsetMs: driftRes.offsetMs,
      driftPpm: driftRes.driftPpm,
      videoMode: 'copy',
      outputPath: driftOutMp4,
      irCacheDir: core.irCacheDir,
    });
    const outPcm = await extractMonoPcm(driftOutMp4, driftSr);
    const startCheck = alignAudioTracks(vid16.subarray(0, 12 * driftSr), outPcm.subarray(0, 12 * driftSr), { sampleRate: driftSr, estimateDrift: false });
    const endStart = 85 * driftSr;
    const endCheck = alignAudioTracks(vid16.subarray(endStart, 97 * driftSr), outPcm.subarray(endStart, 97 * driftSr), { sampleRate: driftSr, estimateDrift: false });
    assert.ok(Math.abs(startCheck.offsetMs) < 3.0, `Start residual after drift comp too large: ${startCheck.offsetMs}ms`);
    assert.ok(Math.abs(endCheck.offsetMs) < 3.0, `End residual after drift comp too large: ${endCheck.offsetMs}ms`);

    // 8.3 SyncAudioEngine.setDriftPpm real-time playbackRate check
    const mockVideo = { playbackRate: 1.0, currentTime: 0, paused: true, ended: false, muted: true, volume: 0 };
    const engine = new SyncAudioEngine(mockVideo);
    assert.equal(engine._getPlaybackRate(), 1.0);
    engine.setDriftPpm(60);
    assert.ok(Math.abs(engine._getPlaybackRate() - (1 - 60e-6)) < 1e-9);
    engine.setDriftPpm(0);
    assert.equal(engine._getPlaybackRate(), 1.0);

    // 8.4 CFR normalization export
    const cfrOut = path.join(tmp, 'cfr_out.mp4');
    const cfrExp = await exportAlignedVideo({
      videoPath: skewedMov,
      audioPath: dawWav,
      offsetMs: 0,
      videoMode: 'copy',
      cfrNormalize: true,
      outputPath: cfrOut,
      irCacheDir: core.irCacheDir,
    });
    assert.equal(cfrExp.cfrNormalized, true);
    const cfrMeta = await probeMedia(cfrOut);
    assert.equal(cfrMeta.video.isVfrSuspected, false);
  } finally {
    await core.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log('  [Group 8] PASSED');
}

// ============================================================================
// GROUP 9: Issue #24 (Bluetooth HID, Fullscreen Tally, Isolated AnalyserNode, 5s Safe NG Discard)
// ============================================================================
async function testGroup9_HandsFreeTallyAndSafeNg() {
  console.log('\n=== [Group 9 / #24] Bluetooth HID, Tally, AnalyserNode Isolation & Safe NG Restart ===');
  const sb = bootEnhancedMobileSandbox();
  try {
    const ws = sb.wsInstances[0];
    ws.openNow();

    // Bluetooth HID PageDown starts recording; Escape triggers NG restart
    sb.doc.dispatch('keydown', { code: 'PageDown', target: { tagName: 'BODY' }, preventDefault() {} });
    assert.equal(ws.sent[ws.sent.length - 1].type, 'mobile_request_start');

    // Full-screen Tally overlay toggles cleanly
    sb.elements.get('btnOpenTally').onclick();
    assert.equal(sb.elements.get('tallyOverlay').classList.contains('hidden'), false);
    await ws.receiveJson({ type: 'state_sync', phase: 'recording', isRecording: true, daw: { running: true, recordLed: true } });
    assert.equal(sb.elements.get('tallyOverlay').classList.contains('recording'), true);
    assert.equal(sb.elements.get('tallyDawBadge').textContent, 'DAW REC LED');

    sb.doc.dispatch('keydown', { code: 'Escape', target: { tagName: 'BODY' }, preventDefault() {} });
    assert.equal(ws.sent[ws.sent.length - 1].type, 'mobile_request_discard_restart');

    // AnalyserNode MUST NEVER connect to ctx.destination, and rebuilding stream MUST disconnect previous source!
    await sb.evalInPage('initWebCam()');
    assert.equal(sb.stats.streamSourceCreated, 1);
    assert.equal(sb.stats.analyserConnectedToDest, false, 'AnalyserNode must NEVER connect to ctx.destination');
    assert.equal(sb.stats.streamSourceConnectedToDest, false, 'MediaStreamAudioSourceNode must NEVER connect to ctx.destination');
    await sb.evalInPage('initWebCam()');
    assert.equal(sb.stats.streamSourceCreated, 2);
    assert.equal(sb.stats.streamSourceDisconnected, 1, 'Previous MediaStreamAudioSourceNode must be disconnected before rebuild');

    // D4 adversarial: Normal synced WebCam stop MUST send PUT ...&endOfStream=1 WITHOUT calling POST /complete immediately
    sb.stats.fetchCalls.length = 0;
    ws.sent.length = 0;
    assert.equal(sb.evalInPage('startWebCamRecording({ standalone: false })'), true);
    sb.recorderInstances[sb.recorderInstances.length - 1].pushChunk(2048);
    await ws.receiveJson({ type: 'sync_stop', discard: false });
    await sleep(40);
    const syncedEos = sb.stats.fetchCalls.find((f) => f.method === 'PUT' && f.url.includes('endOfStream=1'));
    const syncedComplete = sb.stats.fetchCalls.find((f) => f.method === 'POST' && f.url.endsWith('/complete'));
    assert.ok(syncedEos, 'D4: normal synced stop must send PUT ...&endOfStream=1');
    assert.equal(syncedComplete, undefined, 'D4: normal synced stop must NOT immediately call POST /complete (defer to 5s NG window)');
    assert.equal(sb.elements.get('webCamNgRow').classList.contains('hidden'), false, 'D4: 5s NG button must be visible');

    // Clicking NG within 5s sends mobile_request_discard_restart with the staged uploadId!
    sb.elements.get('btnWebCamNgRestart').onclick();
    const ngMsg = ws.sent.find((m) => m.type === 'mobile_request_discard_restart');
    assert.ok(ngMsg && ngMsg.uploadId === 'a'.repeat(32), `D4: NG click must send staged uploadId, got ${JSON.stringify(ngMsg)}`);

    // D4 adversarial: Standalone offline WebCam recording MUST STILL call POST /complete immediately!
    sb.stats.fetchCalls.length = 0;
    assert.equal(sb.evalInPage('startWebCamRecording({ standalone: true })'), true);
    const standRec = sb.recorderInstances[sb.recorderInstances.length - 1];
    standRec.pushChunk(2048);
    standRec.stop();
    await sleep(40);
    const standComplete = sb.stats.fetchCalls.find((f) => f.method === 'POST' && f.url.endsWith('/complete'));
    assert.ok(standComplete && JSON.parse(standComplete.body).salvage === false, 'D4: standalone stop must immediately call POST /complete');
  } finally {
    sb.cleanup();
  }

  // Safe NG discard & restart in ToneSyncCore: cleans staged upload, marks session discarded, NEVER sends Ctrl+Z!
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-v004-g9-'));
  const sentHotkeys = [];
  const core = new ToneSyncCore({
    baseDir: tmp,
    httpPort: 0,
    httpsPort: 0,
    hotkeyTrigger: async (hk) => {
      sentHotkeys.push(hk);
      return { ok: true, hotkey: hk };
    },
  });
  await core.init();
  try {
    await core.startSession({ origin: 'desktop', countdownSec: 0, waitForCountdown: true });
    const prevSessId = core.recordingState.sessionId;
    const initUp = await core.lan.uploadEngine.initUpload({ fileName: 'ng_stream.mp4', mode: 'stream' });
    const res = await core.discardAndRestartRecording({ origin: 'desktop', uploadId: initUp.uploadId, countdownSec: 0 });
    assert.equal(res.ok, true);
    assert.equal(core.store.getSession(prevSessId).status, 'discarded');
    assert.equal(core.lan.uploadEngine.sessions.has(initUp.uploadId), false, 'NG discard must remove staged upload');
    assert.ok(!sentHotkeys.some((k) => String(k).toLowerCase().includes('z')), 'NG discard must NEVER send Ctrl+Z to DAW');
    await core.stopSession({ origin: 'desktop' });
  } finally {
    await core.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log('  [Group 9] PASSED');
}

// ============================================================================
// GROUP 10: Issue #25 (Virtual NIC Filtering, mDNS Zero-Token Packets, Two-Tier Root CA + TLS Verify)
// ============================================================================
async function testGroup10_NicMdnsAndLocalPki() {
  console.log('\n=== [Group 10 / #25] Virtual NIC Filtering, mDNS Packets & Two-Tier Local Root CA ===');

  // 10.1 Virtual proxy NIC filtering
  const ranked = listLanIpv4Addresses({
    'Clash Meta TUN': [{ family: 'IPv4', internal: false, address: '198.18.0.1' }],
    'WireGuard Tunnel': [{ family: 'IPv4', internal: false, address: '10.66.66.2' }],
    'ZeroTier One': [{ family: 'IPv4', internal: false, address: '10.147.20.5' }],
    'Wi-Fi': [{ family: 'IPv4', internal: false, address: '192.168.1.42' }],
  });
  assert.equal(ranked[0].address, '192.168.1.42', 'Physical Wi-Fi must outrank Clash/WireGuard/ZeroTier');
  assert.equal(scoreLanInterface('Clash', '198.18.0.1').isVirtual, true);
  assert.equal(scoreLanInterface('wg0', '10.0.0.2').isVirtual, true);
  assert.equal(scoreLanInterface('ZeroTier', '172.25.0.2').isVirtual, true);

  // 10.2 mDNS packet build/parse & zero token leakage
  const pkt = buildMdnsResponsePacket({
    hostLabel: 'Studio-PC',
    instanceName: 'camera2studio-pc',
    ip: '192.168.1.42',
    httpPort: 38470,
    httpsPort: 38471,
  });
  const parsed = parseMdnsPacket(pkt);
  assert.equal(parsed.isResponse, true);
  assert.ok(parsed.answers.some((a) => a.name === 'studio-pc.local' && a.data === '192.168.1.42'));
  assert.ok(parsed.answers.some((a) => a.name === SERVICE_TYPE));
  const txtAns = parsed.answers.find((a) => Array.isArray(a.data));
  assert.ok(txtAns && !txtAns.data.join(' ').toLowerCase().includes('token'), 'mDNS TXT must NEVER contain token');

  // 10.3 Two-tier local Root CA: 0o600, X509.verify, GET /api/ca.cer, tls.connect({ ca }), .local SAN, resetLocalCa
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-v004-g10-'));
  const lan = new LanCompanionServer({
    uploadsDir: path.join(tmp, 'uploads'),
    stagingDir: path.join(tmp, 'staging'),
    certDir: path.join(tmp, 'certs'),
    httpPort: 0,
    httpsPort: 0,
    mdnsHostLabel: 'guitar-rig',
  });
  await lan.start();

  try {
    const caKeyStat = fs.statSync(path.join(tmp, 'certs', 'ca-key.pem'));
    if (process.platform !== 'win32') {
      assert.equal(caKeyStat.mode & 0o777, 0o600, 'ca-key.pem must have mode 0o600');
    }

    const caInfo = getCaInfo(path.join(tmp, 'certs'));
    assert.equal(caInfo.exists, true);
    const caX509 = new crypto.X509Certificate(caInfo.caCertPem);
    const leafX509 = new crypto.X509Certificate(lan.activeCertPem);
    assert.equal(caX509.ca, true);
    assert.equal(leafX509.ca, false);
    assert.equal(leafX509.verify(caX509.publicKey), true, 'Leaf cert must verify against Local Root CA');
    assert.ok(extractSanDnsFromX509(leafX509).has('guitar-rig.local'), 'Leaf cert SAN must include .local hostname');

    // GET /api/ca.cer
    const cerRes = await httpReq({
      port: lan.httpPort,
      reqPath: `/api/ca.cer?token=${encodeURIComponent(lan.pairingToken)}`,
    });
    assert.equal(cerRes.status, 200);
    assert.equal(cerRes.headers['content-type'], 'application/pkix-cert');
    assert.ok(cerRes.buf.length > 200);

    // Strict TLS verification using Local Root CA succeeds!
    const tlsOk = await new Promise((resolve, reject) => {
      const sock = tls.connect(
        {
          host: '127.0.0.1',
          port: lan.httpsPort,
          ca: caInfo.caCertPem,
          rejectUnauthorized: true,
        },
        () => {
          const auth = sock.authorized;
          sock.end();
          resolve(auth);
        }
      );
      sock.on('error', reject);
    });
    assert.equal(tlsOk, true, 'tls.connect({ ca, rejectUnauthorized: true }) must succeed against Local Root CA');

    // resetLocalCa rotates CA fingerprint
    const oldFp = caInfo.fingerprintSha256;
    const resetRes = await lan.resetLocalCa();
    assert.equal(resetRes.ok, true);
    assert.notEqual(resetRes.caFingerprintSha256, oldFp, 'resetLocalCa() must rotate CA certificate');
  } finally {
    await lan.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log('  [Group 10] PASSED');
}

// ============================================================================
// GROUP 11: Issue #26 (12KB BWF/iXML WAV, RF64 ds64, AIFF/FLAC, Depth-2 Scan, Song-Dir Consistency)
// ============================================================================
async function testGroup11_ContainerHeadersAndWatcher() {
  console.log('\n=== [Group 11 / #26] BWF/iXML (>4KB), RF64 ds64, AIFF/FLAC, Depth-2 Scan & Song Consistency ===');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-v004-g11-'));

  try {
    // 11.1 Broadcast WAV with 12 KB iXML + PAD chunk BEFORE data
    const makeBwfWav = (truncateData = false) => {
      const ixmlBody = Buffer.alloc(12 * 1024, 0x20);
      const fmtBody = Buffer.alloc(16);
      fmtBody.writeUInt16LE(1, 0); fmtBody.writeUInt16LE(2, 2); fmtBody.writeUInt32LE(48000, 4);
      const dataDeclared = 4096;
      const dataActual = truncateData ? 512 : dataDeclared;
      const riffSize = 4 + (8 + ixmlBody.length) + (8 + fmtBody.length) + (8 + dataDeclared);
      const parts = [
        Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'),
        Buffer.from('iXML'), Buffer.alloc(4), ixmlBody,
        Buffer.from('fmt '), Buffer.alloc(4), fmtBody,
        Buffer.from('data'), Buffer.alloc(4), Buffer.alloc(dataActual, 0x11),
      ];
      parts[1].writeUInt32LE(riffSize, 0);
      parts[4].writeUInt32LE(ixmlBody.length, 0);
      parts[7].writeUInt32LE(fmtBody.length, 0);
      parts[10].writeUInt32LE(dataDeclared, 0);
      return Buffer.concat(parts);
    };
    const bwfOk = path.join(tmp, 'bwf_ok.wav');
    const bwfTrunc = path.join(tmp, 'bwf_trunc.wav');
    fs.writeFileSync(bwfOk, makeBwfWav(false));
    fs.writeFileSync(bwfTrunc, makeBwfWav(true));
    assert.equal(checkAudioHeaderComplete(bwfOk, fs.statSync(bwfOk).size), true, '12KB iXML BWF complete must return true');
    assert.equal(checkAudioHeaderComplete(bwfTrunc, fs.statSync(bwfTrunc).size), false, '12KB iXML BWF truncated must return false');

    // 11.2 RF64 WAV with ds64 validation
    const makeRf64 = ({ riff64, data64 }) => {
      const ds64 = Buffer.alloc(28);
      ds64.writeBigUInt64LE(BigInt(riff64), 0);
      ds64.writeBigUInt64LE(BigInt(data64), 8);
      const fmt = Buffer.alloc(16);
      const dataPayload = Buffer.alloc(2048, 0x22);
      const parts = [
        Buffer.from('RF64'), Buffer.from([0xff, 0xff, 0xff, 0xff]), Buffer.from('WAVE'),
        Buffer.from('ds64'), Buffer.alloc(4), ds64,
        Buffer.from('fmt '), Buffer.alloc(4), fmt,
        Buffer.from('data'), Buffer.from([0xff, 0xff, 0xff, 0xff]), dataPayload,
      ];
      parts[4].writeUInt32LE(ds64.length, 0);
      parts[7].writeUInt32LE(fmt.length, 0);
      return Buffer.concat(parts);
    };
    const rf64Unflushed = path.join(tmp, 'rf64_zero.wav');
    fs.writeFileSync(rf64Unflushed, makeRf64({ riff64: 0, data64: 0 }));
    assert.equal(checkAudioHeaderComplete(rf64Unflushed, fs.statSync(rf64Unflushed).size), false);

    const rf64ValidBuf = makeRf64({ riff64: 4 + (8 + 28) + (8 + 16) + (8 + 2048), data64: 2048 });
    const rf64Valid = path.join(tmp, 'rf64_ok.wav');
    fs.writeFileSync(rf64Valid, rf64ValidBuf);
    assert.equal(checkAudioHeaderComplete(rf64Valid, rf64ValidBuf.length), true);

    // 11.3 AIFF & FLAC checks
    const aiffOk = path.join(tmp, 'clip.aiff');
    const aiffBuf = Buffer.alloc(64, 0x10);
    aiffBuf.write('FORM', 0, 'ascii');
    aiffBuf.writeUInt32BE(56, 4);
    aiffBuf.write('AIFF', 8, 'ascii');
    fs.writeFileSync(aiffOk, aiffBuf);
    assert.equal(checkAudioHeaderComplete(aiffOk, aiffBuf.length), true);
    assert.equal(checkAudioHeaderComplete(aiffOk, 20), false);

    const flacOk = path.join(tmp, 'clip.flac');
    const flacBuf = Buffer.alloc(64, 0x10);
    flacBuf.write('fLaC', 0, 'ascii');
    flacBuf[4] = 0x80; flacBuf[5] = 0; flacBuf[6] = 0; flacBuf[7] = 34;
    fs.writeFileSync(flacOk, flacBuf);
    assert.equal(checkAudioHeaderComplete(flacOk, flacBuf.length), true);
    const flacBad = path.join(tmp, 'bad.flac');
    fs.writeFileSync(flacBad, Buffer.from('fLaC\x7f\x00\x00\x22' + '0'.repeat(40)));
    assert.equal(checkAudioHeaderComplete(flacBad, 48), false);

    // 11.4 Controlled depth-2 scan skipping Cache & *.peak
    const songDir = path.join(tmp, 'BluesSong');
    const mediaDir = path.join(songDir, 'Media');
    const trackSub = path.join(mediaDir, 'GuitarLead');
    const cacheSub = path.join(mediaDir, 'Cache');
    fs.mkdirSync(trackSub, { recursive: true });
    fs.mkdirSync(cacheSub, { recursive: true });

    const watcher = new DirectoryAudioWatcher({ pollIntervalMs: 60 });
    watcher.configure({ songDir, roundTripDir: null });
    const captured = [];
    watcher.on('new-raw-audio', (info) => captured.push(info.fileName));

    const validWav = encodeStereoWav32Float(new Float32Array(2400), new Float32Array(2400), 48000);
    fs.writeFileSync(path.join(cacheSub, 'cache_ignore.wav'), validWav);
    fs.writeFileSync(path.join(mediaDir, 'ignored.wav.peak'), validWav);
    fs.writeFileSync(path.join(trackSub, 'nested_guitar.wav'), validWav);
    const deadline = Date.now() + 6000;
    while (captured.length === 0 && Date.now() < deadline) {
      await sleep(80);
    }
    await sleep(160);
    watcher.stop();
    assert.deepEqual(captured, ['nested_guitar.wav'], 'Must scan depth-2 Track subdir and skip Cache/ & *.peak');

    // 11.5 checkSongDirTitleConsistency
    const cMatch = checkSongDirTitleConsistency(songDir, 'Fender Studio Pro 8 - BluesSong.song');
    assert.equal(cMatch.consistent, true);
    const cMismatch = checkSongDirTitleConsistency(songDir, 'Studio Pro - MetalRiff_2026.song');
    assert.equal(cMismatch.consistent, false);
    assert.ok(cMismatch.message && cMismatch.message.includes('MetalRiff_2026'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log('  [Group 11] PASSED');
}

// ============================================================================
// GROUP 12: Issue #27 (Blackmagic Camera Adapter PoC + FSM Rollback + iOS RFC Doc)
// ============================================================================
async function testGroup12_ExternalCameraAndRfc() {
  console.log('\n=== [Group 12 / #27] Blackmagic Camera Adapter PoC, FSM Integration & iOS RFC ===');
  const requests = [];
  let failStart = false;
  const mockReq = async (req) => {
    requests.push(req);
    if (req.method === 'GET') {
      return { status: 200, json: { recording: false } };
    }
    if (req.method === 'PUT' && req.body?.recording === true && failStart) {
      return { status: 500, json: { error: 'camera busy' } };
    }
    return { status: 204, json: null };
  };

  // 12.1 Direct adapter verification
  const bmd = new BlackmagicCameraAdapter({ host: '192.168.1.90', requestFn: mockReq });
  assert.equal(bmd.supportsDirectPull, false);
  assert.equal((await bmd.probe()).ok, true);
  assert.equal((await bmd.startRecording({ clipName: 'Take01' })).ok, true);
  assert.ok(requests.some((r) => r.url.includes('/control/api/v1/transports/0/record') && r.body?.recording === true));
  assert.equal((await bmd.stopRecording()).ok, true);

  // 12.2 ExternalCameraManager inside ToneSyncCore FSM (happy path + failure rollback)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-v004-g12-'));
  const dawActions = [];
  const core = new ToneSyncCore({
    baseDir: tmp,
    httpPort: 0,
    httpsPort: 0,
    externalCameraRequestFn: mockReq,
    hotkeyTrigger: async (hk) => {
      dawActions.push(hk);
      return { ok: true, hotkey: hk };
    },
  });
  await core.init();

  try {
    await core.updateSettings({ externalCameraType: 'blackmagic_rest', externalCameraHost: '192.168.1.90' });
    const pRes = await core.probeExternalCamera();
    assert.equal(pRes.ok, true);

    const sOk = await core.startSession({ origin: 'desktop', countdownSec: 0, waitForCountdown: true });
    assert.equal(sOk.ok, true);
    assert.equal(sOk.externalCamera.ok, true);
    await core.stopSession({ origin: 'desktop' });

    // Failure rollback: Blackmagic returns 500 on start -> FSM stops DAW and rolls back to idle!
    failStart = true;
    const dawCountBefore = dawActions.length;
    const sFail = await core.startSession({ origin: 'desktop', countdownSec: 0, waitForCountdown: true });
    assert.equal(sFail.rolledBack, true);
    assert.equal(core.recordingState.phase, 'idle');
    assert.ok(dawActions.length >= dawCountBefore + 2, 'Rollback must stop DAW after external camera failure');
  } finally {
    await core.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // 12.3 Native iOS Companion App RFC document verification
  const rfcPath = path.join(REPO_ROOT, 'docs', 'IOS_COMPANION_RFC.md');
  assert.ok(fs.existsSync(rfcPath), 'docs/IOS_COMPANION_RFC.md must exist');
  const rfcText = fs.readFileSync(rfcPath, 'utf8');
  assert.ok(rfcText.includes('AVFoundation') && rfcText.includes('_tonesync._tcp.local') && rfcText.includes('/api/v1/uploads/'));

  console.log('  [Group 12] PASSED');
}

async function main() {
  await testGroup1_DawMidiAndWin32();
  await testGroup2_FsmAndWsResilience();
  await testGroup3_MobileWebCam4K();
  await testGroup4_UploadEngineAndHotFolder();
  await testGroup5_HdrProResAndProxy();
  await testGroup6_SecurityAndShortcutsApi();
  await testGroup7_MultiTakeAndPairing();
  await testGroup8_SkewDriftAndCfr();
  await testGroup9_HandsFreeTallyAndSafeNg();
  await testGroup10_NicMdnsAndLocalPki();
  await testGroup11_ContainerHeadersAndWatcher();
  await testGroup12_ExternalCameraAndRfc();

  console.log('\n============================================================');
  console.log('ALL 12 v0.0.4 REGRESSION TEST GROUPS (#16–#27) PASSED 100%!');
  console.log('============================================================\n');
}

main().catch((err) => {
  console.error('\nv0.0.4 REGRESSION SUITE FAILED:', err);
  process.exit(1);
});
