/**
 * High-precision two-stage audio alignment engine designed specifically for
 * Electric Guitar (Amp -> Attenuator -> Audio Interface -> Studio One Pro)
 * synced against iPhone video camera reference audio.
 *
 * Sign convention (locked across entire app):
 *   videoTimeSec = audioTimeSec + offsetMs / 1000
 *   - offsetMs > 0: video started EARLIER than Studio One audio (audio must be delayed by +offsetMs)
 *   - offsetMs < 0: Studio One audio started EARLIER than video (audio must be trimmed by |offsetMs|)
 */

function nextPow2(n) {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

/**
 * In-place iterative Cooley-Tukey Radix-2 FFT on Float64Arrays (real, imag).
 * inverse = false -> forward FFT; inverse = true -> inverse FFT (scaled by 1/N).
 */
function fftRadix2(re, im, inverse = false) {
  const n = re.length;
  if (n <= 1) return;

  // Bit-reversal permutation
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) {
      j ^= bit;
    }
    j ^= bit;
    if (i < j) {
      let tmp = re[i]; re[i] = re[j]; re[j] = tmp;
      tmp = im[i]; im[i] = im[j]; im[j] = tmp;
    }
  }

  const sign = inverse ? 1 : -1;
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const angle = (sign * 2 * Math.PI) / len;
    const wStepRe = Math.cos(angle);
    const wStepIm = Math.sin(angle);

    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      for (let j = 0; j < half; j++) {
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + half] * wRe - im[i + j + half] * wIm;
        const vIm = re[i + j + half] * wIm + im[i + j + half] * wRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;

        const nextWRe = wRe * wStepRe - wIm * wStepIm;
        wIm = wRe * wStepIm + wIm * wStepRe;
        wRe = nextWRe;
      }
    }
  }

  if (inverse) {
    const invN = 1 / n;
    for (let i = 0; i < n; i++) {
      re[i] *= invN;
      im[i] *= invN;
    }
  }
}

/**
 * Simple 1st-order high-pass filter to strip low-frequency room rumble/HVAC hum
 * from iPhone reference audio while keeping guitar body and pick transients sharp.
 */
function highPassFilter(samples, sampleRate, cutoffHz = 180) {
  const rc = 1 / (2 * Math.PI * cutoffHz);
  const dt = 1 / sampleRate;
  const alpha = rc / (rc + dt);
  const out = new Float32Array(samples.length);
  let prevY = 0;
  let prevX = 0;
  for (let i = 0; i < samples.length; i++) {
    const x = samples[i];
    const y = alpha * (prevY + x - prevX);
    out[i] = y;
    prevY = y;
    prevX = x;
  }
  return out;
}

/**
 * Builds a hybrid log-energy + positive onset-flux envelope at `envRate` Hz.
 * Highly resilient to amp distortion, cabinet EQ, attenuator compression, and room reverb.
 */
function buildOnsetEnvelope(samples, sampleRate, envRate = 500) {
  const filtered = highPassFilter(samples, sampleRate, 180);
  const hop = Math.max(1, Math.round(sampleRate / envRate));
  const win = Math.max(hop, hop * 2);
  const numFrames = Math.max(1, Math.floor((filtered.length - win) / hop) + 1);
  const logEnergy = new Float64Array(numFrames);

  // Peak-normalize input so quiet iPhone room bleed & hot Studio One WAV are on equal footing
  let maxAbs = 0;
  for (let i = 0; i < filtered.length; i++) {
    const a = Math.abs(filtered[i]);
    if (a > maxAbs) maxAbs = a;
  }
  const scale = maxAbs > 1e-7 ? 1 / maxAbs : 1;

  for (let f = 0; f < numFrames; f++) {
    const start = f * hop;
    const end = Math.min(filtered.length, start + win);
    let sumSq = 0;
    for (let i = start; i < end; i++) {
      const s = filtered[i] * scale;
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, end - start));
    logEnergy[f] = Math.log1p(25 * rms);
  }

  // Positive onset novelty curve (pick attacks) + local energy contrast (immune to global silence-padding boxcar bias)
  const onset = new Float64Array(numFrames);
  const localContrast = new Float64Array(numFrames);
  const halfWin = Math.max(4, Math.round(0.08 * (sampleRate / hop))); // ±80 ms local baseline

  // Prefix sum for O(N) local moving average
  const prefix = new Float64Array(numFrames + 1);
  for (let f = 0; f < numFrames; f++) prefix[f + 1] = prefix[f] + logEnergy[f];

  let meanOnset = 0;
  let meanContrast = 0;
  for (let f = 0; f < numFrames; f++) {
    if (f > 0) {
      const diff = logEnergy[f] - logEnergy[f - 1];
      onset[f] = diff > 0 ? diff : 0;
    }
    const lo = Math.max(0, f - halfWin);
    const hi = Math.min(numFrames, f + halfWin + 1);
    const localAvg = (prefix[hi] - prefix[lo]) / Math.max(1, hi - lo);
    const c = logEnergy[f] - localAvg;
    localContrast[f] = c > 0 ? c : 0;
    meanOnset += onset[f];
    meanContrast += localContrast[f];
  }
  meanOnset /= numFrames;
  meanContrast /= numFrames;

  let varOnset = 0;
  let varContrast = 0;
  for (let f = 0; f < numFrames; f++) {
    const d1 = onset[f] - meanOnset;
    const d2 = localContrast[f] - meanContrast;
    varOnset += d1 * d1;
    varContrast += d2 * d2;
  }
  const stdOnset = Math.sqrt(varOnset / numFrames) || 1;
  const stdContrast = Math.sqrt(varContrast / numFrames) || 1;

  const hybrid = new Float64Array(numFrames);
  for (let f = 0; f < numFrames; f++) {
    const zOnset = (onset[f] - meanOnset) / stdOnset;
    const zContrast = (localContrast[f] - meanContrast) / stdContrast;
    hybrid[f] = 0.78 * zOnset + 0.22 * zContrast;
  }

  return {
    envelope: hybrid,
    actualEnvRate: sampleRate / hop,
  };
}

/**
 * FFT cross-correlation R[k] = sum_n v[n] * a[n - k].
 * Returns { bestLag, subSampleLag, confidence, peakValue, topPeaks }.
 * If gccPhat = true, applies PHAT spectral whitening (sharp sub-ms peak for coherent acoustics).
 */
function crossCorrelate(vArr, aArr, { maxLagSamples = null, gccPhat = false, exclusionRadius = 40 } = {}) {
  const lenV = vArr.length;
  const lenA = aArr.length;
  const n = nextPow2(lenV + lenA - 1);

  const vRe = new Float64Array(n);
  const vIm = new Float64Array(n);
  const aRe = new Float64Array(n);
  const aIm = new Float64Array(n);

  let meanV = 0;
  for (let i = 0; i < lenV; i++) meanV += vArr[i];
  meanV /= Math.max(1, lenV);
  for (let i = 0; i < lenV; i++) vRe[i] = vArr[i] - meanV;

  let meanA = 0;
  for (let i = 0; i < lenA; i++) meanA += aArr[i];
  meanA /= Math.max(1, lenA);
  for (let i = 0; i < lenA; i++) aRe[i] = aArr[i] - meanA;

  fftRadix2(vRe, vIm, false);
  fftRadix2(aRe, aIm, false);

  const cRe = new Float64Array(n);
  const cIm = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    // V * conj(A)
    let re = vRe[i] * aRe[i] + vIm[i] * aIm[i];
    let im = vIm[i] * aRe[i] - vRe[i] * aIm[i];
    if (gccPhat) {
      const mag = Math.hypot(re, im);
      if (mag > 1e-12) {
        re /= mag;
        im /= mag;
      } else {
        re = 0;
        im = 0;
      }
    }
    cRe[i] = re;
    cIm[i] = im;
  }

  fftRadix2(cRe, cIm, true);

  // Valid lag range: -(lenA - 1) .. +(lenV - 1)
  const minLag = Math.max(-(lenA - 1), maxLagSamples != null ? -maxLagSamples : -(lenA - 1));
  const maxLag = Math.min(lenV - 1, maxLagSamples != null ? maxLagSamples : lenV - 1);

  const sampleAtLag = (lag) => {
    const idx = lag >= 0 ? lag : n + lag;
    return cRe[idx];
  };

  let bestLag = 0;
  let bestVal = -Infinity;
  let sum = 0;
  let sumSq = 0;
  let count = 0;

  for (let lag = minLag; lag <= maxLag; lag++) {
    const val = sampleAtLag(lag);
    sum += val;
    sumSq += val * val;
    count++;
    if (val > bestVal) {
      bestVal = val;
      bestLag = lag;
    }
  }

  const mean = sum / Math.max(1, count);
  const std = Math.sqrt(Math.max(1e-18, sumSq / Math.max(1, count) - mean * mean));

  // Parabolic interpolation around bestLag for sub-sample precision
  let subSampleLag = bestLag;
  if (bestLag > minLag && bestLag < maxLag) {
    const yL = sampleAtLag(bestLag - 1);
    const yC = bestVal;
    const yR = sampleAtLag(bestLag + 1);
    const denom = yL - 2 * yC + yR;
    if (Math.abs(denom) > 1e-12) {
      const delta = Math.max(-0.5, Math.min(0.5, 0.5 * (yL - yR) / denom));
      subSampleLag = bestLag + delta;
    }
  }

  // Collect Top-K distinct peaks separated by at least exclusionRadius
  const topPeaks = [];
  const kPeaks = 4;
  for (let k = 0; k < kPeaks; k++) {
    let candLag = null;
    let candVal = -Infinity;
    for (let lag = minLag; lag <= maxLag; lag++) {
      if (topPeaks.some((p) => Math.abs(lag - p.bestLag) <= exclusionRadius)) continue;
      const val = sampleAtLag(lag);
      if (val > candVal) {
        candVal = val;
        candLag = lag;
      }
    }
    if (candLag === null) break;
    let subLag = candLag;
    if (candLag > minLag && candLag < maxLag) {
      const yL = sampleAtLag(candLag - 1);
      const yC = candVal;
      const yR = sampleAtLag(candLag + 1);
      const denom = yL - 2 * yC + yR;
      if (Math.abs(denom) > 1e-12) {
        const delta = Math.max(-0.5, Math.min(0.5, (0.5 * (yL - yR)) / denom));
        subLag = candLag + delta;
      }
    }
    topPeaks.push({
      bestLag: candLag,
      lag: subLag,
      value: candVal,
      zScore: (candVal - mean) / std,
    });
  }

  const secondVal = topPeaks.length > 1 ? topPeaks[1].value : mean;
  const zScore = (bestVal - mean) / std;
  const peakRatio = secondVal > mean ? (bestVal - mean) / Math.max(1e-12, secondVal - mean) : zScore;

  return {
    bestLag,
    subSampleLag,
    peakValue: bestVal,
    zScore,
    peakRatio,
    topPeaks,
  };
}

/**
 * Picks the highest-energy active sub-window (up to windowSec seconds) inside the overlapping region
 * so Stage 2 fine alignment uses actual playing passages instead of silent intro/outro.
 */
function selectActiveOverlapWindow(videoPcm, audioPcm, sampleRate, coarseOffsetMs, windowSec = 10) {
  const shiftSamples = Math.round((coarseOffsetMs / 1000) * sampleRate);
  // Overlap in audio coordinates: u >= 0, u < audioLen, u + shift >= 0, u + shift < videoLen
  const overlapStartA = Math.max(0, -shiftSamples);
  const overlapEndA = Math.min(audioPcm.length, videoPcm.length - shiftSamples);
  const overlapLen = overlapEndA - overlapStartA;
  if (overlapLen < sampleRate * 0.5) {
    return null;
  }

  const targetLen = Math.min(overlapLen, Math.round(windowSec * sampleRate));
  const step = Math.round(sampleRate * 0.5);
  let bestStartA = overlapStartA;
  let bestEnergy = -1;

  for (let s = overlapStartA; s <= overlapEndA - targetLen; s += step) {
    let e = 0;
    const stride = 8;
    for (let i = s; i < s + targetLen; i += stride) {
      const x = audioPcm[i];
      e += x * x;
    }
    if (e > bestEnergy) {
      bestEnergy = e;
      bestStartA = s;
    }
  }

  // Pad video slice slightly on both sides (±250ms) so fine correlation can search cleanly
  const padSamples = Math.round(0.25 * sampleRate);
  const vCenterStart = bestStartA + shiftSamples;
  const vStart = Math.max(0, vCenterStart - padSamples);
  const vEnd = Math.min(videoPcm.length, vCenterStart + targetLen + padSamples);
  const aStart = bestStartA;
  const aEnd = bestStartA + targetLen;

  return {
    vSlice: videoPcm.subarray(vStart, vEnd),
    aSlice: audioPcm.subarray(aStart, aEnd),
    baseOffsetSamples: vStart - aStart, // When slice lag == 0, vStart aligns with aStart
  };
}

/**
 * Full two-stage audio-video alignment.
 * @param {Float32Array} videoPcm - 16 kHz mono PCM extracted from iPhone video
 * @param {Float32Array} audioPcm - 16 kHz mono PCM extracted from Studio One Pro WAV
 * @param {object} options
 * @returns {object} { offsetMs, coarseOffsetMs, confidence, zScore, peakRatio, method, reliability }
 */
function alignAudioTracks(videoPcm, audioPcm, options = {}) {
  const sampleRate = options.sampleRate || 16000;
  const maxOffsetSec = options.maxOffsetSec || 120;

  if (!videoPcm || videoPcm.length < sampleRate * 0.25) {
    throw new Error('视频参考音轨过短或无有效音频，无法自动对齐');
  }
  if (!audioPcm || audioPcm.length < sampleRate * 0.25) {
    throw new Error('Studio One 音频轨过短或为空，无法自动对齐');
  }

  // Stage 1: Wide-range hybrid onset envelope correlation (500 Hz -> 2 ms grid)
  const envV = buildOnsetEnvelope(videoPcm, sampleRate, 500);
  const envA = buildOnsetEnvelope(audioPcm, sampleRate, 500);
  const maxLagEnv = Math.round(maxOffsetSec * envV.actualEnvRate);

  const coarse = crossCorrelate(envV.envelope, envA.envelope, {
    maxLagSamples: maxLagEnv,
    gccPhat: false,
    exclusionRadius: Math.round(0.18 * envV.actualEnvRate),
  });

  const coarseOffsetMs = (coarse.subSampleLag / envV.actualEnvRate) * 1000;
  let finalOffsetMs = coarseOffsetMs;
  let method = 'onset_envelope_coarse';
  let fineZScore = coarse.zScore;
  let bestPeakRatio = coarse.peakRatio;
  let bestCandidateRankScore = coarse.zScore * Math.min(3, Math.max(1, coarse.peakRatio));

  // Stage 2: Sub-millisecond fine refinement evaluating top coarse candidates
  // (also resolves repeating guitar riffs where Stage 1 has multiple competing peaks!)
  const candidates = (coarse.topPeaks && coarse.topPeaks.length > 0 ? coarse.topPeaks : [{ lag: coarse.subSampleLag, zScore: coarse.zScore }]).slice(0, 3);

  for (const cand of candidates) {
    const candCoarseMs = (cand.lag / envV.actualEnvRate) * 1000;
    const active = selectActiveOverlapWindow(videoPcm, audioPcm, sampleRate, candCoarseMs, 10);
    if (!active || active.vSlice.length <= sampleRate * 0.5 || active.aSlice.length <= sampleRate * 0.5) {
      continue;
    }

    const searchRadiusMs = 120;
    const expectedSliceLagSamples = Math.round((candCoarseMs / 1000) * sampleRate) - active.baseOffsetSamples;

    let candOffsetMs = candCoarseMs;
    let candMethod = 'onset_envelope_coarse';
    let candZ = cand.zScore || coarse.zScore;
    let candRatio = coarse.peakRatio;

    // 2A: Fine 4000 Hz onset envelope refinement (0.25 ms grid, distortion-immune)
    const fineEnvV = buildOnsetEnvelope(active.vSlice, sampleRate, 4000);
    const fineEnvA = buildOnsetEnvelope(active.aSlice, sampleRate, 4000);
    const envCorr = crossCorrelate(fineEnvV.envelope, fineEnvA.envelope, {
      maxLagSamples: Math.round(0.45 * fineEnvV.actualEnvRate),
      gccPhat: false,
      exclusionRadius: Math.round(0.03 * fineEnvV.actualEnvRate),
    });
    const envOffsetSamples = active.baseOffsetSamples + (envCorr.subSampleLag / fineEnvV.actualEnvRate) * sampleRate;
    const envOffsetMs = (envOffsetSamples / sampleRate) * 1000;

    if (Math.abs(envOffsetMs - candCoarseMs) <= searchRadiusMs && envCorr.zScore >= 4.0) {
      candOffsetMs = envOffsetMs;
      candMethod = 'onset_envelope_fine_4khz';
      candZ = Math.max(candZ, envCorr.zScore);
      candRatio = Math.max(candRatio, envCorr.peakRatio);
    }

    // 2B: Full-rate 16 kHz GCC-PHAT refinement (0.0625 ms grid — locks onto true acoustic phase when present)
    const hpV = highPassFilter(active.vSlice, sampleRate, 200);
    const hpA = highPassFilter(active.aSlice, sampleRate, 200);
    const phatCorr = crossCorrelate(hpV, hpA, {
      maxLagSamples: Math.round(0.45 * sampleRate),
      gccPhat: true,
      exclusionRadius: Math.round(0.015 * sampleRate),
    });
    const phatOffsetSamples = active.baseOffsetSamples + phatCorr.subSampleLag;
    const phatOffsetMs = (phatOffsetSamples / sampleRate) * 1000;

    const deltaFromBase = Math.abs(phatOffsetMs - candOffsetMs);
    if (
      deltaFromBase <= 45 &&
      phatCorr.zScore >= 7.5 &&
      phatCorr.peakRatio >= 1.35 &&
      Math.abs(phatCorr.bestLag - expectedSliceLagSamples) <= Math.round(0.12 * sampleRate)
    ) {
      candOffsetMs = phatOffsetMs;
      candMethod = 'gcc_phat_16khz';
      candZ = Math.max(candZ, phatCorr.zScore);
      candRatio = Math.max(candRatio, phatCorr.peakRatio);
    }

    const rankScore = candZ * Math.min(4, Math.max(1, candRatio)) * (candMethod === 'gcc_phat_16khz' ? 1.35 : 1.0);
    if (rankScore > bestCandidateRankScore) {
      bestCandidateRankScore = rankScore;
      finalOffsetMs = candOffsetMs;
      method = candMethod;
      fineZScore = candZ;
      bestPeakRatio = candRatio;
    }
  }

  // Normalized 0..100 confidence score combining best coarse/fine zScore & peak-to-sidelobe ratio
  const scoreFromZ = Math.min(100, Math.max(0, ((fineZScore - 2.5) / 14) * 100));
  const scoreFromRatio = Math.min(100, Math.max(0, ((bestPeakRatio - 1.05) / 1.4) * 100));
  const confidence = Math.round(Math.min(100, 0.55 * scoreFromZ + 0.45 * scoreFromRatio));

  let reliability = 'high';
  if (confidence < 45 || fineZScore < 4.5) {
    reliability = 'low';
  } else if (confidence < 72 || fineZScore < 7.0) {
    reliability = 'medium';
  }

  return {
    offsetMs: Number(finalOffsetMs.toFixed(2)),
    coarseOffsetMs: Number(coarseOffsetMs.toFixed(2)),
    confidence,
    zScore: Number(fineZScore.toFixed(2)),
    coarseZScore: Number(coarse.zScore.toFixed(2)),
    peakRatio: Number(bestPeakRatio.toFixed(2)),
    method,
    reliability,
  };
}

/**
 * Downsamples PCM into compact min/max peak array for smooth Canvas waveform rendering.
 */
function computeWaveformPeaks(pcm, bucketCount = 1200) {
  if (!pcm || pcm.length === 0) return [];
  const count = Math.min(bucketCount, pcm.length);
  const step = pcm.length / count;
  const peaks = new Array(count);
  let globalMax = 0;

  for (let i = 0; i < count; i++) {
    const start = Math.floor(i * step);
    const end = Math.min(pcm.length, Math.floor((i + 1) * step) || start + 1);
    let maxAbs = 0;
    for (let j = start; j < end; j++) {
      const v = Math.abs(pcm[j]);
      if (v > maxAbs) maxAbs = v;
    }
    peaks[i] = maxAbs;
    if (maxAbs > globalMax) globalMax = maxAbs;
  }

  const norm = globalMax > 1e-6 ? 1 / globalMax : 1;
  for (let i = 0; i < count; i++) {
    peaks[i] = Number((peaks[i] * norm).toFixed(3));
  }
  return peaks;
}

module.exports = {
  fftRadix2,
  buildOnsetEnvelope,
  crossCorrelate,
  alignAudioTracks,
  computeWaveformPeaks,
};
