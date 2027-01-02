/**
 * Optional standalone local HTTP server serving both the Desktop Studio UI and its API.
 * Enables browser preview/testing and fallback browser usage without Electron.
 */
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { ToneSyncCore } = require('./appCore');
const { detectStudioOne } = require('./studioOne');
const {
  ALLOWED_AUDIO_SOURCE_MODES,
  isPlainObject,
  timingSafeTokenEqual,
  isPathInsideDir,
  validateMediaFilePath,
  sanitizeSettingsPatch,
  sanitizeExportStemsOptions,
  sanitizeExportVideoOptions,
  sanitizeAlignmentPatch,
  parseQueryNumber,
  resolveAllowedMediaPath,
  resolveAllowedIrPathAsync,
  parseCookies,
  isLoopbackHostHeader,
  isLoopbackOrigin,
  streamSafeMediaFile,
} = require('./security');

const MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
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

const MAX_JSON_BODY_BYTES = 1024 * 1024; // 1 MiB
const SESSION_COOKIE_NAME = 'tonesync_session';

const SECURITY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
});

function createHttpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function assertRequiredString(value, fieldName) {
  if (typeof value !== 'string' || !value.trim()) {
    throw createHttpError(400, `${fieldName} 必须是非空字符串`);
  }
  return value;
}

function assertOptionalString(value, fieldName) {
  if (value !== null && value !== undefined && typeof value !== 'string') {
    throw createHttpError(400, `${fieldName} 必须是字符串`);
  }
  return value;
}

function readBodyJson(req, maxBytes = MAX_JSON_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        req.resume();
        fail(createHttpError(413, '请求体超出最大体积限制 (1 MB)'));
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) {
        settled = true;
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        settled = true;
        resolve(parsed);
      } catch {
        fail(createHttpError(400, '请求正文不是合法的 JSON'));
      }
    });

    req.on('error', (err) => fail(err));
  });
}

function extractExplicitToken(req, urlObj = null) {
  const headerToken = req.headers['x-tonesync-token'];
  if (typeof headerToken === 'string' && headerToken) return headerToken;

  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    const bearer = auth.slice(7).trim();
    if (bearer) return bearer;
  }

  if (urlObj) {
    const qToken = urlObj.searchParams.get('token');
    if (qToken) return qToken;
  }

  return null;
}

function extractSessionToken(req, urlObj = null, { allowCookie = true, allowQuery = true } = {}) {
  const explicit = extractExplicitToken(req, allowQuery ? urlObj : null);
  if (explicit) return explicit;
  if (allowCookie) {
    const cookies = parseCookies(req.headers.cookie);
    if (cookies[SESSION_COOKIE_NAME]) return cookies[SESSION_COOKIE_NAME];
  }
  return null;
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  if (res.headersSent) return;
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...SECURITY_HEADERS,
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

async function startStandaloneServer({
  port = 38480,
  baseDir = path.join(__dirname, '..'),
  httpPort = 38470,
  httpsPort = 38471,
  maxBodyBytes = MAX_JSON_BODY_BYTES,
} = {}) {
  const core = new ToneSyncCore({ baseDir, httpPort, httpsPort });
  await core.init();
  const rendererDir = path.resolve(baseDir, 'renderer');
  const sessionToken = crypto.randomBytes(32).toString('hex');

  const server = http.createServer(async (req, res) => {
    try {
      const actualPort = server.address()?.port || port;

      if (!isLoopbackHostHeader(req.headers.host, actualPort)) {
        sendJson(res, 403, { error: 'Forbidden host' });
        return;
      }

      let urlObj;
      try {
        urlObj = new URL(req.url, `http://127.0.0.1:${actualPort}`);
      } catch {
        sendJson(res, 400, { error: 'Invalid request URL' });
        return;
      }

      const p = urlObj.pathname;
      const origin = req.headers.origin;
      const secFetchSite = req.headers['sec-fetch-site'];

      // Reject cross-origin Origin or Sec-Fetch-Site headers on API/media endpoints
      const isCrossSiteOrigin = () => {
        if (origin !== undefined && !isLoopbackOrigin(origin, actualPort)) return true;
        if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') return true;
        return false;
      };

      if (req.method === 'GET' && p === '/media') {
        if (isCrossSiteOrigin()) {
          sendJson(res, 403, { error: 'Cross-origin request forbidden' });
          return;
        }
        const token = extractSessionToken(req, urlObj, { allowCookie: true, allowQuery: true });
        if (!timingSafeTokenEqual(token, sessionToken)) {
          sendJson(res, 401, { error: 'Unauthorized' });
          return;
        }
        const targetPath = resolveAllowedMediaPath(core, urlObj.searchParams.get('path'));
        if (!targetPath) {
          sendJson(res, 403, { error: 'Forbidden media path' });
          return;
        }
        streamSafeMediaFile(req, res, targetPath, { mimeMap: MIME, extraHeaders: SECURITY_HEADERS });
        return;
      }

      if (req.method === 'GET' && p === '/reverb-ir') {
        if (isCrossSiteOrigin()) {
          sendJson(res, 403, { error: 'Cross-origin request forbidden' });
          return;
        }
        const token = extractSessionToken(req, urlObj, { allowCookie: true, allowQuery: true });
        if (!timingSafeTokenEqual(token, sessionToken)) {
          sendJson(res, 401, { error: 'Unauthorized' });
          return;
        }
        const resolved = await resolveAllowedIrPathAsync(core, {
          presetId: urlObj.searchParams.get('preset') || 'plate',
          decaySec: parseQueryNumber(urlObj.searchParams.get('decay')),
          preDelayMs: parseQueryNumber(urlObj.searchParams.get('preDelay')),
          customIrPath: urlObj.searchParams.get('customPath') || null,
        });
        if (!resolved.allowed) {
          sendJson(res, 403, { error: 'Forbidden IR path' });
          return;
        }
        if (!resolved.path) {
          sendJson(res, 404, { error: 'Not found' });
          return;
        }
        streamSafeMediaFile(req, res, resolved.path, { mimeMap: MIME, extraHeaders: SECURITY_HEADERS });
        return;
      }

      if (req.method === 'GET' && p === '/api/bootstrap') {
        if (isCrossSiteOrigin()) {
          sendJson(res, 403, { error: 'Cross-origin request forbidden' });
          return;
        }
        const token = extractSessionToken(req, urlObj, { allowCookie: true, allowQuery: true });
        if (!timingSafeTokenEqual(token, sessionToken)) {
          sendJson(res, 401, { error: 'Unauthorized' });
          return;
        }
        const snap = await core.getFullSnapshot();
        sendJson(res, 200, {
          ...snap,
          mediaBaseUrl: `http://127.0.0.1:${actualPort}`,
          mediaToken: sessionToken,
        });
        return;
      }

      if (req.method === 'POST' && p.startsWith('/api/')) {
        if (isCrossSiteOrigin()) {
          sendJson(res, 403, { error: 'Cross-origin POST forbidden' });
          return;
        }

        const contentType = String(req.headers['content-type'] || '').toLowerCase();
        if (!contentType.startsWith('application/json')) {
          sendJson(res, 415, { error: 'Content-Type 必须为 application/json' });
          return;
        }

        // POST endpoints require explicit header token (never cookie alone) to prevent CSRF
        const token = extractSessionToken(req, urlObj, { allowCookie: false, allowQuery: false });
        if (!timingSafeTokenEqual(token, sessionToken)) {
          sendJson(res, 401, { error: 'Unauthorized' });
          return;
        }

        const body = await readBodyJson(req, maxBodyBytes);
        if (!isPlainObject(body)) {
          sendJson(res, 400, { error: 'JSON 请求体必须是对象' });
          return;
        }

        let result = null;
        if (p === '/api/update-settings') {
          const cleanPatch = sanitizeSettingsPatch(body);
          for (const dirKey of ['roundTripWatchDir', 'videoUploadDir', 'exportDir']) {
            if (Object.prototype.hasOwnProperty.call(cleanPatch, dirKey)) {
              if (!isPathInsideDir(cleanPatch[dirKey], core.baseDir)) {
                throw createHttpError(403, `独立服务模式禁止将 ${dirKey} 设置在工作区目录之外`);
              }
            }
          }
          if (
            Object.prototype.hasOwnProperty.call(cleanPatch, 'studioOneSongDir') &&
            cleanPatch.studioOneSongDir &&
            (!fs.existsSync(cleanPatch.studioOneSongDir) || !fs.statSync(cleanPatch.studioOneSongDir).isDirectory())
          ) {
            throw createHttpError(400, 'studioOneSongDir 必须是已存在的本地目录');
          }
          result = await core.updateSettings(cleanPatch);
        } else if (p === '/api/create-take') {
          assertOptionalString(body.name, 'name');
          core.createTake(body.name);
          result = await core.getFullSnapshot();
        } else if (p === '/api/select-take') {
          assertRequiredString(body.takeId, 'takeId');
          core.selectTake(body.takeId);
          result = await core.getFullSnapshot();
        } else if (p === '/api/rename-take') {
          assertRequiredString(body.takeId, 'takeId');
          if (typeof body.name !== 'string') {
            throw createHttpError(400, 'name 必须是字符串');
          }
          core.renameTake(body.takeId, body.name);
          result = await core.getFullSnapshot();
        } else if (p === '/api/delete-take') {
          assertRequiredString(body.takeId, 'takeId');
          core.deleteTake(body.takeId);
          result = await core.getFullSnapshot();
        } else if (p === '/api/attach-video') {
          assertOptionalString(body.takeId, 'takeId');
          const safePath = validateMediaFilePath(body.filePath, 'video');
          await core.attachVideo(safePath, body.takeId);
          result = await core.getFullSnapshot();
        } else if (p === '/api/attach-raw-audio') {
          assertOptionalString(body.takeId, 'takeId');
          const safePath = validateMediaFilePath(body.filePath, 'audio');
          await core.attachRawAudio(safePath, body.takeId);
          result = await core.getFullSnapshot();
        } else if (p === '/api/attach-processed-audio') {
          assertOptionalString(body.takeId, 'takeId');
          if (
            body.mode !== null &&
            body.mode !== undefined &&
            (typeof body.mode !== 'string' || !ALLOWED_AUDIO_SOURCE_MODES.has(body.mode))
          ) {
            throw createHttpError(400, `无效的音频源模式: ${String(body.mode)}`);
          }
          const safePath = validateMediaFilePath(body.filePath, 'audio');
          await core.attachProcessedAudio(safePath, body.takeId, body.mode);
          result = await core.getFullSnapshot();
        } else if (p === '/api/set-audio-source') {
          assertRequiredString(body.takeId, 'takeId');
          if (typeof body.mode !== 'string' || !ALLOWED_AUDIO_SOURCE_MODES.has(body.mode)) {
            throw createHttpError(400, `无效的音频源模式: ${String(body.mode)}`);
          }
          core.setActiveAudioSource(body.takeId, body.mode);
          result = await core.getFullSnapshot();
        } else if (p === '/api/auto-align') {
          assertOptionalString(body.takeId, 'takeId');
          await core.runAutoAlign(body.takeId);
          const snap = await core.getFullSnapshot();
          const waveforms = await core.getTakeWaveforms(snap.activeTakeId);
          result = { ...snap, waveforms };
        } else if (p === '/api/update-alignment') {
          assertRequiredString(body.takeId, 'takeId');
          const cleanPatch = sanitizeAlignmentPatch(body.patch);
          core.updateAlignment(body.takeId, cleanPatch);
          result = await core.getFullSnapshot();
        } else if (p === '/api/get-waveforms') {
          assertOptionalString(body.takeId, 'takeId');
          result = await core.getTakeWaveforms(body.takeId);
        } else if (p === '/api/update-fx') {
          assertRequiredString(body.takeId, 'takeId');
          if (!isPlainObject(body.fxPatch)) throw createHttpError(400, '效果器参数必须是对象');
          core.updateFx(body.takeId, body.fxPatch);
          result = await core.getFullSnapshot();
        } else if (p === '/api/update-trim') {
          assertRequiredString(body.takeId, 'takeId');
          if (!isPlainObject(body.trimPatch)) throw createHttpError(400, '裁切参数必须是对象');
          core.updateTrim(body.takeId, body.trimPatch);
          result = await core.getFullSnapshot();
        } else if (p === '/api/start-recording') {
          result = await core.startSyncedRecording('desktop');
        } else if (p === '/api/stop-recording') {
          result = await core.stopSyncedRecording('desktop');
        } else if (p === '/api/toggle-recording') {
          result = await core.toggleSyncedRecording('desktop');
        } else if (p === '/api/discard-restart-recording') {
          assertOptionalString(body.uploadId, 'uploadId');
          result = await core.discardAndRestartRecording({ origin: 'desktop', uploadId: body.uploadId || null });
        } else if (p === '/api/refresh-studio-one') {
          core.studioOneStatus = await detectStudioOne();
          result = await core.getFullSnapshot();
        } else if (p === '/api/list-midi-ports') {
          result = await core.listMidiPorts();
        } else if (p === '/api/list-device-tokens') {
          result = { tokens: core.listDeviceTokens() };
        } else if (p === '/api/create-device-token') {
          const created = core.createDeviceToken(body);
          result = { ...created, snapshot: await core.getFullSnapshot() };
        } else if (p === '/api/revoke-device-token') {
          assertRequiredString(body.tokenId, 'tokenId');
          core.revokeDeviceToken(body.tokenId);
          result = await core.getFullSnapshot();
        } else if (p === '/api/rotate-lan-token') {
          core.rotateLanPairingToken();
          result = await core.getFullSnapshot();
        } else if (p === '/api/reset-local-ca') {
          const r = await core.resetLocalCa();
          result = { ...r, snapshot: await core.getFullSnapshot() };
        } else if (p === '/api/generate-proxy') {
          assertOptionalString(body.takeId, 'takeId');
          await core.generateTakeProxy(body.takeId);
          result = await core.getFullSnapshot();
        } else if (p === '/api/select-candidate-audio') {
          assertRequiredString(body.takeId, 'takeId');
          const safePath = validateMediaFilePath(body.candidatePath, 'audio');
          await core.selectCandidateRawAudio(body.takeId, safePath);
          result = await core.getFullSnapshot();
        } else if (p === '/api/import-media-batch') {
          if (!Array.isArray(body.filePaths) || body.filePaths.length === 0) {
            throw createHttpError(400, 'filePaths 必须是非空数组');
          }
          const r = await core.importMediaBatch(body.filePaths);
          result = { ...r, snapshot: await core.getFullSnapshot() };
        } else if (p === '/api/probe-external-camera') {
          const r = await core.probeExternalCamera();
          result = { result: r, snapshot: await core.getFullSnapshot() };
        } else if (p === '/api/export-stems') {
          assertRequiredString(body.takeId, 'takeId');
          const cleanOptions = sanitizeExportStemsOptions(body.options);
          const r = await core.exportAlignedStems(body.takeId, cleanOptions);
          result = { bundle: r.bundle, snapshot: await core.getFullSnapshot() };
        } else if (p === '/api/export-video') {
          assertRequiredString(body.takeId, 'takeId');
          const cleanOptions = sanitizeExportVideoOptions(body.options);
          const r = await core.exportFinalVideo(body.takeId, cleanOptions);
          result = { exportRecord: r.exportRecord, snapshot: await core.getFullSnapshot() };
        } else {
          sendJson(res, 404, { error: 'Unknown endpoint' });
          return;
        }

        const mediaBaseUrl = `http://127.0.0.1:${actualPort}`;
        if (result && typeof result === 'object' && 'activeTake' in result) {
          result = { ...result, mediaBaseUrl, mediaToken: sessionToken };
        } else if (result && result.snapshot) {
          result.snapshot = { ...result.snapshot, mediaBaseUrl, mediaToken: sessionToken };
        }
        sendJson(res, 200, result);
        return;
      }

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendJson(res, 405, { error: 'Method Not Allowed' });
        return;
      }

      // Static renderer assets
      let decodedPath;
      try {
        decodedPath = decodeURIComponent(p);
      } catch {
        sendJson(res, 400, { error: 'Invalid path encoding' });
        return;
      }
      if (decodedPath.includes('\0')) {
        sendJson(res, 400, { error: 'Invalid path' });
        return;
      }

      const rel = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
      const full = path.resolve(rendererDir, rel);
      if (isPathInsideDir(full, rendererDir) && fs.existsSync(full) && fs.statSync(full).isFile()) {
        const extraHeaders = { ...SECURITY_HEADERS };
        const qToken = urlObj.searchParams.get('token');
        if (decodedPath === '/' && timingSafeTokenEqual(qToken, sessionToken)) {
          extraHeaders['Set-Cookie'] = `${SESSION_COOKIE_NAME}=${encodeURIComponent(sessionToken)}; HttpOnly; SameSite=Strict; Path=/`;
        }
        streamSafeMediaFile(req, res, full, { mimeMap: MIME, extraHeaders });
        return;
      }

      if (!res.headersSent) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
        res.end('Not found');
      }
    } catch (err) {
      const status = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
      if (!res.headersSent) {
        const extraHeaders = status === 413 ? { Connection: 'close' } : {};
        sendJson(res, status, { error: err?.message || 'Internal Server Error' }, extraHeaders);
      } else {
        res.destroy();
      }
    }
  });

  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  const actualPort = server.address().port;
  const url = `http://127.0.0.1:${actualPort}`;
  return {
    server,
    core,
    url,
    sessionToken,
    authenticatedUrl: `${url}/?token=${encodeURIComponent(sessionToken)}`,
  };
}

if (require.main === module) {
  startStandaloneServer().then(({ authenticatedUrl }) => {
    console.log(`Camera2StudioRecording standalone preview listening at ${authenticatedUrl}`);
  });
}

module.exports = { startStandaloneServer, readBodyJson };
