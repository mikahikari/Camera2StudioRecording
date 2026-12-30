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
        exportDir: path.join(this.dataDir, '..', 'exports'),
        recordHotkey: 'numpad_multiply',
        stopHotkey: 'space',
        countdownSec: 3,
        syncBeepEnabled: true,
        preferredLanIp: '',
      },
      activeTakeId: null,
      takes: [],
    };
  }

  _normalizeTake(take) {
    if (!take || typeof take !== 'object') return take;
    const align = take.alignment && typeof take.alignment === 'object' ? take.alignment : {};
    return {
      ...take,
      alignment: {
        offsetMs: 0,
        coarseOffsetMs: 0,
        manualNudgeMs: 0,
        postAlignNudgeMs: 0,
        confidence: null,
        zScore: null,
        method: null,
        reliability: null,
        locked: false,
        alignedAt: null,
        ...align,
        postAlignNudgeMs: Number(align.postAlignNudgeMs) || 0,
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
    const id = `take_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const now = new Date();
    const stamp = `${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}`;
    return {
      id,
      name: name || `Take ${String(index).padStart(2, '0')} (${stamp})`,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      videoPath: null,
      videoMeta: null,
      rawAudioPath: null,
      rawAudioMeta: null,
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
}

module.exports = {
  ProjectStore,
  DEFAULT_FX,
};
