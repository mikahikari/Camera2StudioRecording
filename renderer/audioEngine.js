/**
 * Real-time Web Audio API playback & FX audition engine synchronized tightly with HTML5 <video>.
 * Mirrors the exact FFmpeg offline processing chain:
 *   HPF -> LPF -> 3-Band EQ -> DynamicsCompressor -> Dry/Wet Stereo Convolution Reverb -> Master Gain -> Peak Meter.
 */

export class SyncAudioEngine {
  constructor(videoEl) {
    this.videoEl = videoEl;
    this.ctx = null;
    this.audioBuffer = null;
    this.loadedAudioUrl = null;
    this.sourceNode = null;

    // Nodes
    this.hpf = null;
    this.lpf = null;
    this.eqLow = null;
    this.eqMid = null;
    this.eqHigh = null;
    this.compressor = null;
    this.compBypassGain = null;
    this.compActiveGain = null;
    this.dryGain = null;
    this.wetGain = null;
    this.convolver = null;
    this.masterGain = null;
    this.analyserL = null;
    this.analyserR = null;
    this.splitter = null;
    this.meterBufL = new Float32Array(256);
    this.meterBufR = new Float32Array(256);

    this.offsetMs = 0;
    this.monitorMode = 'guitar'; // 'guitar' | 'camera' | 'both'
    this.fx = { enabled: false };
    this.irCache = new Map();
    this.activeIrKey = null;
    this.isPlaying = false;
    this.audioStartCtxTime = 0;
    this.audioStartTrackTime = 0;
    this.mediaBaseUrl = '';
    this.mediaToken = '';
  }

  setMediaAuth(baseUrl, token) {
    this.mediaBaseUrl = baseUrl;
    this.mediaToken = token;
  }

  ensureContext() {
    if (this.ctx) return this.ctx;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    this.ctx = new AudioCtx({ sampleRate: 48000 });

    this.hpf = this.ctx.createBiquadFilter();
    this.hpf.type = 'highpass';
    this.hpf.frequency.value = 20;

    this.lpf = this.ctx.createBiquadFilter();
    this.lpf.type = 'lowpass';
    this.lpf.frequency.value = 20000;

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

    this.compBypassGain = this.ctx.createGain();
    this.compActiveGain = this.ctx.createGain();
    this.postCompSum = this.ctx.createGain();

    this.dryGain = this.ctx.createGain();
    this.wetGain = this.ctx.createGain();
    this.convolver = this.ctx.createConvolver();
    this.convolver.normalize = false;

    this.masterGain = this.ctx.createGain();
    this.splitter = this.ctx.createChannelSplitter(2);
    this.analyserL = this.ctx.createAnalyser();
    this.analyserR = this.ctx.createAnalyser();
    this.analyserL.fftSize = 256;
    this.analyserR.fftSize = 256;

    // Chain: HPF -> LPF -> Low -> Mid -> High -> [Bypass / Comp] -> postCompSum
    this.hpf.connect(this.lpf);
    this.lpf.connect(this.eqLow);
    this.eqLow.connect(this.eqMid);
    this.eqMid.connect(this.eqHigh);

    this.eqHigh.connect(this.compBypassGain);
    this.eqHigh.connect(this.compressor);
    this.compressor.connect(this.compActiveGain);

    this.compBypassGain.connect(this.postCompSum);
    this.compActiveGain.connect(this.postCompSum);

    // Parallel Dry + Convolution Reverb Wet
    this.postCompSum.connect(this.dryGain);
    this.postCompSum.connect(this.convolver);
    this.convolver.connect(this.wetGain);

    this.dryGain.connect(this.masterGain);
    this.wetGain.connect(this.masterGain);

    this.masterGain.connect(this.ctx.destination);
    this.masterGain.connect(this.splitter);
    this.splitter.connect(this.analyserL, 0);
    this.splitter.connect(this.analyserR, 1);

    this.applyFx(this.fx);
    return this.ctx;
  }

  async loadAudioUrl(url) {
    if (!url) {
      this.stopSource();
      this.audioBuffer = null;
      this.loadedAudioUrl = null;
      return;
    }
    if (this.loadedAudioUrl === url && this.audioBuffer) return;
    const ctx = this.ensureContext();
    const res = await fetch(url);
    if (!res.ok) throw new Error(`加载音频失败: HTTP ${res.status}`);
    const arrBuf = await res.arrayBuffer();
    this.audioBuffer = await ctx.decodeAudioData(arrBuf);
    this.loadedAudioUrl = url;
    if (this.isPlaying) {
      this.resyncNow();
    }
  }

  async ensureReverbIr(fx) {
    if (!fx || !fx.enabled || !fx.reverbPreset || fx.reverbPreset === 'none') {
      this.activeIrKey = null;
      return;
    }
    const key = `${fx.reverbPreset}|${fx.reverbDecay}|${fx.preDelayMs}|${fx.customIrPath || ''}`;
    if (this.activeIrKey === key) return;

    const ctx = this.ensureContext();
    if (this.irCache.has(key)) {
      this.convolver.buffer = this.irCache.get(key);
      this.activeIrKey = key;
      return;
    }

    const params = new URLSearchParams({
      token: this.mediaToken,
      preset: fx.reverbPreset,
      decay: String(fx.reverbDecay ?? 1.8),
      preDelay: String(fx.preDelayMs ?? 14),
    });
    if (fx.customIrPath) params.set('customPath', fx.customIrPath);

    try {
      const res = await fetch(`${this.mediaBaseUrl}/reverb-ir?${params.toString()}`);
      if (!res.ok) return;
      const arr = await res.arrayBuffer();
      const decoded = await ctx.decodeAudioData(arr);
      this.irCache.set(key, decoded);
      this.convolver.buffer = decoded;
      this.activeIrKey = key;
    } catch {
      // Non-fatal fallback to dry
    }
  }

  applyFx(fx = {}) {
    this.fx = { ...fx };
    this._updateVideoMuteState();
    if (!this.ctx) return;

    const t = this.ctx.currentTime;
    const enabled = Boolean(fx.enabled);

    this.hpf.frequency.setTargetAtTime(enabled ? Math.max(20, Number(fx.highPassHz) || 20) : 20, t, 0.015);
    this.lpf.frequency.setTargetAtTime(enabled ? Math.min(20000, Number(fx.lowPassHz) || 20000) : 20000, t, 0.015);
    this.eqLow.gain.setTargetAtTime(enabled ? Number(fx.lowGainDb) || 0 : 0, t, 0.015);
    this.eqMid.gain.setTargetAtTime(enabled ? Number(fx.midGainDb) || 0 : 0, t, 0.015);
    this.eqHigh.gain.setTargetAtTime(enabled ? Number(fx.highGainDb) || 0 : 0, t, 0.015);

    const compOn = enabled && Boolean(fx.compEnabled);
    this.compressor.threshold.setTargetAtTime(Number(fx.compThresholdDb) || -18, t, 0.015);
    this.compressor.ratio.setTargetAtTime(Number(fx.compRatio) || 3, t, 0.015);
    this.compBypassGain.gain.setTargetAtTime(compOn ? 0 : 1, t, 0.015);
    this.compActiveGain.gain.setTargetAtTime(compOn ? 1 : 0, t, 0.015);

    const useReverb = enabled && fx.reverbPreset && fx.reverbPreset !== 'none' && (Number(fx.reverbMix) || 0) > 0.005;
    if (useReverb) {
      this.ensureReverbIr(fx);
      const wetMix = Math.max(0, Math.min(0.85, Number(fx.reverbMix) || 0.22));
      this.dryGain.gain.setTargetAtTime(Math.cos(wetMix * Math.PI * 0.5), t, 0.02);
      this.wetGain.gain.setTargetAtTime(Math.sin(wetMix * Math.PI * 0.5) * 1.15, t, 0.02);
    } else {
      this.dryGain.gain.setTargetAtTime(1, t, 0.02);
      this.wetGain.gain.setTargetAtTime(0, t, 0.02);
    }

    const gainDb = enabled ? Number(fx.gainDb) || 0 : 0;
    const baseGain = Math.pow(10, gainDb / 20);
    const monitorScale = this.monitorMode === 'camera' ? 0 : this.monitorMode === 'both' ? 0.8 : 1;
    this.masterGain.gain.setTargetAtTime(baseGain * monitorScale, t, 0.015);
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
      const bleed = Math.max(0, Math.min(0.5, (Number(this.fx?.ambientBleedPct) || 0) / 100));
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
    this.offsetMs = Number(offsetMs) || 0;
    if (this.isPlaying) {
      this.resyncNow();
    }
  }

  stopSource() {
    if (this.sourceNode) {
      try {
        this.sourceNode.stop();
        this.sourceNode.disconnect();
      } catch {}
      this.sourceNode = null;
    }
  }

  startSourceAtVideoTime(videoTimeSec) {
    this.stopSource();
    if (!this.audioBuffer || !this.ctx) return;
    const audioTime = videoTimeSec - this.offsetMs / 1000;
    if (audioTime >= this.audioBuffer.duration) return;

    const src = this.ctx.createBufferSource();
    src.buffer = this.audioBuffer;
    src.connect(this.hpf);

    const now = this.ctx.currentTime;
    if (audioTime >= 0) {
      src.start(now, audioTime);
      this.audioStartCtxTime = now;
      this.audioStartTrackTime = audioTime;
    } else {
      const waitSec = -audioTime;
      src.start(now + waitSec, 0);
      this.audioStartCtxTime = now + waitSec;
      this.audioStartTrackTime = 0;
    }
    this.sourceNode = src;
  }

  async play() {
    const ctx = this.ensureContext();
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }
    this._updateVideoMuteState();
    this.applyFx(this.fx);
    this.isPlaying = true;
    await this.videoEl.play();
    this.startSourceAtVideoTime(this.videoEl.currentTime);
  }

  pause() {
    this.isPlaying = false;
    this.videoEl.pause();
    this.stopSource();
  }

  resyncNow() {
    if (!this.isPlaying) return;
    this.startSourceAtVideoTime(this.videoEl.currentTime);
  }

  checkDrift() {
    if (!this.isPlaying || !this.sourceNode || !this.ctx || !this.audioBuffer) return;
    const expectedAudioTime = this.videoEl.currentTime - this.offsetMs / 1000;
    if (expectedAudioTime < 0 || expectedAudioTime >= this.audioBuffer.duration) return;
    const actualAudioTime = this.audioStartTrackTime + (this.ctx.currentTime - this.audioStartCtxTime);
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
}
