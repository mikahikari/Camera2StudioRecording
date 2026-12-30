import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Module from 'node:module';
import { fileURLToPath } from 'node:url';

import { WaveformDeck } from '../renderer/waveformCanvas.js';
import {
  fmtTime,
  getFileExtension,
  resolveDroppedFilePath,
  getEffectiveTrimEnd,
  validateTrimUpdate,
  initApp,
} from '../renderer/app.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createMockClassList() {
  const set = new Set();
  return {
    add: (...cls) => cls.forEach((c) => set.add(c)),
    remove: (...cls) => cls.forEach((c) => set.delete(c)),
    contains: (c) => set.has(c),
    toggle: (c, force) => {
      if (force === undefined) {
        if (set.has(c)) {
          set.delete(c);
          return false;
        }
        set.add(c);
        return true;
      }
      if (force) set.add(c);
      else set.delete(c);
      return Boolean(force);
    },
    toString: () => Array.from(set).join(' '),
  };
}

function createMockCanvas({ width = 1000, height = 146 } = {}) {
  const listeners = new Map();
  const drawnTexts = [];
  const filledRects = [];
  const capturedPointers = new Set();

  const ctx = {
    strokeStyle: '',
    fillStyle: '',
    lineWidth: 1,
    font: '',
    textBaseline: '',
    clearRect: () => {
      drawnTexts.length = 0;
      filledRects.length = 0;
    },
    fillRect: (x, y, w, h) => {
      filledRects.push({ x, y, w, h, fillStyle: ctx.fillStyle });
    },
    beginPath: () => {},
    moveTo: () => {},
    lineTo: () => {},
    stroke: () => {},
    fillText: (text, x, y) => {
      drawnTexts.push({ text, x, y });
    },
  };

  const canvas = {
    width,
    height,
    getContext: () => ctx,
    getBoundingClientRect: () => ({ left: 0, top: 0, width, height }),
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener: (type, fn) => {
      const list = listeners.get(type) || [];
      listeners.set(type, list.filter((f) => f !== fn));
    },
    setPointerCapture: (id) => capturedPointers.add(id),
    releasePointerCapture: (id) => capturedPointers.delete(id),
    dispatch: (type, ev = {}) => {
      const list = listeners.get(type) || [];
      for (const fn of list) fn(ev);
    },
    hasListener: (type) => (listeners.get(type) || []).length > 0,
    drawnTexts,
    filledRects,
    capturedPointers,
  };
  return canvas;
}

function createMockElement(tagName, id = '', attrs = {}) {
  const listeners = new Map();
  const children = [];
  const attributes = new Map();
  const el = {
    tagName: tagName.toUpperCase(),
    id,
    className: '',
    classList: createMockClassList(),
    dataset: { ...(attrs.dataset || {}) },
    style: {},
    textContent: '',
    value: attrs.value ?? '',
    checked: Boolean(attrs.checked),
    disabled: false,
    selected: false,
    children,
    parentNode: null,
    onclick: null,
    onchange: null,
    oninput: null,
    get options() {
      return children;
    },
    set innerHTML(val) {
      this._innerHTML = String(val);
      if (val === '') {
        for (const c of children) c.parentNode = null;
        children.length = 0;
      }
    },
    get innerHTML() {
      return this._innerHTML || '';
    },
    appendChild(child) {
      child.parentNode = el;
      children.push(child);
      return child;
    },
    contains(node) {
      if (!node) return false;
      if (node === el) return true;
      for (const c of children) {
        if (c === node || (typeof c.contains === 'function' && c.contains(node))) return true;
      }
      return false;
    },
    setAttribute(k, v) {
      attributes.set(k, String(v));
      if (k === 'src') el._src = String(v);
    },
    removeAttribute(k) {
      attributes.delete(k);
      if (k === 'src') el._src = '';
    },
    getAttribute(k) {
      return attributes.has(k) ? attributes.get(k) : null;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type) || [];
      listeners.set(type, list.filter((f) => f !== fn));
    },
    dispatch(type, ev = {}) {
      let defaultPrevented = false;
      const eventObj = {
        target: el,
        preventDefault: () => {
          defaultPrevented = true;
        },
        get defaultPrevented() {
          return defaultPrevented;
        },
        ...ev,
      };
      const list = listeners.get(type) || [];
      for (const fn of list) fn(eventObj);
      return eventObj;
    },
  };

  if (tagName.toLowerCase() === 'video') {
    el._src = '';
    el.currentTime = 0;
    el.duration = NaN;
    el.loadCalls = 0;
    el.pauseCalls = 0;
    el.playCalls = 0;
    Object.defineProperty(el, 'src', {
      get: () => el._src,
      set: (v) => {
        el._src = v ? String(v) : '';
      },
    });
    el.load = () => {
      el.loadCalls += 1;
      el.currentTime = 0;
    };
    el.pause = () => {
      el.pauseCalls += 1;
    };
    el.play = async () => {
      el.playCalls += 1;
    };
  }
  return el;
}

function createMockEnvironment() {
  const byId = new Map();
  const selectorMap = new Map();
  const docListeners = new Map();
  const winListeners = new Map();

  const register = (id, tag = 'div', attrs = {}) => {
    const el = createMockElement(tag, id, attrs);
    byId.set(id, el);
    return el;
  };

  // All IDs referenced by renderer/app.js
  const videoEl = register('videoPlayer', 'video');
  const dropZone = register('dropZone', 'div');
  const videoFrame = createMockElement('div', 'videoFrame');
  const videoEmpty = register('videoEmpty', 'div');
  dropZone.appendChild(videoFrame);
  videoFrame.appendChild(videoEmpty);

  const canvasEl = createMockCanvas({ width: 1000, height: 146 });
  byId.set('waveformCanvas', canvasEl);

  const ids = [
    ['toast', 'div'],
    ['timecodeDisplay', 'span'],
    ['btnPlayToggle', 'button'],
    ['btnJumpStart', 'button'],
    ['takeSelect', 'select'],
    ['btnNewTake', 'button'],
    ['btnDeleteTake', 'button'],
    ['btnStudioOneStatus', 'button'],
    ['ledStudioOne', 'span'],
    ['txtStudioOne', 'span'],
    ['ledPhone', 'span'],
    ['txtPhone', 'span'],
    ['btnRecordSync', 'button'],
    ['offsetInput', 'input'],
    ['chkLockAlign', 'input'],
    ['syncReadout', 'span'],
    ['lblVideoInfo', 'span'],
    ['lblAudioInfo', 'span'],
    ['inpSongDir', 'input'],
    ['btnPickSongDir', 'button'],
    ['selRecHotkey', 'select'],
    ['selStopHotkey', 'select'],
    ['selCountdown', 'select'],
    ['chkSyncBeep', 'input'],
    ['recentAudioList', 'div'],
    ['btnRefreshFiles', 'button'],
    ['selLanIp', 'select'],
    ['qrBox', 'div'],
    ['txtQrUrl', 'div'],
    ['chkFxEnabled', 'input'],
    ['fxNoticeProcessed', 'div'],
    ['selReverbPreset', 'select'],
    ['customIrRow', 'div'],
    ['inpCustomIr', 'input'],
    ['btnPickIr', 'button'],
    ['rngReverbMix', 'input'],
    ['valReverbMix', 'span'],
    ['rngReverbDecay', 'input'],
    ['valReverbDecay', 'span'],
    ['rngPreDelay', 'input'],
    ['valPreDelay', 'span'],
    ['rngHp', 'input'],
    ['valHp', 'span'],
    ['rngLowEq', 'input'],
    ['valLowEq', 'span'],
    ['rngMidEq', 'input'],
    ['valMidEq', 'span'],
    ['rngHighEq', 'input'],
    ['valHighEq', 'span'],
    ['chkComp', 'input'],
    ['chkNormLufs', 'input'],
    ['rngGain', 'input'],
    ['valGain', 'span'],
    ['rngAmbient', 'input'],
    ['valAmbient', 'span'],
    ['inpRoundTripDir', 'input'],
    ['btnOpenRoundTripDir', 'button'],
    ['inpExportDir', 'input'],
    ['btnPickExportDir', 'button'],
    ['inpTrimStart', 'input'],
    ['inpTrimEnd', 'input'],
    ['trimRow', 'div'],
    ['lblStemsStatus', 'div'],
    ['selAudioSource', 'select'],
    ['exportHistoryList', 'div'],
    ['btnEmptyPickVideo', 'button'],
    ['btnPickVideoInline', 'button'],
    ['btnEmptyPickAudio', 'button'],
    ['btnPickAudioInline', 'button'],
    ['zoomRange', 'input'],
    ['zoomVal', 'span'],
    ['btnAutoAlign', 'button'],
    ['btnExportStems', 'button'],
    ['btnPickProcessed', 'button'],
    ['btnClearProcessed', 'button'],
    ['btnExportMp4', 'button'],
    ['exportProgressWrap', 'div'],
    ['exportProgressFill', 'div'],
    ['exportProgressText', 'span'],
    ['vuFillL', 'div'],
    ['vuFillR', 'div'],
    ['pane-capture', 'div'],
    ['pane-fx', 'div'],
    ['pane-export', 'div'],
  ];
  for (const [id, tag] of ids) register(id, tag);

  // Pre-populate selAudioSource options like index.html
  const selAudioSource = byId.get('selAudioSource');
  for (const v of ['raw', 'processed_pre_aligned', 'processed_apply_offset']) {
    const opt = createMockElement('option');
    opt.value = v;
    selAudioSource.appendChild(opt);
  }

  // Selector groups
  const tabBtns = ['capture', 'fx', 'export'].map((tab) => createMockElement('button', '', { dataset: { tab } }));
  const monitorBtns = ['guitar', 'camera', 'both'].map((mode) => createMockElement('button', '', { dataset: { mode } }));
  const nudgeBtns = [-10, -1, 1, 10].map((delta) => createMockElement('button', '', { dataset: { delta: String(delta) } }));
  const qrBtns = ['http', 'https'].map((qrmode) => createMockElement('button', '', { dataset: { qrmode } }));
  const exportModeBtns = ['copy', 'trim_encode'].map((exportmode) => createMockElement('button', '', { dataset: { exportmode } }));

  selectorMap.set('.tab-btn', tabBtns);
  selectorMap.set('#monitorModeSeg .seg-btn', monitorBtns);
  selectorMap.set('.btn-nudge', nudgeBtns);
  selectorMap.set('#qrModeSeg .seg-btn', qrBtns);
  selectorMap.set('#exportModeSeg .seg-btn', exportModeBtns);

  const doc = {
    activeElement: null,
    getElementById: (id) => byId.get(id) || null,
    querySelectorAll: (sel) => selectorMap.get(sel) || [],
    createElement: (tag) => createMockElement(tag),
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener: (type, fn) => {
      const list = docListeners.get(type) || [];
      docListeners.set(type, list.filter((f) => f !== fn));
    },
    dispatch: (type, ev = {}) => {
      const list = docListeners.get(type) || [];
      for (const fn of list) fn(ev);
    },
  };

  const win = {
    devicePixelRatio: 1,
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener: (type, fn) => {
      const list = winListeners.get(type) || [];
      winListeners.set(type, list.filter((f) => f !== fn));
    },
    dispatch: (type, ev = {}) => {
      let defaultPrevented = false;
      const eventObj = {
        preventDefault: () => {
          defaultPrevented = true;
        },
        get defaultPrevented() {
          return defaultPrevented;
        },
        ...ev,
      };
      const list = winListeners.get(type) || [];
      for (const fn of list) fn(eventObj);
      return eventObj;
    },
  };

  const audioEngine = {
    isPlaying: false,
    loadedAudioUrl: null,
    offsetMs: 0,
    fxHistory: [],
    pauseCalls: 0,
    playCalls: 0,
    loadCalls: [],
    loadHandler: null,
    setMediaAuth() {},
    setOffsetMs(ms) {
      this.offsetMs = ms;
    },
    applyFx(fx) {
      this.fx = { ...(fx || {}) };
      this.fxHistory.push(this.fx);
    },
    async loadAudioUrl(url) {
      this.loadCalls.push(url);
      if (this.loadHandler) {
        await this.loadHandler(url, this);
        return;
      }
      this.loadedAudioUrl = url;
    },
    async play() {
      this.isPlaying = true;
      this.playCalls += 1;
      await videoEl.play();
      return true;
    },
    pause() {
      this.isPlaying = false;
      this.pauseCalls += 1;
      videoEl.pause();
    },
    resyncNow() {},
    checkDrift() {},
    getMeterLevels() {
      return { left: 0, right: 0 };
    },
    setMonitorMode() {},
  };

  return {
    win,
    doc,
    byId,
    videoEl,
    videoFrame,
    dropZone,
    canvasEl,
    nudgeBtns,
    exportModeBtns,
    audioEngine,
  };
}

function makeTake(id, name, overrides = {}) {
  return {
    id,
    name,
    videoPath: null,
    videoMeta: null,
    rawAudioPath: null,
    rawAudioMeta: null,
    processedAudioPath: null,
    processedAudioMeta: null,
    activeAudioSource: 'raw',
    alignment: {
      offsetMs: 0,
      manualNudgeMs: 0,
      confidence: null,
      reliability: null,
      locked: false,
      alignedAt: null,
    },
    trim: { startSec: 0, endSec: null },
    fx: {
      enabled: false,
      reverbPreset: 'plate',
      reverbMix: 0.22,
      reverbDecay: 1.8,
      preDelayMs: 14,
      highPassHz: 75,
      lowGainDb: 0,
      midGainDb: 0,
      highGainDb: 0,
      compEnabled: false,
      normalizeLufs: false,
      gainDb: 0,
      ambientBleedPct: 0,
    },
    stemsBundle: null,
    exports: [],
    ...overrides,
  };
}

function makeSnapshot(takes, activeTakeId, extra = {}) {
  const cloneTakes = takes.map((t) => JSON.parse(JSON.stringify(t)));
  const activeTake = cloneTakes.find((t) => t.id === activeTakeId) || cloneTakes[0];
  return {
    mediaBaseUrl: 'http://127.0.0.1:49999',
    mediaToken: 'tok123',
    settings: {
      studioOneSongDir: '',
      roundTripWatchDir: 'C:\\rt',
      exportDir: 'C:\\exports',
      recordHotkey: 'numpad_multiply',
      stopHotkey: 'space',
      countdownSec: 3,
      syncBeepEnabled: true,
      preferredLanIp: '192.168.1.10',
    },
    activeTakeId: activeTake.id,
    activeTake,
    takes: cloneTakes,
    studioOne: { running: false, windowTitle: '' },
    lan: {
      ip: '192.168.1.10',
      connectedClients: 0,
      httpUrl: 'http://192.168.1.10:38470',
      httpsUrl: 'https://192.168.1.10:38471',
      qrHttpSvg: '<svg/>',
      qrHttpsSvg: '<svg/>',
      interfaces: [{ address: '192.168.1.10', name: 'Wi-Fi' }],
    },
    recentStudioOneFiles: [],
    reverbPresets: [{ id: 'plate', label: 'Plate', decaySec: 1.8, preDelayMs: 14 }],
    hotkeys: {
      numpad_multiply: { label: 'Numpad *' },
      space: { label: 'Space' },
    },
    isRecording: false,
    ...extra,
  };
}

// =========================================================================
// ISSUE #1 TESTS
// =========================================================================

async function testIssue1PreloadContract() {
  console.log('[Issue #1.1] Preload exposes webUtils.getPathForFile & preserves IPC API');
  const preloadPath = path.join(ROOT_DIR, 'electron', 'preload.js');
  let exposedName = null;
  let exposedApi = null;
  const webUtilsCalls = [];

  const mockElectron = {
    contextBridge: {
      exposeInMainWorld: (name, apiObj) => {
        exposedName = name;
        exposedApi = apiObj;
      },
    },
    ipcRenderer: {
      invoke: (...args) => args,
      on: () => {},
      removeListener: () => {},
    },
    webUtils: {
      getPathForFile: (file) => {
        webUtilsCalls.push(file);
        if (file && file._nativePath) return file._nativePath;
        if (file && file._throw) throw new TypeError('not a File');
        return '';
      },
    },
  };

  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return mockElectron;
    return origLoad.apply(this, arguments);
  };
  try {
    delete Module._cache[preloadPath];
    Module.createRequire(import.meta.url)(preloadPath);
  } finally {
    Module._load = origLoad;
  }

  assert.equal(exposedName, 'toneSyncApi');
  assert.equal(typeof exposedApi.getPathForFile, 'function', 'toneSyncApi.getPathForFile must be exposed');

  // Electron 45 File object: file.path is undefined, webUtils returns real path
  const electron45File = { name: 'IMG_1024.MOV', path: undefined, _nativePath: 'C:\\Media\\IMG_1024.MOV' };
  assert.equal(exposedApi.getPathForFile(electron45File), 'C:\\Media\\IMG_1024.MOV');
  assert.equal(webUtilsCalls.length, 1);

  // Unresolvable file returns '' safely
  assert.equal(exposedApi.getPathForFile({ name: 'virtual.mov', path: undefined }), '');
  // Throwing webUtils degrades safely to legacy file.path or ''
  assert.equal(exposedApi.getPathForFile({ name: 'legacy.wav', path: 'D:\\legacy.wav', _throw: true }), 'D:\\legacy.wav');
  assert.equal(exposedApi.getPathForFile(null), '');
}

async function testIssue1DragDropAndGlobalGuard() {
  console.log('[Issue #1.2] Drag-drop via webUtils (no File.path), global guard, drag counter & error toasts');
  const env = createMockEnvironment();
  const takeA = makeTake('takeA', 'Take 01');
  let currentTake = takeA;
  const attachedVideos = [];
  const attachedAudios = [];
  const waveformCalls = [];

  const api = {
    getPathForFile: (file) => file._resolvedPath || '',
    getBootstrap: async () => makeSnapshot([currentTake], currentTake.id),
    attachVideo: async (p, takeId) => {
      attachedVideos.push({ p, takeId });
      currentTake = { ...currentTake, videoPath: p, videoMeta: { fileName: 'clip.mov', durationSec: 12, video: { width: 1920, height: 1080 } } };
      return makeSnapshot([currentTake], currentTake.id);
    },
    attachRawAudio: async (p, takeId) => {
      attachedAudios.push({ p, takeId });
      currentTake = { ...currentTake, rawAudioPath: p, rawAudioMeta: { fileName: 'guitar.wav', durationSec: 12, audio: { sampleRate: 48000 } } };
      return makeSnapshot([currentTake], currentTake.id);
    },
    getWaveforms: async (takeId) => {
      waveformCalls.push(takeId);
      return { takeId, videoWaveform: { durationSec: 12, peaks: [0.5] }, audioWaveform: { durationSec: 12, peaks: [0.6] } };
    },
    onEvent: () => () => {},
  };

  const app = initApp({ window: env.win, document: env.doc, api, audioEngine: env.audioEngine, autoTick: false });
  await app.ready;
  waveformCalls.length = 0;

  // Global window dragover/drop must preventDefault to stop Chromium file navigation
  const winDragOver = env.win.dispatch('dragover', {});
  assert.equal(winDragOver.defaultPrevented, true, 'window dragover must preventDefault');
  const winDrop = env.win.dispatch('drop', {});
  assert.equal(winDrop.defaultPrevented, true, 'window drop must preventDefault');

  // Drag counter + child element leave must NOT remove drag-over prematurely
  env.dropZone.dispatch('dragenter', {});
  assert.equal(env.dropZone.classList.contains('drag-over'), true);
  env.dropZone.dispatch('dragenter', {}); // enters child .video-frame
  env.dropZone.dispatch('dragleave', { relatedTarget: env.videoFrame }); // leaves parent into child
  assert.equal(env.dropZone.classList.contains('drag-over'), true, 'moving into child must keep .drag-over');
  env.dropZone.dispatch('dragleave', { relatedTarget: createMockElement('div', 'outside') });
  assert.equal(env.dropZone.classList.contains('drag-over'), false, 'leaving dropZone removes .drag-over');

  // Counter-only sequence (relatedTarget null)
  env.dropZone.dispatch('dragenter', {});
  env.dropZone.dispatch('dragenter', {});
  env.dropZone.dispatch('dragleave', { relatedTarget: null });
  assert.equal(env.dropZone.classList.contains('drag-over'), true, 'counter > 0 keeps .drag-over');
  env.dropZone.dispatch('dragleave', { relatedTarget: null });
  assert.equal(env.dropZone.classList.contains('drag-over'), false, 'counter == 0 clears .drag-over');

  // Drop BOTH video + audio simultaneously where file.path is undefined (Electron 45)
  const videoFile = { name: 'IMG_001.MOV', path: undefined, _resolvedPath: 'C:\\Clips\\IMG_001.MOV' };
  const audioFile = { name: 'Lead.WAV', path: undefined, _resolvedPath: 'C:\\Clips\\Lead.WAV' };
  env.dropZone.dispatch('drop', { dataTransfer: { files: [videoFile, audioFile] } });
  await delay(20);

  assert.equal(attachedVideos.length, 1);
  assert.equal(attachedVideos[0].p, 'C:\\Clips\\IMG_001.MOV');
  assert.equal(attachedAudios.length, 1);
  assert.equal(attachedAudios[0].p, 'C:\\Clips\\Lead.WAV');
  assert.equal(waveformCalls.length, 1, 'Dual-file batch drop must reload waveforms ONCE after both attach');
  assert.ok(env.byId.get('toast').className.includes('ok'));

  // Drop unresolvable file (no webUtils result and no file.path) -> must show explicit error toast
  env.dropZone.dispatch('drop', { dataTransfer: { files: [{ name: 'missing.mov', path: undefined, _resolvedPath: '' }] } });
  await delay(10);
  assert.ok(env.byId.get('toast').className.includes('err'), 'Unresolvable path must show error toast');
  assert.ok(env.byId.get('toast').textContent.includes('missing.mov'));

  // Extensionless file inside dotted directory -> must NOT treat parent dir dot as extension
  assert.equal(getFileExtension('C:\\Users\\mika.hikari\\Downloads\\README'), '');
  assert.equal(getFileExtension('/tmp/dir.v1/noext'), '');
  assert.equal(getFileExtension('C:\\Clips\\take.01.MOV'), '.mov');
  assert.equal(resolveDroppedFilePath({ name: 'a.wav', path: undefined }, { getPathForFile: () => 'D:\\a.wav' }), 'D:\\a.wav');

  env.dropZone.dispatch('drop', {
    dataTransfer: { files: [{ name: 'README', path: undefined, _resolvedPath: 'C:\\Users\\mika.hikari\\README' }] },
  });
  await delay(10);
  assert.equal(attachedVideos.length, 1);
  assert.equal(attachedAudios.length, 1);
  assert.ok(env.byId.get('toast').className.includes('err'), 'Extensionless file must show error toast');
  assert.ok(env.byId.get('toast').textContent.includes('不支持'));

  app.destroy();
}

function testIssue1CiWorkflow() {
  console.log('[Issue #1.3] CI workflow uses npm ci and checks renderer/*.js + regression suite');
  const ciText = fs.readFileSync(path.join(ROOT_DIR, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(ciText, /\bnpm ci\b/, 'CI must use npm ci');
  assert.doesNotMatch(ciText, /\bnpm install\b/, 'CI should not use npm install');
  assert.ok(ciText.includes('node --check renderer/app.js'), 'CI must check renderer/app.js');
  assert.ok(ciText.includes('node --check renderer/audioEngine.js'), 'CI must check renderer/audioEngine.js');
  assert.ok(ciText.includes('node --check renderer/waveformCanvas.js'), 'CI must check renderer/waveformCanvas.js');
  assert.ok(ciText.includes('regression-solver-5.mjs'), 'CI must run regression-solver-5.mjs');
}

// =========================================================================
// ISSUE #2 TESTS
// =========================================================================

async function testIssue2FxMergeAndCrossTakeIsolation() {
  console.log('[Issue #2.1] FX debounce merges dirty fields & prevents cross-take write on switch/delete');
  const env = createMockEnvironment();
  let takes = [makeTake('takeA', 'Take A'), makeTake('takeB', 'Take B')];
  let activeId = 'takeA';
  const fxCalls = [];
  const callOrder = [];

  const api = {
    getBootstrap: async () => makeSnapshot(takes, activeId),
    updateFx: async (takeId, fxPatch) => {
      fxCalls.push({ takeId, fxPatch: { ...fxPatch } });
      callOrder.push(`updateFx:${takeId}`);
      takes = takes.map((t) => (t.id === takeId ? { ...t, fx: { ...t.fx, ...fxPatch } } : t));
      return makeSnapshot(takes, activeId);
    },
    selectTake: async (takeId) => {
      callOrder.push(`selectTake:${takeId}`);
      activeId = takeId;
      return makeSnapshot(takes, activeId);
    },
    deleteTake: async (takeId) => {
      callOrder.push(`deleteTake:${takeId}`);
      takes = takes.filter((t) => t.id !== takeId);
      activeId = takes[0].id;
      return makeSnapshot(takes, activeId);
    },
    getWaveforms: async (takeId) => ({ takeId, videoWaveform: null, audioWaveform: null }),
    onEvent: () => () => {},
  };

  const app = initApp({
    window: env.win,
    document: env.doc,
    api,
    audioEngine: env.audioEngine,
    autoTick: false,
    fxDebounceMs: 40,
  });
  await app.ready;

  // Scenario A: multiple FX controls changed within 40ms window -> must merge all fields
  env.byId.get('chkFxEnabled').onchange({ target: { checked: true } });
  env.byId.get('rngReverbMix').oninput({ target: { value: '0.45' } });
  env.byId.get('chkComp').onchange({ target: { checked: true } });
  env.byId.get('chkNormLufs').onchange({ target: { checked: true } });

  await delay(80);
  assert.equal(fxCalls.length, 1, 'Multiple FX updates within window must coalesce into 1 IPC call');
  assert.equal(fxCalls[0].takeId, 'takeA');
  assert.deepEqual(fxCalls[0].fxPatch, {
    enabled: true,
    reverbMix: 0.45,
    compEnabled: true,
    normalizeLufs: true,
  });
  assert.equal(env.byId.get('chkFxEnabled').checked, true);
  assert.equal(Number(env.byId.get('rngReverbMix').value), 0.45);
  assert.equal(env.audioEngine.fx.enabled, true);
  assert.equal(env.audioEngine.fx.reverbMix, 0.45);

  // Scenario B: modify FX on Take A, then switch to Take B before debounce fires -> flush to Take A, never write Take B!
  fxCalls.length = 0;
  callOrder.length = 0;
  env.byId.get('rngReverbMix').oninput({ target: { value: '0.6' } });
  await env.byId.get('takeSelect').onchange({ target: { value: 'takeB' } });
  await delay(80);

  assert.equal(fxCalls.length, 1);
  assert.equal(fxCalls[0].takeId, 'takeA', 'Pending FX must flush to takeA, never takeB');
  assert.deepEqual(fxCalls[0].fxPatch, { reverbMix: 0.6 });
  assert.deepEqual(callOrder, ['updateFx:takeA', 'selectTake:takeB']);
  assert.equal(takes.find((t) => t.id === 'takeB').fx.reverbMix, 0.22, 'Take B FX must remain untouched');

  // Scenario C: modify FX on Take B, then delete Take B before debounce fires -> pending timer cancelled!
  fxCalls.length = 0;
  env.byId.get('rngGain').oninput({ target: { value: '4.5' } });
  await env.byId.get('btnDeleteTake').onclick();
  await delay(80);
  assert.equal(fxCalls.length, 0, 'Deleting take must cancel its pending FX debounce timer');

  // Scenario D: in-flight updateFx returns while user already pushed a newer local edit -> newer local edit preserved!
  const slowFx = deferred();
  const origUpdateFx = api.updateFx;
  api.updateFx = async (takeId, fxPatch) => {
    fxCalls.push({ takeId, fxPatch: { ...fxPatch } });
    if (fxCalls.length === 1) {
      await slowFx.promise;
    }
    takes = takes.map((t) => (t.id === takeId ? { ...t, fx: { ...t.fx, ...fxPatch } } : t));
    return makeSnapshot(takes, activeId);
  };
  env.byId.get('chkFxEnabled').onchange({ target: { checked: true } });
  await delay(60); // first updateFx({ enabled: true }) is now in flight
  env.byId.get('rngReverbMix').oninput({ target: { value: '0.55' } }); // newer local edit before #1 resolves
  slowFx.resolve();
  await delay(10);
  assert.equal(Number(env.byId.get('rngReverbMix').value), 0.55, 'In-flight response must not snap back newer local slider edit');
  await delay(60); // second flush commits reverbMix: 0.55
  assert.equal(fxCalls.length, 2);
  assert.deepEqual(fxCalls[1].fxPatch, { reverbMix: 0.55 });
  api.updateFx = origUpdateFx;

  app.destroy();
}

async function testIssue2MediaWaveformRaceAndEmptyTakeStop() {
  console.log('[Issue #2.2] Media/waveform concurrency guard (mediaLoadSeq + wf.takeId) & empty Take ghost-play stop');
  const env = createMockEnvironment();
  const takeA = makeTake('takeA', 'Take A', {
    videoPath: 'C:\\a.mp4',
    videoMeta: { fileName: 'a.mp4', durationSec: 20, video: { width: 1920, height: 1080 } },
    rawAudioPath: 'C:\\a.wav',
    rawAudioMeta: { fileName: 'a.wav', durationSec: 20, audio: { sampleRate: 48000 } },
  });
  const takeB = makeTake('takeB', 'Take B', {
    videoPath: 'C:\\b.mp4',
    videoMeta: { fileName: 'b.mp4', durationSec: 15, video: { width: 1920, height: 1080 } },
    rawAudioPath: 'C:\\b.wav',
    rawAudioMeta: { fileName: 'b.wav', durationSec: 15, audio: { sampleRate: 48000 } },
  });
  const takeEmpty = makeTake('takeEmpty', 'Take Empty');

  const slowAudioA = deferred();
  const slowWfA = deferred();
  let activeId = 'takeA';
  const takes = [takeA, takeB, takeEmpty];

  env.audioEngine.loadHandler = async (url, engine) => {
    if (url && url.includes('a.wav')) {
      await slowAudioA.promise;
    }
    engine.loadedAudioUrl = url;
  };

  const api = {
    getBootstrap: async () => makeSnapshot(takes, activeId),
    selectTake: async (takeId) => {
      activeId = takeId;
      return makeSnapshot(takes, activeId);
    },
    createTake: async () => {
      activeId = 'takeEmpty';
      return makeSnapshot(takes, activeId);
    },
    getWaveforms: async (takeId) => {
      if (takeId === 'takeA') return slowWfA.promise;
      if (takeId === 'takeB') {
        return {
          takeId: 'takeB',
          videoWaveform: { durationSec: 15, peaks: [0.9, 0.9] },
          audioWaveform: { durationSec: 15, peaks: [0.8, 0.8] },
        };
      }
      return { takeId, videoWaveform: null, audioWaveform: null };
    },
    onEvent: () => () => {},
  };

  const app = initApp({ window: env.win, document: env.doc, api, audioEngine: env.audioEngine, autoTick: false });
  await app.ready;
  // Take A load is now paused on slowAudioA; switch immediately to Take B!
  await env.byId.get('takeSelect').onchange({ target: { value: 'takeB' } });
  await delay(15);

  assert.equal(app.waveformDeck.videoWaveform.durationSec, 15, 'Take B waveform should be loaded');
  assert.ok(env.audioEngine.loadedAudioUrl.includes('b.wav'), 'Take B audio should be loaded');

  // Now resolve stale Take A audio & waveform late!
  slowAudioA.resolve();
  slowWfA.resolve({
    takeId: 'takeA',
    videoWaveform: { durationSec: 20, peaks: [0.1] },
    audioWaveform: { durationSec: 20, peaks: [0.1] },
  });
  await delay(25);

  assert.equal(app.waveformDeck.videoWaveform.durationSec, 15, 'Stale Take A waveform MUST NOT overwrite Take B');
  assert.ok(
    env.audioEngine.loadedAudioUrl && env.audioEngine.loadedAudioUrl.includes('b.wav'),
    'Stale Take A audio decode MUST NOT leave Take A audio active over Take B'
  );

  // Test mismatched wf.takeId rejection even on current load
  const origGetWf = api.getWaveforms;
  api.getWaveforms = async () => ({
    takeId: 'wrongTakeId',
    videoWaveform: { durationSec: 99, peaks: [0.2] },
    audioWaveform: { durationSec: 99, peaks: [0.2] },
  });
  await app.loadMediaForActiveTake();
  assert.equal(app.waveformDeck.videoWaveform.durationSec, 15, 'Waveform with mismatched wf.takeId must be ignored');
  api.getWaveforms = origGetWf;

  // Test ghost playback stop when switching/creating an empty Take while playing!
  await env.byId.get('btnPlayToggle').onclick();
  assert.equal(env.audioEngine.isPlaying, true);
  assert.equal(env.byId.get('btnPlayToggle').textContent, '暂停');

  const pauseBefore = env.audioEngine.pauseCalls;
  const loadBefore = env.videoEl.loadCalls;
  await env.byId.get('btnNewTake').onclick();
  await delay(15);

  assert.equal(env.audioEngine.isPlaying, false, 'Switching to empty Take must stop audioEngine');
  assert.ok(env.audioEngine.pauseCalls > pauseBefore, 'audioEngine.pause() must be called');
  assert.equal(env.videoEl.src, '', 'videoEl src attribute must be removed');
  assert.ok(env.videoEl.loadCalls > loadBefore, 'videoEl.load() must be called to abort playback');
  assert.equal(env.byId.get('btnPlayToggle').textContent, '播放', 'Play button text must reset to 播放');
  assert.equal(env.byId.get('videoEmpty').classList.contains('hidden'), false, 'Empty overlay must show');

  app.destroy();
}

async function testIssue2NudgeRecordEventsAndErrors() {
  console.log('[Issue #2.3] Rapid nudge accumulation, btnRecordSync guard, incremental events & error catch');
  const env = createMockEnvironment();
  let takeA = makeTake('takeA', 'Take A', {
    alignment: { offsetMs: 100, manualNudgeMs: 0, confidence: 90, reliability: 'high', locked: false, alignedAt: '2026-01-01' },
  });
  let eventCallback = null;
  let bootstrapCalls = 0;
  let recordStartCalls = 0;
  const alignmentDeferreds = [];
  const recDeferred = deferred();

  const api = {
    getBootstrap: async () => {
      bootstrapCalls += 1;
      return makeSnapshot([takeA], takeA.id);
    },
    updateAlignment: async (_takeId, patch) => {
      const d = deferred();
      alignmentDeferreds.push({ d, patch: { ...patch } });
      return d.promise;
    },
    startSyncedRecording: async () => {
      recordStartCalls += 1;
      await recDeferred.promise;
      return { isRecording: true, studioOne: { ok: true } };
    },
    stopSyncedRecording: async () => ({ isRecording: false, studioOne: { ok: true } }),
    pickFile: async () => 'C:\\bad.mov',
    attachVideo: async () => {
      throw new Error('probeMedia failed: corrupted container');
    },
    getWaveforms: async (takeId) => ({ takeId, videoWaveform: null, audioWaveform: null }),
    onEvent: (cb) => {
      eventCallback = cb;
      return () => {
        eventCallback = null;
      };
    },
  };

  const app = initApp({ window: env.win, document: env.doc, api, audioEngine: env.audioEngine, autoTick: false });
  await app.ready;

  // 1. Rapid nudge clicks (+10, +10, +1, -1, +10) starting from 100 -> must reach 130 without losing steps
  const btnPlus10 = env.nudgeBtns.find((b) => b.dataset.delta === '10');
  const btnPlus1 = env.nudgeBtns.find((b) => b.dataset.delta === '1');
  const btnMinus1 = env.nudgeBtns.find((b) => b.dataset.delta === '-1');

  btnPlus10.onclick();
  assert.equal(Number(env.byId.get('offsetInput').value), 110);
  btnPlus10.onclick();
  assert.equal(Number(env.byId.get('offsetInput').value), 120);
  btnPlus1.onclick();
  assert.equal(Number(env.byId.get('offsetInput').value), 121);
  btnMinus1.onclick();
  assert.equal(Number(env.byId.get('offsetInput').value), 120);
  btnPlus10.onclick();
  assert.equal(Number(env.byId.get('offsetInput').value), 130);

  // Resolve out-of-order: resolve LAST request first, then FIRST request late!
  const lastReq = alignmentDeferreds[4];
  const firstReq = alignmentDeferreds[0];
  takeA = { ...takeA, alignment: { ...takeA.alignment, manualNudgeMs: lastReq.patch.manualNudgeMs } };
  lastReq.d.resolve(makeSnapshot([takeA], takeA.id));
  await delay(10);
  assert.equal(Number(env.byId.get('offsetInput').value), 130);

  firstReq.d.resolve(makeSnapshot([{ ...takeA, alignment: { ...takeA.alignment, manualNudgeMs: 10 } }], takeA.id));
  await delay(10);
  assert.equal(Number(env.byId.get('offsetInput').value), 130, 'Stale alignment response must not roll back offset');

  // 2. btnRecordSync re-entrancy protection during countdown
  const recBtn = env.byId.get('btnRecordSync');
  const p1 = recBtn.onclick();
  assert.equal(recBtn.disabled, true, 'btnRecordSync must be disabled while countdown/start is pending');
  const p2 = recBtn.onclick();
  const p3 = recBtn.onclick();
  recDeferred.resolve();
  await Promise.all([p1, p2, p3]);
  assert.equal(recordStartCalls, 1, 'Triple-clicking btnRecordSync during countdown must only fire ONCE');
  assert.equal(recBtn.disabled, false);
  assert.equal(recBtn.textContent, '停止联动录音');

  // 3. Incremental background events (studio-one-status, lan-clients, recording-state) must NOT call getBootstrap or rebuild DOM
  const bsBefore = bootstrapCalls;
  const takeOptRef = env.byId.get('takeSelect').options[0];
  const hotkeyOptRef = env.byId.get('selRecHotkey').options[0];
  const offsetEl = env.byId.get('offsetInput');
  env.doc.activeElement = offsetEl;
  offsetEl.value = '135.5';

  await eventCallback({ type: 'studio-one-status', status: { running: true, windowTitle: 'Studio One - Riff.song' } });
  await eventCallback({ type: 'lan-clients', count: 2 });
  await eventCallback({ type: 'recording-state', isRecording: false });

  assert.equal(bootstrapCalls, bsBefore, 'Topbar status events must NOT trigger getBootstrap()');
  assert.equal(env.byId.get('ledStudioOne').classList.contains('on'), true);
  assert.ok(env.byId.get('txtStudioOne').textContent.includes('Studio One 就绪'));

  await eventCallback({ type: 'studio-one-status', status: { running: true, processName: 'Studio Pro', dawName: 'Studio Pro', windowTitle: 'Studio Pro - Guitar.song' } });
  assert.ok(env.byId.get('txtStudioOne').textContent.includes('Studio Pro 就绪'), 'Topbar must display Studio Pro when Studio Pro 8 is detected');
  assert.equal(env.byId.get('txtPhone').textContent, 'iPhone 已连接 (2)');
  assert.equal(env.byId.get('btnRecordSync').textContent, '联动录音');
  assert.equal(env.byId.get('takeSelect').options[0], takeOptRef, '<select id="takeSelect"> must NOT be rebuilt');
  assert.equal(env.byId.get('selRecHotkey').options[0], hotkeyOptRef, '<select id="selRecHotkey"> must NOT be rebuilt');
  assert.equal(offsetEl.value, '135.5', 'Focused user input must NOT be overwritten');

  // 4. Out-of-order background events (iphone-video-uploaded slow bootstrap vs auto-aligned fast bootstrap)
  const slowUploadBs = deferred();
  const alignedTake = makeTake('takeA', 'Take A', {
    videoPath: 'C:\\uploaded.mov',
    alignment: { offsetMs: 425.5, manualNudgeMs: 0, confidence: 98, reliability: 'high', locked: false, alignedAt: '2026-01-02' },
  });
  let evBsCount = 0;
  const origGetBs = api.getBootstrap;
  api.getBootstrap = async () => {
    evBsCount += 1;
    if (evBsCount === 1) return slowUploadBs.promise;
    return makeSnapshot([alignedTake], alignedTake.id);
  };
  const pUpload = eventCallback({ type: 'iphone-video-uploaded', fileName: 'uploaded.mov' });
  const pAligned = eventCallback({ type: 'auto-aligned', take: alignedTake });
  await pAligned;
  assert.equal(Number(env.byId.get('offsetInput').value), 425.5);
  slowUploadBs.resolve(makeSnapshot([takeA], takeA.id)); // stale unaligned snapshot resolves late
  await pUpload;
  assert.equal(Number(env.byId.get('offsetInput').value), 425.5, 'Stale iphone-video-uploaded bootstrap must not overwrite auto-aligned state');
  api.getBootstrap = origGetBs;

  // 5. Async IPC failure caught cleanly and displayed via toast (no unhandled rejection)
  await env.byId.get('btnEmptyPickVideo').onclick();
  assert.ok(env.byId.get('toast').className.includes('err'));
  assert.ok(env.byId.get('toast').textContent.includes('corrupted container'));

  app.destroy();
}

// =========================================================================
// ISSUE #4 TESTS
// =========================================================================

function testIssue4WaveformZoomDragAndPointerCleanup() {
  console.log('[Issue #4.1] WaveformDeck zoomed drag anchor (no runaway escape), panning & pointercancel cleanup');
  const canvas = createMockCanvas({ width: 1000, height: 146 });
  const seeks = [];
  const deck = new WaveformDeck(canvas, {
    onSeek: (sec) => {
      seeks.push(Number(sec.toFixed(4)));
      deck.setPlayhead(sec);
    },
  });

  deck.setData({
    videoWaveform: { durationSec: 100, peaks: [0.2, 0.8, 0.4] },
    audioWaveform: { durationSec: 100, peaks: [0.3, 0.7, 0.5] },
  });
  deck.setPlayhead(50);
  deck.setZoom(10); // visibleSpan = 10s, centered around 50 -> viewStartSec = 45

  assert.equal(deck.viewStartSec, 45, 'viewStartSec must actively manage zoomed viewport start');

  // Exact Issue #4 repro: 1 pointerdown + 10 stationary pointermove at x = 70% (700px)
  canvas.dispatch('pointerdown', { clientX: 700, pointerId: 1, button: 0 });
  for (let i = 0; i < 10; i++) {
    canvas.dispatch('pointermove', { clientX: 700, pointerId: 1 });
  }
  assert.equal(seeks.length, 11);
  assert.ok(
    seeks.every((s) => s === 52),
    `Expected all seeks pinned at 52.0s (no runaway), got [${seeks.join(', ')}]`
  );
  assert.equal(deck.viewStartSec, 45, 'Viewport must remain anchored while dragging');

  // Dragging to x = 80% tracks 1:1 to 53.0s
  canvas.dispatch('pointermove', { clientX: 800, pointerId: 1 });
  assert.equal(seeks[seeks.length - 1], 53);

  // pointercancel must clear dragging and ignore further pointermove
  assert.equal(canvas.hasListener('pointercancel'), true, 'must listen to pointercancel');
  assert.equal(canvas.hasListener('lostpointercapture'), true, 'must listen to lostpointercapture');
  canvas.dispatch('pointercancel', { pointerId: 1 });
  assert.equal(deck.dragging, false);
  const countAfterCancel = seeks.length;
  canvas.dispatch('pointermove', { clientX: 900, pointerId: 1 });
  assert.equal(seeks.length, countAfterCancel, 'pointermove after pointercancel must not seek');

  // lostpointercapture must also clear dragging
  canvas.dispatch('pointerdown', { clientX: 500, pointerId: 2, button: 0 });
  assert.equal(deck.dragging, true);
  canvas.dispatch('lostpointercapture', { pointerId: 2 });
  assert.equal(deck.dragging, false);
  const countAfterLost = seeks.length;
  canvas.dispatch('pointermove', { clientX: 200, pointerId: 2 });
  assert.equal(seeks.length, countAfterLost, 'pointermove after lostpointercapture must not seek');

  // Wheel pan moves viewStartSec smoothly when zoomed
  const startBeforeWheel = deck.viewStartSec;
  canvas.dispatch('wheel', { deltaY: 200, deltaX: 0, clientX: 500, ctrlKey: false, preventDefault: () => {} });
  assert.ok(deck.viewStartSec > startBeforeWheel, 'Wheel scroll must pan viewStartSec when zoomed');

  // Shift+drag pans viewport without triggering onSeek
  const seeksBeforePan = seeks.length;
  const viewBeforePan = deck.viewStartSec;
  canvas.dispatch('pointerdown', { clientX: 500, pointerId: 3, button: 0, shiftKey: true });
  canvas.dispatch('pointermove', { clientX: 300, pointerId: 3, shiftKey: true });
  canvas.dispatch('pointerup', { pointerId: 3 });
  assert.equal(seeks.length, seeksBeforePan, 'Shift+drag pan must not seek playhead');
  assert.ok(deck.viewStartSec > viewBeforePan, 'Shift+drag right-to-left must pan viewport forward');

  // Playback crossing right edge pages viewport forward; jump to 0 resets viewStartSec to 0
  deck.setViewStart(45);
  deck.setPlayhead(55.5); // just past right edge 55
  assert.ok(deck.viewStartSec > 45 && deck.viewStartSec <= 55.5, 'Playback crossing right edge must page viewport forward');
  deck.setPlayhead(0);
  assert.equal(deck.viewStartSec, 0, 'Jumping playhead to 0 must bring viewport back to 0');

  deck.destroy();
}

function testIssue4TimecodeRulerAndNegativeOffset() {
  console.log('[Issue #4.2] fmtTime 00:60.000 carry fix, sub-second & 60-min ruler ticks, negative offset span');

  // 1. fmtTime carry boundaries
  assert.equal(fmtTime(0), '00:00.000');
  assert.equal(fmtTime(-3), '00:00.000');
  assert.equal(fmtTime(NaN), '00:00.000');
  assert.equal(fmtTime(59.9994), '00:59.999');
  assert.equal(fmtTime(59.9995), '01:00.000');
  assert.equal(fmtTime(59.9996), '01:00.000', '59.9996 must roll over to 01:00.000, never 00:60.000');
  assert.equal(fmtTime(119.9999), '02:00.000');

  // 2. Sub-second ruler tick accuracy (step = 0.25 -> 2 decimal places)
  const canvas = createMockCanvas({ width: 1000, height: 146 });
  const deck = new WaveformDeck(canvas, { onSeek: () => {} });
  deck.setData({
    videoWaveform: { durationSec: 10, peaks: [0.5] },
    audioWaveform: { durationSec: 10, peaks: [0.5] },
  });
  deck.setZoom(12); // visibleSpan = 10/12 = 0.8333s -> step = 0.25
  deck.setViewStart(9.0);
  const labels = canvas.drawnTexts.map((t) => t.text);
  assert.deepEqual(labels, ['00:09.00', '00:09.25', '00:09.50', '00:09.75']);
  assert.equal(deck._formatRulerTime(59.9999, 0.25), '01:00.00');
  assert.equal(deck._formatRulerTime(0.05, 0.05), '00:00.05');

  // 3. Long 60-minute recording ruler ticks must not crowd 60+ labels
  deck.setZoom(1);
  deck.setData({
    videoWaveform: { durationSec: 3600, peaks: [0.5] },
    audioWaveform: null,
  });
  const longLabels = canvas.drawnTexts.map((t) => t.text);
  assert.ok(longLabels.length <= 10, `60-min track should have <= 10 ruler labels, got ${longLabels.length}`);
  assert.deepEqual(longLabels, ['00:00', '10:00', '20:00', '30:00', '40:00', '50:00', '60:00']);

  // 4. Negative offset total span calculation
  deck.setData({
    videoWaveform: { durationSec: 10, peaks: [0.5] },
    audioWaveform: { durationSec: 15, peaks: [0.5] },
  });
  deck.setOffsetMs(-4000);
  assert.equal(deck._getTotalSpan(), 11, 'vDur=10, aDur=15, offset=-4000ms must yield span 11s (not 15s)');
  deck.setOffsetMs(2000);
  assert.equal(deck._getTotalSpan(), 17);
  deck.setData({
    videoWaveform: { durationSec: 12, peaks: [0.5] },
    audioWaveform: { durationSec: 5, peaks: [0.5] },
  });
  deck.setOffsetMs(-8000);
  assert.equal(deck._getTotalSpan(), 12);

  deck.destroy();
}

async function testIssue4TrimValidationAndMaskConsistency() {
  console.log('[Issue #4.3] Trim input validation, empty endSec -> null, and Canvas trim mask consistency');
  const env = createMockEnvironment();
  let take = makeTake('takeA', 'Take A', {
    videoPath: 'C:\\v.mp4',
    videoMeta: { fileName: 'v.mp4', durationSec: 10, video: { width: 1920, height: 1080 } },
    trim: { startSec: 1.5, endSec: null },
  });
  const trimUpdates = [];

  const api = {
    getBootstrap: async () => makeSnapshot([take], take.id),
    updateTrim: async (takeId, trimPatch) => {
      trimUpdates.push({ takeId, trimPatch: { ...trimPatch } });
      take = { ...take, trim: { ...take.trim, ...trimPatch } };
      return makeSnapshot([take], take.id);
    },
    getWaveforms: async (takeId) => ({
      takeId,
      videoWaveform: { durationSec: 10, peaks: [0.5] },
      audioWaveform: null,
    }),
    onEvent: () => () => {},
  };

  // Pure helper checks
  assert.equal(getEffectiveTrimEnd(take), 10);
  assert.deepEqual(validateTrimUpdate({ field: 'endSec', rawValue: '', take }), { ok: true, patch: { endSec: null } });
  assert.equal(validateTrimUpdate({ field: 'endSec', rawValue: '1.0', take }).ok, false);
  assert.equal(validateTrimUpdate({ field: 'startSec', rawValue: '10', take }).ok, false);

  const app = initApp({ window: env.win, document: env.doc, api, audioEngine: env.audioEngine, autoTick: false });
  await app.ready;

  // Switch to trim_encode mode when take.trim.endSec is null -> Canvas MUST receive effective endSec = 10 and draw shading!
  const trimModeBtn = env.exportModeBtns.find((b) => b.dataset.exportmode === 'trim_encode');
  trimModeBtn.onclick();
  assert.equal(app.waveformDeck.showTrim, true);
  assert.equal(app.waveformDeck.trimStartSec, 1.5);
  assert.equal(app.waveformDeck.trimEndSec, 10, 'Canvas trimEndSec must match fallback videoMeta.durationSec');
  const shadingRects = env.canvasEl.filledRects.filter((r) => r.fillStyle === 'rgba(0, 0, 0, 0.48)');
  assert.ok(shadingRects.length >= 1, 'Canvas must draw trim shading immediately when endSec falls back to durationSec');

  // Clearing #inpTrimEnd sends { endSec: null } instead of { endSec: 0 }!
  env.byId.get('inpTrimEnd').onchange({ target: { value: '' } });
  await delay(10);
  assert.equal(trimUpdates.length, 1);
  assert.deepEqual(trimUpdates[0].trimPatch, { endSec: null });
  assert.equal(app.waveformDeck.trimEndSec, 10);

  // Setting #inpTrimEnd <= startSec (1.0 <= 1.5) is rejected, no backend call, error toast shown
  env.byId.get('inpTrimEnd').onchange({ target: { value: '1.0' } });
  await delay(10);
  assert.equal(trimUpdates.length, 1, 'Invalid endSec <= startSec must not be sent to backend');
  assert.ok(env.byId.get('toast').className.includes('err'));
  assert.equal(Number(env.byId.get('inpTrimEnd').value), 10);

  // Setting #inpTrimEnd > durationSec (25 > 10) clamps to 10
  env.byId.get('inpTrimEnd').onchange({ target: { value: '25' } });
  await delay(10);
  assert.equal(trimUpdates.length, 2);
  assert.deepEqual(trimUpdates[1].trimPatch, { endSec: 10 });

  // Setting #inpTrimStart >= endSec (10 >= 10) is rejected
  env.byId.get('inpTrimStart').onchange({ target: { value: '10' } });
  await delay(10);
  assert.equal(trimUpdates.length, 2, 'Invalid startSec >= endSec must not be sent to backend');
  assert.ok(env.byId.get('toast').className.includes('err'));
  assert.equal(Number(env.byId.get('inpTrimStart').value), 1.5);

  app.destroy();
}

async function testRound2PlaybackCancelAndExportNoticeToast() {
  console.log('[Round 2] togglePlay cancelled return=false guard & export fallback notice toast');
  const env = createMockEnvironment();
  const take = makeTake('takeR2', 'Take R2', {
    videoPath: 'C:\\v.webm',
    rawAudioPath: 'C:\\a.wav',
    videoMeta: { fileName: 'v.webm', durationSec: 8, video: { width: 1280, height: 720 } },
    rawAudioMeta: { fileName: 'a.wav', durationSec: 8 },
  });

  // Case 1: play() resolves false (e.g. cancelled via pause() mid-play) -> button MUST stay '播放'
  let resolveFirstPlay;
  let playAttempt = 0;
  env.audioEngine.play = async () => {
    playAttempt += 1;
    if (playAttempt === 1) {
      return new Promise((resolve) => {
        resolveFirstPlay = () => {
          env.audioEngine.isPlaying = false;
          resolve(false);
        };
      });
    }
    if (playAttempt === 2) {
      env.audioEngine.isPlaying = false;
      throw new Error('autoplay blocked');
    }
    env.audioEngine.isPlaying = true;
    return true;
  };

  const revealed = [];
  const api = {
    getBootstrap: async () => makeSnapshot([take], take.id),
    getWaveforms: async () => ({ takeId: take.id, videoWaveform: null, audioWaveform: null }),
    exportAlignedStems: async () => ({
      bundle: {
        alignedWavPath: 'C:\\exports\\stems.wav',
        notice: '源视频编码 vp9 不兼容 .mp4 容器的无损直拷贝，分轨视频已自动转码为 H.264 (libx264)',
      },
      snapshot: makeSnapshot([take], take.id),
    }),
    exportFinalVideo: async () => ({
      exportRecord: {
        outputPath: 'C:\\exports\\out.mp4',
        notice: '源视频编码 vp9 不兼容 .mp4 容器的无损直拷贝，已自动转码为 H.264 (libx264)',
      },
      snapshot: makeSnapshot([take], take.id),
    }),
    revealPath: async (p) => {
      revealed.push(p);
      return true;
    },
    onEvent: () => () => {},
  };

  const app = initApp({ window: env.win, document: env.doc, api, audioEngine: env.audioEngine, autoTick: false });
  await app.ready;

  // Attempt 1: play() resolves false -> button stays '播放'
  const p1 = env.byId.get('btnPlayToggle').onclick();
  resolveFirstPlay();
  await p1;
  assert.equal(env.byId.get('btnPlayToggle').textContent, '播放', 'Cancelled play() returning false must keep button label as 播放');

  // Attempt 2: play() rejects -> button stays '播放' and error toast shown
  await env.byId.get('btnPlayToggle').onclick();
  assert.equal(env.byId.get('btnPlayToggle').textContent, '播放', 'Failed play() must keep button label as 播放');
  assert.ok(env.byId.get('toast').className.includes('err'));

  // Attempt 3: play() returns true -> button switches to '暂停'
  await env.byId.get('btnPlayToggle').onclick();
  assert.equal(env.byId.get('btnPlayToggle').textContent, '暂停', 'Successful play() must switch button label to 暂停');

  // Export stems toast must include bundle.notice
  await env.byId.get('btnExportStems').onclick();
  assert.ok(
    env.byId.get('toast').textContent.includes('自动转码为 H.264'),
    `Stems export toast must display fallback notice, got: ${env.byId.get('toast').textContent}`
  );

  // Export MP4 toast must include exportRecord.notice
  await env.byId.get('btnExportMp4').onclick();
  assert.ok(
    env.byId.get('toast').textContent.includes('自动转码为 H.264'),
    `MP4 export toast must display fallback notice, got: ${env.byId.get('toast').textContent}`
  );
  assert.equal(revealed.length, 2);

  app.destroy();
}

async function runAll() {
  console.log('=== Running solver-5 regression tests for Issues #1, #2, #4 ===');
  await testIssue1PreloadContract();
  await testIssue1DragDropAndGlobalGuard();
  testIssue1CiWorkflow();
  await testIssue2FxMergeAndCrossTakeIsolation();
  await testIssue2MediaWaveformRaceAndEmptyTakeStop();
  await testIssue2NudgeRecordEventsAndErrors();
  testIssue4WaveformZoomDragAndPointerCleanup();
  testIssue4TimecodeRulerAndNegativeOffset();
  await testIssue4TrimValidationAndMaskConsistency();
  await testRound2PlaybackCancelAndExportNoticeToast();
  console.log('\nALL SOLVER-5 REGRESSION TESTS (10 GROUPS) PASSED!');
}

runAll().catch((err) => {
  console.error('SOLVER-5 REGRESSION FAILED:', err);
  process.exit(1);
});
