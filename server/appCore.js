const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');
const { ProjectStore, DEFAULT_FX } = require('./projectStore');
const {
  probeMedia,
  extractMonoPcm,
  renderAlignedAudioWav,
  exportAlignedVideo,
  exportAlignedStemsBundle,
  killAllActiveProcesses,
} = require('./ffmpeg');
const { alignAudioTracks, computeWaveformPeaks } = require('./aligner');
const { REVERB_PRESETS, ensureIrWavFile, ensureIrWavFileAsync } = require('./reverbIr');
const {
  HOTKEY_MAP,
  warmStudioOneHelper,
  shutdownStudioOneWorker,
  detectStudioOne,
  triggerStudioOneHotkey,
  listRecentAudioFiles,
  DirectoryAudioWatcher,
} = require('./studioOne');
const { LanCompanionServer } = require('./lanServer');
const {
  isPlainObject,
  isPathInsideDir,
  isUncPath,
  isWaveFile,
  validateMediaFilePath,
  sanitizeAlignmentPatch,
  collectRegisteredCustomIrPaths,
  normalizePathForCompare,
} = require('./security');

function toFiniteNumber(value, fallback = 0) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function createBadRequestError(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

function isSameFilePath(a, b) {
  if (!a || !b) return false;
  const pa = path.resolve(String(a));
  const pb = path.resolve(String(b));
  return process.platform === 'win32' ? pa.toLowerCase() === pb.toLowerCase() : pa === pb;
}

class ToneSyncCore extends EventEmitter {
  constructor({
    baseDir,
    httpPort = 38470,
    httpsPort = 38471,
    waveformCacheMaxEntries = 32,
    maxUploadBytes,
    maxWsClients,
    heartbeatIntervalMs,
  } = {}) {
    super();
    this.baseDir = baseDir || path.join(__dirname, '..');
    this.dataDir = path.join(this.baseDir, 'data');
    this.uploadsDir = path.join(this.baseDir, 'uploads');
    this.exportsDir = path.join(this.baseDir, 'exports');
    this.irCacheDir = path.join(this.dataDir, 'ir_cache');
    this.certDir = path.join(this.dataDir, 'certs');

    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.mkdirSync(this.uploadsDir, { recursive: true });
    fs.mkdirSync(this.exportsDir, { recursive: true });
    fs.mkdirSync(this.irCacheDir, { recursive: true });

    this.store = new ProjectStore(this.dataDir);
    this.watcher = new DirectoryAudioWatcher();
    this.lan = new LanCompanionServer({
      uploadsDir: this.uploadsDir,
      certDir: this.certDir,
      httpPort,
      httpsPort,
      maxUploadBytes,
      maxWsClients,
      heartbeatIntervalMs,
    });

    this.waveformCache = new Map(); // filePath::buckets -> { mtimeMs, size, peaks, durationSec }
    this.waveformCacheMaxEntries = Math.max(4, Number(waveformCacheMaxEntries) || 32);
    this.isRecording = false;
    this.recordingStartedAt = null;
    this._recordingSessionId = 0;
    this._countdownTimer = null;
    this._countdownResolve = null;
    this.studioOneStatus = { running: false };
    this._studioOnePollTimer = null;
    this._studioOnePollInFlight = false;
    this._shutdownController = new AbortController();
    this._isShuttingDown = false;

    this._wireEvents();
  }

  async _handleIncomingLanVideo(info) {
    if (this._isShuttingDown) return null;
    let attached = false;
    try {
      const take = await this.attachVideo(info.path);
      attached = true;
      if (this._isShuttingDown) return take;
      this.emit('event', {
        type: 'iphone-video-uploaded',
        fileName: info.originalName,
        take,
      });
      // If both video (with audio) and raw audio are present and alignment isn't locked, auto-align asynchronously
      if (take.videoPath && take.rawAudioPath && !take.alignment.locked && !this._isShuttingDown) {
        if (take.videoMeta?.hasAudio) {
          this.runAutoAlign(take.id)
            .then((aligned) => {
              if (!this._isShuttingDown) {
                this.emit('event', { type: 'auto-aligned', take: aligned });
              }
            })
            .catch((err) => {
              if (!this._isShuttingDown) {
                this.emit('event', { type: 'error', message: `自动对齐失败: ${err.message}` });
              }
            });
        } else {
          this.emit('event', {
            type: 'info',
            message: '导入的视频不包含音频轨道，已跳过自动波形对齐（可使用手动偏移微调）',
          });
        }
      }
      return take;
    } catch (err) {
      if (!attached && info?.path && isPathInsideDir(info.path, this.uploadsDir)) {
        await fs.promises.unlink(info.path).catch(() => {});
      }
      if (!this._isShuttingDown) {
        this.emit('event', { type: 'error', message: `导入 iPhone 视频失败: ${err.message}` });
      }
      throw err;
    }
  }

  _wireEvents() {
    this.watcher.on('new-raw-audio', async (info) => {
      try {
        const take = await this.attachRawAudio(info.path);
        this.emit('event', {
          type: 'auto-captured-raw-audio',
          fileName: info.fileName,
          take,
        });
      } catch (err) {
        this.emit('event', { type: 'error', message: `自动抓取 Studio One 音频失败: ${err.message}` });
      }
    });

    this.watcher.on('new-processed-audio', async (info) => {
      try {
        const take = await this.attachProcessedAudio(info.path);
        this.emit('event', {
          type: 'auto-captured-processed-audio',
          fileName: info.fileName,
          take,
        });
      } catch (err) {
        this.emit('event', { type: 'error', message: `自动回填处理音频失败: ${err.message}` });
      }
    });

    this.lan.onVideoUploaded = async (info) => this._handleIncomingLanVideo(info);
    this.lan.on('video-uploaded', (info) => {
      this._handleIncomingLanVideo(info).catch(() => {});
    });

    this.lan.on('clients-changed', (count) => {
      this.emit('event', { type: 'lan-clients', count });
    });

    this.lan.on('client-hello', (_msg, ws) => {
      this.lan.sendTo(ws, {
        type: 'state_sync',
        isRecording: this.isRecording,
        startedAt: this.recordingStartedAt,
        sessionId: this._recordingSessionId,
        serverTimeMs: Date.now(),
      });
    });

    this.lan.on('mobile-request-start', async () => {
      try {
        const res = await this.startSyncedRecording('iphone');
        this.emit('event', {
          type: 'recording-state',
          isRecording: Boolean(res.isRecording),
          origin: 'iphone',
          studioOne: res.studioOne,
        });
      } catch (err) {
        this.emit('event', { type: 'error', message: `远程开始录音失败: ${err.message}` });
      }
    });

    this.lan.on('mobile-request-stop', async () => {
      try {
        const res = await this.stopSyncedRecording('iphone');
        this.emit('event', {
          type: 'recording-state',
          isRecording: Boolean(res.isRecording),
          origin: 'iphone',
          studioOne: res.studioOne,
        });
      } catch (err) {
        this.emit('event', { type: 'error', message: `远程停止录音失败: ${err.message}` });
      }
    });
  }

  async init() {
    const settings = this.store.getState().settings;
    if (settings.preferredLanIp) {
      this.lan.setPreferredIp(settings.preferredLanIp);
    }
    await this.lan.start();
    this.watcher.configure({
      songDir: settings.studioOneSongDir,
      roundTripDir: settings.roundTripWatchDir,
    });

    this.studioOneStatus = await detectStudioOne();
    this._studioOnePollTimer = setInterval(async () => {
      if (this._studioOnePollInFlight || this._isShuttingDown) return;
      this._studioOnePollInFlight = true;
      try {
        const next = await detectStudioOne();
        if (
          next.running !== this.studioOneStatus.running ||
          next.windowTitle !== this.studioOneStatus.windowTitle ||
          next.pid !== this.studioOneStatus.pid
        ) {
          this.studioOneStatus = next;
          this.emit('event', { type: 'studio-one-status', status: next });
        }
      } catch {
        // Ignore transient detection error
      } finally {
        this._studioOnePollInFlight = false;
      }
    }, 3500);
    if (this._studioOnePollTimer.unref) this._studioOnePollTimer.unref();

    // Ensure at least one active take exists
    this.store.getActiveTake();
    return this.getFullSnapshot();
  }

  async shutdown() {
    this._isShuttingDown = true;
    this._cancelCountdownWait();
    try {
      this._shutdownController.abort();
    } catch {}
    await killAllActiveProcesses('shutdown');
    this.watcher.stop();
    if (this._studioOnePollTimer) {
      clearInterval(this._studioOnePollTimer);
      this._studioOnePollTimer = null;
    }
    this.waveformCache.clear();
    await this.lan.stop();
    shutdownStudioOneWorker();
  }

  _getWaveformCache(cacheKey) {
    if (!this.waveformCache.has(cacheKey)) return null;
    const entry = this.waveformCache.get(cacheKey);
    // Refresh LRU order
    this.waveformCache.delete(cacheKey);
    this.waveformCache.set(cacheKey, entry);
    return entry;
  }

  _setWaveformCache(cacheKey, entry) {
    if (this.waveformCache.has(cacheKey)) {
      this.waveformCache.delete(cacheKey);
    }
    this.waveformCache.set(cacheKey, entry);
    while (this.waveformCache.size > this.waveformCacheMaxEntries) {
      const oldestKey = this.waveformCache.keys().next().value;
      this.waveformCache.delete(oldestKey);
    }
  }

  _evictWaveformCacheForPaths(paths) {
    const candidates = (paths || []).filter(Boolean);
    if (candidates.length === 0 || this.waveformCache.size === 0) return;

    const takes = this.store.getState().takes || [];
    const stillReferenced = (filePath) =>
      takes.some(
        (t) =>
          isSameFilePath(t.videoPath, filePath) ||
          isSameFilePath(t.rawAudioPath, filePath) ||
          isSameFilePath(t.processedAudioPath, filePath)
      );

    for (const filePath of candidates) {
      if (stillReferenced(filePath)) continue;
      for (const key of Array.from(this.waveformCache.keys())) {
        const sepIdx = key.lastIndexOf('::');
        const keyPath = sepIdx !== -1 ? key.slice(0, sepIdx) : key;
        if (isSameFilePath(keyPath, filePath)) {
          this.waveformCache.delete(key);
        }
      }
    }
  }

  async getFullSnapshot() {
    const state = this.store.getState();
    const activeTake = this.store.getActiveTake();
    const qrHttp = await this.lan.getQrInfo('http');
    const qrHttps = await this.lan.getQrInfo('https');
    const recentStudioOneFiles = listRecentAudioFiles(state.settings.studioOneSongDir, 20);
    const recentRoundTripFiles = listRecentAudioFiles(state.settings.roundTripWatchDir, 20);

    return {
      settings: state.settings,
      activeTakeId: activeTake.id,
      activeTake,
      takes: state.takes,
      studioOne: this.studioOneStatus,
      lan: {
        ...this.lan.getUrls(),
        qrHttpSvg: qrHttp.qrSvg,
        qrHttpsSvg: qrHttps.qrSvg,
      },
      recentStudioOneFiles,
      recentRoundTripFiles,
      reverbPresets: Object.values(REVERB_PRESETS),
      hotkeys: HOTKEY_MAP,
      isRecording: this.isRecording,
    };
  }

  async updateSettings(patch) {
    const settings = this.store.updateSettings(patch);
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'preferredLanIp')) {
      await this.lan.setPreferredIp(settings.preferredLanIp);
    }
    this.watcher.configure({
      songDir: settings.studioOneSongDir,
      roundTripDir: settings.roundTripWatchDir,
    });
    return this.getFullSnapshot();
  }

  rotateLanPairingToken() {
    return this.lan.rotatePairingToken();
  }

  createTake(name) {
    return this.store.createTake(name);
  }

  selectTake(takeId) {
    return this.store.setActiveTake(takeId);
  }

  deleteTake(takeId) {
    const existing = this.store.getState().takes.find((t) => t.id === takeId);
    const pathsToCheck = existing
      ? [existing.videoPath, existing.rawAudioPath, existing.processedAudioPath]
      : [];
    const active = this.store.deleteTake(takeId);
    this._evictWaveformCacheForPaths(pathsToCheck);
    return active;
  }

  renameTake(takeId, name) {
    if (typeof takeId !== 'string' || !takeId.trim()) {
      throw createBadRequestError('takeId 必须是非空字符串');
    }
    if (typeof name !== 'string') {
      throw createBadRequestError('Take 名称必须是字符串');
    }
    const trimmed = name.trim();
    return this.store.updateTake(takeId, (t) => ({ ...t, name: trimmed || t.name }));
  }

  async attachVideo(filePath, takeId = null) {
    const meta = await probeMedia(filePath, { signal: this._shutdownController.signal });
    if (!meta.hasVideo) {
      throw new Error('所选文件不包含视频轨道');
    }
    if (!Number.isFinite(meta.durationSec) || meta.durationSec <= 0) {
      throw new Error('无法读取所选视频的有效时长，文件可能为空或已损坏');
    }
    const targetId = takeId || this.store.getActiveTake().id;
    const prevTake = this.store.getState().takes.find((t) => t.id === targetId);
    const prevPaths = [];

    const updated = this.store.updateTake(targetId, (t) => {
      const videoChanged = Boolean(t.videoPath && !isSameFilePath(t.videoPath, filePath));
      const staleStems = Boolean(
        t.stemsBundle &&
        (!t.stemsBundle.sourceVideoPath || !isSameFilePath(t.stemsBundle.sourceVideoPath, filePath))
      );
      if (videoChanged && t.videoPath) prevPaths.push(t.videoPath);

      const invalidatePreAligned = videoChanged && t.activeAudioSource === 'processed_pre_aligned';
      if (invalidatePreAligned && t.processedAudioPath) prevPaths.push(t.processedAudioPath);

      return {
        ...t,
        videoPath: filePath,
        videoMeta: meta,
        trim: {
          startSec: 0,
          endSec: meta.durationSec,
        },
        stemsBundle: videoChanged || staleStems ? null : t.stemsBundle,
        processedAudioPath: invalidatePreAligned ? null : t.processedAudioPath,
        processedAudioMeta: invalidatePreAligned ? null : t.processedAudioMeta,
        activeAudioSource: invalidatePreAligned ? 'raw' : t.activeAudioSource,
        alignment:
          videoChanged || staleStems
            ? {
                ...t.alignment,
                locked: false,
                postAlignNudgeMs: 0,
              }
            : t.alignment,
      };
    });

    if (prevPaths.length > 0 && prevTake) {
      this._evictWaveformCacheForPaths(prevPaths);
    }
    return updated;
  }

  async attachRawAudio(filePath, takeId = null) {
    const meta = await probeMedia(filePath, { signal: this._shutdownController.signal });
    if (!meta.hasAudio) {
      throw new Error('所选文件不包含音频轨道');
    }
    const targetId = takeId || this.store.getActiveTake().id;
    const prevPaths = [];

    const updated = this.store.updateTake(targetId, (t) => {
      const audioChanged = Boolean(t.rawAudioPath && !isSameFilePath(t.rawAudioPath, filePath));
      const staleStems = Boolean(
        t.stemsBundle &&
        t.stemsBundle.sourceAudioPath &&
        !isSameFilePath(t.stemsBundle.sourceAudioPath, filePath)
      );
      if (audioChanged) {
        if (t.rawAudioPath) prevPaths.push(t.rawAudioPath);
        if (t.processedAudioPath) prevPaths.push(t.processedAudioPath);
      }

      return {
        ...t,
        rawAudioPath: filePath,
        rawAudioMeta: meta,
        stemsBundle: audioChanged || staleStems ? null : t.stemsBundle,
        processedAudioPath: audioChanged ? null : t.processedAudioPath,
        processedAudioMeta: audioChanged ? null : t.processedAudioMeta,
        activeAudioSource: audioChanged ? 'raw' : (t.processedAudioPath ? t.activeAudioSource : 'raw'),
        alignment:
          audioChanged || staleStems
            ? {
                ...t.alignment,
                locked: false,
                postAlignNudgeMs: 0,
              }
            : t.alignment,
      };
    });

    if (prevPaths.length > 0) {
      this._evictWaveformCacheForPaths(prevPaths);
    }
    return updated;
  }

  _hasValidStemsBundleForTake(take) {
    if (!take || !take.stemsBundle) return false;
    if (!(Number(take.stemsBundle.durationSec) > 0)) return false;
    if (take.stemsBundle.sourceVideoPath && take.videoPath) {
      if (!isSameFilePath(take.stemsBundle.sourceVideoPath, take.videoPath)) return false;
    } else if (take.stemsBundle.manifestPath && take.videoPath && fs.existsSync(take.stemsBundle.manifestPath)) {
      try {
        const manifest = JSON.parse(fs.readFileSync(take.stemsBundle.manifestPath, 'utf8'));
        if (manifest.originalVideoPath && !isSameFilePath(manifest.originalVideoPath, take.videoPath)) {
          return false;
        }
      } catch {
        return false;
      }
    }
    if (take.stemsBundle.sourceAudioPath && take.rawAudioPath) {
      if (!isSameFilePath(take.stemsBundle.sourceAudioPath, take.rawAudioPath)) return false;
    }
    return true;
  }

  async _detectProcessedAudioMode(take, filePath, meta) {
    const hasValidStems = this._hasValidStemsBundleForTake(take);
    if (!hasValidStems) {
      return 'processed_apply_offset';
    }

    const stemDur = Number(take.stemsBundle.durationSec) || 0;
    // Allow generous positive tail tolerance (+8.0s) for Studio One reverb/delay tails
    const matchesStemWithTail =
      meta.durationSec >= stemDur - 0.35 && meta.durationSec <= stemDur + 8.0;

    let mode = matchesStemWithTail ? 'processed_pre_aligned' : 'processed_apply_offset';

    // Optional fast cross-correlation check against exported 00:00 stem WAV to disambiguate
    // unaligned raw exports or extra-long (>8s) reverb tails without breaking synthetic/silent test files.
    const stemWavPath = take.stemsBundle.alignedWavPath;
    if (stemWavPath && fs.existsSync(stemWavPath) && !isSameFilePath(stemWavPath, filePath)) {
      try {
        const stemPcm = await extractMonoPcm(stemWavPath, 16000, {
          maxDurationSec: 45,
          signal: this._shutdownController.signal,
        });
        const procPcm = await extractMonoPcm(filePath, 16000, {
          maxDurationSec: 45,
          signal: this._shutdownController.signal,
        });
        let maxStem = 0;
        let maxProc = 0;
        for (let i = 0; i < stemPcm.length; i += 8) {
          const v = Math.abs(stemPcm[i]);
          if (v > maxStem) maxStem = v;
        }
        for (let i = 0; i < procPcm.length; i += 8) {
          const v = Math.abs(procPcm[i]);
          if (v > maxProc) maxProc = v;
        }
        if (maxStem > 1e-4 && maxProc > 1e-4 && stemPcm.length >= 4000 && procPcm.length >= 4000) {
          const corr = alignAudioTracks(stemPcm, procPcm, { sampleRate: 16000 });
          if (corr.reliability === 'high' && corr.confidence >= 75) {
            if (Math.abs(corr.offsetMs) <= 15) {
              mode = 'processed_pre_aligned';
            } else {
              const bakedOffset = toFiniteNumber(
                take.stemsBundle.bakedOffsetMs,
                toFiniteNumber(take.alignment?.offsetMs, 0) + toFiniteNumber(take.alignment?.manualNudgeMs, 0)
              );
              const trimStartMs = (Number(take.stemsBundle.trimStartSec) || 0) * 1000;
              const expectedRawOffsetVsStem = bakedOffset - trimStartMs;
              if (Math.abs(corr.offsetMs) > 25 && Math.abs(corr.offsetMs - expectedRawOffsetVsStem) <= 25) {
                mode = 'processed_apply_offset';
              }
            }
          }
        }
      } catch {
        // Fall back cleanly to duration-with-tail heuristic
      }
    }

    return mode;
  }

  /**
   * Attaches externally processed WAV (e.g., after adding reverb/EQ in Studio One Pro).
   * Automatically detects whether it was derived from the 00:00-aligned stem (allowing reverb tails)
   * or directly from the original Studio One raw track (needs locked offsetMs).
   */
  async attachProcessedAudio(filePath, takeId = null, explicitMode = null) {
    if (explicitMode && !['processed_pre_aligned', 'processed_apply_offset'].includes(explicitMode)) {
      throw new Error(`无效的回填音频源模式: ${explicitMode}`);
    }
    const meta = await probeMedia(filePath, { signal: this._shutdownController.signal });
    if (!meta.hasAudio) {
      throw new Error('所选回填文件不包含音频轨道');
    }
    const targetId = takeId || this.store.getActiveTake().id;
    const currentTake = this.store.getState().takes.find((t) => t.id === targetId);
    if (!currentTake) throw new Error(`找不到 Take: ${targetId}`);

    const mode = explicitMode || (await this._detectProcessedAudioMode(currentTake, filePath, meta));
    const prevProcessed =
      currentTake.processedAudioPath && !isSameFilePath(currentTake.processedAudioPath, filePath)
        ? currentTake.processedAudioPath
        : null;

    const updated = this.store.updateTake(targetId, (t) => ({
      ...t,
      processedAudioPath: filePath,
      processedAudioMeta: meta,
      activeAudioSource: mode,
      alignment:
        mode === 'processed_pre_aligned'
          ? {
              ...t.alignment,
              // Reset independent post-alignment nudge; preserve manualNudgeMs for raw/apply_offset modes
              postAlignNudgeMs: 0,
            }
          : t.alignment,
    }));

    if (prevProcessed) {
      this._evictWaveformCacheForPaths([prevProcessed]);
    }
    return updated;
  }

  setActiveAudioSource(takeId, mode) {
    if (typeof takeId !== 'string' || !takeId.trim()) {
      throw createBadRequestError('takeId 必须是非空字符串');
    }
    const valid = new Set(['raw', 'processed_pre_aligned', 'processed_apply_offset']);
    if (typeof mode !== 'string' || !valid.has(mode)) {
      throw createBadRequestError(`无效的音频源模式: ${String(mode)}`);
    }
    return this.store.updateTake(takeId, (t) => ({
      ...t,
      activeAudioSource: mode,
    }));
  }

  getEffectiveAudioAndOffset(take) {
    if (take.activeAudioSource === 'processed_pre_aligned' && take.processedAudioPath) {
      // Only apply post-alignment micro-nudge (never double-apply pre-export manualNudgeMs!)
      const postNudge = toFiniteNumber(take.alignment?.postAlignNudgeMs, 0);
      return {
        audioPath: take.processedAudioPath,
        offsetMs: Number(postNudge.toFixed(2)),
        usingProcessed: true,
        applyBuiltInFx: false,
      };
    }
    const baseOffset = toFiniteNumber(take.alignment?.offsetMs, 0);
    const manualNudge = toFiniteNumber(take.alignment?.manualNudgeMs, 0);
    const totalOffset = baseOffset + manualNudge;
    if (take.activeAudioSource === 'processed_apply_offset' && take.processedAudioPath) {
      return {
        audioPath: take.processedAudioPath,
        offsetMs: Number(totalOffset.toFixed(2)),
        usingProcessed: true,
        applyBuiltInFx: false,
      };
    }
    return {
      audioPath: take.rawAudioPath,
      offsetMs: Number(totalOffset.toFixed(2)),
      usingProcessed: false,
      applyBuiltInFx: Boolean(take.fx?.enabled),
    };
  }

  async getWaveformData(filePath, buckets = 1400) {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const st = fs.statSync(filePath);
    const cacheKey = `${filePath}::${buckets}`;
    const cached = this._getWaveformCache(cacheKey);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached;
    }
    const pcm = await extractMonoPcm(filePath, 16000, { signal: this._shutdownController.signal });
    const peaks = computeWaveformPeaks(pcm, buckets);
    const entry = {
      mtimeMs: st.mtimeMs,
      size: st.size,
      durationSec: Number((pcm.length / 16000).toFixed(4)),
      peaks,
    };
    this._setWaveformCache(cacheKey, entry);
    return entry;
  }

  async getTakeWaveforms(takeId) {
    const take = takeId ? this.store.getState().takes.find((t) => t.id === takeId) : this.store.getActiveTake();
    if (!take) throw new Error('找不到 Take');
    const eff = this.getEffectiveAudioAndOffset(take);
    const [videoWf, audioWf] = await Promise.all([
      take.videoPath && take.videoMeta?.hasAudio ? this.getWaveformData(take.videoPath, 1400) : Promise.resolve(null),
      eff.audioPath ? this.getWaveformData(eff.audioPath, 1400) : Promise.resolve(null),
    ]);
    return { takeId: take.id, videoWaveform: videoWf, audioWaveform: audioWf };
  }

  async runAutoAlign(takeId = null) {
    const take = takeId ? this.store.getState().takes.find((t) => t.id === takeId) : this.store.getActiveTake();
    if (!take) throw new Error('找不到 Take');
    if (!take.videoPath || !fs.existsSync(take.videoPath)) {
      throw new Error('请先导入或上传 iPhone 视频');
    }
    if (!take.rawAudioPath || !fs.existsSync(take.rawAudioPath)) {
      throw new Error('请先导入或从 Studio One 抓取吉他音频 WAV');
    }

    const videoMeta = take.videoMeta || (await probeMedia(take.videoPath, { signal: this._shutdownController.signal }));
    if (!videoMeta.hasAudio) {
      throw new Error('所选视频文件不包含音频轨道，无法进行自动波形对齐（请使用手动偏移微调或导入含参考音轨的原视频）');
    }
    if (take.rawAudioMeta && !take.rawAudioMeta.hasAudio) {
      throw new Error('所选吉他音频文件不包含有效音频轨道，无法自动对齐');
    }

    // Decode sequentially to halve peak PCM memory on long recordings
    const videoPcm = await extractMonoPcm(take.videoPath, 16000, { signal: this._shutdownController.signal });
    const vSt = fs.statSync(take.videoPath);
    this._setWaveformCache(`${take.videoPath}::1400`, {
      mtimeMs: vSt.mtimeMs,
      size: vSt.size,
      durationSec: Number((videoPcm.length / 16000).toFixed(4)),
      peaks: computeWaveformPeaks(videoPcm, 1400),
    });

    const audioPcm = await extractMonoPcm(take.rawAudioPath, 16000, { signal: this._shutdownController.signal });
    const aSt = fs.statSync(take.rawAudioPath);
    this._setWaveformCache(`${take.rawAudioPath}::1400`, {
      mtimeMs: aSt.mtimeMs,
      size: aSt.size,
      durationSec: Number((audioPcm.length / 16000).toFixed(4)),
      peaks: computeWaveformPeaks(audioPcm, 1400),
    });

    const result = alignAudioTracks(videoPcm, audioPcm, { sampleRate: 16000 });
    return this.store.updateTake(take.id, (t) => ({
      ...t,
      alignment: {
        ...t.alignment,
        offsetMs: result.offsetMs,
        coarseOffsetMs: result.coarseOffsetMs,
        manualNudgeMs: 0,
        postAlignNudgeMs: 0,
        confidence: result.confidence,
        zScore: result.zScore,
        peakRatio: result.peakRatio,
        method: result.method,
        reliability: result.reliability,
        alignedAt: new Date().toISOString(),
      },
    }));
  }

  updateAlignment(takeId, patch) {
    const cleanPatch = sanitizeAlignmentPatch(patch);
    return this.store.updateTake(takeId, (t) => ({
      ...t,
      alignment: {
        ...t.alignment,
        ...cleanPatch,
      },
    }));
  }

  updateFx(takeId, fxPatch) {
    if (!isPlainObject(fxPatch)) {
      throw createBadRequestError('效果器参数必须是普通对象');
    }
    const cleanPatch = { ...fxPatch };
    if (Object.prototype.hasOwnProperty.call(cleanPatch, 'customIrPath')) {
      if (cleanPatch.customIrPath === null || cleanPatch.customIrPath === '') {
        cleanPatch.customIrPath = null;
      } else {
        cleanPatch.customIrPath = validateMediaFilePath(cleanPatch.customIrPath, 'ir');
      }
    }
    return this.store.updateTake(takeId, (t) => ({
      ...t,
      fx: {
        ...DEFAULT_FX,
        ...(t.fx || {}),
        ...cleanPatch,
      },
    }));
  }

  updateTrim(takeId, trimPatch) {
    if (!isPlainObject(trimPatch)) {
      throw createBadRequestError('裁切参数必须是普通对象');
    }
    return this.store.updateTake(takeId, (t) => {
      const merged = {
        ...t.trim,
        ...trimPatch,
      };
      const startSec = Number(merged.startSec ?? 0);
      if (!Number.isFinite(startSec) || startSec < 0) {
        throw createBadRequestError(`裁切起始时间无效: ${merged.startSec}`);
      }
      const videoDur = Number(t.videoMeta?.durationSec) || 0;
      if (videoDur > 0 && startSec >= videoDur) {
        throw createBadRequestError(`裁切起始时间 (${startSec.toFixed(2)}s) 不能大于或等于视频总时长 (${videoDur.toFixed(2)}s)`);
      }

      let endSec = merged.endSec;
      if (endSec !== null && endSec !== undefined && endSec !== '') {
        endSec = Number(endSec);
        if (!Number.isFinite(endSec)) {
          throw createBadRequestError(`裁切结束时间无效: ${merged.endSec}`);
        }
        if (videoDur > 0) {
          endSec = Math.min(videoDur, endSec);
        }
        if (endSec <= startSec) {
          throw createBadRequestError(`裁切结束时间 (${endSec.toFixed(2)}s) 必须大于起始时间 (${startSec.toFixed(2)}s)`);
        }
      } else {
        endSec = videoDur > 0 ? videoDur : null;
      }

      return {
        ...t,
        trim: {
          startSec: Number(startSec.toFixed(4)),
          endSec: endSec !== null ? Number(endSec.toFixed(4)) : null,
        },
      };
    });
  }

  _resolveRegisteredCustomIr(customIrPath) {
    if (typeof customIrPath !== 'string' || !customIrPath.trim() || isUncPath(customIrPath)) {
      return null;
    }
    if (path.extname(customIrPath).toLowerCase() !== '.wav') {
      return null;
    }
    const allowedCustom = collectRegisteredCustomIrPaths(this);
    if (!allowedCustom.has(normalizePathForCompare(customIrPath))) {
      return null;
    }
    try {
      const real = fs.realpathSync(path.resolve(customIrPath));
      if (!fs.statSync(real).isFile() || !isWaveFile(real)) return null;
      return real;
    } catch {
      return null;
    }
  }

  getReverbIrFile({ presetId, decaySec, preDelayMs, customIrPath }) {
    if (presetId === 'custom') {
      return this._resolveRegisteredCustomIr(customIrPath);
    }
    if (!presetId || presetId === 'none') return null;
    if (!Object.prototype.hasOwnProperty.call(REVERB_PRESETS, presetId)) return null;
    return ensureIrWavFile(this.irCacheDir, { presetId, decaySec, preDelayMs });
  }

  async getReverbIrFileAsync({ presetId, decaySec, preDelayMs, customIrPath }) {
    if (presetId === 'custom') {
      return this._resolveRegisteredCustomIr(customIrPath);
    }
    if (!presetId || presetId === 'none') return null;
    if (!Object.prototype.hasOwnProperty.call(REVERB_PRESETS, presetId)) return null;
    return ensureIrWavFileAsync(this.irCacheDir, { presetId, decaySec, preDelayMs });
  }

  _cancelCountdownWait() {
    if (this._countdownTimer) {
      clearTimeout(this._countdownTimer);
      this._countdownTimer = null;
    }
    if (this._countdownResolve) {
      const resolve = this._countdownResolve;
      this._countdownResolve = null;
      resolve(false);
    }
  }

  async startSyncedRecording(origin = 'desktop') {
    this._cancelCountdownWait();
    const sessionId = ++this._recordingSessionId;
    const settings = this.store.getState().settings;
    this.isRecording = true;
    const countdownSec = Math.max(0, Number(settings.countdownSec) || 0);
    const countdownMs = countdownSec * 800;
    this.recordingStartedAt = Date.now() + countdownMs;

    // Warm up persistent Win32 helper during countdown so hotkey triggers without Add-Type jitter
    warmStudioOneHelper().catch(() => {});

    // Broadcast to connected iPhone(s) first so countdown starts simultaneously
    this.lan.broadcast({
      type: 'sync_start',
      sessionId,
      origin,
      countdownSec,
      syncBeep: Boolean(settings.syncBeepEnabled),
      serverTimeMs: Date.now(),
    });

    if (countdownMs > 0) {
      const completed = await new Promise((resolve) => {
        this._countdownResolve = resolve;
        this._countdownTimer = setTimeout(() => {
          this._countdownTimer = null;
          this._countdownResolve = null;
          resolve(true);
        }, countdownMs);
      });
      if (!completed || !this.isRecording || this._recordingSessionId !== sessionId) {
        return {
          isRecording: this.isRecording,
          cancelled: true,
          sessionId,
          studioOne: { ok: false, reason: 'cancelled', message: '倒计时期间已取消联动录音' },
        };
      }
    }

    if (!this.isRecording || this._recordingSessionId !== sessionId) {
      return {
        isRecording: this.isRecording,
        cancelled: true,
        sessionId,
        studioOne: { ok: false, reason: 'cancelled', message: '联动录音已取消' },
      };
    }

    this.recordingStartedAt = Date.now();
    const studioOneRes = await triggerStudioOneHotkey(settings.recordHotkey || 'numpad_multiply');
    return { isRecording: this.isRecording, sessionId, studioOne: studioOneRes };
  }

  async stopSyncedRecording(origin = 'desktop') {
    const wasInCountdown = Boolean(this._countdownTimer);
    const sessionId = ++this._recordingSessionId;
    this._cancelCountdownWait();
    const settings = this.store.getState().settings;
    this.isRecording = false;
    this.recordingStartedAt = null;
    this.lan.broadcast({
      type: 'sync_stop',
      sessionId,
      origin,
      serverTimeMs: Date.now(),
    });
    if (wasInCountdown) {
      return {
        isRecording: false,
        cancelledCountdown: true,
        sessionId,
        studioOne: { ok: true, skipped: true, message: '已在倒计时阶段取消联动录音' },
      };
    }
    const studioOneRes = await triggerStudioOneHotkey(settings.stopHotkey || 'space');
    return { isRecording: false, sessionId, studioOne: studioOneRes };
  }

  async exportAlignedStems(takeId, options = {}) {
    const take = this.store.getState().takes.find((t) => t.id === takeId);
    if (!take) throw new Error('找不到 Take');
    if (!take.videoPath || !take.rawAudioPath) {
      throw new Error('需要同时具备视频与 Studio One 音频才能导出对齐分轨包');
    }

    const settings = this.store.getState().settings;
    const safeName = String(take.name || 'Take').replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, '_') || 'Take';
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const bundleDir = options.bundleDir || path.join(settings.exportDir || this.exportsDir, `${safeName}_AlignedStems_${stamp}`);
    const totalOffsetMs = toFiniteNumber(take.alignment?.offsetMs, 0) + toFiniteNumber(take.alignment?.manualNudgeMs, 0);

    const res = await exportAlignedStemsBundle({
      videoPath: take.videoPath,
      audioPath: take.rawAudioPath,
      offsetMs: totalOffsetMs,
      trimMode: options.trimMode || 'copy',
      trimStartSec: take.trim?.startSec || 0,
      trimEndSec: take.trim?.endSec || null,
      fx: options.includeBuiltInFx ? take.fx : { enabled: false },
      bundleDir,
      baseName: safeName,
      irCacheDir: this.irCacheDir,
      signal: this._shutdownController.signal,
    });

    const updated = this.store.updateTake(take.id, (t) => ({
      ...t,
      alignment: {
        ...t.alignment,
        locked: true,
        postAlignNudgeMs: 0,
      },
      stemsBundle: {
        ...res,
        sourceVideoPath: take.videoPath,
        sourceAudioPath: take.rawAudioPath,
        bakedOffsetMs: Number(totalOffsetMs.toFixed(2)),
        exportedAt: new Date().toISOString(),
      },
    }));

    return { bundle: res, take: updated };
  }

  async exportFinalVideo(takeId, options = {}, onProgress = null) {
    const take = this.store.getState().takes.find((t) => t.id === takeId);
    if (!take) throw new Error('找不到 Take');
    if (!take.videoPath) throw new Error('缺少视频轨道');

    const eff = this.getEffectiveAudioAndOffset(take);
    if (!eff.audioPath) throw new Error('缺少音频轨道');

    const settings = this.store.getState().settings;
    const safeName = String(take.name || 'Take').replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, '_') || 'Take';
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const outDir = options.outputDir || settings.exportDir || this.exportsDir;
    const outFile = options.outputPath || path.join(outDir, `${safeName}_Synced_${stamp}.mp4`);

    const requestedMode = options.videoMode || 'copy';
    let videoInput = take.videoPath;
    let videoMode = requestedMode;
    let trimStartSec = take.trim?.startSec || 0;
    let trimEndSec = take.trim?.endSec ?? null;
    let exportOffsetMs = eff.offsetMs;

    // Only reuse stemsBundle.alignedVideoPath when stemsBundle is valid for the CURRENT video
    // and its trim range matches the user's requested export mode/range.
    if (
      take.activeAudioSource === 'processed_pre_aligned' &&
      this._hasValidStemsBundleForTake(take) &&
      take.stemsBundle?.alignedVideoPath &&
      fs.existsSync(take.stemsBundle.alignedVideoPath)
    ) {
      const bundle = take.stemsBundle;
      const bundleTrimMode = bundle.trimMode || 'copy';
      const bundleStart = Number(bundle.trimStartSec) || 0;
      const bundleEnd = Number(bundle.trimEndSec) || Number(take.videoMeta?.durationSec) || Number(bundle.durationSec) || 0;
      const reqStart = Number(trimStartSec) || 0;
      const reqEnd = trimEndSec !== null && trimEndSec !== undefined ? Number(trimEndSec) : (Number(take.videoMeta?.durationSec) || bundleEnd);

      if (bundleTrimMode === 'copy') {
        if (requestedMode === 'copy') {
          videoInput = bundle.alignedVideoPath;
          videoMode = 'copy';
          trimStartSec = 0;
          trimEndSec = null;
        } else {
          // User exported full-length stems then chose trim_encode: preserve trim_encode on original video
          // and trim both video & pre-aligned audio synchronously!
          videoInput = take.videoPath;
          videoMode = 'trim_encode';
        }
      } else {
        // Stems bundle was itself pre-trimmed to [bundleStart, bundleEnd]
        const sameTrim =
          Math.abs(reqStart - bundleStart) <= 0.02 &&
          Math.abs(reqEnd - bundleEnd) <= 0.02;
        if (requestedMode === 'copy' || (requestedMode === 'trim_encode' && sameTrim)) {
          videoInput = bundle.alignedVideoPath;
          videoMode = 'copy';
          trimStartSec = 0;
          trimEndSec = null;
        } else if (reqStart >= bundleStart - 0.02 && reqEnd <= bundleEnd + 0.02) {
          // Requested trim is a sub-range inside the pre-trimmed bundle
          videoInput = bundle.alignedVideoPath;
          videoMode = 'trim_encode';
          trimStartSec = Math.max(0, reqStart - bundleStart);
          trimEndSec = Math.max(0, reqEnd - bundleStart);
        } else {
          // Requested trim extends outside the bundle; anchor pre-aligned WAV at bundleStart on original video
          videoInput = take.videoPath;
          videoMode = 'trim_encode';
          exportOffsetMs = eff.offsetMs + bundleStart * 1000;
        }
      }
    }

    const fxForExport = eff.applyBuiltInFx ? take.fx : { enabled: false };
    const ambientBleedPct = eff.usingProcessed ? 0 : (take.fx?.ambientBleedPct || 0);

    const res = await exportAlignedVideo({
      videoPath: videoInput,
      audioPath: eff.audioPath,
      offsetMs: exportOffsetMs,
      videoMode,
      audioCodec: options.audioCodec,
      trimStartSec,
      trimEndSec,
      fx: fxForExport,
      ambientBleedPct,
      outputPath: outFile,
      irCacheDir: this.irCacheDir,
      onProgress,
      signal: this._shutdownController.signal,
    });

    const record = {
      ...res,
      audioSource: take.activeAudioSource,
      fxApplied: eff.applyBuiltInFx,
      exportedAt: new Date().toISOString(),
    };
    const updated = this.store.updateTake(take.id, (t) => ({
      ...t,
      alignment: { ...t.alignment, locked: true },
      exports: [record, ...(t.exports || [])].slice(0, 20),
    }));

    return { exportRecord: record, take: updated };
  }
}

module.exports = { ToneSyncCore };
