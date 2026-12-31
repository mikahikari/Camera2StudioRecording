/**
 * Real-time Web Audio API playback & FX audition engine synchronized tightly with HTML5 <video>.
 * Mirrors the exact FFmpeg offline processing chain:
 *   HPF (Butterworth Q=0.7071, true bypass) -> LPF (Butterworth Q=0.7071, true bypass)
 *   -> 3-Band EQ -> DynamicsCompressor (knee=9dB, makeup=1.5) -> Dry/Wet Stereo Convolution Reverb
 *   -> FX Output Gain -> Limiter (0.96) -> Monitor Gain -> Destination & Peak Meter.
 */

const COMP_MAKEUP_GAIN = 1.5;
const COMP_KNEE_DB = 9;
const LIMITER_THRESHOLD_DB = 20 * Math.log10(0.96);
const DEFAULT_MAX_IR_CACHE = 14;
const DEFAULT_IR_DEBOUNCE_MS = 80;

function parseFinite(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export class SyncAudioEngine {
  constructor(videoEl, options = {}) {
    this.videoEl = videoEl;
    this.ctx = null;
    this.audioBuffer = null;
    this.loadedAudioUrl = null;
    this.loadedAudioVersion = null;
    this.sourceNode = null;

    // Nodes
    this.inputNode = null;
    this.hpf = null;
    this.hpfBypassGain = null;
    this.hpfActiveGain = null;
    this.postHpfSum = null;
    this.lpf = null;
    this.lpfBypassGain = null;
    this.lpfActiveGain = null;
    this.postLpfSum = null;
    this.eqLow = null;
    this.eqMid = null;
    this.eqHigh = null;
    this.compressor = null;
    this.compBypassGain = null;
    this.compActiveGain = null;
    this.postCompSum = null;
    this.dryGain = null;
    this.wetGain = null;
    this.convolver = null;
    this.fxGain = null;
    this.limiter = null;
    this.masterGain = null;
    this.analyserL = null;
    this.analyserR = null;
    this.splitter = null;
    this.meterBufL = new Float32Array(256);
    this.meterBufR = new Float32Array(256);

    this.offsetMs = 0;
    this.driftPpm = 0;
    this.monitorMode = 'guitar'; // 'guitar' | 'camera' | 'both'
    this.fx = { enabled: false };
    this.irCache = new Map();
    this.maxIrCacheEntries = Math.max(1, Math.round(parseFinite(options.maxIrCacheEntries, DEFAULT_MAX_IR_CACHE)));
    this.irDebounceMs = Math.max(0, Math.round(parseFinite(options.irDebounceMs, DEFAULT_IR_DEBOUNCE_MS)));
    this.activeIrKey = null;
    this._activeIrPreset = null;
    this._hasValidIr = false;
    this.isPlaying = false;
    this.audioStartCtxTime = 0;
    this.audioStartTrackTime = 0;
    this.mediaBaseUrl = '';
    this.mediaToken = '';

    // Async concurrency & lifecycle guards
    this._playSeq = 0;
    this._audioLoadSeq = 0;
    this._audioAbortController = null;
    this._irLoadSeq = 0;
    this._irAbortController = null;
    this._irDebounceTimer = null;
    this._pendingIrKey = null;
    this._videoBuffering = false;
    this._disposed = false;
    this._videoListeners = null;

    this._bindVideoEvents();
  }

  setMediaAuth(baseUrl, token) {
    this.mediaBaseUrl = baseUrl;
    this.mediaToken = token;
  }

  _getDriftFactor() {
    const ppm = Number(this.driftPpm);
    if (!Number.isFinite(ppm) || Math.abs(ppm) < 0.01) return 1;
    return 1 - Math.max(-500, Math.min(500, ppm)) * 1e-6;
  }

  _getPlaybackRate() {
    const rate = Number(this.videoEl?.playbackRate);
    const baseRate = Number.isFinite(rate) && rate > 0 ? rate : 1;
    return baseRate * this._getDriftFactor();
  }

  _bindVideoEvents() {
    if (!this.videoEl || typeof this.videoEl.addEventListener !== 'function') return;
    const onWaiting = () => {
      this._videoBuffering = true;
      if (this.isPlaying) {
        this.stopSource();
      }
    };
    const onPlaying = () => {
      this._videoBuffering = false;
      if (this.isPlaying && !this.videoEl.paused && !this.videoEl.ended) {
        this.startSourceAtVideoTime(this.videoEl.currentTime);
      }
    };
    const onSeeking = () => {
      if (this.isPlaying) {
        this.stopSource();
      }
    };
    const onSeeked = () => {
      if (this.isPlaying && !this._videoBuffering && !this.videoEl.paused && !this.videoEl.ended) {
        this.startSourceAtVideoTime(this.videoEl.currentTime);
      }
    };
    const onRateChange = () => {
      if (this.isPlaying && !this._videoBuffering && !this.videoEl.paused && !this.videoEl.ended) {
        this.startSourceAtVideoTime(this.videoEl.currentTime);
      }
    };

    this._videoListeners = [
      ['waiting', onWaiting],
      ['playing', onPlaying],
      ['seeking', onSeeking],
      ['seeked', onSeeked],
      ['ratechange', onRateChange],
    ];
    for (const [ev, fn] of this._videoListeners) {
      this.videoEl.addEventListener(ev, fn);
    }
  }

  _unbindVideoEvents() {
    if (!this.videoEl || !this._videoListeners || typeof this.videoEl.removeEventListener !== 'function') {
      this._videoListeners = null;
      return;
    }
    for (const [ev, fn] of this._videoListeners) {
      this.videoEl.removeEventListener(ev, fn);
    }
    this._videoListeners = null;
  }

  ensureContext() {
    if (this.ctx) return this.ctx;
    const AudioCtx =
      (typeof globalThis !== 'undefined' && (globalThis.AudioContext || globalThis.webkitAudioContext)) ||
      (typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext));
    if (!AudioCtx) {
      throw new Error('当前环境不支持 Web Audio API');
    }
    this._disposed = false;
    this.ctx = new AudioCtx({ sampleRate: 48000 });

    this.inputNode = this.ctx.createGain();

    this.hpf = this.ctx.createBiquadFilter();
    this.hpf.type = 'highpass';
    this.hpf.frequency.value = 75;
    this.hpf.Q.value = Math.SQRT1_2;
    this.hpfBypassGain = this.ctx.createGain();
    this.hpfActiveGain = this.ctx.createGain();
    this.hpfActiveGain.gain.value = 0;
    this.postHpfSum = this.ctx.createGain();

    this.lpf = this.ctx.createBiquadFilter();
    this.lpf.type = 'lowpass';
    this.lpf.frequency.value = 18500;
    this.lpf.Q.value = Math.SQRT1_2;
    this.lpfBypassGain = this.ctx.createGain();
    this.lpfActiveGain = this.ctx.createGain();
    this.lpfActiveGain.gain.value = 0;
    this.postLpfSum = this.ctx.createGain();

    this.eqLow = this.ctx.createBiquadFilter();
    this.eqLow.type = 'peaking';
    this.eqLow.frequency.value = 110;
    this.eqLow.Q.value = 0.8;

    this.eqMid = this.ctx.createBiquadFilter();
    this.eqMid.type = 'peaking';
    this.eqMid.frequency.value = 950;
    this.eqMid.Q.value = 1.0;

    this.eqHigh = this.ctx.createBiquadFilter();
    this.eqHigh.type = 'peaking';
    this.eqHigh.frequency.value = 4200;
    this.eqHigh.Q.value = 0.9;

    this.compressor = this.ctx.createDynamicsCompressor();
    this.compressor.attack.value = 0.008;
    this.compressor.release.value = 0.12;
    this.compressor.knee.value = COMP_KNEE_DB;

    this.compBypassGain = this.ctx.createGain();
    this.compActiveGain = this.ctx.createGain();
    this.compActiveGain.gain.value = 0;
    this.postCompSum = this.ctx.createGain();

    this.dryGain = this.ctx.createGain();
    this.wetGain = this.ctx.createGain();
    this.wetGain.gain.value = 0;
    this.convolver = this.ctx.createConvolver();
    this.convolver.normalize = false;

    this.fxGain = this.ctx.createGain();

    this.limiter = this.ctx.createDynamicsCompressor();
    this.limiter.threshold.value = LIMITER_THRESHOLD_DB;
    this.limiter.knee.value = 0;
    this.limiter.ratio.value = 20;
    this.limiter.attack.value = 0.0005;
    this.limiter.release.value = 0.04;

    this.masterGain = this.ctx.createGain();
    this.splitter = this.ctx.createChannelSplitter(2);
    this.analyserL = this.ctx.createAnalyser();
    this.analyserR = this.ctx.createAnalyser();
    this.analyserL.fftSize = 256;
    this.analyserR.fftSize = 256;

    // Chain: input -> [HPF bypass / HPF] -> [LPF bypass / LPF] -> Low -> Mid -> High -> [Bypass / Comp] -> postCompSum
    this.inputNode.connect(this.hpfBypassGain);
    this.inputNode.connect(this.hpf);
    this.hpf.connect(this.hpfActiveGain);
    this.hpfBypassGain.connect(this.postHpfSum);
    this.hpfActiveGain.connect(this.postHpfSum);

    this.postHpfSum.connect(this.lpfBypassGain);
    this.postHpfSum.connect(this.lpf);
    this.lpf.connect(this.lpfActiveGain);
    this.lpfBypassGain.connect(this.postLpfSum);
    this.lpfActiveGain.connect(this.postLpfSum);

    this.postLpfSum.connect(this.eqLow);
    this.eqLow.connect(this.eqMid);
    this.eqMid.connect(this.eqHigh);

    this.eqHigh.connect(this.compBypassGain);
    this.eqHigh.connect(this.compressor);
    this.compressor.connect(this.compActiveGain);

    this.compBypassGain.connect(this.postCompSum);
    this.compActiveGain.connect(this.postCompSum);

    // Parallel Dry + Convolution Reverb Wet -> fxGain -> Limiter -> Monitor Master Gain
    this.postCompSum.connect(this.dryGain);
    this.postCompSum.connect(this.convolver);
    this.convolver.connect(this.wetGain);

    this.dryGain.connect(this.fxGain);
    this.wetGain.connect(this.fxGain);

    this.fxGain.connect(this.limiter);
    this.limiter.connect(this.masterGain);

    this.masterGain.connect(this.ctx.destination);
    this.masterGain.connect(this.splitter);
    this.splitter.connect(this.analyserL, 0);
    this.splitter.connect(this.analyserR, 1);

    this.applyFx(this.fx);
    return this.ctx;
  }

  async loadAudioUrl(url, versionKey = null) {
    const effectiveVersion = versionKey !== null && versionKey !== undefined && versionKey !== ''
      ? String(versionKey)
      : null;

    if (!url) {
      this._audioLoadSeq++;
      if (this._audioAbortController) {
        try { this._audioAbortController.abort(); } catch {}
        this._audioAbortController = null;
      }
      this.stopSource();
      this.audioBuffer = null;
      this.loadedAudioUrl = null;
      this.loadedAudioVersion = null;
      return;
    }

    if (
      this.loadedAudioUrl === url &&
      this.loadedAudioVersion === effectiveVersion &&
      this.audioBuffer
    ) {
      return;
    }

    const seq = ++this._audioLoadSeq;
    if (this._audioAbortController) {
      try { this._audioAbortController.abort(); } catch {}
    }
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    this._audioAbortController = controller;

    let fetchUrl = url;
    if (effectiveVersion !== null) {
      const sep = url.includes('?') ? '&' : '?';
      fetchUrl = `${url}${sep}_v=${encodeURIComponent(effectiveVersion)}`;
    }

    const ctx = this.ensureContext();
    try {
      const fetchOpts = controller
        ? { signal: controller.signal, cache: 'no-store' }
        : { cache: 'no-store' };
      const res = await fetch(fetchUrl, fetchOpts);
      if (seq !== this._audioLoadSeq || this._disposed) return;
      if (!res.ok) throw new Error(`加载音频失败: HTTP ${res.status}`);
      const arrBuf = await res.arrayBuffer();
      if (seq !== this._audioLoadSeq || this._disposed) return;
      const decoded = await ctx.decodeAudioData(arrBuf);
      if (seq !== this._audioLoadSeq || this._disposed) return;

      this.audioBuffer = decoded;
      this.loadedAudioUrl = url;
      this.loadedAudioVersion = effectiveVersion;
      if (this.isPlaying && !this._videoBuffering) {
        this.resyncNow();
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      if (seq !== this._audioLoadSeq || this._disposed) return;
      throw err;
    } finally {
      if (this._audioAbortController === controller) {
        this._audioAbortController = null;
      }
    }
  }

  _buildIrKey(fx) {
    const preset = fx.reverbPreset;
    if (preset === 'custom') {
      return `custom|||${fx.customIrPath || ''}`;
    }
    const parsedDecay = parseFinite(fx.reverbDecay, null);
    const parsedPreDelay = parseFinite(fx.preDelayMs, null);
    const decayNorm = parsedDecay !== null
      ? Number(Math.max(0.25, Math.min(6.0, parsedDecay)).toFixed(2))
      : '';
    const preDelayNorm = parsedPreDelay !== null
      ? Math.round(Math.max(0, Math.min(120, parsedPreDelay)))
      : '';
    return `${preset}|${decayNorm}|${preDelayNorm}|`;
  }

  _clearIrDebounce() {
    if (this._irDebounceTimer !== null) {
      clearTimeout(this._irDebounceTimer);
      this._irDebounceTimer = null;
    }
    this._pendingIrKey = null;
  }

  _cancelIrLoad() {
    this._clearIrDebounce();
    this._irLoadSeq++;
    if (this._irAbortController) {
      try { this._irAbortController.abort(); } catch {}
      this._irAbortController = null;
    }
  }

  _clearReverbIr() {
    this.activeIrKey = null;
    this._activeIrPreset = null;
    this._hasValidIr = false;
    if (this.convolver) {
      try {
        this.convolver.buffer = null;
      } catch {
        if (this.ctx && typeof this.ctx.createBuffer === 'function') {
          this.convolver.buffer = this.ctx.createBuffer(2, 1, this.ctx.sampleRate || 48000);
        }
      }
    }
    if (this.ctx && this.dryGain && this.wetGain) {
      const t = this.ctx.currentTime;
      this.dryGain.gain.setTargetAtTime(1, t, 0.02);
      this.wetGain.gain.setTargetAtTime(0, t, 0.02);
    }
  }

  _touchIrCache(key, buffer) {
    if (this.irCache.has(key)) {
      this.irCache.delete(key);
    }
    this.irCache.set(key, buffer);
    while (this.irCache.size > this.maxIrCacheEntries) {
      const oldestKey = this.irCache.keys().next().value;
      this.irCache.delete(oldestKey);
    }
  }

  _applyReverbMixGains(fx) {
    if (!this.ctx || !this.dryGain || !this.wetGain) return;
    const t = this.ctx.currentTime;
    const enabled = Boolean(fx?.enabled);
    const rawWetMix = parseFinite(fx?.reverbMix, 0);
    const useReverb =
      enabled &&
      this._hasValidIr &&
      Boolean(fx?.reverbPreset) &&
      fx.reverbPreset !== 'none' &&
      rawWetMix > 0.005 &&
      (fx.reverbPreset !== 'custom' || Boolean(fx.customIrPath));

    if (useReverb) {
      const wetMix = Math.max(0, Math.min(0.85, rawWetMix));
      this.dryGain.gain.setTargetAtTime(Math.cos(wetMix * Math.PI * 0.5), t, 0.02);
      this.wetGain.gain.setTargetAtTime(Math.sin(wetMix * Math.PI * 0.5) * 1.15, t, 0.02);
    } else {
      this.dryGain.gain.setTargetAtTime(1, t, 0.02);
      this.wetGain.gain.setTargetAtTime(0, t, 0.02);
    }
  }

  _scheduleReverbIr(fx) {
    const key = this._buildIrKey(fx);
    if (this.activeIrKey === key && this._hasValidIr) {
      this._clearIrDebounce();
      this._applyReverbMixGains(fx);
      return;
    }
    if (this.irCache.has(key)) {
      this._cancelIrLoad();
      const cached = this.irCache.get(key);
      this._touchIrCache(key, cached);
      this.convolver.buffer = cached;
      this.activeIrKey = key;
      this._activeIrPreset = fx.reverbPreset;
      this._hasValidIr = true;
      this._applyReverbMixGains(fx);
      return;
    }
    // Switching across presets (especially to custom) must not bleed old preset IR while loading
    if (this._activeIrPreset && this._activeIrPreset !== fx.reverbPreset) {
      this._clearReverbIr();
    }
    if (this._pendingIrKey === key && this._irDebounceTimer !== null) {
      return;
    }
    this._clearIrDebounce();
    const fxSnapshot = { ...fx };
    if (this.irDebounceMs <= 0) {
      this.ensureReverbIr(fxSnapshot);
      return;
    }
    this._pendingIrKey = key;
    this._irDebounceTimer = setTimeout(() => {
      this._irDebounceTimer = null;
      this._pendingIrKey = null;
      this.ensureReverbIr(fxSnapshot);
    }, this.irDebounceMs);
  }

  async ensureReverbIr(fx) {
    this._clearIrDebounce();
    if (
      !fx ||
      !fx.enabled ||
      !fx.reverbPreset ||
      fx.reverbPreset === 'none' ||
      (fx.reverbPreset === 'custom' && !fx.customIrPath)
    ) {
      this._cancelIrLoad();
      this._clearReverbIr();
      return false;
    }

    const key = this._buildIrKey(fx);
    if (this.activeIrKey === key && this._hasValidIr) {
      this._applyReverbMixGains(this.fx);
      return true;
    }

    const ctx = this.ensureContext();
    if (this.irCache.has(key)) {
      this._cancelIrLoad();
      const cached = this.irCache.get(key);
      this._touchIrCache(key, cached);
      this.convolver.buffer = cached;
      this.activeIrKey = key;
      this._activeIrPreset = fx.reverbPreset;
      this._hasValidIr = true;
      this._applyReverbMixGains(this.fx);
      return true;
    }

    if (this._activeIrPreset && this._activeIrPreset !== fx.reverbPreset) {
      this._clearReverbIr();
    }

    const seq = ++this._irLoadSeq;
    if (this._irAbortController) {
      try { this._irAbortController.abort(); } catch {}
    }
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    this._irAbortController = controller;

    const params = new URLSearchParams({
      token: this.mediaToken,
      preset: fx.reverbPreset,
    });
    if (fx.reverbPreset !== 'custom') {
      const parsedDecay = parseFinite(fx.reverbDecay, null);
      const parsedPreDelay = parseFinite(fx.preDelayMs, null);
      if (parsedDecay !== null) {
        params.set('decay', String(Number(Math.max(0.25, Math.min(6.0, parsedDecay)).toFixed(2))));
      }
      if (parsedPreDelay !== null) {
        params.set('preDelay', String(Math.round(Math.max(0, Math.min(120, parsedPreDelay)))));
      }
    } else if (fx.customIrPath) {
      params.set('customPath', fx.customIrPath);
    }

    try {
      const fetchOpts = controller ? { signal: controller.signal } : undefined;
      const res = await fetch(`${this.mediaBaseUrl}/reverb-ir?${params.toString()}`, fetchOpts);
      if (seq !== this._irLoadSeq || this._disposed) return false;
      if (!res.ok) {
        this._clearReverbIr();
        return false;
      }
      const arr = await res.arrayBuffer();
      if (seq !== this._irLoadSeq || this._disposed) return false;
      const decoded = await ctx.decodeAudioData(arr);
      if (seq !== this._irLoadSeq || this._disposed) return false;

      this._touchIrCache(key, decoded);
      this.convolver.buffer = decoded;
      this.activeIrKey = key;
      this._activeIrPreset = fx.reverbPreset;
      this._hasValidIr = true;
      this._applyReverbMixGains(this.fx);
      return true;
    } catch (err) {
      if (err && err.name === 'AbortError') return false;
      if (seq === this._irLoadSeq && !this._disposed) {
        this._clearReverbIr();
      }
      return false;
    } finally {
      if (this._irAbortController === controller) {
        this._irAbortController = null;
      }
    }
  }

  applyFx(fx = {}) {
    this.fx = { ...fx };
    this._updateVideoMuteState();
    if (!this.ctx) return;

    const t = this.ctx.currentTime;
    const enabled = Boolean(fx.enabled);

    // HPF: exact match with server/ffmpeg.js (active iff >= 20 Hz, clamped to <= 400 Hz, Butterworth Q=0.7071)
    const hpHz = parseFinite(fx.highPassHz, 0);
    const hpfOn = enabled && hpHz >= 20;
    this.hpf.frequency.setTargetAtTime(hpfOn ? Math.min(400, hpHz) : 20, t, 0.015);
    this.hpfActiveGain.gain.setTargetAtTime(hpfOn ? 1 : 0, t, 0.015);
    this.hpfBypassGain.gain.setTargetAtTime(hpfOn ? 0 : 1, t, 0.015);

    // LPF: exact match with server/ffmpeg.js (active iff 1500 <= lpHz < 19500, Butterworth Q=0.7071)
    const lpHz = parseFinite(fx.lowPassHz, 0);
    const lpfOn = enabled && lpHz >= 1500 && lpHz < 19500;
    this.lpf.frequency.setTargetAtTime(lpfOn ? lpHz : 20000, t, 0.015);
    this.lpfActiveGain.gain.setTargetAtTime(lpfOn ? 1 : 0, t, 0.015);
    this.lpfBypassGain.gain.setTargetAtTime(lpfOn ? 0 : 1, t, 0.015);

    // 3-band EQ
    this.eqLow.gain.setTargetAtTime(enabled ? parseFinite(fx.lowGainDb, 0) : 0, t, 0.015);
    this.eqMid.gain.setTargetAtTime(enabled ? parseFinite(fx.midGainDb, 0) : 0, t, 0.015);
    this.eqHigh.gain.setTargetAtTime(enabled ? parseFinite(fx.highGainDb, 0) : 0, t, 0.015);

    // Dynamics compressor: aligned threshold/ratio/knee=9dB/makeup=1.5 with server/ffmpeg.js
    const compOn = enabled && Boolean(fx.compEnabled);
    const threshDb = Math.max(-48, Math.min(0, parseFinite(fx.compThresholdDb, -18)));
    const ratio = Math.max(1.2, Math.min(12, parseFinite(fx.compRatio, 3)));
    this.compressor.threshold.setTargetAtTime(threshDb, t, 0.015);
    this.compressor.ratio.setTargetAtTime(ratio, t, 0.015);
    this.compBypassGain.gain.setTargetAtTime(compOn ? 0 : 1, t, 0.015);
    this.compActiveGain.gain.setTargetAtTime(compOn ? COMP_MAKEUP_GAIN : 0, t, 0.015);

    // Stereo convolution reverb
    const rawWetMix = parseFinite(fx.reverbMix, 0);
    const hasCustomPath = fx.reverbPreset !== 'custom' || Boolean(fx.customIrPath);
    const useReverb =
      enabled &&
      Boolean(fx.reverbPreset) &&
      fx.reverbPreset !== 'none' &&
      rawWetMix > 0.005 &&
      hasCustomPath;

    if (useReverb) {
      this._scheduleReverbIr(fx);
      this._applyReverbMixGains(fx);
    } else {
      this._cancelIrLoad();
      if (!enabled || !fx.reverbPreset || fx.reverbPreset === 'none' || !hasCustomPath) {
        this._clearReverbIr();
      } else {
        this.dryGain.gain.setTargetAtTime(1, t, 0.02);
        this.wetGain.gain.setTargetAtTime(0, t, 0.02);
      }
    }

    // FX output gain (pre-limiter) & monitor scale (post-limiter)
    const gainDb = enabled ? parseFinite(fx.gainDb, 0) : 0;
    const baseGain = Math.pow(10, gainDb / 20);
    const monitorScale = this.monitorMode === 'camera' ? 0 : this.monitorMode === 'both' ? 0.8 : 1;
    this.fxGain.gain.setTargetAtTime(baseGain, t, 0.015);
    this.masterGain.gain.setTargetAtTime(monitorScale, t, 0.015);
  }

  _updateVideoMuteState() {
    if (!this.videoEl) return;
    if (this.monitorMode === 'camera') {
      this.videoEl.muted = false;
      this.videoEl.volume = 1.0;
    } else if (this.monitorMode === 'both') {
      this.videoEl.muted = false;
      this.videoEl.volume = 0.72;
    } else {
      const bleed = Math.max(0, Math.min(0.5, (parseFinite(this.fx?.ambientBleedPct, 0)) / 100));
      if (bleed > 0.005) {
        this.videoEl.muted = false;
        this.videoEl.volume = bleed;
      } else {
        this.videoEl.muted = true;
        this.videoEl.volume = 0;
      }
    }
  }

  setMonitorMode(mode) {
    this.monitorMode = mode;
    this.applyFx(this.fx);
  }

  setOffsetMs(offsetMs) {
    this.offsetMs = parseFinite(offsetMs, 0);
    if (this.isPlaying && !this._videoBuffering) {
      this.resyncNow();
    }
  }

  setDriftPpm(ppm) {
    const val = parseFinite(ppm, 0);
    const clamped = Math.abs(val) < 0.01 ? 0 : Math.max(-500, Math.min(500, val));
    if (this.driftPpm === clamped) return;
    this.driftPpm = clamped;
    if (this.sourceNode && this.sourceNode.playbackRate) {
      this.sourceNode.playbackRate.value = this._getPlaybackRate();
    }
    if (this.isPlaying && !this._videoBuffering) {
      this.resyncNow();
    }
  }

  stopSource() {
    if (this.sourceNode) {
      const old = this.sourceNode;
      this.sourceNode = null;
      old.onended = null;
      try {
        old.stop();
        old.disconnect();
      } catch {}
    }
  }

  _expectedAudioTimeForVideo(videoTimeSec) {
    return (videoTimeSec - this.offsetMs / 1000) * this._getDriftFactor();
  }

  startSourceAtVideoTime(videoTimeSec) {
    this.stopSource();
    if (!this.audioBuffer || !this.ctx || this._disposed) return;
    const rate = this._getPlaybackRate();
    const audioTime = this._expectedAudioTimeForVideo(videoTimeSec);
    if (audioTime >= this.audioBuffer.duration) return;

    const src = this.ctx.createBufferSource();
    src.buffer = this.audioBuffer;
    if (src.playbackRate) {
      src.playbackRate.value = rate;
    }
    src.connect(this.inputNode);

    const now = this.ctx.currentTime;
    if (audioTime >= 0) {
      src.start(now, audioTime);
      this.audioStartCtxTime = now;
      this.audioStartTrackTime = audioTime;
    } else {
      const waitSec = (-audioTime) / rate;
      src.start(now + waitSec, 0);
      this.audioStartCtxTime = now + waitSec;
      this.audioStartTrackTime = 0;
    }
    src.onended = () => {
      if (this.sourceNode === src) {
        this.sourceNode = null;
      }
    };
    this.sourceNode = src;
  }

  async play() {
    const seq = ++this._playSeq;
    this.stopSource();
    const ctx = this.ensureContext();
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }
    if (seq !== this._playSeq || this._disposed) {
      return false;
    }
    this._updateVideoMuteState();
    this.applyFx(this.fx);
    try {
      await this.videoEl.play();
    } catch (err) {
      if (seq === this._playSeq) {
        this.isPlaying = false;
        this.stopSource();
      }
      throw err;
    }
    if (seq !== this._playSeq || this._disposed || this.videoEl.paused) {
      this.isPlaying = false;
      this.stopSource();
      return false;
    }
    this._videoBuffering = false;
    this.isPlaying = true;
    this.startSourceAtVideoTime(this.videoEl.currentTime);
    return true;
  }

  pause() {
    this._playSeq++;
    this.isPlaying = false;
    this._videoBuffering = false;
    if (this.videoEl && typeof this.videoEl.pause === 'function') {
      this.videoEl.pause();
    }
    this.stopSource();
  }

  resyncNow() {
    if (!this.isPlaying || this._videoBuffering) return;
    if (this.videoEl && (this.videoEl.paused || this.videoEl.ended)) {
      this.stopSource();
      return;
    }
    this.startSourceAtVideoTime(this.videoEl.currentTime);
  }

  checkDrift() {
    if (!this.isPlaying || !this.ctx || !this.audioBuffer || this._disposed) return;
    if (this._videoBuffering || this.videoEl.paused || this.videoEl.ended) {
      if (this.sourceNode) this.stopSource();
      return;
    }

    const rate = this._getPlaybackRate();
    const expectedAudioTime = this._expectedAudioTimeForVideo(this.videoEl.currentTime);

    // Positive-offset pre-wait region: prevent early runaway when <video> stalls or drifts
    if (expectedAudioTime < 0) {
      if (!this.sourceNode) {
        this.startSourceAtVideoTime(this.videoEl.currentTime);
        return;
      }
      const actualAudioTime = this.audioStartTrackTime + (this.ctx.currentTime - this.audioStartCtxTime) * rate;
      if (this.ctx.currentTime >= this.audioStartCtxTime || Math.abs(expectedAudioTime - actualAudioTime) > 0.045) {
        this.startSourceAtVideoTime(this.videoEl.currentTime);
      }
      return;
    }

    // Past end of guitar audio track: stop any lingering source
    if (expectedAudioTime >= this.audioBuffer.duration) {
      if (this.sourceNode) this.stopSource();
      return;
    }

    // Inside [0, duration): recover playback if sourceNode was cleared after seeking past end
    if (!this.sourceNode) {
      this.startSourceAtVideoTime(this.videoEl.currentTime);
      return;
    }

    const actualAudioTime = this.audioStartTrackTime + (this.ctx.currentTime - this.audioStartCtxTime) * rate;
    if (Math.abs(expectedAudioTime - actualAudioTime) > 0.045) {
      this.startSourceAtVideoTime(this.videoEl.currentTime);
    }
  }

  getMeterLevels() {
    if (!this.isPlaying || !this.analyserL || !this.analyserR) {
      return { left: 0, right: 0 };
    }
    this.analyserL.getFloatTimeDomainData(this.meterBufL);
    this.analyserR.getFloatTimeDomainData(this.meterBufR);
    let peakL = 0;
    let peakR = 0;
    for (let i = 0; i < this.meterBufL.length; i++) {
      const a = Math.abs(this.meterBufL[i]);
      const b = Math.abs(this.meterBufR[i]);
      if (a > peakL) peakL = a;
      if (b > peakR) peakR = b;
    }
    return {
      left: Math.min(100, Math.round(Math.pow(peakL, 0.55) * 100)),
      right: Math.min(100, Math.round(Math.pow(peakR, 0.55) * 100)),
    };
  }

  async dispose() {
    this._disposed = true;
    this._playSeq++;
    this._audioLoadSeq++;
    this.isPlaying = false;
    this._videoBuffering = false;
    this._cancelIrLoad();
    if (this._audioAbortController) {
      try { this._audioAbortController.abort(); } catch {}
      this._audioAbortController = null;
    }
    this.stopSource();
    this._unbindVideoEvents();
    this.irCache.clear();
    this.activeIrKey = null;
    this._activeIrPreset = null;
    this._hasValidIr = false;
    this.audioBuffer = null;
    this.loadedAudioUrl = null;
    this.loadedAudioVersion = null;

    const ctx = this.ctx;
    this.ctx = null;
    this.inputNode = null;
    this.hpf = null;
    this.hpfBypassGain = null;
    this.hpfActiveGain = null;
    this.postHpfSum = null;
    this.lpf = null;
    this.lpfBypassGain = null;
    this.lpfActiveGain = null;
    this.postLpfSum = null;
    this.eqLow = null;
    this.eqMid = null;
    this.eqHigh = null;
    this.compressor = null;
    this.compBypassGain = null;
    this.compActiveGain = null;
    this.postCompSum = null;
    this.dryGain = null;
    this.wetGain = null;
    this.convolver = null;
    this.fxGain = null;
    this.limiter = null;
    this.masterGain = null;
    this.splitter = null;
    this.analyserL = null;
    this.analyserR = null;

    if (ctx && typeof ctx.close === 'function' && ctx.state !== 'closed') {
      try {
        await ctx.close();
      } catch {}
    }
  }
}
