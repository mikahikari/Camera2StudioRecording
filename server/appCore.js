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
} = require('./ffmpeg');
const { alignAudioTracks, computeWaveformPeaks } = require('./aligner');
const { REVERB_PRESETS, ensureIrWavFile } = require('./reverbIr');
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

class ToneSyncCore extends EventEmitter {
  constructor({ baseDir, httpPort = 38470, httpsPort = 38471 } = {}) {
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
    });

    this.waveformCache = new Map(); // filePath -> { mtimeMs, peaks, durationSec }
    this.isRecording = false;
    this.recordingStartedAt = null;
    this._recordingSessionId = 0;
    this._countdownTimer = null;
    this._countdownResolve = null;
    this.studioOneStatus = { running: false };
    this._studioOnePollTimer = null;
    this._studioOnePollInFlight = false;
    this._isShuttingDown = false;

    this._wireEvents();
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

    this.lan.onVideoUploaded = async (info) => {
      try {
        const take = await this.attachVideo(info.path);
        this.emit('event', {
          type: 'iphone-video-uploaded',
          fileName: info.originalName,
          take,
        });
        // If both video and audio are now present and alignment isn't locked, auto-align asynchronously
        if (take.videoPath && take.rawAudioPath && !take.alignment.locked && !this._isShuttingDown) {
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
        }
        return take;
      } catch (err) {
        this.emit('event', { type: 'error', message: `导入 iPhone 视频失败: ${err.message}` });
        throw err;
      }
    };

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
    this.watcher.stop();
    if (this._studioOnePollTimer) {
      clearInterval(this._studioOnePollTimer);
      this._studioOnePollTimer = null;
    }
    await this.lan.stop();
    shutdownStudioOneWorker();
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
    if (patch.preferredLanIp !== undefined) {
      await this.lan.setPreferredIp(patch.preferredLanIp);
    }
    this.watcher.configure({
      songDir: settings.studioOneSongDir,
      roundTripDir: settings.roundTripWatchDir,
    });
    return this.getFullSnapshot();
  }

  createTake(name) {
    return this.store.createTake(name);
  }

  selectTake(takeId) {
    return this.store.setActiveTake(takeId);
  }

  deleteTake(takeId) {
    return this.store.deleteTake(takeId);
  }

  renameTake(takeId, name) {
    return this.store.updateTake(takeId, (t) => ({ ...t, name: String(name || t.name).trim() || t.name }));
  }

  async attachVideo(filePath, takeId = null) {
    const meta = await probeMedia(filePath);
    if (!meta.hasVideo) {
      throw new Error('所选文件不包含视频轨道');
    }
    const targetId = takeId || this.store.getActiveTake().id;
    return this.store.updateTake(targetId, (t) => ({
      ...t,
      videoPath: filePath,
      videoMeta: meta,
      trim: {
        startSec: 0,
        endSec: meta.durationSec,
      },
    }));
  }

  async attachRawAudio(filePath, takeId = null) {
    const meta = await probeMedia(filePath);
    if (!meta.hasAudio) {
      throw new Error('所选文件不包含音频轨道');
    }
    const targetId = takeId || this.store.getActiveTake().id;
    return this.store.updateTake(targetId, (t) => ({
      ...t,
      rawAudioPath: filePath,
      rawAudioMeta: meta,
      activeAudioSource: t.processedAudioPath ? t.activeAudioSource : 'raw',
    }));
  }

  /**
   * Attaches externally processed WAV (e.g., after adding reverb/EQ in Studio One Pro).
   * Automatically detects whether it was derived from the 00:00-aligned stem (duration matches video)
   * or directly from the original Studio One raw track (needs locked offsetMs).
   */
  async attachProcessedAudio(filePath, takeId = null, explicitMode = null) {
    const meta = await probeMedia(filePath);
    if (!meta.hasAudio) {
      throw new Error('所选回填文件不包含音频轨道');
    }
    const targetId = takeId || this.store.getActiveTake().id;
    return this.store.updateTake(targetId, (t) => {
      let mode = explicitMode;
      if (!mode) {
        const stemDur = t.stemsBundle?.durationSec;
        const vidDur = t.videoMeta?.durationSec;
        const rawDur = t.rawAudioMeta?.durationSec;
        if (stemDur && Math.abs(meta.durationSec - stemDur) <= 0.35) {
          mode = 'processed_pre_aligned';
        } else if (vidDur && (!rawDur || Math.abs(meta.durationSec - vidDur) < Math.abs(meta.durationSec - rawDur))) {
          mode = Math.abs(meta.durationSec - vidDur) <= 0.35 ? 'processed_pre_aligned' : 'processed_apply_offset';
        } else {
          mode = 'processed_apply_offset';
        }
      }
      return {
        ...t,
        processedAudioPath: filePath,
        processedAudioMeta: meta,
        activeAudioSource: mode,
      };
    });
  }

  setActiveAudioSource(takeId, mode) {
    const valid = new Set(['raw', 'processed_pre_aligned', 'processed_apply_offset']);
    if (!valid.has(mode)) throw new Error(`无效的音频源模式: ${mode}`);
    return this.store.updateTake(takeId, (t) => ({
      ...t,
      activeAudioSource: mode,
    }));
  }

  getEffectiveAudioAndOffset(take) {
    if (take.activeAudioSource === 'processed_pre_aligned' && take.processedAudioPath) {
      return {
        audioPath: take.processedAudioPath,
        offsetMs: Number((take.alignment.manualNudgeMs || 0).toFixed(2)),
        usingProcessed: true,
        applyBuiltInFx: false,
      };
    }
    if (take.activeAudioSource === 'processed_apply_offset' && take.processedAudioPath) {
      const totalOffset = (take.alignment.offsetMs || 0) + (take.alignment.manualNudgeMs || 0);
      return {
        audioPath: take.processedAudioPath,
        offsetMs: Number(totalOffset.toFixed(2)),
        usingProcessed: true,
        applyBuiltInFx: false,
      };
    }
    const totalOffset = (take.alignment.offsetMs || 0) + (take.alignment.manualNudgeMs || 0);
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
    const cached = this.waveformCache.get(cacheKey);
    if (cached && cached.mtimeMs === st.mtimeMs) {
      return cached;
    }
    const pcm = await extractMonoPcm(filePath, 16000);
    const peaks = computeWaveformPeaks(pcm, buckets);
    const entry = {
      mtimeMs: st.mtimeMs,
      durationSec: Number((pcm.length / 16000).toFixed(4)),
      peaks,
    };
    this.waveformCache.set(cacheKey, entry);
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

    const [videoPcm, audioPcm] = await Promise.all([
      extractMonoPcm(take.videoPath, 16000),
      extractMonoPcm(take.rawAudioPath, 16000),
    ]);

    // Populate waveform cache immediately while PCM is already in memory
    const vSt = fs.statSync(take.videoPath);
    const aSt = fs.statSync(take.rawAudioPath);
    this.waveformCache.set(`${take.videoPath}::1400`, {
      mtimeMs: vSt.mtimeMs,
      durationSec: Number((videoPcm.length / 16000).toFixed(4)),
      peaks: computeWaveformPeaks(videoPcm, 1400),
    });
    this.waveformCache.set(`${take.rawAudioPath}::1400`, {
      mtimeMs: aSt.mtimeMs,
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
    return this.store.updateTake(takeId, (t) => ({
      ...t,
      alignment: {
        ...t.alignment,
        ...patch,
      },
    }));
  }

  updateFx(takeId, fxPatch) {
    return this.store.updateTake(takeId, (t) => ({
      ...t,
      fx: {
        ...DEFAULT_FX,
        ...(t.fx || {}),
        ...fxPatch,
      },
    }));
  }

  updateTrim(takeId, trimPatch) {
    return this.store.updateTake(takeId, (t) => ({
      ...t,
      trim: {
        ...t.trim,
        ...trimPatch,
      },
    }));
  }

  getReverbIrFile({ presetId, decaySec, preDelayMs, customIrPath }) {
    if (presetId === 'custom' && customIrPath && fs.existsSync(customIrPath)) {
      return customIrPath;
    }
    if (!presetId || presetId === 'none') return null;
    return ensureIrWavFile(this.irCacheDir, { presetId, decaySec, preDelayMs });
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
    const safeName = take.name.replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, '_') || 'Take';
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const bundleDir = options.bundleDir || path.join(settings.exportDir || this.exportsDir, `${safeName}_AlignedStems_${stamp}`);
    const totalOffsetMs = (take.alignment.offsetMs || 0) + (take.alignment.manualNudgeMs || 0);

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
    });

    const updated = this.store.updateTake(take.id, (t) => ({
      ...t,
      alignment: { ...t.alignment, locked: true },
      stemsBundle: {
        ...res,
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
    const safeName = take.name.replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, '_') || 'Take';
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const outDir = options.outputDir || settings.exportDir || this.exportsDir;
    const outFile = options.outputPath || path.join(outDir, `${safeName}_Synced_${stamp}.mp4`);

    // If round-tripping with pre-aligned stem + stemsBundle aligned video exists and videoMode is copy,
    // use stemsBundle.alignedVideoPath if trimMode was trim_encode, otherwise original videoPath
    let videoInput = take.videoPath;
    let videoMode = options.videoMode || 'copy';
    if (
      take.activeAudioSource === 'processed_pre_aligned' &&
      take.stemsBundle?.alignedVideoPath &&
      fs.existsSync(take.stemsBundle.alignedVideoPath)
    ) {
      videoInput = take.stemsBundle.alignedVideoPath;
      videoMode = 'copy';
    }

    const fxForExport = eff.applyBuiltInFx ? take.fx : { enabled: false };
    const ambientBleedPct = eff.usingProcessed ? 0 : (take.fx?.ambientBleedPct || 0);

    const res = await exportAlignedVideo({
      videoPath: videoInput,
      audioPath: eff.audioPath,
      offsetMs: eff.offsetMs,
      videoMode,
      trimStartSec: take.trim?.startSec || 0,
      trimEndSec: take.trim?.endSec || null,
      fx: fxForExport,
      ambientBleedPct,
      outputPath: outFile,
      irCacheDir: this.irCacheDir,
      onProgress,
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
