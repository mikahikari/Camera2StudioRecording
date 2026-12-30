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

class ProjectStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.storePath = path.join(dataDir, 'sessions.json');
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

  _load() {
    try {
      if (fs.existsSync(this.storePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.storePath, 'utf8'));
        const def = this._defaultState();
        const settings = sanitizeLoadedSettings(parsed.settings, def.settings);
        fs.mkdirSync(settings.roundTripWatchDir, { recursive: true });
        fs.mkdirSync(settings.exportDir, { recursive: true });
        return {
          settings,
          activeTakeId: parsed.activeTakeId || null,
          takes: Array.isArray(parsed.takes) ? parsed.takes : [],
        };
      }
    } catch {
      // Fall back cleanly if file is corrupted
    }
    const fresh = this._defaultState();
    fs.mkdirSync(fresh.settings.roundTripWatchDir, { recursive: true });
    fs.mkdirSync(fresh.settings.exportDir, { recursive: true });
    return fresh;
  }

  save() {
    const tmp = `${this.storePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
    fs.renameSync(tmp, this.storePath);
  }

  getState() {
    return this.state;
  }

  updateSettings(patch) {
    const cleanPatch = sanitizeSettingsPatch(patch);
    this.state.settings = { ...this.state.settings, ...cleanPatch };
    if (this.state.settings.roundTripWatchDir) {
      fs.mkdirSync(this.state.settings.roundTripWatchDir, { recursive: true });
    }
    if (this.state.settings.exportDir) {
      fs.mkdirSync(this.state.settings.exportDir, { recursive: true });
    }
    this.save();
    return this.state.settings;
  }

  createTake(name = null) {
    const id = `take_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const index = this.state.takes.length + 1;
    const now = new Date();
    const stamp = `${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}`;
    const take = {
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
    this.state.takes.unshift(take);
    this.state.activeTakeId = id;
    this.save();
    return take;
  }

  getActiveTake() {
    if (!this.state.activeTakeId && this.state.takes.length > 0) {
      this.state.activeTakeId = this.state.takes[0].id;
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
    this.state.activeTakeId = takeId;
    this.save();
    return found;
  }

  updateTake(takeId, updater) {
    const idx = this.state.takes.findIndex((t) => t.id === takeId);
    if (idx === -1) throw new Error(`找不到 Take: ${takeId}`);
    const current = this.state.takes[idx];
    const next = typeof updater === 'function' ? updater(current) : { ...current, ...updater };
    next.updatedAt = new Date().toISOString();
    this.state.takes[idx] = next;
    this.save();
    return next;
  }

  deleteTake(takeId) {
    this.state.takes = this.state.takes.filter((t) => t.id !== takeId);
    if (this.state.activeTakeId === takeId) {
      this.state.activeTakeId = this.state.takes[0]?.id || null;
    }
    this.save();
    return this.getActiveTake();
  }
}

module.exports = {
  ProjectStore,
  DEFAULT_FX,
};
