/**
 * HiDPI Canvas dual-track waveform alignment deck.
 * Top lane (Blue): iPhone Video reference audio anchored at t=0.
 * Bottom lane (Amber): Studio One Pro guitar audio shifted horizontally by offsetMs / 1000.
 */

const NICE_TICK_STEPS = [
  0.05, 0.1, 0.25, 0.5,
  1, 2, 5, 10, 15, 30,
  60, 120, 300, 600, 900, 1800, 3600,
];

export class WaveformDeck {
  constructor(canvas, { onSeek } = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onSeek = onSeek;

    this.videoWaveform = null; // { durationSec, peaks: [] }
    this.audioWaveform = null; // { durationSec, peaks: [] }
    this.offsetMs = 0;
    this.playheadSec = 0;
    this.zoom = 1;
    this.viewStartSec = 0;
    this.trimStartSec = 0;
    this.trimEndSec = null;
    this.showTrim = false;
    this.dragging = false;
    this.panning = false;
    this._dragWindow = null;
    this._panState = null;

    this._bindEvents();
    this.resize();
  }

  _bindEvents() {
    this._onResize = () => this.resize();
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('resize', this._onResize);
    }

    const seekFromEvent = (ev, win = null) => {
      const rect = this.canvas.getBoundingClientRect();
      const width = Math.max(1, rect.width || 0);
      const x = Math.max(0, Math.min(width, ev.clientX - rect.left));
      const { visibleStart, visibleSpan } = win || this._dragWindow || this._getWindow();
      const targetSec = Math.max(0, visibleStart + (x / width) * visibleSpan);
      if (this.onSeek) this.onSeek(targetSec);
    };

    const stopPointerInteraction = (ev) => {
      this.dragging = false;
      this.panning = false;
      this._dragWindow = null;
      this._panState = null;
      if (ev && ev.pointerId != null && typeof this.canvas.releasePointerCapture === 'function') {
        try {
          this.canvas.releasePointerCapture(ev.pointerId);
        } catch {}
      }
    };

    this.canvas.addEventListener('pointerdown', (ev) => {
      if (ev.button != null && ev.button !== 0 && ev.button !== 1) return;
      const win = this._getWindow();
      const isPanGesture = this.zoom > 1 && (ev.button === 1 || Boolean(ev.shiftKey));
      if (ev.pointerId != null && typeof this.canvas.setPointerCapture === 'function') {
        try {
          this.canvas.setPointerCapture(ev.pointerId);
        } catch {}
      }
      if (isPanGesture) {
        this.panning = true;
        this.dragging = false;
        this._dragWindow = null;
        this._panState = {
          startClientX: ev.clientX,
          startViewSec: win.visibleStart,
          visibleSpan: win.visibleSpan,
        };
        return;
      }
      this.dragging = true;
      this.panning = false;
      this._dragWindow = { ...win };
      seekFromEvent(ev, this._dragWindow);
    });

    this.canvas.addEventListener('pointermove', (ev) => {
      if (this.panning && this._panState) {
        const rect = this.canvas.getBoundingClientRect();
        const width = Math.max(1, rect.width || 0);
        const dx = ev.clientX - this._panState.startClientX;
        const deltaSec = -(dx / width) * this._panState.visibleSpan;
        this.setViewStart(this._panState.startViewSec + deltaSec);
        return;
      }
      if (!this.dragging) return;
      seekFromEvent(ev, this._dragWindow);
    });

    this.canvas.addEventListener('pointerup', stopPointerInteraction);
    this.canvas.addEventListener('pointercancel', stopPointerInteraction);
    this.canvas.addEventListener('lostpointercapture', stopPointerInteraction);

    this.canvas.addEventListener(
      'wheel',
      (ev) => {
        if (this.zoom <= 1 && !ev.ctrlKey) return;
        if (typeof ev.preventDefault === 'function') ev.preventDefault();
        const rect = this.canvas.getBoundingClientRect();
        const width = Math.max(1, rect.width || 0);
        if (ev.ctrlKey) {
          const x = Math.max(0, Math.min(width, ev.clientX - rect.left));
          const anchorRatio = x / width;
          const { visibleStart, visibleSpan } = this._getWindow();
          const anchorSec = visibleStart + anchorRatio * visibleSpan;
          const factor = (ev.deltaY || 0) < 0 ? 1.25 : 0.8;
          this.setZoom(this.zoom * factor, { anchorSec, anchorRatio });
          return;
        }
        const delta = Math.abs(ev.deltaX || 0) > Math.abs(ev.deltaY || 0) ? (ev.deltaX || 0) : (ev.deltaY || 0);
        const { visibleSpan } = this._getWindow();
        const panSec = (delta / Math.max(200, width)) * visibleSpan * 0.6;
        this.setViewStart(this.viewStartSec + panSec);
      },
      { passive: false }
    );
  }

  destroy() {
    if (this._onResize && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('resize', this._onResize);
    }
  }

  resize() {
    const rect = this.canvas.getBoundingClientRect();
    const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
    const w = Math.max(100, Math.floor(rect.width * dpr));
    const h = Math.max(80, Math.floor(rect.height * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    this.draw();
  }

  setData({ videoWaveform, audioWaveform } = {}) {
    this.videoWaveform = videoWaveform || null;
    this.audioWaveform = audioWaveform || null;
    this.viewStartSec = this._clampViewStart(this.viewStartSec);
    this.draw();
  }

  setOffsetMs(offsetMs) {
    this.offsetMs = Number(offsetMs) || 0;
    this.viewStartSec = this._clampViewStart(this.viewStartSec);
    this.draw();
  }

  setZoom(zoom, options = null) {
    const nextZoom = Math.max(1, Math.min(24, Number(zoom) || 1));
    const total = this._getTotalSpan();
    const nextSpan = total / nextZoom;
    this.zoom = nextZoom;

    if (nextZoom <= 1) {
      this.viewStartSec = 0;
    } else {
      const anchorSec = options && Number.isFinite(options.anchorSec) ? options.anchorSec : this.playheadSec;
      const anchorRatio = options && Number.isFinite(options.anchorRatio) ? options.anchorRatio : 0.5;
      this.viewStartSec = this._clampViewStart(anchorSec - nextSpan * anchorRatio, total, nextSpan);
    }

    if (this.dragging) {
      this._dragWindow = { ...this._getWindow() };
    }
    this.draw();
  }

  setViewStart(sec) {
    this.viewStartSec = this._clampViewStart(sec);
    this.draw();
  }

  setPlayhead(sec) {
    this.playheadSec = Math.max(0, Number(sec) || 0);
    if (this.zoom > 1 && !this.dragging && !this.panning) {
      const total = this._getTotalSpan();
      const visibleSpan = total / this.zoom;
      const start = this._clampViewStart(this.viewStartSec, total, visibleSpan);
      const end = start + visibleSpan;
      if (this.playheadSec < start || this.playheadSec > end) {
        if (this.playheadSec > end && this.playheadSec <= end + visibleSpan * 0.25) {
          this.viewStartSec = this._clampViewStart(this.playheadSec - visibleSpan * 0.15, total, visibleSpan);
        } else {
          this.viewStartSec = this._clampViewStart(this.playheadSec - visibleSpan * 0.5, total, visibleSpan);
        }
      } else {
        this.viewStartSec = start;
      }
    }
    this.draw();
  }

  setTrim(startSec, endSec, showTrim) {
    this.trimStartSec = Math.max(0, Number(startSec) || 0);
    this.trimEndSec = endSec != null && Number.isFinite(Number(endSec)) ? Number(endSec) : null;
    this.showTrim = Boolean(showTrim);
    this.draw();
  }

  _getTotalSpan() {
    const vDur = Math.max(0, Number(this.videoWaveform?.durationSec) || 0);
    const aDur = Math.max(0, Number(this.audioWaveform?.durationSec) || 0);
    const aEnd = aDur > 0 ? Math.max(0, aDur + this.offsetMs / 1000) : 0;
    return Math.max(10, vDur, aEnd);
  }

  _clampViewStart(sec, total = this._getTotalSpan(), visibleSpan = total / this.zoom) {
    if (this.zoom <= 1) return 0;
    const maxStart = Math.max(0, total - visibleSpan);
    return Math.max(0, Math.min(maxStart, Number(sec) || 0));
  }

  _getWindow() {
    const total = this._getTotalSpan();
    const visibleSpan = total / this.zoom;
    if (this.zoom <= 1) {
      this.viewStartSec = 0;
      return { total, visibleStart: 0, visibleSpan };
    }
    const visibleStart = this._clampViewStart(this.viewStartSec, total, visibleSpan);
    this.viewStartSec = visibleStart;
    return { total, visibleStart, visibleSpan };
  }

  _chooseTickStep(visibleSpan, targetTicks = 8) {
    const rawStep = Math.max(0.05, visibleSpan / Math.max(1, targetTicks));
    const found = NICE_TICK_STEPS.find((s) => s >= rawStep);
    if (found) return found;
    return Math.ceil(rawStep / 1800) * 1800;
  }

  _formatRulerTime(sec, step) {
    const safeSec = Math.max(0, Number(sec) || 0);
    const decimals = step >= 1 ? 0 : Math.abs(step * 10 - Math.round(step * 10)) > 1e-6 ? 2 : 1;
    const scale = Math.pow(10, decimals);
    const totalUnits = Math.round(safeSec * scale);
    const unitsPerMin = 60 * scale;
    const mins = Math.floor(totalUnits / unitsPerMin);
    const remUnits = totalUnits % unitsPerMin;
    const wholeSec = Math.floor(remUnits / scale);
    const frac = remUnits % scale;
    const mm = String(mins).padStart(2, '0');
    const ss = String(wholeSec).padStart(2, '0');
    if (decimals === 0) return `${mm}:${ss}`;
    return `${mm}:${ss}.${String(frac).padStart(decimals, '0')}`;
  }

  _drawLane(wf, { offsetSec, topY, laneH, color, dimColor, visibleStart, visibleSpan, width }) {
    const ctx = this.ctx;
    const midY = topY + laneH / 2;

    // Baseline
    ctx.strokeStyle = 'rgba(255,255,255,0.06)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, midY);
    ctx.lineTo(width, midY);
    ctx.stroke();

    if (!wf || !wf.peaks || wf.peaks.length === 0 || !wf.durationSec) return;

    const peaks = wf.peaks;
    const dur = wf.durationSec;
    const trackX0 = ((offsetSec - visibleStart) / visibleSpan) * width;
    const trackX1 = ((offsetSec + dur - visibleStart) / visibleSpan) * width;

    // Subtle track body highlight
    const clampX0 = Math.max(0, trackX0);
    const clampX1 = Math.min(width, trackX1);
    if (clampX1 > clampX0) {
      ctx.fillStyle = dimColor;
      ctx.fillRect(clampX0, topY + 2, clampX1 - clampX0, laneH - 4);
    }

    ctx.fillStyle = color;
    const pxStart = Math.max(0, Math.floor(clampX0));
    const pxEnd = Math.min(width, Math.ceil(clampX1));
    const maxAmp = laneH * 0.43;

    for (let x = pxStart; x < pxEnd; x++) {
      const t0 = visibleStart + (x / width) * visibleSpan - offsetSec;
      const t1 = visibleStart + ((x + 1) / width) * visibleSpan - offsetSec;
      const i0 = Math.max(0, Math.floor((t0 / dur) * peaks.length));
      const i1 = Math.min(peaks.length - 1, Math.ceil((t1 / dur) * peaks.length));
      let p = 0;
      for (let i = i0; i <= i1; i++) {
        if (peaks[i] > p) p = peaks[i];
      }
      const barH = Math.max(1, p * maxAmp);
      ctx.fillRect(x, midY - barH, 1, barH * 2);
    }
  }

  draw() {
    const ctx = this.ctx;
    const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
    const w = this.canvas.width;
    const h = this.canvas.height;
    ctx.clearRect(0, 0, w, h);

    const rulerH = Math.round(22 * dpr);
    const bodyH = h - rulerH;
    const laneH = Math.floor(bodyH / 2);
    const { visibleStart, visibleSpan } = this._getWindow();

    // Ruler background
    ctx.fillStyle = '#13151a';
    ctx.fillRect(0, 0, w, rulerH);

    // Time ticks
    const step = this._chooseTickStep(visibleSpan, 8);
    const firstIdx = Math.ceil(visibleStart / step - 1e-9);
    const endTime = visibleStart + visibleSpan + step * 1e-6;

    ctx.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx.fillStyle = '#8b909c';
    ctx.font = `${Math.round(11 * dpr)}px "Segoe UI", sans-serif`;
    ctx.textBaseline = 'middle';

    for (let idx = firstIdx; ; idx++) {
      const t = idx * step;
      if (t > endTime) break;
      const x = Math.round(((t - visibleStart) / visibleSpan) * w);
      ctx.beginPath();
      ctx.moveTo(x, rulerH - 5 * dpr);
      ctx.lineTo(x, h);
      ctx.stroke();

      const label = this._formatRulerTime(t, step);
      ctx.fillText(label, x + 4 * dpr, rulerH * 0.5);
    }

    // Lane divider
    ctx.strokeStyle = 'rgba(255,255,255,0.09)';
    ctx.lineWidth = dpr;
    ctx.beginPath();
    ctx.moveTo(0, rulerH + laneH);
    ctx.lineTo(w, rulerH + laneH);
    ctx.stroke();

    // Top lane: iPhone video reference audio
    this._drawLane(this.videoWaveform, {
      offsetSec: 0,
      topY: rulerH,
      laneH,
      color: '#5b9cf5',
      dimColor: 'rgba(91, 156, 245, 0.08)',
      visibleStart,
      visibleSpan,
      width: w,
    });

    // Bottom lane: Studio One guitar audio shifted by offsetMs
    this._drawLane(this.audioWaveform, {
      offsetSec: this.offsetMs / 1000,
      topY: rulerH + laneH,
      laneH,
      color: '#e5933a',
      dimColor: 'rgba(229, 147, 58, 0.09)',
      visibleStart,
      visibleSpan,
      width: w,
    });

    // Optional trim shading
    const effectiveTrimEnd = this.trimEndSec != null ? this.trimEndSec : this.videoWaveform?.durationSec || null;
    if (this.showTrim && effectiveTrimEnd != null && effectiveTrimEnd > this.trimStartSec) {
      const xIn = ((this.trimStartSec - visibleStart) / visibleSpan) * w;
      const xOut = ((effectiveTrimEnd - visibleStart) / visibleSpan) * w;
      ctx.fillStyle = 'rgba(0, 0, 0, 0.48)';
      if (xIn > 0) ctx.fillRect(0, rulerH, Math.min(w, xIn), bodyH);
      if (xOut < w) ctx.fillRect(Math.max(0, xOut), rulerH, w - Math.max(0, xOut), bodyH);
    }

    // Playhead
    const px = ((this.playheadSec - visibleStart) / visibleSpan) * w;
    if (px >= 0 && px <= w) {
      ctx.strokeStyle = '#f3f1ec';
      ctx.lineWidth = Math.max(1.5, 1.5 * dpr);
      ctx.beginPath();
      ctx.moveTo(px, 0);
      ctx.lineTo(px, h);
      ctx.stroke();
    }
  }
}
