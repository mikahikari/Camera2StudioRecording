/**
 * HiDPI Canvas dual-track waveform alignment deck.
 * Top lane (Blue): iPhone Video reference audio anchored at t=0.
 * Bottom lane (Amber): Studio One Pro guitar audio shifted horizontally by offsetMs / 1000.
 */

export class WaveformDeck {
  constructor(canvas, { onSeek }) {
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

    this._bindEvents();
    this.resize();
  }

  _bindEvents() {
    window.addEventListener('resize', () => this.resize());
    const seekFromEvent = (ev) => {
      const rect = this.canvas.getBoundingClientRect();
      const x = Math.max(0, Math.min(rect.width, ev.clientX - rect.left));
      const { visibleStart, visibleSpan } = this._getWindow();
      const targetSec = Math.max(0, visibleStart + (x / Math.max(1, rect.width)) * visibleSpan);
      if (this.onSeek) this.onSeek(targetSec);
    };

    this.canvas.addEventListener('pointerdown', (ev) => {
      this.dragging = true;
      this.canvas.setPointerCapture(ev.pointerId);
      seekFromEvent(ev);
    });
    this.canvas.addEventListener('pointermove', (ev) => {
      if (!this.dragging) return;
      seekFromEvent(ev);
    });
    this.canvas.addEventListener('pointerup', (ev) => {
      this.dragging = false;
      try { this.canvas.releasePointerCapture(ev.pointerId); } catch {}
    });
  }

  resize() {
    const rect = this.canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(100, Math.floor(rect.width * dpr));
    const h = Math.max(80, Math.floor(rect.height * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    this.draw();
  }

  setData({ videoWaveform, audioWaveform }) {
    this.videoWaveform = videoWaveform || null;
    this.audioWaveform = audioWaveform || null;
    this.draw();
  }

  setOffsetMs(offsetMs) {
    this.offsetMs = Number(offsetMs) || 0;
    this.draw();
  }

  setZoom(zoom) {
    this.zoom = Math.max(1, Math.min(24, Number(zoom) || 1));
    this.draw();
  }

  setPlayhead(sec) {
    this.playheadSec = Math.max(0, Number(sec) || 0);
    this.draw();
  }

  setTrim(startSec, endSec, showTrim) {
    this.trimStartSec = Number(startSec) || 0;
    this.trimEndSec = endSec != null ? Number(endSec) : null;
    this.showTrim = Boolean(showTrim);
    this.draw();
  }

  _getTotalSpan() {
    const vDur = this.videoWaveform?.durationSec || 0;
    const aDur = this.audioWaveform?.durationSec || 0;
    const aEnd = aDur + Math.max(0, this.offsetMs / 1000);
    return Math.max(10, vDur, aEnd);
  }

  _getWindow() {
    const total = this._getTotalSpan();
    const visibleSpan = total / this.zoom;
    let visibleStart = 0;
    if (this.zoom > 1) {
      visibleStart = this.playheadSec - visibleSpan * 0.5;
      visibleStart = Math.max(0, Math.min(total - visibleSpan, visibleStart));
    }
    return { total, visibleStart, visibleSpan };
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
    const dpr = window.devicePixelRatio || 1;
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
    const targetTicks = 8;
    const rawStep = visibleSpan / targetTicks;
    const niceSteps = [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60];
    const step = niceSteps.find((s) => s >= rawStep) || 60;
    const firstTick = Math.ceil(visibleStart / step) * step;

    ctx.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx.fillStyle = '#8b909c';
    ctx.font = `${Math.round(11 * dpr)}px "Segoe UI", sans-serif`;
    ctx.textBaseline = 'middle';

    for (let t = firstTick; t <= visibleStart + visibleSpan; t += step) {
      const x = Math.round(((t - visibleStart) / visibleSpan) * w);
      ctx.beginPath();
      ctx.moveTo(x, rulerH - 5 * dpr);
      ctx.lineTo(x, h);
      ctx.stroke();

      const mm = Math.floor(t / 60);
      const ss = (t % 60).toFixed(step < 1 ? 1 : 0).padStart(step < 1 ? 4 : 2, '0');
      ctx.fillText(`${String(mm).padStart(2, '0')}:${ss}`, x + 4 * dpr, rulerH * 0.5);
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
    if (this.showTrim && this.trimEndSec != null && this.trimEndSec > this.trimStartSec) {
      const xIn = ((this.trimStartSec - visibleStart) / visibleSpan) * w;
      const xOut = ((this.trimEndSec - visibleStart) / visibleSpan) * w;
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
