const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { sanitizeSettingsPatch, sanitizeLoadedSettings } = require('./security');

const DEFAULT_FX = {
  enabled: false,
  reverbPreset: 'plate',
  reverbMix: 0.22,
  reverbDecay: 1.8,
  preDelayMs: 14,
  customIrPath: null,
  highPassHz: 75,
  lowPassHz: 18500,
  lowGainDb: 0,
  midGainDb: 0,
  highGainDb: 0,
  compEnabled: false,
  compThresholdDb: -18,
  compRatio: 3.0,
  gainDb: 0,
  normalizeLufs: false,
  ambientBleedPct: 0,
};

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const SLEEP_BUFFER = typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;

function sleepSync(ms) {
  const duration = Math.max(0, Math.round(Number(ms) || 0));
  if (duration <= 0) return;
  if (SLEEP_BUFFER) {
    Atomics.wait(SLEEP_BUFFER, 0, 0, duration);
    return;
  }
  const end = Date.now() + duration;
  while (Date.now() < end) {
    // Fallback busy-wait if SharedArrayBuffer is unavailable
  }
}

function createValidationError(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function toFiniteNumber(value, fallback = 0) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function toNullableFiniteNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

class ProjectStore {
  constructor(dataDir, { renameRetries = 8, retryDelaysMs = null } = {}) {
    this.dataDir = dataDir;
    this.storePath = path.join(dataDir, 'sessions.json');
    this.renameRetries = Math.max(1, Number(renameRetries) || 8);
    this.retryDelaysMs = Array.isArray(retryDelaysMs)
      ? retryDelaysMs
      : [15, 30, 50, 80, 120, 180, 250, 350];
    this.lastCorruptBackupPath = null;
    fs.mkdirSync(dataDir, { recursive: true });
    this.state = this._load();
  }

  _defaultState() {
    return {
      settings: {
        studioOneSongDir: '',
        roundTripWatchDir: path.join(this.dataDir, 'roundtrip_in'),
        videoImportWatchDir: '',
        videoUploadDir: path.join(this.dataDir, '..', 'uploads'),
        exportDir: path.join(this.dataDir, '..', 'exports'),
        recordHotkey: 'numpad_multiply',
        stopHotkey: 'space',
        countdownSec: 3,
        syncBeepEnabled: true,
        desktopChirpPrimary: true,
        preferredLanIp: '',
        dawControlMode: 'auto',
        dawMidiOutPort: '',
        dawMidiInPort: '',
        autoCreateTakeOnRecord: true,
        autoGenerateSdrProxy: true,
        hdrExportPolicy: 'auto',
        cfrNormalizeExport: false,
        useHardwareEncoder: true,
        externalCameraType: 'none',
        externalCameraHost: '',
        externalCameraStartUrl: '',
        externalCameraStopUrl: '',
        externalCameraToken: '',
        mdnsEnabled: true,
        globalShortcutsEnabled: true,
      },
      activeTakeId: null,
      takes: [],
      sessions: [],
    };
  }

  _normalizeSession(session) {
    if (!session || typeof session !== 'object') return null;
    if (typeof session.sessionId !== 'string' || !session.sessionId.trim()) return null;
    const allowedStatuses = new Set(['active', 'completed', 'discarded']);
    const status = allowedStatuses.has(session.status) ? session.status : 'completed';
    return {
      sessionId: session.sessionId.trim(),
      takeId: typeof session.takeId === 'string' && session.takeId.trim() ? session.takeId.trim() : null,
      status,
      origin: typeof session.origin === 'string' ? session.origin : 'desktop',
      startedAtMs: toNullableFiniteNumber(session.startedAtMs),
      dawStartedAtMs: toNullableFiniteNumber(session.dawStartedAtMs),
      stoppedAtMs: toNullableFiniteNumber(session.stoppedAtMs),
      dawStoppedAtMs: toNullableFiniteNumber(session.dawStoppedAtMs),
      expectedDurationSec: toNullableFiniteNumber(session.expectedDurationSec),
      capturedAudioPaths: Array.isArray(session.capturedAudioPaths)
        ? session.capturedAudioPaths.filter((p) => typeof p === 'string' && p.trim())
        : [],
      updatedAt: typeof session.updatedAt === 'string' ? session.updatedAt : new Date().toISOString(),
    };
  }

  _normalizeTake(take) {
    if (!take || typeof take !== 'object') return take;
    const align = take.alignment && typeof take.alignment === 'object' ? take.alignment : {};
    const safeName =
      typeof take.name === 'string' && take.name.trim()
        ? take.name.trim()
        : (typeof take.id === 'string' && take.id.trim() ? take.id.trim() : 'Take');
    return {
      ...take,
      name: safeName,
      sessionId: typeof take.sessionId === 'string' && take.sessionId.trim() ? take.sessionId.trim() : null,
      proxyVideoPath: typeof take.proxyVideoPath === 'string' && take.proxyVideoPath.trim() ? take.proxyVideoPath : null,
      proxyStatus: typeof take.proxyStatus === 'string' ? take.proxyStatus : 'none',
      candidateRawAudioPaths: Array.isArray(take.candidateRawAudioPaths)
        ? take.candidateRawAudioPaths.filter((p) => typeof p === 'string' && p.trim())
        : [],
      alignment: {
        offsetMs: toFiniteNumber(align.offsetMs, 0),
        coarseOffsetMs: toFiniteNumber(align.coarseOffsetMs, 0),
        manualNudgeMs: toFiniteNumber(align.manualNudgeMs, 0),
        postAlignNudgeMs: toFiniteNumber(align.postAlignNudgeMs, 0),
        confidence: toNullableFiniteNumber(align.confidence),
        zScore: toNullableFiniteNumber(align.zScore),
        ...(align.peakRatio !== undefined ? { peakRatio: toNullableFiniteNumber(align.peakRatio) } : {}),
        ...(align.driftPpm !== undefined ? { driftPpm: toFiniteNumber(align.driftPpm, 0) } : {}),
        ...(align.totalDriftMs !== undefined ? { totalDriftMs: toFiniteNumber(align.totalDriftMs, 0) } : {}),
        ...(align.driftR2 !== undefined ? { driftR2: toNullableFiniteNumber(align.driftR2) } : {}),
        ...(align.driftCompEnabled !== undefined ? { driftCompEnabled: Boolean(align.driftCompEnabled) } : {}),
        ...(align.avStartSkewMs !== undefined ? { avStartSkewMs: toFiniteNumber(align.avStartSkewMs, 0) } : {}),
        method: typeof align.method === 'string' ? align.method : null,
        reliability: typeof align.reliability === 'string' ? align.reliability : null,
        locked: Boolean(align.locked),
        alignedAt: typeof align.alignedAt === 'string' ? align.alignedAt : null,
      },
    };
  }

  _backupCorruptStore() {
    if (!fs.existsSync(this.storePath)) return null;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    let backupPath = `${this.storePath}.corrupt.${stamp}`;
    if (fs.existsSync(backupPath)) {
      backupPath = `${backupPath}.${crypto.randomBytes(3).toString('hex')}`;
    }
    try {
      fs.copyFileSync(this.storePath, backupPath);
      this.lastCorruptBackupPath = backupPath;
      return backupPath;
    } catch {
      try {
        fs.renameSync(this.storePath, backupPath);
        this.lastCorruptBackupPath = backupPath;
        return backupPath;
      } catch {
        return null;
      }
    }
  }

  _ensureSettingsDirs(settings, { ignoreErrors = false } = {}) {
    const ensureOne = (dir) => {
      if (!dir) return;
      try {
        fs.mkdirSync(dir, { recursive: true });
      } catch (err) {
        if (!ignoreErrors) throw err;
      }
    };
    ensureOne(settings.roundTripWatchDir);
    ensureOne(settings.videoUploadDir);
    ensureOne(settings.exportDir);
  }

  _load() {
    const def = this._defaultState();
    let loaded = null;

    if (fs.existsSync(this.storePath)) {
      try {
        const raw = fs.readFileSync(this.storePath, 'utf8');
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('sessions.json 顶层结构不是合法对象');
        }
        loaded = {
          settings: sanitizeLoadedSettings(parsed.settings, def.settings),
          activeTakeId: parsed.activeTakeId || null,
          takes: Array.isArray(parsed.takes) ? parsed.takes.map((t) => this._normalizeTake(t)) : [],
          sessions: Array.isArray(parsed.sessions)
            ? parsed.sessions.map((s) => this._normalizeSession(s)).filter(Boolean).slice(0, 100)
            : [],
        };
      } catch {
        // Preserve corrupted sessions.json before falling back cleanly
        this._backupCorruptStore();
        loaded = def;
      }
    } else {
      loaded = def;
    }

    this._ensureSettingsDirs(loaded.settings, { ignoreErrors: true });
    return loaded;
  }

  _persistState(nextState) {
    const payload = JSON.stringify(nextState, null, 2);
    const uniqueSuffix = `${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
    const tmp = `${this.storePath}.${uniqueSuffix}.tmp`;

    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.writeFileSync(tmp, payload, 'utf8');

    let lastErr = null;
    try {
      for (let attempt = 0; attempt <= this.renameRetries; attempt++) {
        try {
          fs.renameSync(tmp, this.storePath);
          return;
        } catch (err) {
          lastErr = err;
          if (!RETRYABLE_RENAME_CODES.has(err?.code) || attempt >= this.renameRetries) {
            throw err;
          }
          const delay = this.retryDelaysMs[Math.min(attempt, this.retryDelaysMs.length - 1)] || 50;
          sleepSync(delay);
        }
      }
      if (lastErr) throw lastErr;
    } finally {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {}
    }
  }

  _commitState(nextState) {
    this._persistState(nextState);
    this.state = nextState;
    return this.state;
  }

  save() {
    this._persistState(this.state);
  }

  getState() {
    return this.state;
  }

  updateSettings(patch) {
    const cleanPatch = sanitizeSettingsPatch(patch);
    const nextSettings = { ...this.state.settings, ...cleanPatch };
    // Validate & ensure directories BEFORE mutating in-memory state
    this._ensureSettingsDirs(nextSettings, { ignoreErrors: false });
    const nextState = {
      ...this.state,
      settings: nextSettings,
    };
    this._commitState(nextState);
    return this.state.settings;
  }

  _buildTakeObject(name = null, index = 1) {
    if (name !== null && name !== undefined && typeof name !== 'string') {
      throw createValidationError('Take 名称必须是字符串', 400);
    }
    const cleanName = typeof name === 'string' ? name.trim() : '';
    const id = `take_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const now = new Date();
    const stamp = `${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}`;
    return {
      id,
      name: cleanName || `Take ${String(index).padStart(2, '0')} (${stamp})`,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      videoPath: null,
      videoMeta: null,
      proxyVideoPath: null,
      proxyStatus: 'none',
      sessionId: null,
      rawAudioPath: null,
      rawAudioMeta: null,
      candidateRawAudioPaths: [],
      processedAudioPath: null,
      processedAudioMeta: null,
      // 'raw' | 'processed_pre_aligned' | 'processed_apply_offset'
      activeAudioSource: 'raw',
      alignment: {
        offsetMs: 0,
        coarseOffsetMs: 0,
        manualNudgeMs: 0,
        postAlignNudgeMs: 0,
        confidence: null,
        zScore: null,
        driftPpm: 0,
        totalDriftMs: 0,
        driftR2: null,
        driftCompEnabled: false,
        avStartSkewMs: 0,
        method: null,
        reliability: null,
        locked: false,
        alignedAt: null,
      },
      trim: {
        startSec: 0,
        endSec: null,
      },
      fx: { ...DEFAULT_FX },
      stemsBundle: null,
      exports: [],
    };
  }

  createTake(name = null) {
    const take = this._buildTakeObject(name, this.state.takes.length + 1);
    const nextState = {
      ...this.state,
      takes: [take, ...this.state.takes],
      activeTakeId: take.id,
    };
    this._commitState(nextState);
    return take;
  }

  getActiveTake() {
    if (!this.state.activeTakeId && this.state.takes.length > 0) {
      const nextState = {
        ...this.state,
        activeTakeId: this.state.takes[0].id,
      };
      this._commitState(nextState);
    }
    let take = this.state.takes.find((t) => t.id === this.state.activeTakeId);
    if (!take) {
      take = this.createTake('Take 01');
    }
    return take;
  }

  setActiveTake(takeId) {
    if (typeof takeId !== 'string' || !takeId.trim()) {
      throw createValidationError('takeId 必须是非空字符串', 400);
    }
    const found = this.state.takes.find((t) => t.id === takeId);
    if (!found) throw new Error(`找不到指定 Take: ${takeId}`);
    const nextState = {
      ...this.state,
      activeTakeId: takeId,
    };
    this._commitState(nextState);
    return found;
  }

  updateTake(takeId, updater) {
    if (typeof takeId !== 'string' || !takeId.trim()) {
      throw createValidationError('takeId 必须是非空字符串', 400);
    }
    const idx = this.state.takes.findIndex((t) => t.id === takeId);
    if (idx === -1) throw new Error(`找不到 Take: ${takeId}`);
    const current = this.state.takes[idx];
    const next = typeof updater === 'function' ? updater(current) : { ...current, ...updater };
    next.updatedAt = new Date().toISOString();
    const nextTakes = this.state.takes.slice();
    nextTakes[idx] = next;
    const nextState = {
      ...this.state,
      takes: nextTakes,
    };
    this._commitState(nextState);
    return next;
  }

  deleteTake(takeId) {
    if (typeof takeId !== 'string' || !takeId.trim()) {
      throw createValidationError('takeId 必须是非空字符串', 400);
    }
    const remaining = this.state.takes.filter((t) => t.id !== takeId);
    let nextTakes = remaining;
    let nextActiveTakeId = this.state.activeTakeId;

    if (remaining.length === 0) {
      // Coalesce deleting the last take + creating fallback Take 01 into a single atomic save
      const fallback = this._buildTakeObject('Take 01', 1);
      nextTakes = [fallback];
      nextActiveTakeId = fallback.id;
    } else if (nextActiveTakeId === takeId || !remaining.some((t) => t.id === nextActiveTakeId)) {
      nextActiveTakeId = remaining[0].id;
    }

    const nextState = {
      ...this.state,
      takes: nextTakes,
      activeTakeId: nextActiveTakeId,
    };
    this._commitState(nextState);
    return this.state.takes.find((t) => t.id === this.state.activeTakeId);
  }

  listSessions() {
    return Array.isArray(this.state.sessions) ? this.state.sessions : [];
  }

  getSession(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId.trim()) return null;
    return this.listSessions().find((s) => s.sessionId === sessionId.trim()) || null;
  }

  upsertSession(session) {
    const normalized = this._normalizeSession({
      ...session,
      updatedAt: new Date().toISOString(),
    });
    if (!normalized) {
      throw createValidationError('无效的 RecordingSession 数据', 400);
    }
    const existing = this.listSessions();
    const filtered = existing.filter((s) => s.sessionId !== normalized.sessionId);
    const nextSessions = [normalized, ...filtered].slice(0, 100);
    this._commitState({
      ...this.state,
      sessions: nextSessions,
    });
    return normalized;
  }

  updateSession(sessionId, updater) {
    const cur = this.getSession(sessionId);
    if (!cur) return null;
    const next = typeof updater === 'function' ? updater(cur) : { ...cur, ...updater };
    return this.upsertSession({ ...next, sessionId: cur.sessionId });
  }
}

module.exports = {
  ProjectStore,
  DEFAULT_FX,
};
