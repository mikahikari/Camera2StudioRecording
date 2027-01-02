const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { fileURLToPath } = require('url');
const { HOTKEY_MAP, isValidHotkeyId } = require('./studioOne');
const { REVERB_PRESETS } = require('./reverbIr');

const ALLOWED_VIDEO_EXTS = Object.freeze(new Set(['.mp4', '.mov', '.m4v', '.webm', '.mkv']));
const ALLOWED_AUDIO_EXTS = Object.freeze(new Set(['.wav', '.aif', '.aiff', '.flac', '.mp3', '.m4a']));
const ALLOWED_MEDIA_EXTS = Object.freeze(new Set([...ALLOWED_VIDEO_EXTS, ...ALLOWED_AUDIO_EXTS]));
const ALLOWED_IR_EXTS = Object.freeze(new Set(['.wav']));

const MEDIA_MIME_MAP = Object.freeze({
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.wav': 'audio/wav',
  '.aif': 'audio/aiff',
  '.aiff': 'audio/aiff',
  '.flac': 'audio/flac',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
});

const ALLOWED_SETTINGS_KEYS = Object.freeze(
  new Set([
    'studioOneSongDir',
    'roundTripWatchDir',
    'videoImportWatchDir',
    'videoUploadDir',
    'exportDir',
    'recordHotkey',
    'stopHotkey',
    'countdownSec',
    'syncBeepEnabled',
    'desktopChirpPrimary',
    'preferredLanIp',
    'dawControlMode',
    'dawMidiOutPort',
    'dawMidiInPort',
    'autoCreateTakeOnRecord',
    'autoGenerateSdrProxy',
    'hdrExportPolicy',
    'cfrNormalizeExport',
    'useHardwareEncoder',
    'externalCameraType',
    'externalCameraHost',
    'externalCameraStartUrl',
    'externalCameraStopUrl',
    'externalCameraToken',
    'mdnsEnabled',
    'globalShortcutsEnabled',
  ])
);

const ALLOWED_DAW_CONTROL_MODES = Object.freeze(new Set(['auto', 'mcu_midi', 'win32_hotkey']));
const ALLOWED_HDR_POLICIES = Object.freeze(new Set(['auto', 'preserve_hdr', 'tonemap_sdr']));
const ALLOWED_EXTERNAL_CAMERA_TYPES = Object.freeze(new Set(['none', 'blackmagic_rest', 'webhook']));

const ALLOWED_EXPORT_VIDEO_MODES = Object.freeze(new Set(['copy', 'trim_encode']));
const ALLOWED_EXPORT_AUDIO_CODECS = Object.freeze(new Set(['aac', 'flac', 'pcm']));
const ALLOWED_AUDIO_SOURCE_MODES = Object.freeze(
  new Set(['raw', 'processed_pre_aligned', 'processed_apply_offset'])
);
const ALLOWED_ALIGNMENT_KEYS = Object.freeze(
  new Set(['offsetMs', 'manualNudgeMs', 'postAlignNudgeMs', 'locked', 'driftPpm', 'driftCompEnabled'])
);
const MAX_ALIGNMENT_MS = 600000;
const MAX_DRIFT_PPM = 500;

function createSecurityError(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function timingSafeTokenEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  if (provided.length === 0 || expected.length === 0) return false;
  const digestA = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const digestB = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(digestA, digestB) && provided.length === expected.length;
}

function isUncPath(filePath) {
  if (typeof filePath !== 'string') return true;
  if (filePath.includes('\0')) return true;
  const trimmed = filePath.trim();
  if (!trimmed) return false;
  if (/^[/\\]{2}/.test(trimmed)) return true;
  try {
    const resolved = path.resolve(trimmed);
    if (/^[/\\]{2}/.test(resolved)) return true;
  } catch {
    return true;
  }
  return false;
}

function normalizePathForCompare(targetPath) {
  const resolved = path.resolve(targetPath);
  let canonical = resolved;
  try {
    canonical = fs.realpathSync(resolved);
  } catch {
    // Path may not exist yet; keep resolved path
  }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

function isPathInsideDir(targetPath, dirPath) {
  if (typeof targetPath !== 'string' || typeof dirPath !== 'string') return false;
  if (!targetPath || !dirPath || targetPath.includes('\0') || dirPath.includes('\0')) return false;
  const normDir = normalizePathForCompare(dirPath);
  const normTarget = normalizePathForCompare(targetPath);
  const rel = path.relative(normDir, normTarget);
  if (rel === '') return true;
  if (rel.startsWith('..') || path.isAbsolute(rel)) return false;
  return true;
}

function isValidIpv4(ip) {
  if (typeof ip !== 'string') return false;
  const parts = ip.split('.');
  if (parts.length !== 4) return false;
  return parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) >= 0 && Number(part) <= 255);
}

function validateLocalPathString(value, fieldName, { allowEmpty = false } = {}) {
  if (typeof value !== 'string') {
    throw createSecurityError(`${fieldName} 必须是字符串路径`, 400);
  }
  if (value.includes('\0')) {
    throw createSecurityError(`${fieldName} 包含非法空字符`, 400);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    if (allowEmpty) return '';
    throw createSecurityError(`${fieldName} 不能为空`, 400);
  }
  if (isUncPath(trimmed)) {
    throw createSecurityError(`${fieldName} 不允许使用 UNC 或设备路径`, 403);
  }
  return trimmed;
}

function isWaveFile(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const header = Buffer.alloc(12);
    const bytesRead = fs.readSync(fd, header, 0, 12, 0);
    if (bytesRead < 12) return false;
    const chunkId = header.subarray(0, 4).toString('ascii');
    const format = header.subarray(8, 12).toString('ascii');
    return (chunkId === 'RIFF' || chunkId === 'RF64') && format === 'WAVE';
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function validateMediaFilePath(filePath, kind = 'media') {
  const clean = validateLocalPathString(filePath, 'filePath', { allowEmpty: false });
  const ext = path.extname(clean).toLowerCase();
  const extSet =
    kind === 'video'
      ? ALLOWED_VIDEO_EXTS
      : kind === 'audio'
        ? ALLOWED_AUDIO_EXTS
        : kind === 'ir'
          ? ALLOWED_IR_EXTS
          : ALLOWED_MEDIA_EXTS;
  if (!extSet.has(ext)) {
    throw createSecurityError(`不支持的文件扩展名: ${ext || '(无)'}`, 400);
  }
  if (!fs.existsSync(clean)) {
    throw createSecurityError(`找不到文件: ${clean}`, 404);
  }
  const stat = fs.statSync(clean);
  if (!stat.isFile()) {
    throw createSecurityError('目标路径必须是常规文件，不能是目录', 400);
  }
  if (kind === 'ir' && !isWaveFile(clean)) {
    throw createSecurityError('自定义混响 IR 必须是有效的 WAV 音频文件', 400);
  }
  return path.resolve(clean);
}

function sanitizeSettingsPatch(patch) {
  if (!isPlainObject(patch)) {
    throw createSecurityError('设置更新参数必须是普通对象', 400);
  }
  const sanitized = {};
  for (const key of Object.keys(patch)) {
    if (!ALLOWED_SETTINGS_KEYS.has(key)) {
      throw createSecurityError(`不允许修改未知设置字段: ${key}`, 400);
    }
    const val = patch[key];
    if (val === undefined) continue;

    if (key === 'studioOneSongDir' || key === 'videoImportWatchDir') {
      sanitized[key] = validateLocalPathString(val, key, { allowEmpty: true });
    } else if (key === 'roundTripWatchDir' || key === 'videoUploadDir' || key === 'exportDir') {
      sanitized[key] = validateLocalPathString(val, key, { allowEmpty: false });
    } else if (key === 'recordHotkey' || key === 'stopHotkey') {
      if (!isValidHotkeyId(val)) {
        throw createSecurityError(`无效的快捷键配置 ${key}: ${String(val)}`, 400);
      }
      sanitized[key] = Object.keys(HOTKEY_MAP).find((k) => k === val);
    } else if (key === 'countdownSec') {
      const n = Number(val);
      if (typeof val !== 'number' || !Number.isFinite(n) || !Number.isInteger(n) || n < 0 || n > 30) {
        throw createSecurityError('countdownSec 必须是 0 到 30 之间的整数', 400);
      }
      sanitized[key] = n;
    } else if (
      key === 'syncBeepEnabled' ||
      key === 'desktopChirpPrimary' ||
      key === 'autoCreateTakeOnRecord' ||
      key === 'autoGenerateSdrProxy' ||
      key === 'cfrNormalizeExport' ||
      key === 'useHardwareEncoder' ||
      key === 'mdnsEnabled' ||
      key === 'globalShortcutsEnabled'
    ) {
      if (typeof val !== 'boolean') {
        throw createSecurityError(`${key} 必须是布尔值`, 400);
      }
      sanitized[key] = val;
    } else if (key === 'preferredLanIp') {
      if (typeof val !== 'string') {
        throw createSecurityError('preferredLanIp 必须是字符串', 400);
      }
      const trimmed = val.trim();
      if (trimmed !== '' && !isValidIpv4(trimmed)) {
        throw createSecurityError('preferredLanIp 必须是有效的 IPv4 地址或空字符串', 400);
      }
      sanitized[key] = trimmed;
    } else if (key === 'dawControlMode') {
      if (typeof val !== 'string' || !ALLOWED_DAW_CONTROL_MODES.has(val)) {
        throw createSecurityError(`无效的 dawControlMode: ${String(val)}`, 400);
      }
      sanitized[key] = val;
    } else if (key === 'dawMidiOutPort' || key === 'dawMidiInPort') {
      if (typeof val !== 'string' || val.includes('\0') || /[\r\n]/.test(val)) {
        throw createSecurityError(`${key} 必须是合法字符串`, 400);
      }
      sanitized[key] = val.trim().slice(0, 128);
    } else if (key === 'hdrExportPolicy') {
      if (typeof val !== 'string' || !ALLOWED_HDR_POLICIES.has(val)) {
        throw createSecurityError(`无效的 hdrExportPolicy: ${String(val)}`, 400);
      }
      sanitized[key] = val;
    } else if (key === 'externalCameraType') {
      if (typeof val !== 'string' || !ALLOWED_EXTERNAL_CAMERA_TYPES.has(val)) {
        throw createSecurityError(`无效的 externalCameraType: ${String(val)}`, 400);
      }
      sanitized[key] = val;
    } else if (key === 'externalCameraHost') {
      if (typeof val !== 'string' || val.includes('\0') || /[\s\r\n/\\@]/.test(val.trim())) {
        throw createSecurityError('externalCameraHost 格式无效', 400);
      }
      sanitized[key] = val.trim().slice(0, 128);
    } else if (key === 'externalCameraStartUrl' || key === 'externalCameraStopUrl') {
      if (typeof val !== 'string' || val.includes('\0')) {
        throw createSecurityError(`${key} 必须是字符串`, 400);
      }
      const trimmed = val.trim();
      if (trimmed !== '') {
        let parsed;
        try {
          parsed = new URL(trimmed);
        } catch {
          throw createSecurityError(`${key} 必须是合法的 HTTP/HTTPS URL`, 400);
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          throw createSecurityError(`${key} 仅支持 http/https 协议`, 400);
        }
      }
      sanitized[key] = trimmed.slice(0, 512);
    } else if (key === 'externalCameraToken') {
      if (typeof val !== 'string' || val.includes('\0') || /[\r\n]/.test(val)) {
        throw createSecurityError('externalCameraToken 格式无效', 400);
      }
      sanitized[key] = val.trim().slice(0, 256);
    }
  }
  return sanitized;
}

function sanitizeLoadedSettings(rawSettings, defaults) {
  const result = { ...defaults };
  if (!rawSettings || typeof rawSettings !== 'object') return result;

  for (const key of ALLOWED_SETTINGS_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(rawSettings, key)) continue;
    try {
      const checked = sanitizeSettingsPatch({ [key]: rawSettings[key] });
      if (Object.prototype.hasOwnProperty.call(checked, key)) {
        result[key] = checked[key];
      }
    } catch {
      // Keep safe default value when persisted setting is corrupted or tampered
    }
  }
  return result;
}

function sanitizeExportStemsOptions(options = {}) {
  if (options === null || options === undefined) return {};
  if (!isPlainObject(options)) {
    throw createSecurityError('导出分轨选项必须是普通对象', 400);
  }
  if (Object.prototype.hasOwnProperty.call(options, 'bundleDir')) {
    throw createSecurityError('禁止指定自定义 bundleDir 导出路径', 403);
  }
  const clean = {};
  for (const key of Object.keys(options)) {
    if (key === 'trimMode') {
      if (!ALLOWED_EXPORT_VIDEO_MODES.has(options.trimMode)) {
        throw createSecurityError(`无效的 trimMode: ${String(options.trimMode)}`, 400);
      }
      clean.trimMode = options.trimMode;
    } else if (key === 'includeBuiltInFx') {
      if (typeof options.includeBuiltInFx !== 'boolean') {
        throw createSecurityError('includeBuiltInFx 必须是布尔值', 400);
      }
      clean.includeBuiltInFx = options.includeBuiltInFx;
    } else if (key === 'cfrNormalize' || key === 'preserveProResMov' || key === 'applyDriftComp') {
      if (typeof options[key] !== 'boolean') {
        throw createSecurityError(`${key} 必须是布尔值`, 400);
      }
      clean[key] = options[key];
    } else {
      throw createSecurityError(`不允许的导出分轨选项: ${key}`, 400);
    }
  }
  return clean;
}

function sanitizeExportVideoOptions(options = {}) {
  if (options === null || options === undefined) return {};
  if (!isPlainObject(options)) {
    throw createSecurityError('导出视频选项必须是普通对象', 400);
  }
  if (
    Object.prototype.hasOwnProperty.call(options, 'outputDir') ||
    Object.prototype.hasOwnProperty.call(options, 'outputPath')
  ) {
    throw createSecurityError('禁止指定自定义 outputDir 或 outputPath 导出路径', 403);
  }
  const clean = {};
  for (const key of Object.keys(options)) {
    if (key === 'videoMode') {
      if (!ALLOWED_EXPORT_VIDEO_MODES.has(options.videoMode)) {
        throw createSecurityError(`无效的 videoMode: ${String(options.videoMode)}`, 400);
      }
      clean.videoMode = options.videoMode;
    } else if (key === 'audioCodec') {
      if (!ALLOWED_EXPORT_AUDIO_CODECS.has(options.audioCodec)) {
        throw createSecurityError(`无效的 audioCodec: ${String(options.audioCodec)}`, 400);
      }
      clean.audioCodec = options.audioCodec;
    } else if (key === 'hdrPolicy') {
      if (typeof options.hdrPolicy !== 'string' || !ALLOWED_HDR_POLICIES.has(options.hdrPolicy)) {
        throw createSecurityError(`无效的 hdrPolicy: ${String(options.hdrPolicy)}`, 400);
      }
      clean.hdrPolicy = options.hdrPolicy;
    } else if (key === 'cfrNormalize' || key === 'useHardwareEncoder' || key === 'applyDriftComp') {
      if (typeof options[key] !== 'boolean') {
        throw createSecurityError(`${key} 必须是布尔值`, 400);
      }
      clean[key] = options[key];
    } else {
      throw createSecurityError(`不允许的导出视频选项: ${key}`, 400);
    }
  }
  return clean;
}

function sanitizeAlignmentPatch(patch) {
  if (!isPlainObject(patch)) {
    throw createSecurityError('对齐参数必须是普通对象', 400);
  }
  const clean = {};
  for (const key of Object.keys(patch)) {
    if (!ALLOWED_ALIGNMENT_KEYS.has(key)) {
      throw createSecurityError(`不允许修改未知对齐字段: ${key}`, 400);
    }
    const val = patch[key];
    if (val === undefined) continue;
    if (key === 'locked' || key === 'driftCompEnabled') {
      if (typeof val !== 'boolean') {
        throw createSecurityError(`${key} 必须是布尔值`, 400);
      }
      clean[key] = val;
    } else if (key === 'driftPpm') {
      if (typeof val !== 'number' || !Number.isFinite(val)) {
        throw createSecurityError('driftPpm 必须是有限数字', 400);
      }
      if (Math.abs(val) > MAX_DRIFT_PPM) {
        throw createSecurityError(`driftPpm 超出允许范围 (±${MAX_DRIFT_PPM} ppm)`, 400);
      }
      clean.driftPpm = val === 0 ? 0 : val;
    } else {
      if (typeof val !== 'number' || !Number.isFinite(val)) {
        throw createSecurityError(`${key} 必须是有限数字`, 400);
      }
      if (Math.abs(val) > MAX_ALIGNMENT_MS) {
        throw createSecurityError(`${key} 超出允许范围 (±${MAX_ALIGNMENT_MS}ms)`, 400);
      }
      clean[key] = val === 0 ? 0 : val;
    }
  }
  return clean;
}

function collectRegisteredTakeMediaPaths(core) {
  const allowed = new Set();
  const state = core?.store?.getState?.();
  const takes = Array.isArray(state?.takes) ? state.takes : [];
  for (const take of takes) {
    const candidates = [
      take.videoPath,
      take.proxyVideoPath,
      take.rawAudioPath,
      take.processedAudioPath,
      ...(Array.isArray(take.candidateRawAudioPaths) ? take.candidateRawAudioPaths : []),
      take.stemsBundle?.alignedVideoPath,
      take.stemsBundle?.alignedWavPath,
      ...(Array.isArray(take.exports) ? take.exports.map((e) => e?.outputPath) : []),
    ];
    for (const p of candidates) {
      if (typeof p === 'string' && p.trim() && !isUncPath(p)) {
        allowed.add(normalizePathForCompare(p));
      }
    }
  }
  return allowed;
}

function collectRegisteredCustomIrPaths(core, trustedIrFiles = null) {
  const allowed = new Set();
  const state = core?.store?.getState?.();
  const takes = Array.isArray(state?.takes) ? state.takes : [];
  for (const take of takes) {
    const p = take?.fx?.customIrPath;
    if (typeof p === 'string' && p.trim() && !isUncPath(p)) {
      allowed.add(normalizePathForCompare(p));
    }
  }
  if (trustedIrFiles) {
    for (const p of trustedIrFiles) {
      if (typeof p === 'string' && p.trim() && !isUncPath(p)) {
        allowed.add(normalizePathForCompare(p));
      }
    }
  }
  return allowed;
}

function collectAllowedUploadDirs(core) {
  const state = core?.store?.getState?.();
  const settings = state?.settings || {};
  const dirs = new Set();
  const candidates = [
    core?.defaultUploadsDir,
    core?.uploadsDir,
    typeof core?.getVideoUploadDir === 'function' ? core.getVideoUploadDir() : null,
    settings.videoUploadDir,
    ...(typeof core?.getKnownUploadDirs === 'function' ? core.getKnownUploadDirs() : []),
  ];
  for (const dir of candidates) {
    if (typeof dir === 'string' && dir.trim() && !isUncPath(dir)) {
      dirs.add(path.resolve(dir));
    }
  }
  return Array.from(dirs);
}

function resolveAllowedMediaPath(core, targetPath) {
  if (typeof targetPath !== 'string' || !targetPath.trim() || isUncPath(targetPath)) {
    return null;
  }
  const ext = path.extname(targetPath).toLowerCase();
  if (!ALLOWED_MEDIA_EXTS.has(ext)) return null;

  const normalized = normalizePathForCompare(targetPath);
  const allowed = collectRegisteredTakeMediaPaths(core);
  const uploadDirs = collectAllowedUploadDirs(core);
  const inRegistered = allowed.has(normalized);
  const inUploadDir = uploadDirs.some((dir) => isPathInsideDir(targetPath, dir));
  if (!inRegistered && !inUploadDir) return null;

  const resolved = path.resolve(targetPath);
  try {
    const real = fs.realpathSync(resolved);
    if (isUncPath(real)) return null;
    if (!fs.statSync(real).isFile()) return null;
    if (!ALLOWED_MEDIA_EXTS.has(path.extname(real).toLowerCase())) return null;
    if (!inRegistered && !uploadDirs.some((dir) => isPathInsideDir(real, dir))) {
      return null;
    }
    return real;
  } catch {
    return null;
  }
}

function parseQueryNumber(raw) {
  if (raw === null || raw === undefined || raw === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

function _resolveCustomIrAllowed(core, customIrPath, trustedIrFiles) {
  if (customIrPath === null || customIrPath === undefined || (typeof customIrPath === 'string' && !customIrPath.trim())) {
    return { allowed: true, path: null };
  }
  if (typeof customIrPath !== 'string' || isUncPath(customIrPath)) {
    return { allowed: false, path: null };
  }
  if (path.extname(customIrPath).toLowerCase() !== '.wav') {
    return { allowed: false, path: null };
  }
  const allowed = collectRegisteredCustomIrPaths(core, trustedIrFiles);
  if (!allowed.has(normalizePathForCompare(customIrPath))) {
    return { allowed: false, path: null };
  }
  try {
    const real = fs.realpathSync(path.resolve(customIrPath));
    if (isUncPath(real) || !fs.statSync(real).isFile() || path.extname(real).toLowerCase() !== '.wav' || !isWaveFile(real)) {
      return { allowed: false, path: null };
    }
    return { allowed: true, path: real };
  } catch {
    return { allowed: true, path: null };
  }
}

function _validateGeneratedIrPath(core, generatedPath) {
  if (!generatedPath) return { allowed: true, path: null };
  if (!isPathInsideDir(generatedPath, core.irCacheDir)) {
    return { allowed: false, path: null };
  }
  try {
    const real = fs.realpathSync(path.resolve(generatedPath));
    if (!isPathInsideDir(real, core.irCacheDir) || !fs.statSync(real).isFile()) {
      return { allowed: false, path: null };
    }
    return { allowed: true, path: real };
  } catch {
    return { allowed: true, path: null };
  }
}

function resolveAllowedIrPath(core, { presetId, decaySec, preDelayMs, customIrPath }, { trustedIrFiles = null } = {}) {
  if (!presetId || presetId === 'none') return { allowed: true, path: null };

  if (presetId === 'custom') {
    return _resolveCustomIrAllowed(core, customIrPath, trustedIrFiles);
  }

  if (!Object.prototype.hasOwnProperty.call(REVERB_PRESETS, presetId)) {
    return { allowed: false, path: null };
  }

  const generatedPath = core.getReverbIrFile({ presetId, decaySec, preDelayMs, customIrPath: null });
  return _validateGeneratedIrPath(core, generatedPath);
}

async function resolveAllowedIrPathAsync(core, { presetId, decaySec, preDelayMs, customIrPath }, { trustedIrFiles = null } = {}) {
  if (!presetId || presetId === 'none') return { allowed: true, path: null };

  if (presetId === 'custom') {
    return _resolveCustomIrAllowed(core, customIrPath, trustedIrFiles);
  }

  if (!Object.prototype.hasOwnProperty.call(REVERB_PRESETS, presetId)) {
    return { allowed: false, path: null };
  }

  const generatedPath =
    typeof core.getReverbIrFileAsync === 'function'
      ? await core.getReverbIrFileAsync({ presetId, decaySec, preDelayMs, customIrPath: null })
      : core.getReverbIrFile({ presetId, decaySec, preDelayMs, customIrPath: null });
  return _validateGeneratedIrPath(core, generatedPath);
}

function resolveAllowedRevealPath(core, targetPath, { trustedDirs = null } = {}) {
  if (typeof targetPath !== 'string' || !targetPath.trim() || isUncPath(targetPath)) {
    throw new Error('拒绝打开非法或 UNC 路径');
  }

  const state = core?.store?.getState?.();
  const settings = state?.settings || {};
  const allowedDirs = new Set();
  for (const dir of [
    core?.exportsDir,
    ...collectAllowedUploadDirs(core),
    settings.exportDir,
    settings.roundTripWatchDir,
    settings.studioOneSongDir,
    settings.videoImportWatchDir,
    ...(trustedDirs ? Array.from(trustedDirs) : []),
  ]) {
    if (typeof dir === 'string' && dir.trim() && !isUncPath(dir)) {
      allowedDirs.add(path.resolve(dir));
    }
  }

  const allowedExact = collectRegisteredTakeMediaPaths(core);
  for (const take of Array.isArray(state?.takes) ? state.takes : []) {
    for (const extra of [take?.stemsBundle?.bundleDir, take?.stemsBundle?.manifestPath]) {
      if (typeof extra === 'string' && extra.trim() && !isUncPath(extra)) {
        allowedExact.add(normalizePathForCompare(extra));
      }
    }
  }

  const normalized = normalizePathForCompare(targetPath);
  const isTrusted =
    allowedExact.has(normalized) ||
    Array.from(allowedDirs).some((dir) => isPathInsideDir(targetPath, dir));

  if (!isTrusted) {
    throw new Error('拒绝打开未登记的受限路径');
  }

  const resolved = path.resolve(targetPath);
  if (!fs.existsSync(resolved)) return null;
  const real = fs.realpathSync(resolved);
  if (isUncPath(real)) {
    throw new Error('拒绝打开非法或 UNC 路径');
  }
  const realTrusted =
    allowedExact.has(normalizePathForCompare(real)) ||
    Array.from(allowedDirs).some((dir) => isPathInsideDir(real, dir));
  if (!realTrusted) {
    throw new Error('拒绝打开越界的符号链接路径');
  }
  return real;
}

function isTrustedRendererUrl(rawUrl, expectedIndexPath) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'file:') return false;
    const urlFilePath = fileURLToPath(parsed);
    const normUrlPath = normalizePathForCompare(urlFilePath);
    const normExpected = normalizePathForCompare(expectedIndexPath);
    return normUrlPath === normExpected;
  } catch {
    return false;
  }
}

function parseCookies(cookieHeader) {
  const map = Object.create(null);
  if (typeof cookieHeader !== 'string' || !cookieHeader) return map;
  for (const pair of cookieHeader.split(';')) {
    const idx = pair.indexOf('=');
    if (idx <= 0) continue;
    const name = pair.slice(0, idx).trim();
    const rawVal = pair.slice(idx + 1).trim();
    if (!name) continue;
    try {
      map[name] = decodeURIComponent(rawVal);
    } catch {
      map[name] = rawVal;
    }
  }
  return map;
}

function isLoopbackHostHeader(hostHeader, expectedPort = null) {
  if (typeof hostHeader !== 'string' || !hostHeader.trim()) return false;
  if (/[\s\/\\@]/.test(hostHeader)) return false;
  try {
    const parsed = new URL(`http://${hostHeader}`);
    const host = parsed.hostname.toLowerCase();
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]' && host !== '::1') {
      return false;
    }
    if (expectedPort !== null && expectedPort !== undefined) {
      const portStr = parsed.port || '80';
      if (portStr !== String(expectedPort)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function isLoopbackOrigin(originHeader, expectedPort) {
  if (typeof originHeader !== 'string' || !originHeader) return false;
  try {
    const parsed = new URL(originHeader);
    if (parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]' && host !== '::1') {
      return false;
    }
    const portStr = parsed.port || '80';
    return portStr === String(expectedPort);
  } catch {
    return false;
  }
}

function streamSafeMediaFile(req, res, targetPath, { mimeMap = MEDIA_MIME_MAP, extraHeaders = {} } = {}) {
  if (!targetPath || !fs.existsSync(targetPath)) {
    if (!res.headersSent) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
      res.end('Not found');
    }
    return;
  }

  let stat;
  try {
    stat = fs.statSync(targetPath);
  } catch {
    if (!res.headersSent) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
      res.end('Not found');
    }
    return;
  }

  if (!stat.isFile()) {
    if (!res.headersSent) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
      res.end('Forbidden');
    }
    return;
  }

  const ext = path.extname(targetPath).toLowerCase();
  const contentType = mimeMap[ext] || 'application/octet-stream';
  const baseHeaders = {
    'Accept-Ranges': 'bytes',
    'Content-Type': contentType,
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  };

  const range = req.headers.range;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
    if (!match || (match[1] === '' && match[2] === '') || stat.size === 0) {
      res.writeHead(416, {
        'Content-Range': `bytes */${stat.size}`,
        'X-Content-Type-Options': 'nosniff',
      });
      res.end();
      return;
    }

    let start;
    let end;
    if (match[1] === '') {
      const suffixLen = parseInt(match[2], 10);
      if (!Number.isFinite(suffixLen) || suffixLen <= 0) {
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}`, 'X-Content-Type-Options': 'nosniff' });
        res.end();
        return;
      }
      start = Math.max(0, stat.size - suffixLen);
      end = stat.size - 1;
    } else {
      start = parseInt(match[1], 10);
      end = match[2] ? Math.min(parseInt(match[2], 10), stat.size - 1) : stat.size - 1;
    }

    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= stat.size || start > end) {
      res.writeHead(416, {
        'Content-Range': `bytes */${stat.size}`,
        'X-Content-Type-Options': 'nosniff',
      });
      res.end();
      return;
    }

    res.writeHead(206, {
      ...baseHeaders,
      'Content-Range': `bytes ${start}-${end}/${stat.size}`,
      'Content-Length': end - start + 1,
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = fs.createReadStream(targetPath, { start, end });
    stream.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
        res.end('Read error');
      } else {
        res.destroy();
      }
    });
    res.on('close', () => {
      if (!stream.destroyed) stream.destroy();
    });
    stream.pipe(res);
    return;
  }

  if (stat.size === 0 || req.method === 'HEAD') {
    res.writeHead(200, { ...baseHeaders, 'Content-Length': stat.size });
    res.end();
    return;
  }

  const stream = fs.createReadStream(targetPath);
  stream.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
      res.end('Read error');
    } else {
      res.destroy();
    }
  });
  res.on('close', () => {
    if (!stream.destroyed) stream.destroy();
  });

  res.writeHead(200, {
    ...baseHeaders,
    'Content-Length': stat.size,
  });
  stream.pipe(res);
}

function createLocalMediaRequestHandler({ core, mediaToken, trustedIrFiles = null }) {
  return async (req, res) => {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
        res.end('Method Not Allowed');
        return;
      }

      if (req.headers.host && !isLoopbackHostHeader(req.headers.host)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
        res.end('Forbidden');
        return;
      }

      let urlObj;
      try {
        urlObj = new URL(req.url, 'http://127.0.0.1');
      } catch {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
        res.end('Bad Request');
        return;
      }

      const providedToken = urlObj.searchParams.get('token');
      if (!timingSafeTokenEqual(providedToken, mediaToken)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
        res.end('Forbidden');
        return;
      }

      // Disallow cross-origin web requests; only allow Electron file:// / opaque null origin after valid 256-bit token
      const origin = req.headers.origin;
      const corsHeaders = {};
      if (origin !== undefined) {
        if (origin === 'file://' || origin === 'null') {
          corsHeaders['Access-Control-Allow-Origin'] = origin;
          corsHeaders.Vary = 'Origin';
        } else {
          res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
          res.end('Forbidden');
          return;
        }
      }

      if (urlObj.pathname === '/media') {
        const reqPath = urlObj.searchParams.get('path');
        const targetPath = resolveAllowedMediaPath(core, reqPath);
        if (!targetPath) {
          res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
          res.end('Forbidden');
          return;
        }
        streamSafeMediaFile(req, res, targetPath, { extraHeaders: corsHeaders });
        return;
      }

      if (urlObj.pathname === '/reverb-ir') {
        const presetId = urlObj.searchParams.get('preset') || 'plate';
        const decaySec = parseQueryNumber(urlObj.searchParams.get('decay'));
        const preDelayMs = parseQueryNumber(urlObj.searchParams.get('preDelay'));
        const customIrPath = urlObj.searchParams.get('customPath') || null;
        const resolved = await resolveAllowedIrPathAsync(
          core,
          { presetId, decaySec, preDelayMs, customIrPath },
          { trustedIrFiles }
        );
        if (!resolved.allowed) {
          res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
          res.end('Forbidden');
          return;
        }
        if (!resolved.path) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
          res.end('Not found');
          return;
        }
        streamSafeMediaFile(req, res, resolved.path, { extraHeaders: corsHeaders });
        return;
      }

      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
      res.end('Not found');
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
        res.end('Internal Server Error');
      } else {
        res.destroy();
      }
    }
  };
}

module.exports = {
  ALLOWED_VIDEO_EXTS,
  ALLOWED_AUDIO_EXTS,
  ALLOWED_MEDIA_EXTS,
  ALLOWED_IR_EXTS,
  MEDIA_MIME_MAP,
  ALLOWED_SETTINGS_KEYS,
  ALLOWED_DAW_CONTROL_MODES,
  ALLOWED_HDR_POLICIES,
  ALLOWED_EXTERNAL_CAMERA_TYPES,
  ALLOWED_EXPORT_VIDEO_MODES,
  ALLOWED_EXPORT_AUDIO_CODECS,
  ALLOWED_AUDIO_SOURCE_MODES,
  ALLOWED_ALIGNMENT_KEYS,
  isPlainObject,
  timingSafeTokenEqual,
  isUncPath,
  normalizePathForCompare,
  isPathInsideDir,
  isValidIpv4,
  isWaveFile,
  validateLocalPathString,
  validateMediaFilePath,
  sanitizeSettingsPatch,
  sanitizeLoadedSettings,
  sanitizeExportStemsOptions,
  sanitizeExportVideoOptions,
  sanitizeAlignmentPatch,
  collectRegisteredTakeMediaPaths,
  collectRegisteredCustomIrPaths,
  parseQueryNumber,
  resolveAllowedMediaPath,
  resolveAllowedIrPath,
  resolveAllowedIrPathAsync,
  resolveAllowedRevealPath,
  isTrustedRendererUrl,
  parseCookies,
  isLoopbackHostHeader,
  isLoopbackOrigin,
  streamSafeMediaFile,
  createLocalMediaRequestHandler,
};
