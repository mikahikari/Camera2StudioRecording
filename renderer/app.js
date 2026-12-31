import { SyncAudioEngine } from './audioEngine.js';
import { WaveformDeck } from './waveformCanvas.js';

export const VIDEO_EXTENSIONS = new Set(['.mov', '.mp4', '.m4v', '.webm', '.mkv']);
export const AUDIO_EXTENSIONS = new Set(['.wav', '.aif', '.aiff', '.flac', '.mp3', '.m4a']);

// Unified bridge: native Electron IPC when inside desktop shell, HTTP fallback when running standalone
export function createApiBridge(win = typeof window !== 'undefined' ? window : globalThis) {
  if (win?.toneSyncApi) return win.toneSyncApi;

  const search = win?.location?.search || '';
  const urlParams = new URLSearchParams(search);
  let apiToken = urlParams.get('token') || '';
  if (apiToken && win?.history?.replaceState) {
    urlParams.delete('token');
    const cleanQuery = urlParams.toString();
    const cleanUrl = `${win.location?.pathname || '/'}${cleanQuery ? `?${cleanQuery}` : ''}${win.location?.hash || ''}`;
    win.history.replaceState(null, '', cleanUrl);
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
    getPathForFile: (file) => (file && typeof file.path === 'string' ? file.path : ''),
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
    toggleSyncedRecording: () => post('/api/toggle-recording'),
    discardAndRestartRecording: (uploadId) => post('/api/discard-restart-recording', { uploadId }),
    refreshStudioOne: () => post('/api/refresh-studio-one'),
    listMidiPorts: () => post('/api/list-midi-ports'),
    listDeviceTokens: () => post('/api/list-device-tokens'),
    createDeviceToken: (opts) => post('/api/create-device-token', opts || {}),
    revokeDeviceToken: (tokenId) => post('/api/revoke-device-token', { tokenId }),
    rotateLanPairingToken: () => post('/api/rotate-lan-token'),
    resetLocalCa: () => post('/api/reset-local-ca'),
    generateProxy: (takeId) => post('/api/generate-proxy', { takeId }),
    selectCandidateAudio: (takeId, candidatePath) => post('/api/select-candidate-audio', { takeId, candidatePath }),
    importMediaBatch: (filePaths) => post('/api/import-media-batch', { filePaths }),
    probeExternalCamera: () => post('/api/probe-external-camera'),
    exportAlignedStems: (takeId, options) => post('/api/export-stems', { takeId, options }),
    exportFinalVideo: (takeId, options) => post('/api/export-video', { takeId, options }),
    onEvent: () => () => {},
  };
}

export function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const totalMs = Math.round(sec * 1000);
  const mins = Math.floor(totalMs / 60000);
  const remMs = totalMs % 60000;
  const wholeSec = Math.floor(remMs / 1000);
  const ms = remMs % 1000;
  return `${String(mins).padStart(2, '0')}:${String(wholeSec).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

export function getFileExtension(filePath) {
  const normalized = String(filePath || '');
  const lastSep = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'));
  const base = lastSep >= 0 ? normalized.slice(lastSep + 1) : normalized;
  const dot = base.lastIndexOf('.');
  return dot > 0 && dot < base.length - 1 ? base.slice(dot).toLowerCase() : '';
}

export function resolveDroppedFilePath(file, apiBridge) {
  if (!file) return '';
  if (apiBridge && typeof apiBridge.getPathForFile === 'function') {
    try {
      const resolved = apiBridge.getPathForFile(file);
      if (typeof resolved === 'string' && resolved.length > 0) return resolved;
    } catch {
      // Fall back to legacy File.path when non-native File object is passed
    }
  }
  return typeof file.path === 'string' ? file.path : '';
}

export function getEffectiveTrimEnd(take) {
  if (!take) return null;
  if (take.trim?.endSec != null && Number.isFinite(Number(take.trim.endSec))) {
    return Number(take.trim.endSec);
  }
  const dur = take.videoMeta?.durationSec;
  return dur != null && Number.isFinite(Number(dur)) && Number(dur) > 0 ? Number(dur) : null;
}

export function validateTrimUpdate({ field, rawValue, take }) {
  const str = String(rawValue ?? '').trim();
  const dur = take?.videoMeta?.durationSec;
  const maxDur = dur != null && Number.isFinite(Number(dur)) && Number(dur) > 0 ? Number(dur) : null;
  const curStart = Math.max(0, Number(take?.trim?.startSec) || 0);
  const curEffEnd = getEffectiveTrimEnd(take);

  if (field === 'startSec') {
    let val = str === '' ? 0 : Number(str);
    if (!Number.isFinite(val)) {
      return { ok: false, error: '裁切入点必须是有效数字' };
    }
    val = Math.max(0, Number(val.toFixed(2)));
    if (maxDur != null && val >= maxDur) {
      return { ok: false, error: '裁切入点必须小于视频总时长' };
    }
    if (curEffEnd != null && val >= curEffEnd) {
      return { ok: false, error: '裁切入点必须小于出点' };
    }
    return { ok: true, patch: { startSec: val } };
  }

  if (field === 'endSec') {
    if (str === '') {
      if (maxDur != null && curStart >= maxDur) {
        return { ok: false, error: '裁切入点已超出视频总时长，无法清空出点' };
      }
      return { ok: true, patch: { endSec: null } };
    }
    let val = Number(str);
    if (!Number.isFinite(val)) {
      return { ok: false, error: '裁切出点必须是有效数字' };
    }
    if (val < 0) {
      return { ok: false, error: '裁切出点不能小于 0' };
    }
    let clampedMessage = null;
    if (maxDur != null && val > maxDur) {
      val = Number(maxDur.toFixed(2));
      clampedMessage = `出点已限制在视频总时长 ${val}s 内`;
    } else {
      val = Number(val.toFixed(2));
    }
    if (val <= curStart) {
      return { ok: false, error: '裁切出点必须大于入点' };
    }
    return { ok: true, patch: { endSec: val }, clampedMessage };
  }

  return { ok: false, error: '无效的裁切字段' };
}

function fmtBytes(bytes) {
  if (!bytes) return '0 MB';
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function initApp(deps = {}) {
  const win = deps.window || window;
  const doc = deps.document || document;
  const api = deps.api || createApiBridge(win);
  const autoTick = deps.autoTick !== undefined ? deps.autoTick : true;
  const fxDebounceMs = deps.fxDebounceMs !== undefined ? deps.fxDebounceMs : 160;
  const $ = (id) => doc.getElementById(id);

  let state = null;
  let lastRenderedTakeId = null;
  let qrMode = 'http';
  let exportVideoMode = 'copy';
  let toastTimer = null;
  let rafId = null;
  let destroyed = false;

  // Concurrency guards & pending queues
  const pendingFxByTake = new Map(); // takeId -> { patch: Record<string, any>, timer: ReturnType<typeof setTimeout> | null }
  let fxRequestSeq = 0;
  let mediaLoadSeq = 0;
  let latestAudioLoadDone = false;
  let alignmentReqSeq = 0;
  let eventRefreshSeq = 0;
  let pendingEventReload = false;
  let recordActionPending = false;
  let dropDragDepth = 0;

  const videoEl = $('videoPlayer');
  const audioEngine = deps.audioEngine || new SyncAudioEngine(videoEl);
  const waveformDeck =
    deps.waveformDeck ||
    new WaveformDeck($('waveformCanvas'), {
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
    if (!el) return;
    el.textContent = message;
    el.className = `toast ${kind}`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), durationMs);
  }

  function mediaUrl(filePath) {
    if (!filePath || !state?.mediaBaseUrl) return '';
    return `${state.mediaBaseUrl}/media?token=${encodeURIComponent(state.mediaToken)}&path=${encodeURIComponent(filePath)}`;
  }

  function getEffectiveAudio(take) {
    if (!take) return { path: null, offsetMs: 0, driftPpm: 0, usingProcessed: false, versionKey: null };
    const nudge = Number(take.alignment?.manualNudgeMs) || 0;
    const postNudge = Number(take.alignment?.postAlignNudgeMs) || 0;
    const base = Number(take.alignment?.offsetMs) || 0;
    const driftPpm = take.alignment?.driftCompEnabled ? (Number(take.alignment?.driftPpm) || 0) : 0;
    if (take.activeAudioSource === 'processed_pre_aligned' && take.processedAudioPath) {
      const ver = take.processedAudioMeta?.mtimeMs ?? take.updatedAt ?? null;
      return { path: take.processedAudioPath, offsetMs: postNudge, driftPpm: 0, usingProcessed: true, versionKey: ver };
    }
    if (take.activeAudioSource === 'processed_apply_offset' && take.processedAudioPath) {
      const ver = take.processedAudioMeta?.mtimeMs ?? take.updatedAt ?? null;
      return { path: take.processedAudioPath, offsetMs: base + nudge, driftPpm, usingProcessed: true, versionKey: ver };
    }
    const ver = take.rawAudioMeta?.mtimeMs ?? take.updatedAt ?? null;
    return { path: take.rawAudioPath, offsetMs: base + nudge, driftPpm, usingProcessed: false, versionKey: ver };
  }

  function playDesktopSyncChirp({ freqStartHz = 300, freqEndHz = 3600, durationMs = 60 } = {}) {
    try {
      const AudioCtx = win.AudioContext || win.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = audioEngine.ctx || new AudioCtx();
      if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
        ctx.resume().catch(() => {});
      }
      const now = ctx.currentTime;
      const endAt = now + Math.max(0.02, durationMs / 1000);
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freqStartHz, now);
      if (typeof osc.frequency.exponentialRampToValueAtTime === 'function') {
        osc.frequency.exponentialRampToValueAtTime(freqEndHz, endAt);
      }
      gain.gain.setValueAtTime(0.35, now);
      gain.gain.exponentialRampToValueAtTime(0.001, endAt);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.onended = () => {
        try { osc.disconnect(); } catch {}
        try { gain.disconnect(); } catch {}
      };
      osc.start(now);
      osc.stop(endAt);
    } catch {}
  }

  function getDesiredAudioSpec(take) {
    const eff = getEffectiveAudio(take);
    return {
      url: eff.path ? mediaUrl(eff.path) : null,
      versionKey: eff.versionKey ?? null,
    };
  }

  function stopAndClearVideo() {
    audioEngine.pause();
    videoEl.removeAttribute('src');
    if (typeof videoEl.load === 'function') {
      videoEl.load();
    }
    videoEl.dataset.loadedPath = '';
    $('btnPlayToggle').textContent = '播放';
    $('videoEmpty').classList.remove('hidden');
  }

  function updateTimecodeUi() {
    const cur = videoEl.currentTime || 0;
    const dur = Number.isFinite(videoEl.duration) ? videoEl.duration : state?.activeTake?.videoMeta?.durationSec || 0;
    $('timecodeDisplay').textContent = `${fmtTime(cur)} / ${fmtTime(dur)}`;
    waveformDeck.setPlayhead(cur);
  }

  function getDetectedDawLabel(studioOne) {
    if (studioOne?.dawName) return String(studioOne.dawName);
    if (/^Studio Pro(?:[\s._-]|$)/i.test(String(studioOne?.processName || ''))) return 'Studio Pro';
    if (/^Studio Pro\b/i.test(String(studioOne?.windowTitle || ''))) return 'Studio Pro';
    return 'Studio One';
  }

  function updateTopbarStatusUi() {
    if (!state) return;
    const s1Running = Boolean(state.studioOne?.running);
    const dawLabel = getDetectedDawLabel(state.studioOne);
    $('ledStudioOne').classList.toggle('on', s1Running);
    $('txtStudioOne').textContent = s1Running
      ? `${dawLabel} 就绪${state.studioOne.windowTitle ? ` · ${state.studioOne.windowTitle.slice(0, 22)}` : ''}`
      : 'Studio Pro / One 未检测';

    const phoneCount = state.lan?.connectedClients || 0;
    $('ledPhone').classList.toggle('on', phoneCount > 0);
    $('txtPhone').textContent = phoneCount > 0 ? `iPhone 已连接 (${phoneCount})` : 'iPhone 未连接';

    const recBtn = $('btnRecordSync');
    recBtn.disabled = recordActionPending;
    recBtn.classList.toggle('recording', Boolean(state.isRecording));
    const phase = state.recordingState?.phase || (state.isRecording ? 'recording' : 'idle');
    if (!recordActionPending) {
      if (state.isRecording && phase === 'countdown') {
        recBtn.textContent = '取消倒计时';
      } else {
        recBtn.textContent = state.isRecording ? '停止联动录音' : '联动录音';
      }
    }

    const consistency = state.songDirConsistency;
    if ($('songDirWarnBanner') && $('txtSongDirWarn')) {
      const mismatch = Boolean(consistency && consistency.consistent === false && consistency.message);
      $('songDirWarnBanner').classList.toggle('hidden', !mismatch);
      if (mismatch) $('txtSongDirWarn').textContent = consistency.message;
    }
  }

  function syncSelectOptions(selEl, entries, selectedValue) {
    const existing = Array.from(selEl.options || selEl.children || []);
    let same = existing.length === entries.length;
    if (same) {
      for (let i = 0; i < entries.length; i++) {
        if (
          String(existing[i].value) !== String(entries[i].value) ||
          String(existing[i].textContent) !== String(entries[i].label)
        ) {
          same = false;
          break;
        }
      }
    }
    if (!same) {
      selEl.innerHTML = '';
      for (const item of entries) {
        const opt = doc.createElement('option');
        opt.value = String(item.value);
        opt.textContent = String(item.label);
        if (String(item.value) === String(selectedValue)) opt.selected = true;
        selEl.appendChild(opt);
      }
    }
    if (selectedValue !== undefined && selectedValue !== null) {
      selEl.value = String(selectedValue);
    }
  }

  function setInputValueSafely(inputEl, value, force = false) {
    if (!inputEl) return;
    if (force || doc.activeElement !== inputEl) {
      inputEl.value = value;
    }
  }

  function syncTrimInputs(take, force = false) {
    const startVal = Number((take?.trim?.startSec || 0).toFixed(2));
    const effEnd = getEffectiveTrimEnd(take);
    setInputValueSafely($('inpTrimStart'), startVal, force);
    setInputValueSafely($('inpTrimEnd'), effEnd != null ? Number(effEnd.toFixed(2)) : '', force);
    waveformDeck.setTrim(take?.trim?.startSec || 0, effEnd, exportVideoMode === 'trim_encode');
  }

  async function restoreLatestAudio(expectedSeq, targetUrl, versionKey = null) {
    if (destroyed || expectedSeq !== mediaLoadSeq) return;
    try {
      await audioEngine.loadAudioUrl(targetUrl, versionKey);
    } catch {
      // Ignore if superseded or unavailable
    }
  }

  async function loadMediaForActiveTake() {
    const take = state?.activeTake;
    const seq = ++mediaLoadSeq;
    latestAudioLoadDone = false;

    if (!take) {
      stopAndClearVideo();
      try {
        await audioEngine.loadAudioUrl(null);
      } catch {}
      waveformDeck.setData({ videoWaveform: null, audioWaveform: null });
      latestAudioLoadDone = true;
      return;
    }

    const takeId = take.id;
    audioEngine.setMediaAuth(state.mediaBaseUrl, state.mediaToken);

    if (take.videoPath) {
      const useProxy = Boolean(take.proxyVideoPath && take.proxyStatus === 'ready');
      const playbackPath = useProxy ? take.proxyVideoPath : take.videoPath;
      const nextVideoUrl = mediaUrl(playbackPath);
      if (videoEl.dataset.loadedPath !== playbackPath) {
        audioEngine.pause();
        videoEl.src = nextVideoUrl;
        videoEl.dataset.loadedPath = playbackPath;
        $('btnPlayToggle').textContent = '播放';
      }
      if ($('proxyBadge')) $('proxyBadge').classList.toggle('hidden', !useProxy);
      $('videoEmpty').classList.add('hidden');
    } else {
      if ($('proxyBadge')) $('proxyBadge').classList.add('hidden');
      stopAndClearVideo();
    }

    const eff = getEffectiveAudio(take);
    audioEngine.setOffsetMs(eff.offsetMs);
    if (typeof audioEngine.setDriftPpm === 'function') {
      audioEngine.setDriftPpm(eff.driftPpm || 0);
    }
    waveformDeck.setOffsetMs(eff.offsetMs);

    const fxToApply = eff.usingProcessed ? { enabled: false } : take.fx;
    audioEngine.applyFx(fxToApply);

    const targetAudioUrl = eff.path ? mediaUrl(eff.path) : null;
    try {
      await audioEngine.loadAudioUrl(targetAudioUrl, eff.versionKey);
    } catch (err) {
      if (seq === mediaLoadSeq && takeId === state?.activeTakeId) {
        showToast(`加载音频预览失败：${err.message}`, 'err');
      }
    }

    if (destroyed) return;
    if (seq !== mediaLoadSeq || takeId !== state?.activeTakeId) {
      const activeDesired = getDesiredAudioSpec(state?.activeTake);
      if (latestAudioLoadDone) {
        if (audioEngine.loadedAudioUrl !== activeDesired.url) {
          void restoreLatestAudio(mediaLoadSeq, activeDesired.url, activeDesired.versionKey);
        }
      } else if (
        targetAudioUrl &&
        audioEngine.loadedAudioUrl === targetAudioUrl &&
        activeDesired.url !== targetAudioUrl
      ) {
        try {
          await audioEngine.loadAudioUrl(null);
        } catch {}
      }
      return;
    }
    latestAudioLoadDone = true;

    if (take.videoPath || eff.path) {
      try {
        const wf = await api.getWaveforms(takeId);
        if (destroyed || seq !== mediaLoadSeq || takeId !== state?.activeTakeId) return;
        if (wf && wf.takeId && wf.takeId !== state?.activeTakeId) return;
        waveformDeck.setData(wf || { videoWaveform: null, audioWaveform: null });
      } catch {
        // Waveform optional
      }
    } else {
      waveformDeck.setData({ videoWaveform: null, audioWaveform: null });
    }
  }

  function renderAll(nextState, { reloadMedia = false, forceSyncInputs = false } = {}) {
    state = nextState;
    const take = state.activeTake;
    const settings = state.settings;
    const takeChanged = lastRenderedTakeId !== state.activeTakeId;
    lastRenderedTakeId = state.activeTakeId;
    const shouldForceInputs = forceSyncInputs || takeChanged;

    // 1. Take selector (incremental option sync avoids collapsing open dropdowns)
    syncSelectOptions(
      $('takeSelect'),
      (state.takes || []).map((t) => ({ value: t.id, label: t.name })),
      state.activeTakeId
    );

    // 2. Topbar statuses
    updateTopbarStatusUi();

    // 3. Alignment & Track summary
    const eff = getEffectiveAudio(take);
    setInputValueSafely($('offsetInput'), Number(eff.offsetMs.toFixed(2)), shouldForceInputs);
    $('chkLockAlign').checked = Boolean(take.alignment?.locked);
    waveformDeck.setOffsetMs(eff.offsetMs);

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

    // Multi-track candidate switcher (Issue #22)
    if ($('candidateAudioRow') && $('selCandidateAudio')) {
      const cands = Array.isArray(take.candidateRawAudioPaths) ? take.candidateRawAudioPaths : [];
      $('candidateAudioRow').classList.toggle('hidden', cands.length === 0);
      if (cands.length > 0) {
        const entries = [
          { value: '__current__', label: `当前：${(take.rawAudioPath || '').split(/[\\/]/).pop()}` },
          ...cands.map((p) => ({ value: p, label: `切换至：${p.split(/[\\/]/).pop()}` })),
        ];
        syncSelectOptions($('selCandidateAudio'), entries, '__current__');
      }
    }

    // Crystal drift info & toggle (Issue #23)
    if ($('driftInfoRow') && $('lblDriftInfo') && $('chkDriftComp')) {
      const ppm = Number(take.alignment?.driftPpm) || 0;
      const showDrift = Math.abs(ppm) >= 0.5 || Boolean(take.alignment?.driftCompEnabled);
      $('driftInfoRow').classList.toggle('hidden', !showDrift);
      if (showDrift) {
        const totalMs = Number(take.alignment?.totalDriftMs) || 0;
        const r2 = take.alignment?.driftR2;
        $('lblDriftInfo').textContent = `${ppm >= 0 ? '+' : ''}${ppm.toFixed(1)} ppm (${totalMs >= 0 ? '+' : ''}${totalMs.toFixed(1)} ms${r2 != null ? `, R²=${r2}` : ''})`;
        $('chkDriftComp').checked = Boolean(take.alignment?.driftCompEnabled);
      }
    }

    // 4. Studio One Capture & DAW Control Settings
    $('inpSongDir').value = settings.studioOneSongDir || '';
    const hotkeyEntries = Object.entries(state.hotkeys || {}).map(([id, info]) => ({
      value: id,
      label: info.label,
    }));
    syncSelectOptions($('selRecHotkey'), hotkeyEntries, settings.recordHotkey);
    syncSelectOptions($('selStopHotkey'), hotkeyEntries, settings.stopHotkey);
    $('selCountdown').value = String(settings.countdownSec ?? 3);
    $('chkSyncBeep').checked = Boolean(settings.syncBeepEnabled);

    if ($('selDawControlMode')) {
      $('selDawControlMode').value = settings.dawControlMode || 'auto';
    }
    if ($('txtMcuLedStatus')) {
      const dc = state.dawControl || {};
      if (dc.midiOutConnected) {
        const ledTxt = dc.ledState?.recordLed ? '● REC' : dc.ledState?.playLed ? '▶ PLAY' : '■ STOP';
        $('txtMcuLedStatus').textContent = `MCU 已连接${dc.midiInConnected ? ` (${ledTxt})` : ''}`;
      } else {
        $('txtMcuLedStatus').textContent = dc.platformSupported === false ? '仅 Windows 支持 WinMM MIDI' : '未连接（将使用快捷键）';
      }
    }
    if ($('spaceHotkeyWarn')) {
      const showSpaceWarn =
        settings.stopHotkey === 'space' &&
        !(state.dawControl?.activeTransport === 'mcu_midi' && state.dawControl?.midiOutConnected);
      $('spaceHotkeyWarn').classList.toggle('hidden', !showSpaceWarn);
    }
    if ($('inpVideoWatchDir')) {
      $('inpVideoWatchDir').value = settings.videoImportWatchDir || '';
    }

    // Recent Studio One audio list
    const recentEl = $('recentAudioList');
    recentEl.innerHTML = '';
    if (!state.recentStudioOneFiles || state.recentStudioOneFiles.length === 0) {
      recentEl.innerHTML = '<div class="hint-text">暂未发现 WAV 文件。请先选择 Studio Pro / Studio One 工程目录。</div>';
    } else {
      for (const f of state.recentStudioOneFiles.slice(0, 10)) {
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.className = 'recent-item';
        btn.innerHTML = `<span class="recent-item-name">${escapeHtml(f.fileName)}</span><span class="recent-item-meta">${fmtBytes(f.sizeBytes)}</span>`;
        btn.onclick = async () => {
          try {
            const next = await api.attachRawAudio(f.path, state?.activeTakeId || take.id);
            renderAll(next, { reloadMedia: true });
            showToast(`已载入 DAW 音轨：${f.fileName}`);
          } catch (err) {
            showToast(err.message, 'err');
          }
        };
        recentEl.appendChild(btn);
      }
    }

    // 5. QR Pairing, LAN interfaces, mDNS, Root CA, Device Tokens & External Camera
    syncSelectOptions(
      $('selLanIp'),
      (state.lan?.interfaces || []).map((nic) => ({
        value: nic.address,
        label: `${nic.address} (${nic.name}${nic.isVirtual ? ' · 虚拟' : ''})`,
      })),
      state.lan?.ip
    );
    $('qrBox').innerHTML = qrMode === 'https' ? state.lan?.qrHttpsSvg || '' : state.lan?.qrHttpSvg || '';
    $('txtQrUrl').textContent = qrMode === 'https' ? state.lan?.httpsUrl || '' : state.lan?.httpUrl || '';

    if ($('portFallbackWarn')) {
      $('portFallbackWarn').classList.toggle('hidden', !state.lan?.portFallback);
    }
    if ($('txtMdnsUrl')) {
      const mdnsHost = state.lan?.mdnsHostname;
      $('txtMdnsUrl').textContent = mdnsHost
        ? `固定域名：http://${mdnsHost}:${state.lan?.httpPort}${state.lan?.mdnsActive ? ' (mDNS 已广播)' : ''}`
        : '';
    }
    if ($('txtCaFingerprint')) {
      $('txtCaFingerprint').textContent = state.lan?.caFingerprintSha256
        ? `SHA-256: ${state.lan.caFingerprintSha256}`
        : 'SHA-256: 未初始化';
    }
    if ($('txtApiBaseUrl')) {
      $('txtApiBaseUrl').textContent = state.lan?.httpBaseUrl || '-';
    }
    if ($('deviceTokenList')) {
      const listEl = $('deviceTokenList');
      listEl.innerHTML = '';
      const toks = Array.isArray(state.deviceTokens) ? state.deviceTokens : [];
      if (toks.length === 0) {
        listEl.innerHTML = '<div class="hint-text">尚未签发设备 API Token。</div>';
      } else {
        for (const t of toks) {
          const row = doc.createElement('div');
          row.className = 'recent-item';
          row.innerHTML = `<span class="recent-item-name">${escapeHtml(t.name)} (${escapeHtml(t.prefix)}… · ${escapeHtml((t.scopes || []).join(','))})</span>`;
          const revBtn = doc.createElement('button');
          revBtn.type = 'button';
          revBtn.className = 'btn-link';
          revBtn.textContent = '吊销';
          revBtn.onclick = async () => {
            try {
              const next = await api.revokeDeviceToken(t.id);
              renderAll(next);
              showToast(`已吊销设备 Token：${t.name}`);
            } catch (err) {
              showToast(err.message, 'err');
            }
          };
          row.appendChild(revBtn);
          listEl.appendChild(row);
        }
      }
    }
    if ($('selExtCamType')) {
      const extType = settings.externalCameraType || 'none';
      $('selExtCamType').value = extType;
      if ($('extCamBmdRow')) $('extCamBmdRow').classList.toggle('hidden', extType !== 'blackmagic_rest');
      if ($('extCamWebhookRows')) $('extCamWebhookRows').classList.toggle('hidden', extType !== 'webhook');
      setInputValueSafely($('inpExtCamHost'), settings.externalCameraHost || '', shouldForceInputs);
      setInputValueSafely($('inpExtCamStartUrl'), settings.externalCameraStartUrl || '', shouldForceInputs);
      setInputValueSafely($('inpExtCamStopUrl'), settings.externalCameraStopUrl || '', shouldForceInputs);
      if ($('txtExtCamStatus') && state.externalCamera?.message) {
        $('txtExtCamStatus').textContent = state.externalCamera.message;
      }
    }

    // 6. Audio FX Panel
    const fx = take.fx || {};
    $('chkFxEnabled').checked = Boolean(fx.enabled);
    $('fxNoticeProcessed').classList.toggle('hidden', !eff.usingProcessed);

    const revSel = $('selReverbPreset');
    if (revSel.options.length === 0) {
      for (const p of state.reverbPresets || []) {
        const opt = doc.createElement('option');
        opt.value = p.id;
        opt.textContent = p.label;
        revSel.appendChild(opt);
      }
      const cust = doc.createElement('option');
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
    if ($('selHdrPolicy')) $('selHdrPolicy').value = settings.hdrExportPolicy || 'auto';
    if ($('chkCfrNormalize')) $('chkCfrNormalize').checked = Boolean(settings.cfrNormalizeExport);
    if ($('chkUseHwEncoder')) $('chkUseHwEncoder').checked = settings.useHardwareEncoder !== false;
    syncTrimInputs(take, shouldForceInputs);

    if (take.stemsBundle?.alignedWavPath) {
      $('lblStemsStatus').textContent = `已导出对齐分轨：${take.stemsBundle.alignedWavPath.split(/[\\/]/).pop()}`;
    } else {
      $('lblStemsStatus').textContent = '';
    }

    const srcSel = $('selAudioSource');
    const hasProc = Boolean(take.processedAudioPath);
    if (srcSel.options[1]) srcSel.options[1].disabled = !hasProc;
    if (srcSel.options[2]) srcSel.options[2].disabled = !hasProc;
    srcSel.value = take.activeAudioSource || 'raw';

    // Export History
    const expEl = $('exportHistoryList');
    expEl.innerHTML = '';
    if (!take.exports || take.exports.length === 0) {
      expEl.innerHTML = '<div class="hint-text">尚未导出成片。</div>';
    } else {
      for (const rec of take.exports.slice(0, 8)) {
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.className = 'recent-item';
        const base = rec.outputPath.split(/[\\/]/).pop();
        btn.innerHTML = `<span class="recent-item-name">${escapeHtml(base)}</span><span class="recent-item-meta">定位</span>`;
        btn.onclick = async () => {
          try {
            await api.revealPath(rec.outputPath);
          } catch (err) {
            showToast(err.message, 'err');
          }
        };
        expEl.appendChild(btn);
      }
    }

    if (reloadMedia) {
      void loadMediaForActiveTake();
    }
    updateTimecodeUi();
  }

  // --- FX Pending Merge Queue (per takeId) ---
  function cancelPendingFx(takeId) {
    const entry = pendingFxByTake.get(takeId);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    pendingFxByTake.delete(takeId);
  }

  async function flushPendingFx(targetTakeId = null) {
    const ids = targetTakeId != null ? [targetTakeId] : Array.from(pendingFxByTake.keys());
    for (const takeId of ids) {
      const entry = pendingFxByTake.get(takeId);
      if (!entry) continue;
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      const mergedPatch = { ...entry.patch };
      pendingFxByTake.delete(takeId);
      if (Object.keys(mergedPatch).length === 0) continue;

      const reqSeq = ++fxRequestSeq;
      try {
        const next = await api.updateFx(takeId, mergedPatch);
        if (destroyed) return;
        if (reqSeq !== fxRequestSeq) continue;
        if (!state || takeId !== state.activeTakeId || next?.activeTakeId !== state.activeTakeId) {
          continue;
        }
        const newerPending = pendingFxByTake.get(takeId);
        if (newerPending && Object.keys(newerPending.patch).length > 0 && next.activeTake) {
          next.activeTake.fx = { ...(next.activeTake.fx || {}), ...newerPending.patch };
        }
        renderAll(next, { reloadMedia: false });
        const eff = getEffectiveAudio(state.activeTake);
        if (!eff.usingProcessed) {
          audioEngine.applyFx(state.activeTake.fx);
        }
      } catch (err) {
        showToast(`保存音效参数失败：${err.message}`, 'err');
      }
    }
  }

  function pushFxPatch(patch) {
    if (!state?.activeTake) return;
    const takeId = state.activeTake.id;
    state.activeTake.fx = { ...(state.activeTake.fx || {}), ...patch };
    const eff = getEffectiveAudio(state.activeTake);
    if (!eff.usingProcessed) {
      audioEngine.applyFx(state.activeTake.fx);
    }

    let entry = pendingFxByTake.get(takeId);
    if (!entry) {
      entry = { patch: {}, timer: null };
      pendingFxByTake.set(takeId, entry);
    }
    Object.assign(entry.patch, patch);
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      void flushPendingFx(takeId);
    }, fxDebounceMs);
  }

  // --- Wire UI Events ---

  // Inspector Tabs
  doc.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.onclick = () => {
      const tab = btn.dataset.tab;
      doc.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b === btn));
      ['capture', 'fx', 'export'].forEach((id) => {
        $(`pane-${id}`).classList.toggle('hidden', id !== tab);
      });
    };
  });

  // Take Switching
  $('takeSelect').onchange = async (e) => {
    const nextTakeId = e.target.value;
    try {
      await flushPendingFx(state?.activeTakeId);
      const next = await api.selectTake(nextTakeId);
      renderAll(next, { reloadMedia: true, forceSyncInputs: true });
    } catch (err) {
      showToast(`切换 Take 失败：${err.message}`, 'err');
    }
  };
  $('btnNewTake').onclick = async () => {
    try {
      await flushPendingFx(state?.activeTakeId);
      const next = await api.createTake();
      renderAll(next, { reloadMedia: true, forceSyncInputs: true });
      showToast(`已新建 ${next.activeTake.name}`);
    } catch (err) {
      showToast(`新建 Take 失败：${err.message}`, 'err');
    }
  };
  $('btnDeleteTake').onclick = async () => {
    if (!state?.activeTakeId) return;
    const deletingId = state.activeTakeId;
    cancelPendingFx(deletingId);
    try {
      const next = await api.deleteTake(deletingId);
      renderAll(next, { reloadMedia: true, forceSyncInputs: true });
    } catch (err) {
      showToast(`删除 Take 失败：${err.message}`, 'err');
    }
  };

  // Studio Pro / Studio One Status & Synced Record
  $('btnStudioOneStatus').onclick = async () => {
    try {
      const next = await api.refreshStudioOne();
      renderAll(next);
      const dawLabel = getDetectedDawLabel(next.studioOne);
      showToast(
        next.studioOne.running ? `已检测到 ${dawLabel}` : '未检测到 Studio Pro / Studio One 运行',
        next.studioOne.running ? 'ok' : 'err'
      );
    } catch (err) {
      showToast(`检测 Studio Pro / Studio One 失败：${err.message}`, 'err');
    }
  };

  $('btnRecordSync').onclick = async () => {
    if (!state || recordActionPending) return;
    const recBtn = $('btnRecordSync');
    const starting = !state.isRecording;
    recordActionPending = true;
    recBtn.disabled = true;
    recBtn.textContent = starting ? '联动启动中...' : '正在停止...';

    try {
      if (starting) {
        const res = await api.startSyncedRecording();
        state.isRecording = res?.isRecording !== undefined ? Boolean(res.isRecording) : true;
        if (res?.cancelled) {
          showToast(res?.studioOne?.message || '已取消联动录音');
        } else if (res?.studioOne?.ok) {
          const dawLabel = getDetectedDawLabel(res.studioOne);
          showToast(`已联动触发 ${dawLabel} 与 iPhone 开始录音`);
        } else {
          showToast(res?.studioOne?.message || '已向 iPhone 发送开录信号（未检测到 Studio Pro / Studio One 窗口）', 'err');
        }
      } else {
        await api.stopSyncedRecording();
        state.isRecording = false;
        showToast('已停止联动录音，正在等待 Studio Pro / Studio One WAV 与 iPhone 视频回传');
      }
    } catch (err) {
      showToast(`联动录音操作失败：${err.message}`, 'err');
    } finally {
      recordActionPending = false;
      updateTopbarStatusUi();
    }
  };

  // File Picking & Drag-Drop
  async function pickAndAttachVideo() {
    try {
      const filePath = await api.pickFile('video');
      if (!filePath) return;
      const next = await api.attachVideo(filePath, state?.activeTakeId);
      renderAll(next, { reloadMedia: true });
      showToast('已导入 iPhone 视频');
    } catch (err) {
      showToast(`导入视频失败：${err.message}`, 'err');
    }
  }

  async function pickAndAttachAudio() {
    try {
      const filePath = await api.pickFile('audio');
      if (!filePath) return;
      const next = await api.attachRawAudio(filePath, state?.activeTakeId);
      renderAll(next, { reloadMedia: true });
      showToast('已导入 Studio One 音频');
    } catch (err) {
      showToast(`导入音频失败：${err.message}`, 'err');
    }
  }

  $('btnEmptyPickVideo').onclick = pickAndAttachVideo;
  $('btnPickVideoInline').onclick = pickAndAttachVideo;
  $('btnEmptyPickAudio').onclick = pickAndAttachAudio;
  $('btnPickAudioInline').onclick = pickAndAttachAudio;

  const dropZone = $('dropZone');

  // Prevent Electron/Chromium default local-file navigation when dropping outside #dropZone
  const onWindowDragOver = (e) => {
    e.preventDefault();
  };
  const onWindowDrop = (e) => {
    e.preventDefault();
    dropDragDepth = 0;
    dropZone.classList.remove('drag-over');
  };
  const onWindowDragEnd = () => {
    dropDragDepth = 0;
    dropZone.classList.remove('drag-over');
  };
  win.addEventListener('dragover', onWindowDragOver);
  win.addEventListener('drop', onWindowDrop);
  win.addEventListener('dragend', onWindowDragEnd);

  dropZone.addEventListener('dragenter', (e) => {
    e.preventDefault();
    dropDragDepth += 1;
    dropZone.classList.add('drag-over');
  });
  dropZone.addEventListener('dragover', (e) => {
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    if (dropDragDepth <= 0) dropDragDepth = 1;
    dropZone.classList.add('drag-over');
  });
  dropZone.addEventListener('dragleave', (e) => {
    if (e.relatedTarget) {
      if (typeof dropZone.contains === 'function' && dropZone.contains(e.relatedTarget)) {
        if (dropDragDepth > 1) dropDragDepth -= 1;
        return;
      }
      dropDragDepth = 0;
      dropZone.classList.remove('drag-over');
      return;
    }
    dropDragDepth = Math.max(0, dropDragDepth - 1);
    if (dropDragDepth === 0) {
      dropZone.classList.remove('drag-over');
    }
  });
  dropZone.addEventListener('drop', async (e) => {
    e.preventDefault();
    dropDragDepth = 0;
    dropZone.classList.remove('drag-over');

    const files = Array.from(e.dataTransfer?.files || []);
    if (files.length === 0) return;

    const targetTakeId = state?.activeTakeId;
    let latestSnap = null;
    const importedLabels = [];
    const errorMessages = [];

    const resolvedFiles = [];
    for (const file of files) {
      const p = resolveDroppedFilePath(file, api);
      if (!p) {
        errorMessages.push(`无法解析拖入文件路径：${file?.name || '未知文件'}（请点击导入按钮选择）`);
        continue;
      }
      resolvedFiles.push({ file, path: p, ext: getFileExtension(p) });
    }

    const vidCount = resolvedFiles.filter((f) => VIDEO_EXTENSIONS.has(f.ext)).length;
    const audCount = resolvedFiles.filter((f) => AUDIO_EXTENSIONS.has(f.ext)).length;

    // Preserve C10: 1 video + 1 audio (or single file) uses direct attachVideo/attachRawAudio;
    // multi-video / multi-audio batch drops use importMediaBatch for 3-tier automatic pairing!
    if ((vidCount > 1 || audCount > 1) && typeof api.importMediaBatch === 'function') {
      try {
        const batchRes = await api.importMediaBatch(resolvedFiles.map((f) => f.path));
        if (batchRes?.snapshot) {
          renderAll(batchRes.snapshot, { reloadMedia: true });
        }
        const summary = `批量导入完成：视频 ${batchRes?.importedVideos?.length || 0} 条、音频 ${batchRes?.importedAudios?.length || 0} 条，自动配对 ${batchRes?.pairedCount || 0} 组`;
        const allErrs = [...errorMessages, ...(batchRes?.errors || [])];
        showToast(allErrs.length > 0 ? `${summary}；部分失败：${allErrs.join('；')}` : summary, allErrs.length > 0 ? 'err' : 'ok');
      } catch (err) {
        showToast(`批量导入失败：${err.message}`, 'err');
      }
      return;
    }

    for (const item of resolvedFiles) {
      const { file, path: p, ext } = item;
      try {
        if (VIDEO_EXTENSIONS.has(ext)) {
          latestSnap = await api.attachVideo(p, targetTakeId);
          importedLabels.push(`视频：${file.name || p}`);
        } else if (AUDIO_EXTENSIONS.has(ext)) {
          latestSnap = await api.attachRawAudio(p, targetTakeId);
          importedLabels.push(`音频：${file.name || p}`);
        } else {
          errorMessages.push(`不支持的文件格式：${file?.name || p}`);
        }
      } catch (err) {
        errorMessages.push(`${file?.name || p}：${err.message}`);
      }
    }

    if (latestSnap) {
      renderAll(latestSnap, { reloadMedia: true });
    }
    if (errorMessages.length > 0 && importedLabels.length > 0) {
      showToast(`已拖入${importedLabels.join('，')}；部分未导入：${errorMessages.join('；')}`, 'err');
    } else if (errorMessages.length > 0) {
      showToast(errorMessages.join('；'), 'err');
    } else if (importedLabels.length > 0) {
      showToast(`已拖入${importedLabels.join('，')}`);
    }
  });

  // Transport Controls
  let playToggleSeq = 0;

  async function togglePlay() {
    if (audioEngine.isPlaying) {
      playToggleSeq += 1;
      audioEngine.pause();
      $('btnPlayToggle').textContent = '播放';
      return;
    }
    if (!videoEl.src) return;
    const reqSeq = ++playToggleSeq;
    try {
      const started = await audioEngine.play();
      if (reqSeq !== playToggleSeq) return;
      $('btnPlayToggle').textContent = started !== false && audioEngine.isPlaying ? '暂停' : '播放';
    } catch (err) {
      if (reqSeq !== playToggleSeq) return;
      $('btnPlayToggle').textContent = audioEngine.isPlaying ? '暂停' : '播放';
      showToast(`播放失败：${err.message}`, 'err');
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
  videoEl.addEventListener('error', async () => {
    const take = state?.activeTake;
    if (!take || !take.videoPath || take.proxyStatus === 'ready' || take.proxyStatus === 'generating') return;
    if (typeof api.generateProxy !== 'function') return;
    try {
      showToast('原片解码受限，正在后台生成 8-bit SDR 预览代理（导出仍使用原片）...', 'ok');
      const next = await api.generateProxy(take.id);
      if (!destroyed && next) renderAll(next, { reloadMedia: true });
    } catch (err) {
      showToast(`生成预览代理失败：${err.message}`, 'err');
    }
  });

  const onKeyDown = (e) => {
    if (e.code === 'Space' && !['INPUT', 'SELECT', 'TEXTAREA'].includes(doc.activeElement?.tagName)) {
      e.preventDefault();
      void togglePlay();
    }
  };
  doc.addEventListener('keydown', onKeyDown);

  // Monitor Mode Segmented Control
  doc.querySelectorAll('#monitorModeSeg .seg-btn').forEach((btn) => {
    btn.onclick = () => {
      doc.querySelectorAll('#monitorModeSeg .seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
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
    const targetTakeId = state?.activeTakeId;
    btn.disabled = true;
    btn.textContent = '分析波形中...';
    try {
      const res = await api.runAutoAlign(targetTakeId);
      if (destroyed) return;
      renderAll(res, { reloadMedia: false, forceSyncInputs: true });
      if (res.waveforms && (!res.waveforms.takeId || res.waveforms.takeId === state?.activeTakeId)) {
        waveformDeck.setData(res.waveforms);
      }
      const eff = getEffectiveAudio(res.activeTake);
      audioEngine.setOffsetMs(eff.offsetMs);
      waveformDeck.setOffsetMs(eff.offsetMs);
      showToast(
        `自动对齐完成：偏移 ${eff.offsetMs >= 0 ? '+' : ''}${eff.offsetMs.toFixed(2)} ms（匹配度 ${res.activeTake.alignment.confidence}%）`
      );
    } catch (err) {
      showToast(err.message, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = '自动毫秒对齐';
    }
  };

  async function applyOffsetChange(newTotalMs) {
    const take = state?.activeTake;
    if (!take || !Number.isFinite(newTotalMs)) return;

    const roundedTotalMs = Number(newTotalMs.toFixed(2));
    let patch;
    if (take.activeAudioSource === 'processed_pre_aligned') {
      patch = { postAlignNudgeMs: roundedTotalMs };
    } else {
      const base = Number(take.alignment?.offsetMs) || 0;
      patch = { manualNudgeMs: Number((roundedTotalMs - base).toFixed(2)) };
    }

    // Update input and local state synchronously so rapid nudge clicks accumulate accurately
    $('offsetInput').value = roundedTotalMs;
    take.alignment = { ...(take.alignment || {}), ...patch };
    audioEngine.setOffsetMs(roundedTotalMs);
    waveformDeck.setOffsetMs(roundedTotalMs);

    const reqSeq = ++alignmentReqSeq;
    try {
      const next = await api.updateAlignment(take.id, patch);
      if (destroyed || reqSeq !== alignmentReqSeq || next?.activeTakeId !== state?.activeTakeId) return;
      renderAll(next, { reloadMedia: false, forceSyncInputs: true });
    } catch (err) {
      showToast(`更新对齐偏移失败：${err.message}`, 'err');
    }
  }

  doc.querySelectorAll('.btn-nudge').forEach((btn) => {
    btn.onclick = () => {
      const delta = Number(btn.dataset.delta) || 0;
      const cur = Number($('offsetInput').value) || 0;
      void applyOffsetChange(cur + delta);
    };
  });

  $('offsetInput').onchange = (e) => {
    const val = Number(e.target.value);
    if (!Number.isFinite(val)) {
      const eff = getEffectiveAudio(state?.activeTake);
      $('offsetInput').value = Number(eff.offsetMs.toFixed(2));
      return;
    }
    void applyOffsetChange(val);
  };

  $('chkLockAlign').onchange = async (e) => {
    try {
      const next = await api.updateAlignment(state.activeTakeId, { locked: e.target.checked });
      renderAll(next);
      showToast(e.target.checked ? '已锁定对齐偏移，外部处理回填将保持同步' : '已解锁对齐偏移');
    } catch (err) {
      showToast(`更新锁定状态失败：${err.message}`, 'err');
    }
  };

  // Capture & Studio One Settings
  $('btnPickSongDir').onclick = async () => {
    try {
      const dir = await api.pickDirectory('选择 Studio Pro / Studio One 工程目录（或其 Media 目录）');
      if (!dir) return;
      const next = await api.updateSettings({ studioOneSongDir: dir });
      renderAll(next);
      showToast('已开始监听 Studio Pro / Studio One 录音目录');
    } catch (err) {
      showToast(`设置工程目录失败：${err.message}`, 'err');
    }
  };
  $('selRecHotkey').onchange = async (e) => {
    try {
      renderAll(await api.updateSettings({ recordHotkey: e.target.value }));
    } catch (err) {
      showToast(err.message, 'err');
    }
  };
  $('selStopHotkey').onchange = async (e) => {
    try {
      renderAll(await api.updateSettings({ stopHotkey: e.target.value }));
    } catch (err) {
      showToast(err.message, 'err');
    }
  };
  $('selCountdown').onchange = async (e) => {
    try {
      renderAll(await api.updateSettings({ countdownSec: Number(e.target.value) }));
    } catch (err) {
      showToast(err.message, 'err');
    }
  };
  $('chkSyncBeep').onchange = async (e) => {
    try {
      renderAll(await api.updateSettings({ syncBeepEnabled: e.target.checked }));
    } catch (err) {
      showToast(err.message, 'err');
    }
  };
  $('btnRefreshFiles').onclick = async () => {
    try {
      renderAll(await api.getBootstrap());
    } catch (err) {
      showToast(err.message, 'err');
    }
  };

  // QR Mode & LAN IP
  doc.querySelectorAll('#qrModeSeg .seg-btn').forEach((btn) => {
    btn.onclick = () => {
      qrMode = btn.dataset.qrmode;
      doc.querySelectorAll('#qrModeSeg .seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
      if (state) renderAll(state);
    };
  });
  $('selLanIp').onchange = async (e) => {
    try {
      const next = await api.updateSettings({ preferredLanIp: e.target.value });
      renderAll(next);
    } catch (err) {
      showToast(err.message, 'err');
    }
  };

  // v0.0.4 Additional Controls (null-guarded for C10)
  if ($('btnNgRestart')) {
    $('btnNgRestart').onclick = async () => {
      if (typeof api.discardAndRestartRecording !== 'function') return;
      try {
        await api.discardAndRestartRecording(null);
        showToast('已作废上一条 NG 片段，正在准备重录...');
      } catch (err) {
        showToast(`NG 重录失败：${err.message}`, 'err');
      }
    };
  }
  if ($('btnFixSongDir')) {
    $('btnFixSongDir').onclick = () => $('btnPickSongDir').onclick();
  }
  if ($('btnSwitchNumpad0')) {
    $('btnSwitchNumpad0').onclick = async () => {
      try {
        renderAll(await api.updateSettings({ stopHotkey: 'numpad_0' }));
        showToast('已将停止快捷键切换为「小键盘 0 (确定性停止)」');
      } catch (err) {
        showToast(err.message, 'err');
      }
    };
  }
  if ($('selDawControlMode')) {
    $('selDawControlMode').onchange = async (e) => {
      try {
        renderAll(await api.updateSettings({ dawControlMode: e.target.value }));
      } catch (err) {
        showToast(err.message, 'err');
      }
    };
  }
  async function refreshMidiPortsUi() {
    if (typeof api.listMidiPorts !== 'function') return;
    try {
      const res = await api.listMidiPorts();
      if ($('selMidiOutPort')) {
        syncSelectOptions(
          $('selMidiOutPort'),
          [{ value: '', label: '未选择' }, ...(res.outputs || []).map((n) => ({ value: n, label: n }))],
          state?.settings?.dawMidiOutPort || ''
        );
      }
      if ($('selMidiInPort')) {
        syncSelectOptions(
          $('selMidiInPort'),
          [{ value: '', label: '未选择' }, ...(res.inputs || []).map((n) => ({ value: n, label: n }))],
          state?.settings?.dawMidiInPort || ''
        );
      }
      showToast(res.platformSupported ? `已刷新 MIDI 端口（输出 ${res.outputs?.length || 0} / 输入 ${res.inputs?.length || 0}）` : 'WinMM MIDI 仅在 Windows 可用');
    } catch (err) {
      showToast(`刷新 MIDI 端口失败：${err.message}`, 'err');
    }
  }
  if ($('btnRefreshMidiPorts')) $('btnRefreshMidiPorts').onclick = refreshMidiPortsUi;
  if ($('selMidiOutPort')) {
    $('selMidiOutPort').onchange = async (e) => {
      try { renderAll(await api.updateSettings({ dawMidiOutPort: e.target.value })); } catch (err) { showToast(err.message, 'err'); }
    };
  }
  if ($('selMidiInPort')) {
    $('selMidiInPort').onchange = async (e) => {
      try { renderAll(await api.updateSettings({ dawMidiInPort: e.target.value })); } catch (err) { showToast(err.message, 'err'); }
    };
  }
  if ($('btnPickVideoWatchDir')) {
    $('btnPickVideoWatchDir').onclick = async () => {
      try {
        const dir = await api.pickDirectory('选择本地视频导入热目录');
        if (!dir) return;
        renderAll(await api.updateSettings({ videoImportWatchDir: dir }));
        showToast('已开始监听视频热目录');
      } catch (err) { showToast(err.message, 'err'); }
    };
  }
  if ($('btnClearVideoWatchDir')) {
    $('btnClearVideoWatchDir').onclick = async () => {
      try {
        renderAll(await api.updateSettings({ videoImportWatchDir: '' }));
        showToast('已关闭视频热目录监听');
      } catch (err) { showToast(err.message, 'err'); }
    };
  }
  if ($('btnRotateLanToken')) {
    $('btnRotateLanToken').onclick = async () => {
      if (typeof api.rotateLanPairingToken !== 'function') return;
      try {
        renderAll(await api.rotateLanPairingToken());
        showToast('已重置配对码并断开所有旧手机连接，请重新扫码');
      } catch (err) { showToast(err.message, 'err'); }
    };
  }
  if ($('btnResetLocalCa')) {
    $('btnResetLocalCa').onclick = async () => {
      if (typeof api.resetLocalCa !== 'function') return;
      try {
        const res = await api.resetLocalCa();
        if (res?.snapshot) renderAll(res.snapshot);
        showToast('已重新签发本机 Root CA 与 HTTPS 叶子证书');
      } catch (err) { showToast(err.message, 'err'); }
    };
  }
  if ($('btnCopyApiBase')) {
    $('btnCopyApiBase').onclick = async () => {
      const url = state?.lan?.httpBaseUrl || '';
      if (!url) return;
      try {
        if (win.navigator?.clipboard?.writeText) await win.navigator.clipboard.writeText(url);
        showToast(`已复制接口地址：${url}`);
      } catch {
        showToast(url);
      }
    };
  }
  if ($('btnCreateDeviceToken')) {
    $('btnCreateDeviceToken').onclick = async () => {
      if (typeof api.createDeviceToken !== 'function') return;
      const name = $('inpDeviceTokenName')?.value?.trim() || 'iOS Shortcut';
      const scopeChoice = $('selDeviceTokenScope')?.value || 'all';
      const scopes = scopeChoice === 'record' ? ['record:control'] : scopeChoice === 'upload' ? ['upload:write'] : ['record:control', 'upload:write'];
      try {
        const res = await api.createDeviceToken({ name, scopes });
        if (res?.snapshot) renderAll(res.snapshot);
        if ($('newTokenBox') && $('txtNewDeviceToken') && res?.token) {
          $('txtNewDeviceToken').textContent = res.token;
          $('newTokenBox').classList.remove('hidden');
        }
        if ($('inpDeviceTokenName')) $('inpDeviceTokenName').value = '';
        showToast('已签发设备 API Token（请立即复制，关闭后不再显示明文）');
      } catch (err) { showToast(err.message, 'err'); }
    };
  }
  if ($('btnCopyNewToken')) {
    $('btnCopyNewToken').onclick = async () => {
      const tok = $('txtNewDeviceToken')?.textContent || '';
      if (!tok) return;
      try {
        if (win.navigator?.clipboard?.writeText) await win.navigator.clipboard.writeText(tok);
        showToast('已复制设备 Token 到剪贴板');
      } catch {
        showToast('请手动选中复制设备 Token');
      }
    };
  }
  if ($('selCandidateAudio')) {
    $('selCandidateAudio').onchange = async (e) => {
      const val = e.target.value;
      if (!val || val === '__current__' || typeof api.selectCandidateAudio !== 'function') return;
      try {
        const next = await api.selectCandidateAudio(state.activeTakeId, val);
        renderAll(next, { reloadMedia: true });
        showToast('已切换至所选同会话音轨');
      } catch (err) { showToast(err.message, 'err'); }
    };
  }
  if ($('chkDriftComp')) {
    $('chkDriftComp').onchange = async (e) => {
      try {
        const next = await api.updateAlignment(state.activeTakeId, { driftCompEnabled: e.target.checked });
        renderAll(next, { reloadMedia: false });
        if (typeof audioEngine.setDriftPpm === 'function') {
          audioEngine.setDriftPpm(e.target.checked ? (Number(next.activeTake?.alignment?.driftPpm) || 0) : 0);
        }
      } catch (err) { showToast(err.message, 'err'); }
    };
  }
  if ($('selExtCamType')) {
    $('selExtCamType').onchange = async (e) => {
      try { renderAll(await api.updateSettings({ externalCameraType: e.target.value })); } catch (err) { showToast(err.message, 'err'); }
    };
  }
  if ($('inpExtCamHost')) {
    $('inpExtCamHost').onchange = async (e) => {
      try { renderAll(await api.updateSettings({ externalCameraHost: e.target.value.trim() })); } catch (err) { showToast(err.message, 'err'); }
    };
  }
  if ($('inpExtCamStartUrl')) {
    $('inpExtCamStartUrl').onchange = async (e) => {
      try { renderAll(await api.updateSettings({ externalCameraStartUrl: e.target.value.trim() })); } catch (err) { showToast(err.message, 'err'); }
    };
  }
  if ($('inpExtCamStopUrl')) {
    $('inpExtCamStopUrl').onchange = async (e) => {
      try { renderAll(await api.updateSettings({ externalCameraStopUrl: e.target.value.trim() })); } catch (err) { showToast(err.message, 'err'); }
    };
  }
  if ($('btnProbeExtCam')) {
    $('btnProbeExtCam').onclick = async () => {
      if (typeof api.probeExternalCamera !== 'function') return;
      try {
        const res = await api.probeExternalCamera();
        if (res?.snapshot) renderAll(res.snapshot);
        showToast(res?.result?.message || '探测完成', res?.result?.ok ? 'ok' : 'err');
      } catch (err) { showToast(err.message, 'err'); }
    };
  }
  if ($('selHdrPolicy')) {
    $('selHdrPolicy').onchange = async (e) => {
      try { renderAll(await api.updateSettings({ hdrExportPolicy: e.target.value })); } catch (err) { showToast(err.message, 'err'); }
    };
  }
  if ($('chkCfrNormalize')) {
    $('chkCfrNormalize').onchange = async (e) => {
      try { renderAll(await api.updateSettings({ cfrNormalizeExport: e.target.checked })); } catch (err) { showToast(err.message, 'err'); }
    };
  }
  if ($('chkUseHwEncoder')) {
    $('chkUseHwEncoder').onchange = async (e) => {
      try { renderAll(await api.updateSettings({ useHardwareEncoder: e.target.checked })); } catch (err) { showToast(err.message, 'err'); }
    };
  }

  // Audio FX Live Controls
  $('chkFxEnabled').onchange = (e) => pushFxPatch({ enabled: e.target.checked });
  $('selReverbPreset').onchange = (e) => {
    const preset = e.target.value;
    $('customIrRow').classList.toggle('hidden', preset !== 'custom');
    const found = (state?.reverbPresets || []).find((p) => p.id === preset);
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
    try {
      const p = await api.pickFile('ir');
      if (!p) return;
      $('inpCustomIr').value = p;
      pushFxPatch({ reverbPreset: 'custom', customIrPath: p });
    } catch (err) {
      showToast(`选择混响 IR 失败：${err.message}`, 'err');
    }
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
  doc.querySelectorAll('#exportModeSeg .seg-btn').forEach((btn) => {
    btn.onclick = () => {
      exportVideoMode = btn.dataset.exportmode;
      doc.querySelectorAll('#exportModeSeg .seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
      $('trimRow').classList.toggle('hidden', exportVideoMode !== 'trim_encode');
      if (state?.activeTake) {
        waveformDeck.setTrim(
          state.activeTake.trim?.startSec || 0,
          getEffectiveTrimEnd(state.activeTake),
          exportVideoMode === 'trim_encode'
        );
      }
    };
  });

  async function commitTrimChange(field, rawValue) {
    const take = state?.activeTake;
    if (!take) return;
    const validation = validateTrimUpdate({ field, rawValue, take });
    if (!validation.ok) {
      showToast(validation.error, 'err');
      syncTrimInputs(take, true);
      return;
    }
    try {
      const next = await api.updateTrim(take.id, validation.patch);
      renderAll(next, { reloadMedia: false, forceSyncInputs: true });
      if (validation.clampedMessage) {
        showToast(validation.clampedMessage);
      }
    } catch (err) {
      showToast(`更新裁切区间失败：${err.message}`, 'err');
      syncTrimInputs(take, true);
    }
  }

  $('inpTrimStart').onchange = (e) => {
    void commitTrimChange('startSec', e.target.value);
  };
  $('inpTrimEnd').onchange = (e) => {
    void commitTrimChange('endSec', e.target.value);
  };

  $('btnOpenRoundTripDir').onclick = async () => {
    try {
      await api.revealPath(state?.settings?.roundTripWatchDir);
    } catch (err) {
      showToast(err.message, 'err');
    }
  };
  $('btnPickExportDir').onclick = async () => {
    try {
      const dir = await api.pickDirectory('选择导出目录');
      if (!dir) return;
      renderAll(await api.updateSettings({ exportDir: dir }));
    } catch (err) {
      showToast(`更改导出目录失败：${err.message}`, 'err');
    }
  };

  $('btnExportStems').onclick = async () => {
    const btn = $('btnExportStems');
    btn.disabled = true;
    btn.textContent = '正在生成 00:00 原生对齐分轨包...';
    try {
      await flushPendingFx(state?.activeTakeId);
      const res = await api.exportAlignedStems(state.activeTakeId, { trimMode: exportVideoMode });
      renderAll(res.snapshot);
      const stemsNotice = res.bundle?.notice ? `（${res.bundle.notice}）` : '';
      showToast(`已导出 00:00 同起点对齐分轨包（视频 + 24-bit WAV），可直接拖入 Studio Pro / Studio One 混音${stemsNotice}`);
      await api.revealPath(res.bundle.alignedWavPath);
    } catch (err) {
      showToast(err.message, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = '导出同起点对齐分轨包（视频 + 24-bit WAV）';
    }
  };

  $('btnPickProcessed').onclick = async () => {
    try {
      const filePath = await api.pickFile('audio');
      if (!filePath) return;
      const next = await api.attachProcessedAudio(filePath, state.activeTakeId);
      renderAll(next, { reloadMedia: true });
      showToast('已回填 Studio Pro / Studio One 处理后音轨，对齐偏移已自动保持同步');
    } catch (err) {
      showToast(err.message, 'err');
    }
  };

  $('btnClearProcessed').onclick = async () => {
    try {
      const next = await api.setActiveAudioSource(state.activeTakeId, 'raw');
      renderAll(next, { reloadMedia: true });
      showToast('已切回原始 DAW 干声');
    } catch (err) {
      showToast(err.message, 'err');
    }
  };

  $('selAudioSource').onchange = async (e) => {
    try {
      const next = await api.setActiveAudioSource(state.activeTakeId, e.target.value);
      renderAll(next, { reloadMedia: true });
    } catch (err) {
      showToast(err.message, 'err');
    }
  };

  $('btnExportMp4').onclick = async () => {
    const btn = $('btnExportMp4');
    btn.disabled = true;
    btn.textContent = '正在渲染合成...';
    $('exportProgressWrap').classList.remove('hidden');
    $('exportProgressFill').style.width = '10%';
    $('exportProgressText').textContent = '10%';
    try {
      await flushPendingFx(state?.activeTakeId);
      const res = await api.exportFinalVideo(state.activeTakeId, { videoMode: exportVideoMode });
      $('exportProgressFill').style.width = '100%';
      $('exportProgressText').textContent = '100%';
      renderAll(res.snapshot);
      const exportNotice = res.exportRecord?.notice ? `（${res.exportRecord.notice}）` : '';
      showToast(`原生对齐成品 MP4 导出完成！${exportNotice}`);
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
  const unsubscribeEvents = api.onEvent(async (ev) => {
    if (!ev || destroyed) return;
    if (ev.type === 'export-progress') {
      $('exportProgressFill').style.width = `${ev.progress}%`;
      $('exportProgressText').textContent = `${ev.progress}%`;
      return;
    }
    if (ev.type === 'error') {
      showToast(ev.message, 'err');
      return;
    }
    if (ev.type === 'info') {
      showToast(ev.message, 'ok');
      return;
    }
    if (ev.type === 'play-desktop-sync-chirp') {
      playDesktopSyncChirp(ev);
      return;
    }
    if (ev.type === 'daw-led-changed') {
      if (state) {
        state.dawControl = { ...(state.dawControl || {}), ledState: ev.ledState };
        if ($('txtMcuLedStatus') && state.dawControl.midiOutConnected) {
          const ledTxt = ev.ledState?.recordLed ? '● REC' : ev.ledState?.playLed ? '▶ PLAY' : '■ STOP';
          $('txtMcuLedStatus').textContent = `MCU 已连接 (${ledTxt})`;
        }
      }
      return;
    }
    // Incremental topbar updates: never rebuild <select> DOM or overwrite focused user inputs
    if (ev.type === 'studio-one-status') {
      if (state) {
        state.studioOne = ev.status || { running: false };
        if (ev.songDirConsistency) state.songDirConsistency = ev.songDirConsistency;
        updateTopbarStatusUi();
      }
      return;
    }
    if (ev.type === 'lan-clients') {
      if (state) {
        state.lan = { ...(state.lan || {}), connectedClients: Number(ev.count) || 0 };
        updateTopbarStatusUi();
      }
      return;
    }
    if (ev.type === 'recording-state') {
      if (state) {
        state.isRecording = Boolean(ev.isRecording);
        state.recordingState = {
          ...(state.recordingState || {}),
          phase: ev.phase || (ev.isRecording ? 'recording' : 'idle'),
          sessionId: ev.sessionId ?? null,
          takeId: ev.takeId ?? null,
        };
        updateTopbarStatusUi();
      }
      return;
    }

    const shouldReload = [
      'auto-captured-raw-audio',
      'auto-captured-processed-audio',
      'iphone-video-uploaded',
      'auto-aligned',
      'proxy-ready',
    ].includes(ev.type);
    if (shouldReload) pendingEventReload = true;

    const evSeq = ++eventRefreshSeq;
    try {
      const snap = await api.getBootstrap();
      if (destroyed || evSeq !== eventRefreshSeq) return;
      const reloadNow = pendingEventReload;
      pendingEventReload = false;
      renderAll(snap, { reloadMedia: reloadNow, forceSyncInputs: ev.type === 'auto-aligned' });
    } catch (err) {
      showToast(`同步后台状态失败：${err.message}`, 'err');
      return;
    }

    if (ev.type === 'auto-captured-raw-audio') {
      showToast(`已自动捕获新录音：${ev.fileName}`);
    } else if (ev.type === 'auto-captured-processed-audio') {
      showToast(`已自动回填精修音轨：${ev.fileName}`);
    } else if (ev.type === 'iphone-video-uploaded') {
      showToast(`已收到 iPhone 回传视频：${ev.fileName}`);
    } else if (ev.type === 'auto-aligned') {
      showToast(`已完成自动毫秒对齐：${ev.take?.alignment?.offsetMs} ms`);
    } else if (ev.type === 'proxy-ready') {
      showToast('SDR 预览代理已生成，已自动切换至流畅代理预览（导出仍使用原片）');
    }
  });

  // Animation Loop: Timecode, Playhead, Audio Drift Check, Stereo Peak Meters
  function tick() {
    if (destroyed) return;
    if (audioEngine.isPlaying) {
      audioEngine.checkDrift();
      updateTimecodeUi();
    }
    const { left, right } = audioEngine.getMeterLevels();
    $('vuFillL').style.width = `${left}%`;
    $('vuFillR').style.width = `${right}%`;
    if (typeof win.requestAnimationFrame === 'function') {
      rafId = win.requestAnimationFrame(tick);
    }
  }

  const onBeforeUnload = () => {
    if (typeof audioEngine.dispose === 'function') {
      void audioEngine.dispose();
    }
  };
  win.addEventListener('beforeunload', onBeforeUnload);

  function destroy() {
    destroyed = true;
    for (const entry of pendingFxByTake.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    pendingFxByTake.clear();
    clearTimeout(toastTimer);
    if (rafId != null && typeof win.cancelAnimationFrame === 'function') {
      win.cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (typeof unsubscribeEvents === 'function') {
      unsubscribeEvents();
    }
    win.removeEventListener('beforeunload', onBeforeUnload);
    win.removeEventListener('dragover', onWindowDragOver);
    win.removeEventListener('drop', onWindowDrop);
    win.removeEventListener('dragend', onWindowDragEnd);
    doc.removeEventListener('keydown', onKeyDown);
    if (typeof waveformDeck.destroy === 'function') {
      waveformDeck.destroy();
    }
  }

  // Bootstrap
  const ready = (async () => {
    try {
      const snap = await api.getBootstrap();
      if (destroyed) return;
      renderAll(snap, { reloadMedia: true, forceSyncInputs: true });
      if (autoTick && typeof win.requestAnimationFrame === 'function') {
        rafId = win.requestAnimationFrame(tick);
      }
    } catch (err) {
      showToast(`初始化失败：${err.message}`, 'err', 6000);
    }
  })();

  return {
    ready,
    destroy,
    getState: () => state,
    flushPendingFx,
    loadMediaForActiveTake,
    renderAll,
    waveformDeck,
    audioEngine,
  };
}

if (typeof document !== 'undefined' && typeof document.getElementById === 'function' && document.getElementById('videoPlayer')) {
  initApp();
}
