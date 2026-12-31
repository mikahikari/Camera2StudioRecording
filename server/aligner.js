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

const MAX_FFT_SIZE = 1 << 27; // 134,217,728 — avoids signed 32-bit shift overflow and excessive allocations
const MIN_VALID_AC_RMS = 3.16227766e-4; // -70 dBFS AC RMS threshold for rejecting silent / pure-DC tracks

function nextPow2(n) {
  if (!Number.isFinite(n) || n < 1) {
    throw new RangeError(`无效的 FFT 长度: ${n}`);
  }
  if (n > MAX_FFT_SIZE) {
    throw new RangeError(`FFT 长度 ${n} 超过安全上限 ${MAX_FFT_SIZE}`);
  }
  let p = 1;
  while (p < n) p *= 2;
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
    let bit = n >>> 1;
    for (; j & bit; bit >>>= 1) {
      j ^= bit;
    }
    j ^= bit;
    if (i < j) {
      let tmp = re[i]; re[i] = re[j]; re[j] = tmp;
      tmp = im[i]; im[i] = im[j]; im[j] = tmp;
    }
  }

  const sign = inverse ? 1 : -1;
  for (let len = 2; len <= n; len *= 2) {
    const half = len / 2;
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
 * Validates that a PCM track has sufficient length, strictly finite samples (no NaN/Infinity),
 * and meaningful mean-subtracted AC energy (rejects silence and pure DC bias tracks).
 */
function validateAudioTrack(pcm, trackLabel, sampleRate, minLengthError) {
  if (!pcm || pcm.length < sampleRate * 0.25) {
    throw new Error(minLengthError);
  }
  const len = pcm.length;
  let sum = 0;
  for (let i = 0; i < len; i++) {
    const x = pcm[i];
    if (!Number.isFinite(x)) {
      throw new Error(`${trackLabel}包含无效非有限采样值（NaN/Infinity），请检查音频文件是否损坏`);
    }
    sum += x;
  }
  const mean = sum / len;

  // Measure both global AC energy and peak active-block AC RMS (250 ms blocks)
  // so a short playing passage inside a long recording still passes, while silence or pure DC fails.
  const blockLen = Math.max(1, Math.round(sampleRate * 0.25));
  let maxBlockAcRms = 0;
  let acPeak = 0;
  for (let start = 0; start < len; start += blockLen) {
    const end = Math.min(len, start + blockLen);
    let blockSumSq = 0;
    for (let i = start; i < end; i++) {
      const ac = pcm[i] - mean;
      const absAc = Math.abs(ac);
      if (absAc > acPeak) acPeak = absAc;
      blockSumSq += ac * ac;
    }
    const blockRms = Math.sqrt(blockSumSq / Math.max(1, end - start));
    if (blockRms > maxBlockAcRms) maxBlockAcRms = blockRms;
  }

  if (maxBlockAcRms < MIN_VALID_AC_RMS || acPeak < MIN_VALID_AC_RMS) {
    throw new Error(`${trackLabel}为静音或无有效音频信号（有效交流电平低于 -70 dBFS），请检查是否静音或核对录音输入源`);
  }
}

/**
 * Simple 1st-order high-pass filter to strip low-frequency room rumble/HVAC hum
 * from iPhone reference audio while keeping guitar body and pick transients sharp.
 * Initializes prevX = samples[0] so constant DC offsets produce zero turn-on step impulse.
 */
function highPassFilter(samples, sampleRate, cutoffHz = 180) {
  if (!samples || samples.length === 0) return new Float32Array(0);
  const rc = 1 / (2 * Math.PI * cutoffHz);
  const dt = 1 / sampleRate;
  const alpha = rc / (rc + dt);
  const out = new Float32Array(samples.length);
  const first = samples[0];
  if (!Number.isFinite(first)) {
    throw new Error('音频信号包含无效非有限采样值（NaN/Infinity）');
  }
  let prevY = 0;
  let prevX = first;
  for (let i = 0; i < samples.length; i++) {
    const x = samples[i];
    if (!Number.isFinite(x)) {
      throw new Error('音频信号包含无效非有限采样值（NaN/Infinity）');
    }
    const y = alpha * (prevY + x - prevX);
    out[i] = y;
    prevY = y;
    prevX = x;
  }
  return out;
}

/**
 * Gently clamps isolated extreme-amplitude click outliers (e.g. a -2 dBFS screen tap on top of
 * -50 dBFS headphone string bleed) without touching normal guitar dynamics (<= 12x p98).
 */
function suppressExtremeClickOutliers(samples) {
  const stride = Math.max(1, Math.floor(samples.length / 4096));
  const mags = [];
  for (let i = 0; i < samples.length; i += stride) {
    const a = Math.abs(samples[i]);
    if (a > 1e-7) mags.push(a);
  }
  if (mags.length < 32) return samples;
  mags.sort((a, b) => a - b);
  const p98 = mags[Math.min(mags.length - 1, Math.floor(mags.length * 0.98))];
  const limit = p98 * 12;
  if (!(limit > 0)) return samples;
  let clipped = false;
  for (let i = 0; i < samples.length; i++) {
    if (Math.abs(samples[i]) > limit) {
      clipped = true;
      break;
    }
  }
  if (!clipped) return samples;
  const out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i];
    out[i] = v > limit ? limit : v < -limit ? -limit : v;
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

  // Compute per-frame raw RMS first, then normalize by a robust high quantile (96th percentile
  // of active frames) with outlier capping. Prevents a single accidental screen-tap or stand-bump
  // transient (-2 dBFS) from crushing quiet headphone-session dry string pick transients (-50 dBFS).
  const rawRms = new Float64Array(numFrames);
  let maxRms = 0;
  for (let f = 0; f < numFrames; f++) {
    const start = f * hop;
    const end = Math.min(filtered.length, start + win);
    let sumSq = 0;
    for (let i = start; i < end; i++) {
      const s = filtered[i];
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, end - start));
    rawRms[f] = rms;
    if (rms > maxRms) maxRms = rms;
  }

  const activeRms = [];
  for (let f = 0; f < numFrames; f++) {
    if (rawRms[f] > 1e-7) activeRms.push(rawRms[f]);
  }
  let refRms = maxRms;
  if (activeRms.length >= 20) {
    activeRms.sort((a, b) => a - b);
    const qIdx = Math.min(activeRms.length - 1, Math.floor(activeRms.length * 0.96));
    if (activeRms[qIdx] > 1e-7) refRms = activeRms[qIdx];
  }
  const scale = refRms > 1e-7 ? 1 / refRms : 1;

  for (let f = 0; f < numFrames; f++) {
    const normRms = Math.min(3.0, rawRms[f] * scale);
    logEnergy[f] = Math.log1p(25 * normRms);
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
 * Returns { bestLag, subSampleLag, confidence, peakValue, zScore, peakRatio, topPeaks }.
 * Supports either symmetric maxLagSamples or asymmetric [minLagSamples, maxLagSamples] bounds.
 * Reuses vRe/vIm in-place for cross-spectrum and IFFT to cut peak FFT memory by 1/3.
 * If gccPhat = true, applies PHAT spectral whitening (sharp sub-ms peak for coherent acoustics).
 */
function crossCorrelate(
  vArr,
  aArr,
  {
    minLagSamples = null,
    maxLagSamples = null,
    gccPhat = false,
    exclusionRadius = 40,
  } = {}
) {
  const lenV = vArr.length;
  const lenA = aArr.length;
  if (lenV === 0 || lenA === 0) {
    return {
      bestLag: 0,
      subSampleLag: 0,
      peakValue: 0,
      zScore: 0,
      peakRatio: 0,
      topPeaks: [],
    };
  }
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

  // Reuse vRe / vIm in-place for cross-power spectrum V * conj(A) and inverse FFT
  for (let i = 0; i < n; i++) {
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
    vRe[i] = re;
    vIm[i] = im;
  }

  fftRadix2(vRe, vIm, true);

  // Valid lag range: -(lenA - 1) .. +(lenV - 1), intersected with requested interval
  const absMinLag = -(lenA - 1);
  const absMaxLag = lenV - 1;
  const reqMin = minLagSamples != null
    ? Math.floor(minLagSamples)
    : (maxLagSamples != null ? -Math.ceil(maxLagSamples) : absMinLag);
  const reqMax = maxLagSamples != null ? Math.ceil(maxLagSamples) : absMaxLag;
  const minLag = Math.max(absMinLag, reqMin);
  const maxLag = Math.min(absMaxLag, reqMax);

  if (minLag > maxLag) {
    return {
      bestLag: 0,
      subSampleLag: 0,
      peakValue: 0,
      zScore: 0,
      peakRatio: 0,
      topPeaks: [],
    };
  }

  const sampleAtLag = (lag) => {
    const idx = lag >= 0 ? lag : n + lag;
    return vRe[idx];
  };

  const interpolateConcavePeak = (lag, yC) => {
    if (lag <= minLag || lag >= maxLag) return lag;
    const yL = sampleAtLag(lag - 1);
    const yR = sampleAtLag(lag + 1);
    const denom = yL - 2 * yC + yR;
    if (yC >= yL && yC >= yR && denom < -1e-12) {
      const delta = Math.max(-0.5, Math.min(0.5, (0.5 * (yL - yR)) / denom));
      return lag + delta;
    }
    return lag;
  };

  let bestLag = minLag <= 0 && maxLag >= 0 ? 0 : minLag;
  let bestVal = -Infinity;
  let minVal = Infinity;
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
    if (val < minVal) {
      minVal = val;
    }
  }

  // Flat / zero correlation guard (prevents returning arbitrary -minLag on silent arrays)
  if (!Number.isFinite(bestVal) || bestVal - minVal <= 1e-15) {
    const neutralLag = minLag <= 0 && maxLag >= 0 ? 0 : Math.round((minLag + maxLag) / 2);
    return {
      bestLag: neutralLag,
      subSampleLag: neutralLag,
      peakValue: Number.isFinite(bestVal) ? bestVal : 0,
      zScore: 0,
      peakRatio: 0,
      topPeaks: [],
    };
  }

  const mean = sum / Math.max(1, count);
  const std = Math.sqrt(Math.max(1e-18, sumSq / Math.max(1, count) - mean * mean));

  // Parabolic interpolation around bestLag (only when strictly concave-down local peak)
  const subSampleLag = interpolateConcavePeak(bestLag, bestVal);

  // Collect Top-K distinct true local maxima separated by at least exclusionRadius
  const topPeaks = [];
  const kPeaks = 4;
  const minPeakThreshold = mean + 1e-9 * std;

  for (let k = 0; k < kPeaks; k++) {
    let candLag = null;
    let candVal = -Infinity;
    for (let lag = minLag + 1; lag <= maxLag - 1; lag++) {
      if (topPeaks.some((p) => Math.abs(lag - p.bestLag) <= exclusionRadius)) continue;
      const val = sampleAtLag(lag);
      if (val <= candVal || val <= minPeakThreshold) continue;
      const yL = sampleAtLag(lag - 1);
      const yR = sampleAtLag(lag + 1);
      // Require genuine local maximum (rejects shoulder / slope points on wide peaks)
      if (val >= yL && val >= yR && (val > yL || val > yR)) {
        candVal = val;
        candLag = lag;
      }
    }
    if (candLag === null) {
      // Fallback for k === 0 if the global max sits on the search boundary (minLag / maxLag)
      if (k === 0 && bestVal > minPeakThreshold) {
        candLag = bestLag;
        candVal = bestVal;
      } else {
        break;
      }
    }
    const subLag = interpolateConcavePeak(candLag, candVal);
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

  validateAudioTrack(videoPcm, '视频参考音轨', sampleRate, '视频参考音轨过短或无有效音频，无法自动对齐');
  validateAudioTrack(audioPcm, 'Studio One 音频轨', sampleRate, 'Studio One 音频轨过短或为空，无法自动对齐');

  // Stage 1: Wide-range hybrid onset envelope correlation (500 Hz -> 2 ms grid)
  const envV = buildOnsetEnvelope(videoPcm, sampleRate, 500);
  const envA = buildOnsetEnvelope(audioPcm, sampleRate, 500);
  const maxLagEnv = Math.round(maxOffsetSec * envV.actualEnvRate);

  const coarse = crossCorrelate(envV.envelope, envA.envelope, {
    maxLagSamples: maxLagEnv,
    gccPhat: false,
    exclusionRadius: Math.round(0.18 * envV.actualEnvRate),
  });

  const computeRankScore = (z, ratio, m) => {
    const cappedRatio = Math.min(3.5, Math.max(1, ratio));
    const methodBoost = m === 'gcc_phat_16khz' ? 1.35 : m === 'onset_envelope_fine_4khz' ? 1.1 : 1.0;
    return z * cappedRatio * methodBoost;
  };

  const coarseOffsetMs = (coarse.subSampleLag / envV.actualEnvRate) * 1000;
  let finalOffsetMs = coarseOffsetMs;
  let method = 'onset_envelope_coarse';
  let fineZScore = coarse.zScore;
  let bestPeakRatio = coarse.peakRatio;
  let bestCandidateRankScore = computeRankScore(coarse.zScore, coarse.peakRatio, 'onset_envelope_coarse');

  // Stage 2: Sub-millisecond fine refinement evaluating top coarse candidates
  // (also resolves repeating guitar riffs where Stage 1 has multiple competing peaks!)
  const candidates = (coarse.topPeaks && coarse.topPeaks.length > 0 ? coarse.topPeaks : [{ lag: coarse.subSampleLag, zScore: coarse.zScore }]).slice(0, 3);

  for (let candIdx = 0; candIdx < candidates.length; candIdx++) {
    const cand = candidates[candIdx];
    const candCoarseMs = (cand.lag / envV.actualEnvRate) * 1000;
    const active = selectActiveOverlapWindow(videoPcm, audioPcm, sampleRate, candCoarseMs, 10);
    if (!active || active.vSlice.length <= sampleRate * 0.5 || active.aSlice.length <= sampleRate * 0.5) {
      continue;
    }

    const searchRadiusMs = 120;
    const expectedSliceLagSamples = Math.round((candCoarseMs / 1000) * sampleRate) - active.baseOffsetSamples;

    let candOffsetMs = candCoarseMs;
    let candMethod = 'onset_envelope_coarse';
    let candZ = Number.isFinite(cand.zScore) ? cand.zScore : coarse.zScore;
    // Only the primary coarse peak owns coarse.peakRatio; secondary candidates derive their own relative ratio
    let candRatio = candIdx === 0
      ? coarse.peakRatio
      : (coarse.zScore > 1e-6 ? Math.max(0.5, candZ / coarse.zScore) : 1.0);
    let refined = false;

    // 2A: Fine 4000 Hz onset envelope refinement centered strictly on expectedSliceLagSamples ± 120 ms
    const fineEnvV = buildOnsetEnvelope(active.vSlice, sampleRate, 4000);
    const fineEnvA = buildOnsetEnvelope(active.aSlice, sampleRate, 4000);
    const expectedEnvLag = (expectedSliceLagSamples / sampleRate) * fineEnvV.actualEnvRate;
    const envSearchRadius = Math.round((searchRadiusMs / 1000) * fineEnvV.actualEnvRate);
    const envCorr = crossCorrelate(fineEnvV.envelope, fineEnvA.envelope, {
      minLagSamples: Math.floor(expectedEnvLag - envSearchRadius),
      maxLagSamples: Math.ceil(expectedEnvLag + envSearchRadius),
      gccPhat: false,
      exclusionRadius: Math.round(0.03 * fineEnvV.actualEnvRate),
    });
    const envOffsetSamples = active.baseOffsetSamples + (envCorr.subSampleLag / fineEnvV.actualEnvRate) * sampleRate;
    const envOffsetMs = (envOffsetSamples / sampleRate) * 1000;

    if (Math.abs(envOffsetMs - candCoarseMs) <= searchRadiusMs && envCorr.zScore >= 4.0) {
      refined = true;
      candOffsetMs = envOffsetMs;
      candMethod = 'onset_envelope_fine_4khz';
      candZ = Math.max(candZ, envCorr.zScore);
      candRatio = Math.max(candRatio, envCorr.peakRatio);
    }

    // 2B: Full-rate 16 kHz GCC-PHAT refinement centered strictly on expectedSliceLagSamples ± 120 ms
    const hpV = suppressExtremeClickOutliers(highPassFilter(active.vSlice, sampleRate, 200));
    const hpA = highPassFilter(active.aSlice, sampleRate, 200);
    const phatSearchRadius = Math.round((searchRadiusMs / 1000) * sampleRate);
    const phatCorr = crossCorrelate(hpV, hpA, {
      minLagSamples: expectedSliceLagSamples - phatSearchRadius,
      maxLagSamples: expectedSliceLagSamples + phatSearchRadius,
      gccPhat: true,
      exclusionRadius: Math.round(0.015 * sampleRate),
    });
    const phatOffsetSamples = active.baseOffsetSamples + phatCorr.subSampleLag;
    const phatOffsetMs = (phatOffsetSamples / sampleRate) * 1000;

    const deltaFromBase = Math.abs(phatOffsetMs - candOffsetMs);
    const agreesWithFineEnv = Math.abs(phatOffsetMs - envOffsetMs) <= 25 && envCorr.zScore >= 3.0;
    const strongUnambiguousPhat = phatCorr.zScore >= 15.0 && phatCorr.peakRatio >= 2.0;
    if (
      (deltaFromBase <= 45 || agreesWithFineEnv || strongUnambiguousPhat) &&
      phatCorr.zScore >= 7.5 &&
      phatCorr.peakRatio >= 1.35 &&
      Math.abs(phatCorr.bestLag - expectedSliceLagSamples) <= phatSearchRadius
    ) {
      refined = true;
      candOffsetMs = phatOffsetMs;
      candMethod = 'gcc_phat_16khz';
      candZ = Math.max(candZ, phatCorr.zScore);
      candRatio = Math.max(candRatio, phatCorr.peakRatio);
    }

    // Secondary candidates may only displace the primary coarse peak if they pass Stage 2 refinement
    if (candIdx > 0 && !refined) {
      continue;
    }

    const rankScore = computeRankScore(candZ, candRatio, candMethod);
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

  const drift =
    options.estimateDrift === false
      ? { driftPpm: 0, totalDriftMs: 0, driftR2: null, driftCompEnabled: false, validWindows: 0 }
      : estimateClockDrift(videoPcm, audioPcm, finalOffsetMs, { sampleRate });

  if (drift.driftCompEnabled && Number.isFinite(drift.offsetAtZeroMs)) {
    finalOffsetMs = drift.offsetAtZeroMs;
  }

  return {
    offsetMs: Number(finalOffsetMs.toFixed(2)),
    coarseOffsetMs: Number(coarseOffsetMs.toFixed(2)),
    confidence,
    zScore: Number(fineZScore.toFixed(2)),
    coarseZScore: Number(coarse.zScore.toFixed(2)),
    peakRatio: Number(bestPeakRatio.toFixed(2)),
    driftPpm: drift.driftCompEnabled ? Number(drift.driftPpm.toFixed(2)) : 0,
    totalDriftMs: drift.driftCompEnabled ? Number(drift.totalDriftMs.toFixed(2)) : 0,
    driftR2: drift.driftR2 !== null ? Number(drift.driftR2.toFixed(4)) : null,
    driftCompEnabled: Boolean(drift.driftCompEnabled),
    method,
    reliability,
  };
}

/**
 * Fast Stage-1 500 Hz onset-envelope cross-correlation scorer for Tier-3 automatic video-to-take pairing.
 */
function scoreEnvelopeMatch(videoPcm, audioPcm, { sampleRate = 16000, maxOffsetSec = 30 } = {}) {
  try {
    if (!videoPcm || !audioPcm || videoPcm.length < sampleRate * 0.5 || audioPcm.length < sampleRate * 0.5) {
      return { matched: false, offsetMs: 0, zScore: 0, peakRatio: 0 };
    }
    const envV = buildOnsetEnvelope(videoPcm, sampleRate, 500);
    const envA = buildOnsetEnvelope(audioPcm, sampleRate, 500);
    const maxLagEnv = Math.round(maxOffsetSec * envV.actualEnvRate);
    const corr = crossCorrelate(envV.envelope, envA.envelope, {
      maxLagSamples: maxLagEnv,
      gccPhat: false,
      exclusionRadius: Math.round(0.18 * envV.actualEnvRate),
    });
    const offsetMs = Number(((corr.subSampleLag / envV.actualEnvRate) * 1000).toFixed(2));
    const zScore = Number((corr.zScore || 0).toFixed(2));
    const peakRatio = Number((corr.peakRatio || 0).toFixed(2));
    return {
      matched: zScore >= 6.0 && peakRatio >= 1.2,
      offsetMs,
      zScore,
      peakRatio,
    };
  } catch {
    return { matched: false, offsetMs: 0, zScore: 0, peakRatio: 0 };
  }
}

/**
 * Multi-window GCC-PHAT crystal clock drift estimator (Issue #23).
 * Sign convention: offsetSec(t) = offset0 + (driftPpm * 1e-6) * t
 * where t is audioTimeSec and videoTimeSec = audioTimeSec + offsetSec(t).
 * Enables compensation ONLY when all four strict gates pass:
 *   overlap >= 45s, validWindows >= 3 (each zScore >= 7.5, peakRatio >= 1.35),
 *   weighted R^2 >= 0.85, |driftPpm| <= 500, and |totalDriftMs| >= 5.0ms.
 */
function estimateClockDrift(videoPcm, audioPcm, baseOffsetMs, { sampleRate = 16000 } = {}) {
  const disabled = {
    driftPpm: 0,
    totalDriftMs: 0,
    driftR2: null,
    driftCompEnabled: false,
    offsetAtZeroMs: baseOffsetMs,
    validWindows: 0,
  };

  if (!videoPcm || !audioPcm || !Number.isFinite(baseOffsetMs)) return disabled;
  const shiftSamples = Math.round((baseOffsetMs / 1000) * sampleRate);
  const overlapStartA = Math.max(0, -shiftSamples);
  const overlapEndA = Math.min(audioPcm.length, videoPcm.length - shiftSamples);
  const overlapLen = overlapEndA - overlapStartA;
  const overlapSec = overlapLen / sampleRate;
  if (overlapSec < 45) return disabled;

  // Locate active playing region (> -45 dBFS RMS on 1s blocks) inside the strict overlap
  const activeRmsThreshold = Math.pow(10, -45 / 20); // ~0.005623
  const blockLen = sampleRate;
  let activeStartA = -1;
  let activeEndA = -1;
  for (let pos = overlapStartA; pos + blockLen <= overlapEndA; pos += blockLen) {
    let sumSq = 0;
    for (let i = pos; i < pos + blockLen; i += 4) {
      const s = audioPcm[i];
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, Math.floor(blockLen / 4)));
    if (rms >= activeRmsThreshold) {
      if (activeStartA === -1) activeStartA = pos;
      activeEndA = pos + blockLen;
    }
  }
  if (activeStartA === -1 || activeEndA - activeStartA < 30 * sampleRate) {
    return disabled;
  }

  const activeSpanSec = (activeEndA - activeStartA) / sampleRate;
  const numWindows = activeSpanSec >= 90 ? 5 : 3;
  const winSec = Math.min(10, Math.max(6, activeSpanSec / (numWindows + 1)));
  const winSamples = Math.round(winSec * sampleRate);
  const padSamples = Math.round(0.2 * sampleRate);
  const searchRadiusSamples = Math.round(0.08 * sampleRate); // ±80 ms around baseOffsetMs

  const usableSpan = Math.max(0, (activeEndA - activeStartA) - winSamples);
  const points = [];

  for (let k = 0; k < numWindows; k++) {
    const frac = numWindows > 1 ? k / (numWindows - 1) : 0.5;
    const aStart = Math.round(activeStartA + frac * usableSpan);
    const aEnd = Math.min(overlapEndA, aStart + winSamples);
    if (aEnd - aStart < sampleRate * 2) continue;

    const vCenterStart = aStart + shiftSamples;
    const vStart = Math.max(0, vCenterStart - padSamples);
    const vEnd = Math.min(videoPcm.length, vCenterStart + (aEnd - aStart) + padSamples);
    if (vEnd - vStart < sampleRate * 2) continue;

    const aSlice = audioPcm.subarray(aStart, aEnd);
    const vSlice = videoPcm.subarray(vStart, vEnd);
    const baseOffsetSamples = vStart - aStart;
    const expectedSliceLag = shiftSamples - baseOffsetSamples;

    const hpV = suppressExtremeClickOutliers(highPassFilter(vSlice, sampleRate, 200));
    const hpA = highPassFilter(aSlice, sampleRate, 200);
    const corr = crossCorrelate(hpV, hpA, {
      minLagSamples: expectedSliceLag - searchRadiusSamples,
      maxLagSamples: expectedSliceLag + searchRadiusSamples,
      gccPhat: true,
      exclusionRadius: Math.round(0.015 * sampleRate),
    });

    if (
      corr.zScore >= 7.5 &&
      corr.peakRatio >= 1.35 &&
      Math.abs(corr.bestLag - expectedSliceLag) <= searchRadiusSamples
    ) {
      const localOffsetSec = (baseOffsetSamples + corr.subSampleLag) / sampleRate;
      const centerTimeSec = (aStart + (aEnd - aStart) * 0.5) / sampleRate;
      points.push({
        t: centerTimeSec,
        y: localOffsetSec,
        w: Math.max(1, corr.zScore),
      });
    }
  }

  if (points.length < 3) {
    return { ...disabled, validWindows: points.length };
  }

  // Weighted least-squares linear regression: y = intercept + slope * t
  let sumW = 0;
  let sumWT = 0;
  let sumWY = 0;
  for (const p of points) {
    sumW += p.w;
    sumWT += p.w * p.t;
    sumWY += p.w * p.y;
  }
  const meanT = sumWT / sumW;
  const meanY = sumWY / sumW;

  let covTY = 0;
  let varT = 0;
  let varY = 0;
  for (const p of points) {
    const dt = p.t - meanT;
    const dy = p.y - meanY;
    covTY += p.w * dt * dy;
    varT += p.w * dt * dt;
    varY += p.w * dy * dy;
  }
  if (varT <= 1e-9) {
    return { ...disabled, validWindows: points.length };
  }

  const slope = covTY / varT;
  const intercept = meanY - slope * meanT;
  let ssRes = 0;
  for (const p of points) {
    const pred = intercept + slope * p.t;
    const err = p.y - pred;
    ssRes += p.w * err * err;
  }
  const r2 = varY > 1e-15 ? Math.max(0, 1 - ssRes / varY) : 0;

  const driftPpm = slope * 1e6;
  const totalDriftMs = slope * overlapSec * 1000;
  const passed =
    r2 >= 0.85 &&
    Math.abs(driftPpm) <= 500 &&
    Math.abs(totalDriftMs) >= 5.0;

  if (!passed) {
    return {
      driftPpm: 0,
      totalDriftMs: 0,
      driftR2: r2,
      driftCompEnabled: false,
      offsetAtZeroMs: baseOffsetMs,
      validWindows: points.length,
    };
  }

  return {
    driftPpm,
    totalDriftMs,
    driftR2: r2,
    driftCompEnabled: true,
    offsetAtZeroMs: intercept * 1000,
    validWindows: points.length,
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
      const sample = pcm[j];
      if (!Number.isFinite(sample)) continue;
      const v = Math.abs(sample);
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
  nextPow2,
  fftRadix2,
  highPassFilter,
  buildOnsetEnvelope,
  crossCorrelate,
  scoreEnvelopeMatch,
  estimateClockDrift,
  alignAudioTracks,
  computeWaveformPeaks,
};
