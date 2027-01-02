const crypto = require('crypto');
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
  shouldGenerateProxy,
  generateSdrProxy,
  killAllActiveProcesses,
} = require('./ffmpeg');
const { alignAudioTracks, scoreEnvelopeMatch, computeWaveformPeaks } = require('./aligner');
const { REVERB_PRESETS, ensureIrWavFile, ensureIrWavFileAsync } = require('./reverbIr');
const {
  HOTKEY_MAP,
  warmStudioOneHelper,
  shutdownStudioOneWorker,
  detectStudioOne,
  listRecentAudioFiles,
  checkSongDirTitleConsistency,
  DirectoryAudioWatcher,
  DirectoryVideoWatcher,
} = require('./studioOne');
const { DawTransportController } = require('./dawMidi');
const { DeviceTokenStore } = require('./deviceTokens');
const { ExternalCameraManager } = require('./externalCamera');
const { LanCompanionServer } = require('./lanServer');
const {
  ALLOWED_VIDEO_EXTS,
  ALLOWED_AUDIO_EXTS,
  isPlainObject,
  isPathInsideDir,
  isUncPath,
  isWaveFile,
  validateMediaFilePath,
  sanitizeAlignmentPatch,
  collectRegisteredCustomIrPaths,
  normalizePathForCompare,
} = require('./security');

const HARD_DAW_FAIL_REASONS = new Set([
  'uipi_elevation_mismatch',
  'focus_failed',
  'send_input_failed',
  'mcu_send_failed',
  'midi_port_not_connected',
]);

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
    maxResumableUploadBytes,
    maxConcurrentUploads,
    maxWsClients,
    heartbeatIntervalMs,
    mdnsEnabled = null,
    midiDriver = null,
    hotkeyTrigger = null,
    externalCameraRequestFn = null,
  } = {}) {
    super();
    this.baseDir = baseDir || path.join(__dirname, '..');
    this.dataDir = path.join(this.baseDir, 'data');
    this.defaultUploadsDir = path.resolve(path.join(this.baseDir, 'uploads'));
    this.uploadsDir = this.defaultUploadsDir;
    this.historicalUploadsDirs = new Set([this.defaultUploadsDir]);
    this.exportsDir = path.join(this.baseDir, 'exports');
    this.irCacheDir = path.join(this.dataDir, 'ir_cache');
    this.proxiesDir = path.join(this.dataDir, 'proxies');
    this.stagingDir = path.join(this.dataDir, 'upload_staging');
    this.certDir = path.join(this.dataDir, 'certs');

    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.mkdirSync(this.defaultUploadsDir, { recursive: true });
    fs.mkdirSync(this.exportsDir, { recursive: true });
    fs.mkdirSync(this.irCacheDir, { recursive: true });

    this.store = new ProjectStore(this.dataDir);
    const activeUploadDir = this.getVideoUploadDir();
    this.uploadsDir = activeUploadDir;
    this.historicalUploadsDirs.add(activeUploadDir);
    fs.mkdirSync(activeUploadDir, { recursive: true });

    this.deviceTokens = new DeviceTokenStore(this.dataDir);
    this.watcher = new DirectoryAudioWatcher();
    this.videoWatcher = new DirectoryVideoWatcher();
    this.dawController = new DawTransportController({ midiDriver, hotkeyTrigger });
    this.externalCamera = new ExternalCameraManager({ requestFn: externalCameraRequestFn });

    const effectiveMdns =
      mdnsEnabled !== null
        ? Boolean(mdnsEnabled)
        : (httpPort !== 0 && Boolean(this.store.getState().settings.mdnsEnabled));

    this.lan = new LanCompanionServer({
      uploadsDir: activeUploadDir,
      stagingDir: this.stagingDir,
      certDir: this.certDir,
      httpPort,
      httpsPort,
      maxUploadBytes,
      maxResumableUploadBytes,
      maxConcurrentUploads,
      maxWsClients,
      heartbeatIntervalMs,
      deviceTokenStore: this.deviceTokens,
      mdnsEnabled: effectiveMdns,
    });

    this.waveformCache = new Map(); // filePath::buckets -> { mtimeMs, size, peaks, durationSec }
    this.waveformCacheMaxEntries = Math.max(4, Number(waveformCacheMaxEntries) || 32);

    // Unified Recording FSM (Issue #17)
    this.recordingState = {
      phase: 'idle', // 'idle' | 'countdown' | 'preroll' | 'recording' | 'stopping'
      sessionId: null,
      takeId: null,
      startedAt: null,
      countdownEndsAt: null,
      origin: null,
      dawTriggered: false,
      lastDawResult: null,
    };
    this._recordingSeq = 0;
    this._countdownTimer = null;
    this._countdownResolve = null;
    this._prerollTimer = null;
    this._chirpTimer = null;
    this._lastToggleAtMs = 0;

    // Symmetric auto-align serial queue & per-take dedup (Issue #22)
    this._alignInFlightByTake = new Map();
    this._alignQueue = Promise.resolve();
    this._proxyInFlightByTake = new Map();

    this.studioOneStatus = { running: false };
    this._studioOnePollTimer = null;
    this._studioOnePollInFlight = false;
    this._shutdownController = new AbortController();
    this._isShuttingDown = false;

    this._wireEvents();
  }

  getVideoUploadDir() {
    const configured = this.store?.getState?.()?.settings?.videoUploadDir;
    const candidate =
      typeof configured === 'string' && configured.trim()
        ? configured.trim()
        : this.defaultUploadsDir;
    return path.resolve(candidate);
  }

  getKnownUploadDirs() {
    const dirs = new Set([
      this.defaultUploadsDir,
      this.uploadsDir,
      this.getVideoUploadDir(),
      ...(this.historicalUploadsDirs ? Array.from(this.historicalUploadsDirs) : []),
    ]);
    return Array.from(dirs).filter(Boolean);
  }

  // Backward-compatible accessors (C12)
  get isRecording() {
    return this.recordingState.phase !== 'idle';
  }

  set isRecording(val) {
    if (!val) {
      this.recordingState.phase = 'idle';
    } else if (this.recordingState.phase === 'idle') {
      this.recordingState.phase = 'recording';
    }
  }

  get recordingStartedAt() {
    return this.recordingState.startedAt;
  }

  set recordingStartedAt(val) {
    this.recordingState.startedAt = val;
  }

  _buildStateSyncPayload() {
    return {
      type: 'state_sync',
      phase: this.recordingState.phase,
      isRecording: this.isRecording,
      startedAt: this.recordingState.startedAt,
      countdownEndsAt: this.recordingState.countdownEndsAt,
      sessionId: this.recordingState.sessionId,
      takeId: this.recordingState.takeId,
      daw: {
        running: Boolean(this.studioOneStatus?.running),
        mode: this.dawController.getActiveTransport(),
        recordLed: Boolean(this.dawController.ledState?.recordLed),
      },
      serverTimeMs: Date.now(),
    };
  }

  _emitRecordingState(extra = {}) {
    this.emit('event', {
      type: 'recording-state',
      phase: this.recordingState.phase,
      isRecording: this.isRecording,
      sessionId: this.recordingState.sessionId,
      takeId: this.recordingState.takeId,
      startedAt: this.recordingState.startedAt,
      countdownEndsAt: this.recordingState.countdownEndsAt,
      origin: this.recordingState.origin,
      ...extra,
    });
  }

  /**
   * Checks whether an audio file timestamp belongs to a discarded (NG) recording session.
   */
  _isFileFromDiscardedSession(mtimeMs) {
    const t = Number(mtimeMs);
    if (!Number.isFinite(t) || t <= 0) return false;
    const sessions = this.store.listSessions();
    for (const s of sessions) {
      if (s.status !== 'discarded') continue;
      const start = Number(s.startedAtMs);
      const stop = Number(s.stoppedAtMs) || (Number.isFinite(start) ? start + 60000 : 0);
      if (Number.isFinite(start) && t >= start - 2000 && t <= stop + 15000) {
        return s;
      }
    }
    return null;
  }

  /**
   * Symmetric auto-align trigger with per-Take reentrancy dedup and global concurrency=1 serial queue (Issue #22).
   */
  _maybeTriggerAutoAlign(takeOrId) {
    if (this._isShuttingDown) return Promise.resolve(null);
    const takeId = typeof takeOrId === 'string' ? takeOrId : takeOrId?.id;
    if (!takeId) return Promise.resolve(null);

    const latest = this.store.getState().takes.find((t) => t.id === takeId);
    if (!latest || !latest.videoPath || !latest.rawAudioPath || latest.alignment?.locked) {
      return Promise.resolve(null);
    }
    if (!latest.videoMeta?.hasAudio) {
      this.emit('event', {
        type: 'info',
        message: '导入的视频不包含音频轨道，已跳过自动波形对齐（可使用手动偏移微调）',
      });
      return Promise.resolve(null);
    }

    if (this._alignInFlightByTake.has(takeId)) {
      return this._alignInFlightByTake.get(takeId);
    }

    const job = this._alignQueue
      .catch(() => {})
      .then(async () => {
        if (this._isShuttingDown) return null;
        const fresh = this.store.getState().takes.find((t) => t.id === takeId);
        if (!fresh || !fresh.videoPath || !fresh.rawAudioPath || fresh.alignment?.locked) {
          return null;
        }
        try {
          const aligned = await this.runAutoAlign(takeId);
          if (!this._isShuttingDown) {
            this.emit('event', { type: 'auto-aligned', take: aligned });
          }
          return aligned;
        } catch (err) {
          if (!this._isShuttingDown) {
            this.emit('event', { type: 'error', message: `自动对齐失败: ${err.message}` });
          }
          return null;
        }
      })
      .finally(() => {
        if (this._alignInFlightByTake.get(takeId) === job) {
          this._alignInFlightByTake.delete(takeId);
        }
      });

    this._alignInFlightByTake.set(takeId, job);
    this._alignQueue = job.then(() => {}, () => {});
    return job;
  }

  /**
   * 3-Tier automatic video-to-Take pairing (Issue #22):
   *  Tier 1: Explicit takeId or sessionId binding
   *  Tier 2: capturedAtMs window (±60s) + relative duration match against unbound unlocked Takes
   *  Tier 3: 500 Hz onset-envelope acoustic fingerprint (first 30s, zScore >= 6.0)
   *  Fallback: reuse unbound active Take or create a fresh Take
   */
  async _resolveTargetTakeForVideo(videoPath, videoMeta, { takeId = null, sessionId = null } = {}) {
    const takes = this.store.getState().takes || [];

    // Tier 1: explicit takeId
    if (takeId) {
      const explicit = takes.find((t) => t.id === takeId);
      if (explicit) return { takeId: explicit.id, tier: 1, matched: true };
    }

    // Tier 1: explicit sessionId
    if (sessionId) {
      const byTakeSession = takes.find((t) => t.sessionId === sessionId);
      if (byTakeSession) return { takeId: byTakeSession.id, tier: 1, matched: true };
      const sess = this.store.getSession(sessionId);
      if (sess?.takeId && takes.some((t) => t.id === sess.takeId)) {
        return { takeId: sess.takeId, tier: 1, matched: true };
      }
    }

    // Gather unlocked takes that have raw audio (or a session) and no video yet
    const candidates = takes.filter(
      (t) => !t.videoPath && !t.alignment?.locked && (t.rawAudioPath || t.sessionId)
    );

    if (candidates.length > 0) {
      const capMs = Number(videoMeta.capturedAtMs) || 0;
      const vidDur = Number(videoMeta.durationSec) || 0;
      const tier2Matches = [];

      for (const cand of candidates) {
        const sess = cand.sessionId ? this.store.getSession(cand.sessionId) : null;
        if (sess && sess.status === 'discarded') continue;

        let refStartMs = null;
        let refDur = null;
        if (sess && Number.isFinite(sess.startedAtMs)) {
          refStartMs = sess.startedAtMs;
          refDur = Number.isFinite(sess.expectedDurationSec) && sess.expectedDurationSec > 0
            ? sess.expectedDurationSec
            : (cand.rawAudioMeta?.durationSec || null);
        } else if (cand.rawAudioMeta) {
          refDur = Number(cand.rawAudioMeta.durationSec) || null;
          const mtime = Number(cand.rawAudioMeta.mtimeMs) || 0;
          if (mtime > 0 && refDur) {
            refStartMs = mtime - refDur * 1000;
          }
        }

        const timeDiffMs = capMs > 0 && refStartMs !== null ? Math.abs(capMs - refStartMs) : Infinity;
        const durOk =
          !refDur ||
          !vidDur ||
          Math.abs(vidDur - refDur) <= Math.max(15, 0.35 * Math.max(vidDur, refDur));

        if (timeDiffMs <= 60000 && durOk) {
          tier2Matches.push({ take: cand, timeDiffMs });
        }
      }

      if (tier2Matches.length === 1) {
        return { takeId: tier2Matches[0].take.id, tier: 2, matched: true };
      }

      // Tier 3: acoustic 500 Hz onset-envelope scoring for ambiguous or missing-timestamp candidates
      const acousticPool = (tier2Matches.length > 1 ? tier2Matches.map((m) => m.take) : candidates)
        .filter((t) => t.rawAudioPath && fs.existsSync(t.rawAudioPath))
        .slice(0, 6);

      if (acousticPool.length > 0 && videoMeta.hasAudio) {
        try {
          const vidPcm = await extractMonoPcm(videoPath, 16000, {
            maxDurationSec: 30,
            signal: this._shutdownController.signal,
          });
          let bestTake = null;
          let bestZ = 0;
          for (const cand of acousticPool) {
            try {
              const audPcm = await extractMonoPcm(cand.rawAudioPath, 16000, {
                maxDurationSec: 30,
                signal: this._shutdownController.signal,
              });
              const score = scoreEnvelopeMatch(vidPcm, audPcm, { sampleRate: 16000, maxOffsetSec: 30 });
              if (score.matched && score.zScore > bestZ) {
                bestZ = score.zScore;
                bestTake = cand;
              }
            } catch {}
          }
          if (bestTake) {
            return { takeId: bestTake.id, tier: 3, matched: true, zScore: bestZ };
          }
        } catch {}
      }

      if (tier2Matches.length > 1) {
        tier2Matches.sort((a, b) => a.timeDiffMs - b.timeDiffMs);
        return { takeId: tier2Matches[0].take.id, tier: 2, matched: true };
      }
    }

    // Fallback: use active take if it is unlocked and either has no video or references the same file, else create a new Take
    const active = this.store.getActiveTake();
    if (!active.alignment?.locked && (!active.videoPath || isSameFilePath(active.videoPath, videoPath))) {
      return { takeId: active.id, tier: 0, matched: false };
    }
    const created = this.store.createTake();
    return { takeId: created.id, tier: 0, matched: false, createdNewTake: true };
  }

  async _handleIncomingLanVideo(info) {
    if (this._isShuttingDown) return null;
    let attached = false;
    try {
      const meta = await probeMedia(info.path, { signal: this._shutdownController.signal });
      if (!meta.hasVideo) {
        throw new Error('所选文件不包含视频轨道');
      }
      if (!Number.isFinite(meta.durationSec) || meta.durationSec <= 0) {
        throw new Error('无法读取所选视频的有效时长，文件可能为空或已损坏');
      }

      const resolved = await this._resolveTargetTakeForVideo(info.path, meta, {
        takeId: info.takeId || null,
        sessionId: info.sessionId || null,
      });

      const take = await this.attachVideo(info.path, resolved.takeId, { preProbedMeta: meta });
      attached = true;
      if (this._isShuttingDown) return take;

      this.emit('event', {
        type: 'iphone-video-uploaded',
        fileName: info.originalName || info.fileName,
        take,
        pairingTier: resolved.tier,
      });

      void this._maybeTriggerAutoAlign(take);
      return take;
    } catch (err) {
      if (
        !attached &&
        info?.path &&
        this.getKnownUploadDirs().some((dir) => isPathInsideDir(info.path, dir))
      ) {
        await fs.promises.unlink(info.path).catch(() => {});
      }
      if (!this._isShuttingDown) {
        this.emit('event', { type: 'error', message: `导入 iPhone 视频失败: ${err.message}` });
      }
      throw err;
    }
  }

  async _handleWatchedRawAudio(info) {
    if (this._isShuttingDown) return null;
    const discardedSess = this._isFileFromDiscardedSession(info.mtimeMs);
    if (discardedSess) {
      this.emit('event', {
        type: 'info',
        message: `已自动跳过 NG 作废会话的录音文件：${info.fileName}`,
      });
      return null;
    }

    const settings = this.store.getState().settings;
    let targetTake = null;
    let activeSessionId = this.recordingState.sessionId;

    // Associate with currently active recording session or a recently completed session (< 25s ago)
    if (this.recordingState.takeId && this.isRecording) {
      targetTake = this.store.getState().takes.find((t) => t.id === this.recordingState.takeId) || null;
    } else {
      const recentSess = this.store.listSessions().find(
        (s) =>
          s.status === 'completed' &&
          s.takeId &&
          s.stoppedAtMs &&
          Math.abs((info.mtimeMs || Date.now()) - s.stoppedAtMs) <= 25000
      );
      if (recentSess) {
        targetTake = this.store.getState().takes.find((t) => t.id === recentSess.takeId) || null;
        activeSessionId = recentSess.sessionId;
      }
    }

    if (!targetTake) {
      const active = this.store.getActiveTake();
      const wouldOverwrite = Boolean(active.alignment?.locked || (active.rawAudioPath && !isSameFilePath(active.rawAudioPath, info.path)));
      if (wouldOverwrite && settings.autoCreateTakeOnRecord !== false) {
        targetTake = this.store.createTake();
      } else {
        targetTake = active;
      }
    }

    // Same recording session capturing multiple armed tracks -> preserve first as rawAudioPath, queue extras as candidates!
    if (
      targetTake.rawAudioPath &&
      !isSameFilePath(targetTake.rawAudioPath, info.path) &&
      activeSessionId &&
      targetTake.sessionId === activeSessionId
    ) {
      const updated = this.store.updateTake(targetTake.id, (t) => {
        const existing = Array.isArray(t.candidateRawAudioPaths) ? t.candidateRawAudioPaths : [];
        const already = existing.some((p) => isSameFilePath(p, info.path));
        return {
          ...t,
          candidateRawAudioPaths: already ? existing : [...existing, info.path],
        };
      });
      this.store.updateSession(activeSessionId, (s) => ({
        ...s,
        capturedAudioPaths: Array.from(new Set([...(s.capturedAudioPaths || []), info.path])),
      }));
      this.emit('event', {
        type: 'auto-captured-raw-audio',
        fileName: info.fileName,
        take: updated,
        addedAsCandidate: true,
      });
      return updated;
    }

    // Never overwrite a locked Take with an unrelated new raw WAV
    if (targetTake.alignment?.locked) {
      targetTake = this.store.createTake();
    }

    const take = await this.attachRawAudio(info.path, targetTake.id);
    if (activeSessionId) {
      this.store.updateSession(activeSessionId, (s) => ({
        ...s,
        capturedAudioPaths: Array.from(new Set([...(s.capturedAudioPaths || []), info.path])),
      }));
    }
    this.emit('event', {
      type: 'auto-captured-raw-audio',
      fileName: info.fileName,
      take,
    });
    // Symmetric auto-align when video already arrived before WAV!
    void this._maybeTriggerAutoAlign(take);
    return take;
  }

  _wireEvents() {
    this.watcher.on('new-raw-audio', async (info) => {
      try {
        await this._handleWatchedRawAudio(info);
      } catch (err) {
        this.emit('event', { type: 'error', message: `自动抓取 Studio Pro / One 音频失败: ${err.message}` });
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

    this.videoWatcher.on('new-video', async (info) => {
      try {
        await this._handleIncomingLanVideo({
          path: info.path,
          fileName: info.fileName,
          originalName: info.fileName,
          sizeBytes: info.sizeBytes,
          source: 'watch_dir',
        });
      } catch (err) {
        this.emit('event', { type: 'error', message: `热目录导入视频失败: ${err.message}` });
      }
    });

    this.dawController.on('led-changed', (ledState) => {
      if (this._isShuttingDown) return;
      this.emit('event', { type: 'daw-led-changed', ledState });
      this.lan.broadcast({ type: 'daw_led', ledState, serverTimeMs: Date.now() });
    });

    this.lan.onVideoUploaded = async (info) => this._handleIncomingLanVideo(info);
    this.lan.on('video-uploaded', (info) => {
      this._handleIncomingLanVideo(info).catch(() => {});
    });

    this.lan.on('clients-changed', (count) => {
      this.emit('event', { type: 'lan-clients', count, clients: this.lan.getConnectedClientsInfo() });
    });

    this.lan.on('client-hello', (_msg, ws) => {
      this.lan.sendTo(ws, this._buildStateSyncPayload());
    });

    this.lan.on('mobile-request-start', async () => {
      try {
        const res = await this.startSession({ origin: 'iphone', waitForCountdown: true });
        this._emitRecordingState({ origin: 'iphone', studioOne: res.studioOne });
      } catch (err) {
        this.emit('event', { type: 'error', message: `远程开始录音失败: ${err.message}` });
      }
    });

    this.lan.on('mobile-request-stop', async () => {
      try {
        const res = await this.stopSession({ origin: 'iphone' });
        this._emitRecordingState({ origin: 'iphone', studioOne: res.studioOne });
      } catch (err) {
        this.emit('event', { type: 'error', message: `远程停止录音失败: ${err.message}` });
      }
    });

    this.lan.on('mobile-request-cancel', async () => {
      try {
        await this.stopSession({ origin: 'iphone', discard: true });
      } catch {}
    });

    this.lan.on('mobile-request-discard-restart', async (msg) => {
      try {
        await this.discardAndRestartRecording({ origin: 'iphone', uploadId: msg?.uploadId || null });
      } catch (err) {
        this.emit('event', { type: 'error', message: `NG 重录失败: ${err.message}` });
      }
    });

    this.lan.on('mobile-rec-failed', async (msg) => {
      const reason = msg?.reason || '手机端录像启动失败';
      if (this.isRecording) {
        await this._rollbackRecording(`手机端录制启动失败（${reason}），已自动停止 DAW 并回滚`);
      }
    });

    this.lan.on('mobile-webcam-interrupted', (msg) => {
      this.emit('event', {
        type: 'info',
        message: `手机网页直录被打断（${msg?.reason || '切后台/来电'}），正在自动抢救已录片段`,
      });
    });

    this.lan.onStatusRequest = () => this.getApiV1Status();
    this.lan.onRecordingControl = (action, body) => this._handleApiRecordingControl(action, body);
  }

  getApiV1Status() {
    const activeTake = this.store.getActiveTake();
    return {
      phase: this.recordingState.phase,
      isRecording: this.isRecording,
      sessionId: this.recordingState.sessionId,
      startedAt: this.recordingState.startedAt,
      activeTakeId: activeTake?.id || null,
      activeTakeName: activeTake?.name || null,
      daw: {
        mode: this.dawController.getActiveTransport(),
        running: Boolean(this.studioOneStatus?.running),
        windowTitle: this.studioOneStatus?.windowTitle || '',
        dawName: this.studioOneStatus?.dawName || null,
        recordLed: Boolean(this.dawController.ledState?.recordLed),
        playLed: Boolean(this.dawController.ledState?.playLed),
        stopLed: Boolean(this.dawController.ledState?.stopLed),
      },
      externalCamera: this.externalCamera.getStatus(),
      serverTimeMs: Date.now(),
    };
  }

  async _handleApiRecordingControl(action, body = {}) {
    if (action === 'start') {
      const countdownSec =
        body.countdownSec !== undefined && Number.isFinite(Number(body.countdownSec))
          ? Math.max(0, Math.min(30, Math.round(Number(body.countdownSec))))
          : 0;
      const waitForCountdown = body.waitForCountdown === true;
      return this.startSession({
        origin: 'api',
        countdownSec,
        waitForCountdown,
        autoNewTake: body.autoNewTake,
        takeName: typeof body.takeName === 'string' ? body.takeName : null,
      });
    }
    if (action === 'stop') {
      return this.stopSession({ origin: 'api' });
    }
    if (action === 'toggle') {
      return this.toggleSyncedRecording('api', body);
    }
    return { ok: false, statusCode: 400, error: `Unknown recording action: ${action}` };
  }

  async init() {
    const settings = this.store.getState().settings;
    if (settings.preferredLanIp) {
      this.lan.setPreferredIp(settings.preferredLanIp);
    }
    await this.dawController.configure({
      mode: settings.dawControlMode,
      midiOutPort: settings.dawMidiOutPort,
      midiInPort: settings.dawMidiInPort,
      recordHotkey: settings.recordHotkey,
      stopHotkey: settings.stopHotkey,
    });
    this.externalCamera.configure(settings);

    await this.lan.start();
    this.watcher.configure({
      songDir: settings.studioOneSongDir,
      roundTripDir: settings.roundTripWatchDir,
    });
    this.videoWatcher.configure(settings.videoImportWatchDir);

    // Background warm-up of Win32 SendInput C# helper (Issue #16)
    warmStudioOneHelper().catch(() => {});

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
          const consistency = checkSongDirTitleConsistency(
            this.store.getState().settings.studioOneSongDir,
            next.windowTitle
          );
          this.emit('event', { type: 'studio-one-status', status: next, songDirConsistency: consistency });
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
    this._clearRecordingTimers();
    try {
      this._shutdownController.abort();
    } catch {}
    await killAllActiveProcesses('shutdown');
    this.watcher.stop();
    this.videoWatcher.stop();
    if (this._studioOnePollTimer) {
      clearInterval(this._studioOnePollTimer);
      this._studioOnePollTimer = null;
    }
    this.waveformCache.clear();
    this.dawController.dispose();
    await this.lan.stop();
    shutdownStudioOneWorker();
  }

  _getWaveformCache(cacheKey) {
    if (!this.waveformCache.has(cacheKey)) return null;
    const entry = this.waveformCache.get(cacheKey);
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
    const qrHttps = await this.lan.getQrInfo();
    const recentStudioOneFiles = listRecentAudioFiles(state.settings.studioOneSongDir, 20);
    const recentRoundTripFiles = listRecentAudioFiles(state.settings.roundTripWatchDir, 20);
    const songDirConsistency = checkSongDirTitleConsistency(
      state.settings.studioOneSongDir,
      this.studioOneStatus?.windowTitle
    );

    return {
      settings: state.settings,
      activeTakeId: activeTake.id,
      activeTake,
      takes: state.takes,
      sessions: state.sessions || [],
      studioOne: this.studioOneStatus,
      songDirConsistency,
      dawControl: this.dawController.getStatus(),
      externalCamera: this.externalCamera.getStatus(),
      deviceTokens: this.deviceTokens.listTokens(),
      lan: {
        ...this.lan.getUrls(),
        mode: 'https',
        targetUrl: qrHttps.targetUrl,
        qrSvg: qrHttps.qrSvg,
        httpsQrSvg: qrHttps.qrSvg,
        qrHttpsSvg: qrHttps.qrSvg,
      },
      recentStudioOneFiles,
      recentRoundTripFiles,
      reverbPresets: Object.values(REVERB_PRESETS),
      hotkeys: HOTKEY_MAP,
      isRecording: this.isRecording,
      recordingState: { ...this.recordingState },
    };
  }

  async updateSettings(patch) {
    const settings = this.store.updateSettings(patch);
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'videoUploadDir')) {
      const nextUploadDir = this.getVideoUploadDir();
      fs.mkdirSync(nextUploadDir, { recursive: true });
      if (this.uploadsDir) this.historicalUploadsDirs.add(path.resolve(this.uploadsDir));
      this.historicalUploadsDirs.add(nextUploadDir);
      this.uploadsDir = nextUploadDir;
      if (this.lan && typeof this.lan.setUploadsDir === 'function') {
        this.lan.setUploadsDir(nextUploadDir);
      }
    }
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'preferredLanIp')) {
      await this.lan.setPreferredIp(settings.preferredLanIp);
    }
    if (
      patch &&
      (Object.prototype.hasOwnProperty.call(patch, 'dawControlMode') ||
        Object.prototype.hasOwnProperty.call(patch, 'dawMidiOutPort') ||
        Object.prototype.hasOwnProperty.call(patch, 'dawMidiInPort') ||
        Object.prototype.hasOwnProperty.call(patch, 'recordHotkey') ||
        Object.prototype.hasOwnProperty.call(patch, 'stopHotkey'))
    ) {
      await this.dawController.configure({
        mode: settings.dawControlMode,
        midiOutPort: settings.dawMidiOutPort,
        midiInPort: settings.dawMidiInPort,
        recordHotkey: settings.recordHotkey,
        stopHotkey: settings.stopHotkey,
      });
    }
    if (
      patch &&
      (Object.prototype.hasOwnProperty.call(patch, 'externalCameraType') ||
        Object.prototype.hasOwnProperty.call(patch, 'externalCameraHost') ||
        Object.prototype.hasOwnProperty.call(patch, 'externalCameraStartUrl') ||
        Object.prototype.hasOwnProperty.call(patch, 'externalCameraStopUrl') ||
        Object.prototype.hasOwnProperty.call(patch, 'externalCameraToken'))
    ) {
      this.externalCamera.configure(settings);
    }
    this.watcher.configure({
      songDir: settings.studioOneSongDir,
      roundTripDir: settings.roundTripWatchDir,
    });
    this.videoWatcher.configure(settings.videoImportWatchDir);
    return this.getFullSnapshot();
  }

  // --- MIDI / Device Tokens / Local CA / External Camera helpers ---

  async listMidiPorts() {
    return this.dawController.listPorts();
  }

  createDeviceToken(opts) {
    return this.deviceTokens.createToken(opts);
  }

  listDeviceTokens() {
    return this.deviceTokens.listTokens();
  }

  revokeDeviceToken(tokenId) {
    return this.deviceTokens.revokeToken(tokenId);
  }

  rotateLanPairingToken() {
    return this.lan.rotatePairingToken();
  }

  async resetLocalCa() {
    return this.lan.resetLocalCa();
  }

  async probeExternalCamera() {
    return this.externalCamera.probe();
  }

  // --- Take CRUD & Proxy Management ---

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
    const oldProxy = existing?.proxyVideoPath || null;
    const active = this.store.deleteTake(takeId);
    this._evictWaveformCacheForPaths(pathsToCheck);

    // Clean up orphaned proxy file when deleting Take
    if (oldProxy && isPathInsideDir(oldProxy, this.proxiesDir)) {
      const stillUsed = this.store.getState().takes.some((t) => isSameFilePath(t.proxyVideoPath, oldProxy));
      if (!stillUsed) {
        fs.promises.unlink(oldProxy).catch(() => {});
      }
    }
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

  async generateTakeProxy(takeId = null) {
    const take = takeId ? this.store.getState().takes.find((t) => t.id === takeId) : this.store.getActiveTake();
    if (!take) throw new Error('找不到 Take');
    if (!take.videoPath || !fs.existsSync(take.videoPath)) {
      throw new Error('缺少视频文件，无法生成预览代理');
    }
    if (this._proxyInFlightByTake.has(take.id)) {
      return this._proxyInFlightByTake.get(take.id);
    }

    this.store.updateTake(take.id, (t) => ({ ...t, proxyStatus: 'generating' }));
    const job = (async () => {
      try {
        const res = await generateSdrProxy({
          videoPath: take.videoPath,
          proxiesDir: this.proxiesDir,
          signal: this._shutdownController.signal,
        });
        if (this._isShuttingDown) return null;
        const stillExists = this.store.getState().takes.find((t) => t.id === take.id);
        if (!stillExists) return null;
        const updated = this.store.updateTake(take.id, (t) => ({
          ...t,
          proxyVideoPath: res.proxyPath,
          proxyStatus: 'ready',
        }));
        this.emit('event', { type: 'proxy-ready', takeId: take.id, proxyVideoPath: res.proxyPath, take: updated });
        return updated;
      } catch (err) {
        if (!this._isShuttingDown && this.store.getState().takes.some((t) => t.id === take.id)) {
          this.store.updateTake(take.id, (t) => ({ ...t, proxyStatus: 'failed' }));
        }
        throw err;
      } finally {
        if (this._proxyInFlightByTake.get(take.id) === job) {
          this._proxyInFlightByTake.delete(take.id);
        }
      }
    })();

    this._proxyInFlightByTake.set(take.id, job);
    return job;
  }

  async attachVideo(filePath, takeId = null, { preProbedMeta = null } = {}) {
    const meta = preProbedMeta || (await probeMedia(filePath, { signal: this._shutdownController.signal }));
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
        proxyVideoPath: videoChanged ? null : t.proxyVideoPath,
        proxyStatus: videoChanged ? 'none' : t.proxyStatus,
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

    // Background automatic SDR proxy generation for ProRes / 10-bit HDR / high-spec HEVC (Issue #20)
    const settings = this.store.getState().settings;
    if (settings.autoGenerateSdrProxy !== false && shouldGenerateProxy(meta) && !this._isShuttingDown) {
      this.generateTakeProxy(updated.id).catch(() => {});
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

  async selectCandidateRawAudio(takeId, candidatePath) {
    if (typeof takeId !== 'string' || !takeId.trim()) throw createBadRequestError('无效的 takeId');
    const take = this.store.getState().takes.find((t) => t.id === takeId);
    if (!take) throw new Error('找不到 Take');
    const candidates = Array.isArray(take.candidateRawAudioPaths) ? take.candidateRawAudioPaths : [];
    const matched = candidates.find((p) => isSameFilePath(p, candidatePath));
    if (!matched) {
      throw createBadRequestError('指定路径不在当前 Take 的候选多轨列表中');
    }
    const prevRaw = take.rawAudioPath;
    const updated = await this.attachRawAudio(matched, take.id);
    const finalTake = this.store.updateTake(updated.id, (t) => {
      const nextCands = (t.candidateRawAudioPaths || []).filter((p) => !isSameFilePath(p, matched));
      if (prevRaw && !isSameFilePath(prevRaw, matched)) {
        nextCands.push(prevRaw);
      }
      return { ...t, candidateRawAudioPaths: nextCands };
    });
    void this._maybeTriggerAutoAlign(finalTake);
    return finalTake;
  }

  /**
   * Batch media import with 3-tier video-to-Take pairing & serial auto-align (Issue #22).
   */
  async importMediaBatch(filePaths = []) {
    if (!Array.isArray(filePaths) || filePaths.length === 0) {
      throw createBadRequestError('filePaths 必须是非空数组');
    }
    const videos = [];
    const audios = [];
    const errors = [];

    for (const rawPath of filePaths) {
      try {
        const ext = path.extname(String(rawPath || '')).toLowerCase();
        if (ALLOWED_VIDEO_EXTS.has(ext)) {
          videos.push(validateMediaFilePath(rawPath, 'video'));
        } else if (ALLOWED_AUDIO_EXTS.has(ext)) {
          audios.push(validateMediaFilePath(rawPath, 'audio'));
        } else {
          errors.push(`不支持的格式: ${path.basename(String(rawPath || ''))}`);
        }
      } catch (err) {
        errors.push(`${path.basename(String(rawPath || ''))}: ${err.message}`);
      }
    }

    const createdTakeIds = [];
    const importedAudios = [];
    const importedVideos = [];
    let pairedCount = 0;

    // 1. Import audio files first into empty active Take or freshly created Takes
    for (const audioPath of audios) {
      try {
        let target = this.store.getActiveTake();
        if (target.rawAudioPath || target.alignment?.locked) {
          target = this.store.createTake();
          createdTakeIds.push(target.id);
        }
        const t = await this.attachRawAudio(audioPath, target.id);
        importedAudios.push({ takeId: t.id, path: audioPath });
      } catch (err) {
        errors.push(`${path.basename(audioPath)}: ${err.message}`);
      }
    }

    // 2. Import videos using 3-tier pairing and trigger serial auto-align
    for (const videoPath of videos) {
      try {
        const meta = await probeMedia(videoPath, { signal: this._shutdownController.signal });
        const resolved = await this._resolveTargetTakeForVideo(videoPath, meta);
        if (resolved.createdNewTake) createdTakeIds.push(resolved.takeId);
        if (resolved.matched) pairedCount += 1;
        const t = await this.attachVideo(videoPath, resolved.takeId, { preProbedMeta: meta });
        importedVideos.push({ takeId: t.id, path: videoPath, tier: resolved.tier });
        void this._maybeTriggerAutoAlign(t);
      } catch (err) {
        errors.push(`${path.basename(videoPath)}: ${err.message}`);
      }
    }

    return {
      ok: true,
      importedVideos,
      importedAudios,
      pairedCount,
      createdTakeIds,
      errors,
    };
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
    const matchesStemWithTail =
      meta.durationSec >= stemDur - 0.35 && meta.durationSec <= stemDur + 8.0;

    let mode = matchesStemWithTail ? 'processed_pre_aligned' : 'processed_apply_offset';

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
          const corr = alignAudioTracks(stemPcm, procPcm, { sampleRate: 16000, estimateDrift: false });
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
    const activeDriftPpm =
      take.alignment?.driftCompEnabled && Number.isFinite(Number(take.alignment?.driftPpm))
        ? Number(take.alignment.driftPpm)
        : 0;

    if (take.activeAudioSource === 'processed_pre_aligned' && take.processedAudioPath) {
      const postNudge = toFiniteNumber(take.alignment?.postAlignNudgeMs, 0);
      return {
        audioPath: take.processedAudioPath,
        offsetMs: Number(postNudge.toFixed(2)),
        driftPpm: 0, // Already baked into 00:00 stem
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
        driftPpm: activeDriftPpm,
        usingProcessed: true,
        applyBuiltInFx: false,
      };
    }
    return {
      audioPath: take.rawAudioPath,
      offsetMs: Number(totalOffset.toFixed(2)),
      driftPpm: activeDriftPpm,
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
      throw new Error('请先导入或从 Studio Pro / One 抓取吉他音频 WAV');
    }

    const videoMeta = take.videoMeta || (await probeMedia(take.videoPath, { signal: this._shutdownController.signal }));
    if (!videoMeta.hasAudio) {
      throw new Error('所选视频文件不包含音频轨道，无法进行自动波形对齐（请使用手动偏移微调或导入含参考音轨的原视频）');
    }
    if (take.rawAudioMeta && !take.rawAudioMeta.hasAudio) {
      throw new Error('所选吉他音频文件不包含有效音频轨道，无法自动对齐');
    }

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
    // Compensate container audio-vs-video start_time / edit-list skew (Issue #23)
    const avStartSkewMs = Number(videoMeta.avStartSkewMs) || 0;
    const compensatedOffsetMs = Number((result.offsetMs + avStartSkewMs).toFixed(2));
    const compensatedCoarseMs = Number((result.coarseOffsetMs + avStartSkewMs).toFixed(2));

    return this.store.updateTake(take.id, (t) => ({
      ...t,
      alignment: {
        ...t.alignment,
        offsetMs: compensatedOffsetMs,
        coarseOffsetMs: compensatedCoarseMs,
        avStartSkewMs,
        manualNudgeMs: 0,
        postAlignNudgeMs: 0,
        confidence: result.confidence,
        zScore: result.zScore,
        peakRatio: result.peakRatio,
        driftPpm: result.driftPpm || 0,
        totalDriftMs: result.totalDriftMs || 0,
        driftR2: result.driftR2 ?? null,
        driftCompEnabled: Boolean(result.driftCompEnabled),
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

  // --- Unified Recording FSM Orchestration (#17, #21, #24, #27, C12) ---

  _clearRecordingTimers() {
    if (this._countdownTimer) {
      clearTimeout(this._countdownTimer);
      this._countdownTimer = null;
    }
    if (this._prerollTimer) {
      clearTimeout(this._prerollTimer);
      this._prerollTimer = null;
    }
    if (this._chirpTimer) {
      clearTimeout(this._chirpTimer);
      this._chirpTimer = null;
    }
    if (this._countdownResolve) {
      const resolve = this._countdownResolve;
      this._countdownResolve = null;
      resolve(false);
    }
  }

  async _rollbackRecording(message, { stopDaw = true, stopExtCam = true } = {}) {
    const prevSessionId = this.recordingState.sessionId;
    const hadDaw = this.recordingState.dawTriggered;
    this._recordingSeq += 1;
    this._clearRecordingTimers();
    this.watcher.setRecordingActive(false);

    this.recordingState = {
      phase: 'idle',
      sessionId: null,
      takeId: null,
      startedAt: null,
      countdownEndsAt: null,
      origin: null,
      dawTriggered: false,
      lastDawResult: null,
    };

    if (prevSessionId) {
      this.store.updateSession(prevSessionId, (s) => ({
        ...s,
        status: 'discarded',
        stoppedAtMs: Date.now(),
      }));
    }

    this.lan.broadcast({ type: 'sync_stop', sessionId: prevSessionId, discard: true, serverTimeMs: Date.now() });
    this.lan.broadcast({ type: 'recording_error', message, serverTimeMs: Date.now() });
    this.lan.broadcast(this._buildStateSyncPayload());

    if (stopDaw && hadDaw) {
      await this.dawController.stopRecording().catch(() => {});
    }
    if (stopExtCam && this.externalCamera.isEnabled()) {
      await this.externalCamera.stopRecording({ sessionId: prevSessionId }).catch(() => {});
    }

    this._emitRecordingState({ error: message });
    this.emit('event', { type: 'error', message });
  }

  async startSession({
    origin = 'desktop',
    countdownSec = undefined,
    waitForCountdown = true,
    autoNewTake = undefined,
    takeName = null,
    requireDawSuccess = false,
  } = {}) {
    if (this.recordingState.phase !== 'idle') {
      return {
        ok: false,
        statusCode: 409,
        reason: 'already_recording',
        phase: this.recordingState.phase,
        isRecording: true,
        sessionId: this.recordingState.sessionId,
        message: '当前正在倒计时或录音中，请先停止',
      };
    }

    // Fail-fast camReady check when any connected mobile client is in WebCam mode
    const clients = this.lan.getConnectedClientsInfo();
    const webcamClients = clients.filter((c) => c.mode === 'webcam');
    if (webcamClients.length > 0 && !webcamClients.some((c) => c.camReady)) {
      const msg = '手机网页直录端摄像头尚未就绪，请先在手机端点击「启动摄像头」后再开始联动录音';
      this.lan.broadcast({ type: 'recording_error', reason: 'webcam_not_ready', message: msg, serverTimeMs: Date.now() });
      this.emit('event', { type: 'error', message: msg });
      return {
        ok: false,
        statusCode: 409,
        reason: 'webcam_not_ready',
        isRecording: false,
        message: msg,
      };
    }

    this._clearRecordingTimers();
    const mySeq = ++this._recordingSeq;
    const settings = this.store.getState().settings;

    // Auto-create fresh Take when configured so consecutive recordings never overwrite locked/populated takes
    let targetTake = this.store.getActiveTake();
    const shouldAutoCreate = autoNewTake !== undefined ? Boolean(autoNewTake) : settings.autoCreateTakeOnRecord !== false;
    const activePopulated = Boolean(targetTake.videoPath || targetTake.rawAudioPath || targetTake.alignment?.locked);
    if ((shouldAutoCreate && activePopulated) || takeName) {
      targetTake = this.store.createTake(takeName || null);
    }

    const sessionId = `rec_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const effCountdown =
      countdownSec !== undefined
        ? Math.max(0, Math.min(30, Number(countdownSec) || 0))
        : Math.max(0, Number(settings.countdownSec) || 0);
    const countdownMs = effCountdown * 1000; // Standard 1000ms per beat (Issue #17)
    const prerollLeadMs = countdownMs >= 600 ? 600 : 0;
    const now = Date.now();
    const targetStartAt = now + countdownMs;

    this.store.updateTake(targetTake.id, (t) => ({ ...t, sessionId }));
    this.store.upsertSession({
      sessionId,
      takeId: targetTake.id,
      status: 'active',
      origin,
      startedAtMs: targetStartAt,
      dawStartedAtMs: null,
      stoppedAtMs: null,
      dawStoppedAtMs: null,
      expectedDurationSec: null,
      capturedAudioPaths: [],
    });

    this.recordingState = {
      phase: countdownMs > 0 ? 'countdown' : 'preroll',
      sessionId,
      takeId: targetTake.id,
      startedAt: targetStartAt,
      countdownEndsAt: countdownMs > 0 ? targetStartAt : null,
      origin,
      dawTriggered: false,
      lastDawResult: null,
    };

    warmStudioOneHelper().catch(() => {});

    this.lan.broadcast({
      type: 'sync_start',
      sessionId,
      takeId: targetTake.id,
      origin,
      countdownSec: effCountdown,
      beatMs: 1000,
      prerollLeadMs,
      syncBeep: Boolean(settings.syncBeepEnabled),
      desktopChirpPrimary: Boolean(settings.desktopChirpPrimary),
      serverTimeMs: now,
    });
    this._emitRecordingState();

    const executePrerollAndRecord = async () => {
      if (this._recordingSeq !== mySeq || this.recordingState.phase === 'idle') {
        return {
          ok: false,
          isRecording: this.isRecording,
          cancelled: true,
          sessionId,
          takeId: targetTake.id,
          studioOne: { ok: false, reason: 'cancelled', message: '倒计时期间已取消联动录音' },
        };
      }

      // Transition to preroll & trigger DAW + External Camera + Mobile Pre-roll
      this.recordingState.phase = 'preroll';
      this.watcher.setRecordingActive(true);
      this.lan.broadcast({
        type: 'sync_preroll',
        sessionId,
        takeId: targetTake.id,
        serverTimeMs: Date.now(),
      });
      this._emitRecordingState();

      const [dawRes, extCamRes] = await Promise.all([
        this.dawController.startRecording(),
        this.externalCamera.startRecording({ sessionId, takeId: targetTake.id, clipName: targetTake.name }),
      ]);

      if (this._recordingSeq !== mySeq || this.recordingState.phase === 'idle') {
        if (dawRes?.ok) {
          await this.dawController.stopRecording().catch(() => {});
        }
        if (extCamRes?.ok && !extCamRes.skipped) {
          await this.externalCamera.stopRecording({ sessionId }).catch(() => {});
        }
        return {
          ok: false,
          isRecording: false,
          cancelled: true,
          sessionId,
          takeId: targetTake.id,
          studioOne: { ok: false, reason: 'cancelled', message: '联动录音已取消' },
        };
      }

      this.recordingState.dawTriggered = Boolean(dawRes?.ok);
      this.recordingState.lastDawResult = dawRes;

      const hardDawFail =
        !dawRes?.ok &&
        (requireDawSuccess || HARD_DAW_FAIL_REASONS.has(dawRes?.reason));
      const extCamFail = this.externalCamera.isEnabled() && extCamRes && !extCamRes.ok && !extCamRes.skipped;

      if (hardDawFail || extCamFail) {
        const errMsg = extCamFail
          ? (extCamRes.message || '外置相机启动失败，已自动回滚')
          : (dawRes?.message || 'DAW 启动失败，已自动回滚');
        await this._rollbackRecording(errMsg, {
          stopDaw: Boolean(dawRes?.ok),
          stopExtCam: Boolean(extCamRes?.ok && !extCamRes.skipped),
        });
        return {
          ok: false,
          isRecording: false,
          rolledBack: true,
          sessionId,
          takeId: targetTake.id,
          studioOne: dawRes,
          externalCamera: extCamRes,
          message: errMsg,
        };
      }

      // Wait any remaining preroll lead time until T0
      const remainingToT0 = Math.max(0, targetStartAt - Date.now());
      if (remainingToT0 > 0) {
        const okT0 = await new Promise((resolve) => {
          this._prerollTimer = setTimeout(() => {
            this._prerollTimer = null;
            this._countdownResolve = null;
            resolve(true);
          }, remainingToT0);
          this._countdownResolve = resolve;
        });
        if (!okT0 || this._recordingSeq !== mySeq || this.recordingState.phase === 'idle') {
          return {
            ok: false,
            isRecording: false,
            cancelled: true,
            sessionId,
            takeId: targetTake.id,
            studioOne: { ok: false, reason: 'cancelled', message: '预滚期间已取消联动录音' },
          };
        }
      }

      const actualStartMs = Date.now();
      this.recordingState.phase = 'recording';
      this.recordingState.startedAt = actualStartMs;
      this.recordingState.countdownEndsAt = null;
      this.store.updateSession(sessionId, (s) => ({
        ...s,
        startedAtMs: actualStartMs,
        dawStartedAtMs: actualStartMs,
      }));
      this.lan.broadcast(this._buildStateSyncPayload());
      this._emitRecordingState({ studioOne: dawRes, externalCamera: extCamRes });

      // T0 + 250ms: Desktop-primary broadband log-sweep alignment chirp (Issue #17)
      if (settings.syncBeepEnabled) {
        this._chirpTimer = setTimeout(() => {
          this._chirpTimer = null;
          if (this._recordingSeq !== mySeq || this.recordingState.phase !== 'recording') return;
          this.emit('event', {
            type: 'play-desktop-sync-chirp',
            sessionId,
            freqStartHz: 300,
            freqEndHz: 3600,
            durationMs: 60,
          });
          this.lan.broadcast({
            type: 'sync_chirp',
            sessionId,
            desktopChirpPrimary: Boolean(settings.desktopChirpPrimary),
            serverTimeMs: Date.now(),
          });
        }, 250);
        if (this._chirpTimer.unref) this._chirpTimer.unref();
      }

      return {
        ok: true,
        phase: 'recording',
        isRecording: this.isRecording,
        sessionId,
        takeId: targetTake.id,
        studioOne: dawRes,
        externalCamera: extCamRes,
      };
    };

    const waitBeforePrerollMs = Math.max(0, countdownMs - prerollLeadMs);
    if (waitBeforePrerollMs > 0) {
      const countdownPromise = new Promise((resolve) => {
        this._countdownResolve = resolve;
        this._countdownTimer = setTimeout(() => {
          this._countdownTimer = null;
          this._countdownResolve = null;
          resolve(true);
        }, waitBeforePrerollMs);
      }).then((completed) => {
        if (!completed || this._recordingSeq !== mySeq || this.recordingState.phase === 'idle') {
          return {
            ok: false,
            isRecording: this.isRecording,
            cancelled: true,
            sessionId,
            takeId: targetTake.id,
            studioOne: { ok: false, reason: 'cancelled', message: '倒计时期间已取消联动录音' },
          };
        }
        return executePrerollAndRecord();
      });

      if (waitForCountdown) {
        return countdownPromise;
      }
      countdownPromise.catch(() => {});
      return {
        ok: true,
        phase: 'countdown',
        isRecording: true,
        sessionId,
        takeId: targetTake.id,
        countdownEndsAt: targetStartAt,
      };
    }

    if (waitForCountdown) {
      return executePrerollAndRecord();
    }
    const immediateRes = await executePrerollAndRecord();
    return immediateRes;
  }

  async stopSession({ origin = 'desktop', discard = false } = {}) {
    if (this.recordingState.phase === 'idle') {
      return {
        ok: true,
        isRecording: false,
        alreadyIdle: true,
        studioOne: { ok: true, skipped: true, message: '当前未处于录音状态' },
      };
    }

    const wasInCountdown = this.recordingState.phase === 'countdown';
    const wasInPreroll = this.recordingState.phase === 'preroll';
    const hadDawTriggered = Boolean(this.recordingState.dawTriggered);
    const prevSessionId = this.recordingState.sessionId;
    const prevTakeId = this.recordingState.takeId;
    const prevStartedAt = this.recordingState.startedAt;

    this._recordingSeq += 1;
    this._clearRecordingTimers();
    this.recordingState.phase = 'stopping';
    this.watcher.setRecordingActive(false);

    const stoppedAtMs = Date.now();
    const cancelledPreStart = wasInCountdown || (wasInPreroll && !hadDawTriggered);
    const expectedDurationSec =
      !cancelledPreStart && prevStartedAt && stoppedAtMs > prevStartedAt
        ? Number(((stoppedAtMs - prevStartedAt) / 1000).toFixed(3))
        : null;

    this.recordingState = {
      phase: 'idle',
      sessionId: null,
      takeId: null,
      startedAt: null,
      countdownEndsAt: null,
      origin: null,
      dawTriggered: false,
      lastDawResult: null,
    };

    if (prevSessionId) {
      this.store.updateSession(prevSessionId, (s) => ({
        ...s,
        status: discard || cancelledPreStart ? 'discarded' : 'completed',
        stoppedAtMs,
        dawStoppedAtMs: cancelledPreStart ? null : stoppedAtMs,
        expectedDurationSec,
      }));
    }

    this.lan.broadcast({
      type: 'sync_stop',
      sessionId: prevSessionId,
      origin,
      discard: Boolean(discard || cancelledPreStart),
      serverTimeMs: stoppedAtMs,
    });
    this.lan.broadcast(this._buildStateSyncPayload());

    if ((wasInCountdown || wasInPreroll) && !hadDawTriggered) {
      const result = {
        ok: true,
        isRecording: false,
        ...(wasInCountdown ? { cancelledCountdown: true } : { cancelledPreroll: true }),
        sessionId: prevSessionId,
        takeId: prevTakeId,
        studioOne: {
          ok: true,
          skipped: true,
          message: wasInCountdown
            ? '已在倒计时阶段取消联动录音'
            : '已在预滚启动阶段取消联动录音（待异步起录完成后单次安全回滚停止）',
        },
      };
      this._emitRecordingState({ origin, studioOne: result.studioOne });
      return result;
    }

    const [dawRes, extCamRes] = await Promise.all([
      this.dawController.stopRecording(),
      this.externalCamera.stopRecording({ sessionId: prevSessionId }),
    ]);

    const result = {
      ok: true,
      isRecording: false,
      sessionId: prevSessionId,
      takeId: prevTakeId,
      studioOne: dawRes,
      externalCamera: extCamRes,
    };
    this._emitRecordingState({ origin, studioOne: dawRes });
    return result;
  }

  async toggleSyncedRecording(origin = 'desktop', opts = {}) {
    const now = Date.now();
    const isMcuWithLed = this.dawController.getActiveTransport() === 'mcu_midi' && this.dawController.midiInConnected;
    if (!isMcuWithLed && now - this._lastToggleAtMs < 500) {
      return {
        ok: true,
        debounced: true,
        phase: this.recordingState.phase,
        isRecording: this.isRecording,
      };
    }
    this._lastToggleAtMs = now;

    const shouldStop = isMcuWithLed
      ? (this.isRecording || Boolean(this.dawController.ledState?.recordLed))
      : this.isRecording;

    if (shouldStop) {
      return this.stopSession({ origin });
    }
    return this.startSession({
      origin,
      countdownSec: opts.countdownSec !== undefined ? Number(opts.countdownSec) : (origin === 'api' ? 0 : undefined),
      waitForCountdown: origin !== 'api',
      autoNewTake: opts.autoNewTake,
      takeName: opts.takeName,
    });
  }

  /**
   * Safe 5-second NG Discard & Restart workflow (Issue #24):
   * - Aborts staged WebCam upload if uploadId provided
   * - Marks current/latest RecordingSession as 'discarded' so DAW WAVs in its window are skipped
   * - NEVER sends blind Ctrl+Z to the DAW!
   * - Immediately triggers a fresh synced recording countdown
   */
  async discardAndRestartRecording({ origin = 'desktop', uploadId = null, countdownSec = undefined } = {}) {
    if (uploadId) {
      await this.lan.uploadEngine.abortUpload(uploadId).catch(() => {});
    }

    if (this.isRecording) {
      await this.stopSession({ origin, discard: true });
    } else {
      const latestSession = this.store.listSessions()[0];
      if (latestSession && latestSession.status !== 'discarded') {
        this.store.updateSession(latestSession.sessionId, (s) => ({
          ...s,
          status: 'discarded',
        }));
      }
    }

    this.emit('event', {
      type: 'info',
      message: '已作废上一条 NG 片段（绝不向 DAW 盲发 Ctrl+Z），正在准备重录...',
    });

    return this.startSession({
      origin,
      countdownSec,
      waitForCountdown: false,
    });
  }

  // Backward-compatible wrappers (C12)
  async startSyncedRecording(origin = 'desktop', opts = {}) {
    return this.startSession({ origin, waitForCountdown: true, ...opts });
  }

  async stopSyncedRecording(origin = 'desktop', opts = {}) {
    return this.stopSession({ origin, ...opts });
  }

  // --- Stems & Final Video Export ---

  async exportAlignedStems(takeId, options = {}) {
    const take = this.store.getState().takes.find((t) => t.id === takeId);
    if (!take) throw new Error('找不到 Take');
    if (!take.videoPath || !take.rawAudioPath) {
      throw new Error('需要同时具备视频与 Studio Pro / Studio One 音频才能导出对齐分轨包');
    }

    const settings = this.store.getState().settings;
    const safeName = String(take.name || 'Take').replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, '_') || 'Take';
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const bundleDir = options.bundleDir || path.join(settings.exportDir || this.exportsDir, `${safeName}_AlignedStems_${stamp}`);
    const totalOffsetMs = toFiniteNumber(take.alignment?.offsetMs, 0) + toFiniteNumber(take.alignment?.manualNudgeMs, 0);
    const driftPpm =
      options.applyDriftComp !== false && take.alignment?.driftCompEnabled
        ? toFiniteNumber(take.alignment?.driftPpm, 0)
        : 0;

    const res = await exportAlignedStemsBundle({
      videoPath: take.videoPath,
      audioPath: take.rawAudioPath,
      offsetMs: totalOffsetMs,
      driftPpm,
      trimMode: options.trimMode || 'copy',
      trimStartSec: take.trim?.startSec || 0,
      trimEndSec: take.trim?.endSec || null,
      cfrNormalize: options.cfrNormalize ?? Boolean(settings.cfrNormalizeExport),
      preserveProResMov: Boolean(options.preserveProResMov),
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

    const requestedMode = options.videoMode || 'copy';
    const srcCodec = String(take.videoMeta?.video?.codec || '').toLowerCase();
    const isProResCopy = !options.outputPath && requestedMode === 'copy' && srcCodec === 'prores';
    const defaultExt = isProResCopy ? '.mov' : '.mp4';
    const outFile = options.outputPath || path.join(outDir, `${safeName}_Synced_${stamp}${defaultExt}`);
    const effectiveAudioCodec = options.audioCodec || (isProResCopy ? 'pcm' : 'aac');

    let videoInput = take.videoPath;
    let videoMode = requestedMode;
    let trimStartSec = take.trim?.startSec || 0;
    let trimEndSec = take.trim?.endSec ?? null;
    let exportOffsetMs = eff.offsetMs;
    let exportDriftPpm = options.applyDriftComp === false ? 0 : eff.driftPpm;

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
          videoInput = take.videoPath;
          videoMode = 'trim_encode';
        }
      } else {
        const sameTrim =
          Math.abs(reqStart - bundleStart) <= 0.02 &&
          Math.abs(reqEnd - bundleEnd) <= 0.02;
        if (requestedMode === 'copy' || (requestedMode === 'trim_encode' && sameTrim)) {
          videoInput = bundle.alignedVideoPath;
          videoMode = 'copy';
          trimStartSec = 0;
          trimEndSec = null;
        } else if (reqStart >= bundleStart - 0.02 && reqEnd <= bundleEnd + 0.02) {
          videoInput = bundle.alignedVideoPath;
          videoMode = 'trim_encode';
          trimStartSec = Math.max(0, reqStart - bundleStart);
          trimEndSec = Math.max(0, reqEnd - bundleStart);
        } else {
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
      driftPpm: exportDriftPpm,
      videoMode,
      audioCodec: effectiveAudioCodec,
      hdrPolicy: options.hdrPolicy || settings.hdrExportPolicy || 'auto',
      cfrNormalize: options.cfrNormalize ?? Boolean(settings.cfrNormalizeExport),
      useHardwareEncoder: options.useHardwareEncoder ?? Boolean(settings.useHardwareEncoder),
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
