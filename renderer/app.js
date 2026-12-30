import { SyncAudioEngine } from './audioEngine.js';
import { WaveformDeck } from './waveformCanvas.js';

// Unified bridge: native Electron IPC when inside desktop shell, HTTP fallback when running standalone
function createApiBridge() {
  if (window.toneSyncApi) return window.toneSyncApi;

  const urlParams = new URLSearchParams(window.location.search);
  let apiToken = urlParams.get('token') || '';
  if (apiToken && window.history?.replaceState) {
    urlParams.delete('token');
    const cleanQuery = urlParams.toString();
    const cleanUrl = `${window.location.pathname}${cleanQuery ? `?${cleanQuery}` : ''}${window.location.hash}`;
    window.history.replaceState(null, '', cleanUrl);
  }

  const authHeaders = (extra = {}) => (apiToken ? { ...extra, 'X-ToneSync-Token': apiToken } : { ...extra });

  const post = async (endpoint, body = {}) => {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    if (data?.mediaToken) apiToken = data.mediaToken;
    else if (data?.snapshot?.mediaToken) apiToken = data.snapshot.mediaToken;
    return data;
  };

  return {
    getBootstrap: async () => {
      const res = await fetch('/api/bootstrap', { headers: authHeaders() });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      if (data?.mediaToken) apiToken = data.mediaToken;
      return data;
    },
    updateSettings: (patch) => post('/api/update-settings', patch),
    createTake: (name) => post('/api/create-take', { name }),
    selectTake: (takeId) => post('/api/select-take', { takeId }),
    renameTake: (takeId, name) => post('/api/rename-take', { takeId, name }),
    deleteTake: (takeId) => post('/api/delete-take', { takeId }),
    pickFile: async () => null,
    pickDirectory: async () => null,
    revealPath: async () => false,
    attachVideo: (filePath, takeId) => post('/api/attach-video', { filePath, takeId }),
    attachRawAudio: (filePath, takeId) => post('/api/attach-raw-audio', { filePath, takeId }),
    attachProcessedAudio: (filePath, takeId, mode) => post('/api/attach-processed-audio', { filePath, takeId, mode }),
    setActiveAudioSource: (takeId, mode) => post('/api/set-audio-source', { takeId, mode }),
    runAutoAlign: (takeId) => post('/api/auto-align', { takeId }),
    updateAlignment: (takeId, patch) => post('/api/update-alignment', { takeId, patch }),
    getWaveforms: (takeId) => post('/api/get-waveforms', { takeId }),
    updateFx: (takeId, fxPatch) => post('/api/update-fx', { takeId, fxPatch }),
    updateTrim: (takeId, trimPatch) => post('/api/update-trim', { takeId, trimPatch }),
    startSyncedRecording: () => post('/api/start-recording'),
    stopSyncedRecording: () => post('/api/stop-recording'),
    refreshStudioOne: () => post('/api/refresh-studio-one'),
    exportAlignedStems: (takeId, options) => post('/api/export-stems', { takeId, options }),
    exportFinalVideo: (takeId, options) => post('/api/export-video', { takeId, options }),
    onEvent: () => () => {},
  };
}

const api = createApiBridge();
const $ = (id) => document.getElementById(id);

let state = null;
let qrMode = 'http';
let exportVideoMode = 'copy';
let fxDebounce = null;
let toastTimer = null;

const videoEl = $('videoPlayer');
const audioEngine = new SyncAudioEngine(videoEl);
const waveformDeck = new WaveformDeck($('waveformCanvas'), {
  onSeek: (sec) => {
    if (!videoEl.src) return;
    const dur = Number.isFinite(videoEl.duration) ? videoEl.duration : sec;
    videoEl.currentTime = Math.max(0, Math.min(dur, sec));
    audioEngine.resyncNow();
    updateTimecodeUi();
  },
});

function showToast(message, kind = 'ok', durationMs = 3400) {
  const el = $('toast');
  el.textContent = message;
  el.className = `toast ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), durationMs);
}

function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const m = String(Math.floor(sec / 60)).padStart(2, '0');
  const s = (sec % 60).toFixed(3).padStart(6, '0');
  return `${m}:${s}`;
}

function fmtBytes(bytes) {
  if (!bytes) return '0 MB';
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

function mediaUrl(filePath) {
  if (!filePath || !state?.mediaBaseUrl) return '';
  return `${state.mediaBaseUrl}/media?token=${encodeURIComponent(state.mediaToken)}&path=${encodeURIComponent(filePath)}`;
}

function getEffectiveAudio(take) {
  if (!take) return { path: null, offsetMs: 0, usingProcessed: false };
  const nudge = Number(take.alignment?.manualNudgeMs) || 0;
  const base = Number(take.alignment?.offsetMs) || 0;
  if (take.activeAudioSource === 'processed_pre_aligned' && take.processedAudioPath) {
    return { path: take.processedAudioPath, offsetMs: nudge, usingProcessed: true };
  }
  if (take.activeAudioSource === 'processed_apply_offset' && take.processedAudioPath) {
    return { path: take.processedAudioPath, offsetMs: base + nudge, usingProcessed: true };
  }
  return { path: take.rawAudioPath, offsetMs: base + nudge, usingProcessed: false };
}

function updateTimecodeUi() {
  const cur = videoEl.currentTime || 0;
  const dur = Number.isFinite(videoEl.duration) ? videoEl.duration : state?.activeTake?.videoMeta?.durationSec || 0;
  $('timecodeDisplay').textContent = `${fmtTime(cur)} / ${fmtTime(dur)}`;
  waveformDeck.setPlayhead(cur);
}

async function loadMediaForActiveTake() {
  const take = state?.activeTake;
  if (!take) return;

  audioEngine.setMediaAuth(state.mediaBaseUrl, state.mediaToken);

  if (take.videoPath) {
    const nextVideoUrl = mediaUrl(take.videoPath);
    if (videoEl.dataset.loadedPath !== take.videoPath) {
      audioEngine.pause();
      videoEl.src = nextVideoUrl;
      videoEl.dataset.loadedPath = take.videoPath;
      $('btnPlayToggle').textContent = '播放';
    }
    $('videoEmpty').classList.add('hidden');
  } else {
    videoEl.removeAttribute('src');
    videoEl.dataset.loadedPath = '';
    $('videoEmpty').classList.remove('hidden');
  }

  const eff = getEffectiveAudio(take);
  audioEngine.setOffsetMs(eff.offsetMs);
  waveformDeck.setOffsetMs(eff.offsetMs);

  const fxToApply = eff.usingProcessed ? { enabled: false } : take.fx;
  audioEngine.applyFx(fxToApply);

  if (eff.path) {
    try {
      await audioEngine.loadAudioUrl(mediaUrl(eff.path));
    } catch (err) {
      showToast(`加载音频预览失败：${err.message}`, 'err');
    }
  } else {
    await audioEngine.loadAudioUrl(null);
  }

  if (take.videoPath || eff.path) {
    try {
      const wf = await api.getWaveforms(take.id);
      waveformDeck.setData(wf);
    } catch {
      // Waveform optional
    }
  } else {
    waveformDeck.setData({ videoWaveform: null, audioWaveform: null });
  }
}

function renderAll(nextState, { reloadMedia = false } = {}) {
  state = nextState;
  const take = state.activeTake;
  const settings = state.settings;

  // 1. Take selector
  const takeSel = $('takeSelect');
  takeSel.innerHTML = '';
  for (const t of state.takes) {
    const opt = document.createElement('option');
    opt.value = t.id;
    opt.textContent = t.name;
    if (t.id === state.activeTakeId) opt.selected = true;
    takeSel.appendChild(opt);
  }

  // 2. Topbar statuses
  const s1Running = Boolean(state.studioOne?.running);
  $('ledStudioOne').classList.toggle('on', s1Running);
  $('txtStudioOne').textContent = s1Running
    ? `Studio One 就绪${state.studioOne.windowTitle ? ` · ${state.studioOne.windowTitle.slice(0, 22)}` : ''}`
    : 'Studio One 未检测';

  const phoneCount = state.lan?.connectedClients || 0;
  $('ledPhone').classList.toggle('on', phoneCount > 0);
  $('txtPhone').textContent = phoneCount > 0 ? `iPhone 已连接 (${phoneCount})` : 'iPhone 未连接';

  const recBtn = $('btnRecordSync');
  recBtn.classList.toggle('recording', Boolean(state.isRecording));
  recBtn.textContent = state.isRecording ? '停止联动录音' : '联动录音';

  // 3. Alignment & Track summary
  const eff = getEffectiveAudio(take);
  $('offsetInput').value = Number(eff.offsetMs.toFixed(2));
  $('chkLockAlign').checked = Boolean(take.alignment?.locked);
  waveformDeck.setOffsetMs(eff.offsetMs);
  waveformDeck.setTrim(take.trim?.startSec || 0, take.trim?.endSec, exportVideoMode === 'trim_encode');

  const syncReadout = $('syncReadout');
  if (take.alignment?.alignedAt) {
    const relMap = { high: '高置信度', medium: '中等置信度', low: '建议叠听微调' };
    const relText = relMap[take.alignment.reliability] || '';
    syncReadout.textContent = `偏移 ${eff.offsetMs >= 0 ? '+' : ''}${eff.offsetMs.toFixed(2)} ms · 匹配度 ${take.alignment.confidence}% (${relText})`;
    syncReadout.className = `sync-readout ${take.alignment.reliability === 'low' ? 'warn' : 'ok'}`;
  } else {
    syncReadout.textContent = '导入视频与吉他音频后点击「自动毫秒对齐」';
    syncReadout.className = 'sync-readout';
  }

  $('lblVideoInfo').textContent = take.videoMeta
    ? `${take.videoMeta.fileName} (${take.videoMeta.video?.width}x${take.videoMeta.video?.height}, ${take.videoMeta.durationSec.toFixed(1)}s)`
    : '未导入';

  if (eff.usingProcessed && take.processedAudioMeta) {
    $('lblAudioInfo').textContent = `[精修回填] ${take.processedAudioMeta.fileName} (${take.processedAudioMeta.durationSec.toFixed(1)}s)`;
  } else if (take.rawAudioMeta) {
    $('lblAudioInfo').textContent = `${take.rawAudioMeta.fileName} (${Math.round((take.rawAudioMeta.audio?.sampleRate || 48000) / 1000)}kHz, ${take.rawAudioMeta.durationSec.toFixed(1)}s)`;
  } else {
    $('lblAudioInfo').textContent = '未导入';
  }

  // 4. Studio One Capture Settings
  $('inpSongDir').value = settings.studioOneSongDir || '';
  const populateHotkeys = (selEl, selected) => {
    selEl.innerHTML = '';
    for (const [id, info] of Object.entries(state.hotkeys || {})) {
      const opt = document.createElement('option');
      opt.value = id;
      opt.textContent = info.label;
      if (id === selected) opt.selected = true;
      selEl.appendChild(opt);
    }
  };
  populateHotkeys($('selRecHotkey'), settings.recordHotkey);
  populateHotkeys($('selStopHotkey'), settings.stopHotkey);
  $('selCountdown').value = String(settings.countdownSec ?? 3);
  $('chkSyncBeep').checked = Boolean(settings.syncBeepEnabled);

  // Recent Studio One audio list
  const recentEl = $('recentAudioList');
  recentEl.innerHTML = '';
  if (!state.recentStudioOneFiles || state.recentStudioOneFiles.length === 0) {
    recentEl.innerHTML = '<div class="hint-text">暂未发现 WAV 文件。请先选择 Studio One 工程目录。</div>';
  } else {
    for (const f of state.recentStudioOneFiles.slice(0, 10)) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'recent-item';
      btn.innerHTML = `<span class="recent-item-name">${escapeHtml(f.fileName)}</span><span class="recent-item-meta">${fmtBytes(f.sizeBytes)}</span>`;
      btn.onclick = async () => {
        try {
          const next = await api.attachRawAudio(f.path, take.id);
          renderAll(next, { reloadMedia: true });
          showToast(`已载入 Studio One 音轨：${f.fileName}`);
        } catch (err) {
          showToast(err.message, 'err');
        }
      };
      recentEl.appendChild(btn);
    }
  }

  // 5. QR Pairing & LAN interfaces
  const lanSel = $('selLanIp');
  lanSel.innerHTML = '';
  for (const nic of state.lan?.interfaces || []) {
    const opt = document.createElement('option');
    opt.value = nic.address;
    opt.textContent = `${nic.address} (${nic.name})`;
    if (nic.address === state.lan.ip) opt.selected = true;
    lanSel.appendChild(opt);
  }
  $('qrBox').innerHTML = qrMode === 'https' ? (state.lan?.qrHttpsSvg || '') : (state.lan?.qrHttpSvg || '');
  $('txtQrUrl').textContent = qrMode === 'https' ? (state.lan?.httpsUrl || '') : (state.lan?.httpUrl || '');

  // 6. Audio FX Panel
  const fx = take.fx || {};
  $('chkFxEnabled').checked = Boolean(fx.enabled);
  $('fxNoticeProcessed').classList.toggle('hidden', !eff.usingProcessed);

  const revSel = $('selReverbPreset');
  if (revSel.options.length === 0) {
    for (const p of state.reverbPresets || []) {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = p.label;
      revSel.appendChild(opt);
    }
    const cust = document.createElement('option');
    cust.value = 'custom';
    cust.textContent = '自定义卷积 IR (.wav)';
    revSel.appendChild(cust);
  }
  revSel.value = fx.reverbPreset || 'plate';
  $('customIrRow').classList.toggle('hidden', revSel.value !== 'custom');
  $('inpCustomIr').value = fx.customIrPath || '';

  $('rngReverbMix').value = fx.reverbMix ?? 0.22;
  $('valReverbMix').textContent = `${Math.round((fx.reverbMix ?? 0.22) * 100)}%`;
  $('rngReverbDecay').value = fx.reverbDecay ?? 1.8;
  $('valReverbDecay').textContent = `${Number(fx.reverbDecay ?? 1.8).toFixed(1)} s`;
  $('rngPreDelay').value = fx.preDelayMs ?? 14;
  $('valPreDelay').textContent = `${Math.round(fx.preDelayMs ?? 14)} ms`;
  $('rngHp').value = fx.highPassHz ?? 75;
  $('valHp').textContent = `${Math.round(fx.highPassHz ?? 75)} Hz`;
  $('rngLowEq').value = fx.lowGainDb ?? 0;
  $('valLowEq').textContent = `${Number(fx.lowGainDb ?? 0).toFixed(1)} dB`;
  $('rngMidEq').value = fx.midGainDb ?? 0;
  $('valMidEq').textContent = `${Number(fx.midGainDb ?? 0).toFixed(1)} dB`;
  $('rngHighEq').value = fx.highGainDb ?? 0;
  $('valHighEq').textContent = `${Number(fx.highGainDb ?? 0).toFixed(1)} dB`;
  $('chkComp').checked = Boolean(fx.compEnabled);
  $('chkNormLufs').checked = Boolean(fx.normalizeLufs);
  $('rngGain').value = fx.gainDb ?? 0;
  $('valGain').textContent = `${Number(fx.gainDb ?? 0).toFixed(1)} dB`;
  $('rngAmbient').value = fx.ambientBleedPct ?? 0;
  $('valAmbient').textContent = `${Math.round(fx.ambientBleedPct ?? 0)}%`;

  // 7. Export & Studio One Round-Trip Panel
  $('inpRoundTripDir').value = settings.roundTripWatchDir || '';
  $('inpExportDir').value = settings.exportDir || '';
  $('inpTrimStart').value = Number((take.trim?.startSec || 0).toFixed(2));
  $('inpTrimEnd').value = Number((take.trim?.endSec ?? take.videoMeta?.durationSec ?? 0).toFixed(2));

  if (take.stemsBundle?.alignedWavPath) {
    $('lblStemsStatus').textContent = `已导出对齐分轨：${take.stemsBundle.alignedWavPath.split(/[\\/]/).pop()}`;
  } else {
    $('lblStemsStatus').textContent = '';
  }

  const srcSel = $('selAudioSource');
  const hasProc = Boolean(take.processedAudioPath);
  srcSel.options[1].disabled = !hasProc;
  srcSel.options[2].disabled = !hasProc;
  srcSel.value = take.activeAudioSource || 'raw';

  // Export History
  const expEl = $('exportHistoryList');
  expEl.innerHTML = '';
  if (!take.exports || take.exports.length === 0) {
    expEl.innerHTML = '<div class="hint-text">尚未导出成片。</div>';
  } else {
    for (const rec of take.exports.slice(0, 8)) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'recent-item';
      const base = rec.outputPath.split(/[\\/]/).pop();
      btn.innerHTML = `<span class="recent-item-name">${escapeHtml(base)}</span><span class="recent-item-meta">定位</span>`;
      btn.onclick = () => api.revealPath(rec.outputPath);
      expEl.appendChild(btn);
    }
  }

  if (reloadMedia) {
    loadMediaForActiveTake();
  }
  updateTimecodeUi();
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// --- Wire UI Events ---

// Inspector Tabs
document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.onclick = () => {
    const tab = btn.dataset.tab;
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b === btn));
    ['capture', 'fx', 'export'].forEach((id) => {
      $(`pane-${id}`).classList.toggle('hidden', id !== tab);
    });
  };
});

// Take Switching
$('takeSelect').onchange = async (e) => {
  const next = await api.selectTake(e.target.value);
  renderAll(next, { reloadMedia: true });
};
$('btnNewTake').onclick = async () => {
  const next = await api.createTake();
  renderAll(next, { reloadMedia: true });
  showToast(`已新建 ${next.activeTake.name}`);
};
$('btnDeleteTake').onclick = async () => {
  if (!state?.activeTakeId) return;
  const next = await api.deleteTake(state.activeTakeId);
  renderAll(next, { reloadMedia: true });
};

// Studio One Status & Synced Record
$('btnStudioOneStatus').onclick = async () => {
  const next = await api.refreshStudioOne();
  renderAll(next);
  showToast(next.studioOne.running ? '已检测到 Studio One Pro' : '未检测到 Studio One Pro 运行', next.studioOne.running ? 'ok' : 'err');
};

$('btnRecordSync').onclick = async () => {
  if (!state.isRecording) {
    const res = await api.startSyncedRecording();
    state.isRecording = true;
    renderAll(state);
    if (res.studioOne?.ok) {
      showToast('已联动触发 Studio One Pro 与 iPhone 开始录音');
    } else {
      showToast(res.studioOne?.message || '已向 iPhone 发送开录信号（未检测到 Studio One 窗口）', 'err');
    }
  } else {
    await api.stopSyncedRecording();
    state.isRecording = false;
    renderAll(state);
    showToast('已停止联动录音，正在等待 Studio One WAV 与 iPhone 视频回传');
  }
};

// File Picking & Drag-Drop
async function pickAndAttachVideo() {
  const filePath = await api.pickFile('video');
  if (!filePath) return;
  const next = await api.attachVideo(filePath, state.activeTakeId);
  renderAll(next, { reloadMedia: true });
  showToast('已导入 iPhone 视频');
}

async function pickAndAttachAudio() {
  const filePath = await api.pickFile('audio');
  if (!filePath) return;
  const next = await api.attachRawAudio(filePath, state.activeTakeId);
  renderAll(next, { reloadMedia: true });
  showToast('已导入 Studio One 音频');
}

$('btnEmptyPickVideo').onclick = pickAndAttachVideo;
$('btnPickVideoInline').onclick = pickAndAttachVideo;
$('btnEmptyPickAudio').onclick = pickAndAttachAudio;
$('btnPickAudioInline').onclick = pickAndAttachAudio;

const dropZone = $('dropZone');
dropZone.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropZone.classList.add('drag-over');
});
dropZone.addEventListener('dragleave', () => dropZone.classList.remove('drag-over'));
dropZone.addEventListener('drop', async (e) => {
  e.preventDefault();
  dropZone.classList.remove('drag-over');
  for (const file of Array.from(e.dataTransfer.files || [])) {
    const p = file.path;
    if (!p) continue;
    const ext = p.slice(p.lastIndexOf('.')).toLowerCase();
    try {
      if (['.mov', '.mp4', '.m4v', '.webm', '.mkv'].includes(ext)) {
        const next = await api.attachVideo(p, state.activeTakeId);
        renderAll(next, { reloadMedia: true });
        showToast(`已拖入视频：${file.name}`);
      } else if (['.wav', '.aif', '.aiff', '.flac', '.mp3', '.m4a'].includes(ext)) {
        const next = await api.attachRawAudio(p, state.activeTakeId);
        renderAll(next, { reloadMedia: true });
        showToast(`已拖入音频：${file.name}`);
      }
    } catch (err) {
      showToast(err.message, 'err');
    }
  }
});

// Transport Controls
async function togglePlay() {
  if (!videoEl.src) return;
  if (audioEngine.isPlaying) {
    audioEngine.pause();
    $('btnPlayToggle').textContent = '播放';
  } else {
    try {
      await audioEngine.play();
      $('btnPlayToggle').textContent = '暂停';
    } catch (err) {
      showToast(`播放失败：${err.message}`, 'err');
    }
  }
}

$('btnPlayToggle').onclick = togglePlay;
$('btnJumpStart').onclick = () => {
  if (!videoEl.src) return;
  videoEl.currentTime = 0;
  audioEngine.resyncNow();
  updateTimecodeUi();
};
videoEl.addEventListener('loadedmetadata', updateTimecodeUi);
videoEl.addEventListener('timeupdate', updateTimecodeUi);
videoEl.addEventListener('ended', () => {
  audioEngine.pause();
  $('btnPlayToggle').textContent = '播放';
});

document.addEventListener('keydown', (e) => {
  if (e.code === 'Space' && !['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement?.tagName)) {
    e.preventDefault();
    togglePlay();
  }
});

// Monitor Mode Segmented Control
document.querySelectorAll('#monitorModeSeg .seg-btn').forEach((btn) => {
  btn.onclick = () => {
    document.querySelectorAll('#monitorModeSeg .seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
    audioEngine.setMonitorMode(btn.dataset.mode);
  };
});

// Waveform Zoom
$('zoomRange').oninput = (e) => {
  const z = Number(e.target.value);
  $('zoomVal').textContent = `${z}x`;
  waveformDeck.setZoom(z);
};

// Auto-Align & Millisecond Nudge
$('btnAutoAlign').onclick = async () => {
  const btn = $('btnAutoAlign');
  btn.disabled = true;
  btn.textContent = '分析波形中...';
  try {
    const res = await api.runAutoAlign(state.activeTakeId);
    renderAll(res, { reloadMedia: false });
    if (res.waveforms) waveformDeck.setData(res.waveforms);
    const eff = getEffectiveAudio(res.activeTake);
    audioEngine.setOffsetMs(eff.offsetMs);
    waveformDeck.setOffsetMs(eff.offsetMs);
    showToast(`自动对齐完成：偏移 ${eff.offsetMs >= 0 ? '+' : ''}${eff.offsetMs.toFixed(2)} ms（匹配度 ${res.activeTake.alignment.confidence}%）`);
  } catch (err) {
    showToast(err.message, 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = '自动毫秒对齐';
  }
};

async function applyOffsetChange(newTotalMs) {
  const take = state.activeTake;
  if (!take) return;
  let patch;
  if (take.activeAudioSource === 'processed_pre_aligned') {
    patch = { manualNudgeMs: Number(newTotalMs.toFixed(2)) };
  } else {
    const base = Number(take.alignment?.offsetMs) || 0;
    patch = { manualNudgeMs: Number((newTotalMs - base).toFixed(2)) };
  }
  audioEngine.setOffsetMs(newTotalMs);
  waveformDeck.setOffsetMs(newTotalMs);
  const next = await api.updateAlignment(take.id, patch);
  renderAll(next, { reloadMedia: false });
}

document.querySelectorAll('.btn-nudge').forEach((btn) => {
  btn.onclick = () => {
    const delta = Number(btn.dataset.delta) || 0;
    const cur = Number($('offsetInput').value) || 0;
    applyOffsetChange(cur + delta);
  };
});

$('offsetInput').onchange = (e) => {
  applyOffsetChange(Number(e.target.value) || 0);
};

$('chkLockAlign').onchange = async (e) => {
  const next = await api.updateAlignment(state.activeTakeId, { locked: e.target.checked });
  renderAll(next);
  showToast(e.target.checked ? '已锁定对齐偏移，外部处理回填将保持同步' : '已解锁对齐偏移');
};

// Capture & Studio One Settings
$('btnPickSongDir').onclick = async () => {
  const dir = await api.pickDirectory('选择 Studio One 工程目录（或其 Media 目录）');
  if (!dir) return;
  const next = await api.updateSettings({ studioOneSongDir: dir });
  renderAll(next);
  showToast('已开始监听 Studio One 录音目录');
};
$('selRecHotkey').onchange = async (e) => renderAll(await api.updateSettings({ recordHotkey: e.target.value }));
$('selStopHotkey').onchange = async (e) => renderAll(await api.updateSettings({ stopHotkey: e.target.value }));
$('selCountdown').onchange = async (e) => renderAll(await api.updateSettings({ countdownSec: Number(e.target.value) }));
$('chkSyncBeep').onchange = async (e) => renderAll(await api.updateSettings({ syncBeepEnabled: e.target.checked }));
$('btnRefreshFiles').onclick = async () => renderAll(await api.getBootstrap());

// QR Mode & LAN IP
document.querySelectorAll('#qrModeSeg .seg-btn').forEach((btn) => {
  btn.onclick = () => {
    qrMode = btn.dataset.qrmode;
    document.querySelectorAll('#qrModeSeg .seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
    if (state) renderAll(state);
  };
});
$('selLanIp').onchange = async (e) => {
  const next = await api.updateSettings({ preferredLanIp: e.target.value });
  renderAll(next);
};

// Audio FX Live Controls
function pushFxPatch(patch) {
  if (!state?.activeTake) return;
  state.activeTake.fx = { ...(state.activeTake.fx || {}), ...patch };
  const eff = getEffectiveAudio(state.activeTake);
  if (!eff.usingProcessed) {
    audioEngine.applyFx(state.activeTake.fx);
  }
  clearTimeout(fxDebounce);
  fxDebounce = setTimeout(async () => {
    const next = await api.updateFx(state.activeTakeId, patch);
    renderAll(next, { reloadMedia: false });
  }, 160);
}

$('chkFxEnabled').onchange = (e) => pushFxPatch({ enabled: e.target.checked });
$('selReverbPreset').onchange = (e) => {
  const preset = e.target.value;
  $('customIrRow').classList.toggle('hidden', preset !== 'custom');
  const found = (state.reverbPresets || []).find((p) => p.id === preset);
  const patch = { reverbPreset: preset };
  if (found && found.decaySec > 0) {
    patch.reverbDecay = found.decaySec;
    patch.preDelayMs = found.preDelayMs;
    $('rngReverbDecay').value = found.decaySec;
    $('valReverbDecay').textContent = `${found.decaySec.toFixed(1)} s`;
    $('rngPreDelay').value = found.preDelayMs;
    $('valPreDelay').textContent = `${found.preDelayMs} ms`;
  }
  pushFxPatch(patch);
};
$('btnPickIr').onclick = async () => {
  const p = await api.pickFile('ir');
  if (!p) return;
  $('inpCustomIr').value = p;
  pushFxPatch({ reverbPreset: 'custom', customIrPath: p });
};
$('rngReverbMix').oninput = (e) => {
  const v = Number(e.target.value);
  $('valReverbMix').textContent = `${Math.round(v * 100)}%`;
  pushFxPatch({ reverbMix: v });
};
$('rngReverbDecay').oninput = (e) => {
  const v = Number(e.target.value);
  $('valReverbDecay').textContent = `${v.toFixed(1)} s`;
  pushFxPatch({ reverbDecay: v });
};
$('rngPreDelay').oninput = (e) => {
  const v = Number(e.target.value);
  $('valPreDelay').textContent = `${Math.round(v)} ms`;
  pushFxPatch({ preDelayMs: v });
};
$('rngHp').oninput = (e) => {
  const v = Number(e.target.value);
  $('valHp').textContent = `${Math.round(v)} Hz`;
  pushFxPatch({ highPassHz: v });
};
$('rngLowEq').oninput = (e) => {
  const v = Number(e.target.value);
  $('valLowEq').textContent = `${v.toFixed(1)} dB`;
  pushFxPatch({ lowGainDb: v });
};
$('rngMidEq').oninput = (e) => {
  const v = Number(e.target.value);
  $('valMidEq').textContent = `${v.toFixed(1)} dB`;
  pushFxPatch({ midGainDb: v });
};
$('rngHighEq').oninput = (e) => {
  const v = Number(e.target.value);
  $('valHighEq').textContent = `${v.toFixed(1)} dB`;
  pushFxPatch({ highGainDb: v });
};
$('chkComp').onchange = (e) => pushFxPatch({ compEnabled: e.target.checked });
$('chkNormLufs').onchange = (e) => pushFxPatch({ normalizeLufs: e.target.checked });
$('rngGain').oninput = (e) => {
  const v = Number(e.target.value);
  $('valGain').textContent = `${v.toFixed(1)} dB`;
  pushFxPatch({ gainDb: v });
};
$('rngAmbient').oninput = (e) => {
  const v = Number(e.target.value);
  $('valAmbient').textContent = `${Math.round(v)}%`;
  pushFxPatch({ ambientBleedPct: v });
};

// Export & Studio One Round-Trip Controls
document.querySelectorAll('#exportModeSeg .seg-btn').forEach((btn) => {
  btn.onclick = () => {
    exportVideoMode = btn.dataset.exportmode;
    document.querySelectorAll('#exportModeSeg .seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
    $('trimRow').classList.toggle('hidden', exportVideoMode !== 'trim_encode');
    if (state?.activeTake) {
      waveformDeck.setTrim(state.activeTake.trim?.startSec || 0, state.activeTake.trim?.endSec, exportVideoMode === 'trim_encode');
    }
  };
});

$('inpTrimStart').onchange = async (e) => {
  const next = await api.updateTrim(state.activeTakeId, { startSec: Math.max(0, Number(e.target.value) || 0) });
  renderAll(next);
};
$('inpTrimEnd').onchange = async (e) => {
  const next = await api.updateTrim(state.activeTakeId, { endSec: Math.max(0, Number(e.target.value) || 0) });
  renderAll(next);
};

$('btnOpenRoundTripDir').onclick = () => api.revealPath(state?.settings?.roundTripWatchDir);
$('btnPickExportDir').onclick = async () => {
  const dir = await api.pickDirectory('选择导出目录');
  if (!dir) return;
  renderAll(await api.updateSettings({ exportDir: dir }));
};

$('btnExportStems').onclick = async () => {
  const btn = $('btnExportStems');
  btn.disabled = true;
  btn.textContent = '正在生成 00:00 原生对齐分轨包...';
  try {
    const res = await api.exportAlignedStems(state.activeTakeId, { trimMode: exportVideoMode });
    renderAll(res.snapshot);
    showToast('已导出 00:00 同起点对齐分轨包（视频 + 24-bit WAV），可直接拖入 Studio One 混音');
    await api.revealPath(res.bundle.alignedWavPath);
  } catch (err) {
    showToast(err.message, 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = '导出同起点对齐分轨包（视频 + 24-bit WAV）';
  }
};

$('btnPickProcessed').onclick = async () => {
  const filePath = await api.pickFile('audio');
  if (!filePath) return;
  try {
    const next = await api.attachProcessedAudio(filePath, state.activeTakeId);
    renderAll(next, { reloadMedia: true });
    showToast('已回填 Studio One 处理后音轨，对齐偏移已自动保持同步');
  } catch (err) {
    showToast(err.message, 'err');
  }
};

$('btnClearProcessed').onclick = async () => {
  const next = await api.setActiveAudioSource(state.activeTakeId, 'raw');
  renderAll(next, { reloadMedia: true });
  showToast('已切回原始 Studio One 干声');
};

$('selAudioSource').onchange = async (e) => {
  const next = await api.setActiveAudioSource(state.activeTakeId, e.target.value);
  renderAll(next, { reloadMedia: true });
};

$('btnExportMp4').onclick = async () => {
  const btn = $('btnExportMp4');
  btn.disabled = true;
  btn.textContent = '正在渲染合成...';
  $('exportProgressWrap').classList.remove('hidden');
  $('exportProgressFill').style.width = '10%';
  $('exportProgressText').textContent = '10%';
  try {
    const res = await api.exportFinalVideo(state.activeTakeId, { videoMode: exportVideoMode });
    $('exportProgressFill').style.width = '100%';
    $('exportProgressText').textContent = '100%';
    renderAll(res.snapshot);
    showToast('原生对齐成品 MP4 导出完成！');
    await api.revealPath(res.exportRecord.outputPath);
  } catch (err) {
    showToast(err.message, 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = '一键导出原生对齐 MP4';
    setTimeout(() => $('exportProgressWrap').classList.add('hidden'), 1400);
  }
};

// Real-time Backend Events (LAN upload, Studio One watcher, Export Progress)
api.onEvent(async (ev) => {
  if (!ev) return;
  if (ev.type === 'export-progress') {
    $('exportProgressFill').style.width = `${ev.progress}%`;
    $('exportProgressText').textContent = `${ev.progress}%`;
    return;
  }
  if (ev.type === 'error') {
    showToast(ev.message, 'err');
    return;
  }
  const snap = await api.getBootstrap();
  const shouldReload = ['auto-captured-raw-audio', 'auto-captured-processed-audio', 'iphone-video-uploaded', 'auto-aligned'].includes(ev.type);
  renderAll(snap, { reloadMedia: shouldReload });

  if (ev.type === 'auto-captured-raw-audio') {
    showToast(`已自动捕获 Studio One 新录音：${ev.fileName}`);
  } else if (ev.type === 'auto-captured-processed-audio') {
    showToast(`已自动回填精修音轨：${ev.fileName}`);
  } else if (ev.type === 'iphone-video-uploaded') {
    showToast(`已收到 iPhone 回传视频：${ev.fileName}`);
  } else if (ev.type === 'auto-aligned') {
    showToast(`已完成自动毫秒对齐：${ev.take.alignment.offsetMs} ms`);
  }
});

// Animation Loop: Timecode, Playhead, Audio Drift Check, Stereo Peak Meters
function tick() {
  if (audioEngine.isPlaying) {
    audioEngine.checkDrift();
    updateTimecodeUi();
  }
  const { left, right } = audioEngine.getMeterLevels();
  $('vuFillL').style.width = `${left}%`;
  $('vuFillR').style.width = `${right}%`;
  requestAnimationFrame(tick);
}

// Bootstrap
(async () => {
  try {
    const snap = await api.getBootstrap();
    renderAll(snap, { reloadMedia: true });
    requestAnimationFrame(tick);
  } catch (err) {
    showToast(`初始化失败：${err.message}`, 'err', 6000);
  }
})();
