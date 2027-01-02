/**
 * Unified Media Upload Engine for v0.0.4 (Issues #19 & #24):
 *  - Chunked resumable uploads (`POST /api/v1/uploads/init`, `PUT /:id/chunk`, `GET /:id/status`, `POST /:id/complete`, `DELETE /:id`)
 *  - Live Safari WebCam streaming chunks with 5s server-side deferred auto-commit & lossless faststart remux (`salvage` supported)
 *  - Apple Shortcuts raw binary stream upload (`POST /api/v1/upload-video`) with container magic sniffing
 *  - Disk free-space preflight (`fs.promises.statfs` + 512 MiB headroom), concurrency cap, 32 GiB ceiling, 24h GC
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { ALLOWED_VIDEO_EXTS, isPathInsideDir, validateLocalPathString } = require('./security');
const { remuxStreamRecording } = require('./ffmpeg');

const DEFAULT_MAX_CONCURRENT_UPLOADS = 4;
const DEFAULT_MAX_RESUMABLE_BYTES = 32 * 1024 * 1024 * 1024; // 32 GiB
const DEFAULT_MIN_DISK_HEADROOM_BYTES = 512 * 1024 * 1024; // 512 MiB
const DEFAULT_MAX_CHUNK_BYTES = 64 * 1024 * 1024; // 64 MiB per chunk request
const DEFAULT_STALE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const DEFAULT_DEFER_COMMIT_MS = 5000;

const RAW_VIDEO_CONTENT_TYPES = new Map([
  ['video/quicktime', '.mov'],
  ['video/mp4', '.mp4'],
  ['video/x-m4v', '.m4v'],
  ['video/webm', '.webm'],
  ['video/x-matroska', '.mkv'],
  ['application/octet-stream', null],
]);

function createUploadError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function isValidUploadId(uploadId) {
  return typeof uploadId === 'string' && /^[a-f0-9]{32}$/.test(uploadId);
}

function sanitizeBaseStem(rawName, ext = '') {
  const base = path.basename(String(rawName || 'iphone_video'));
  const stem = ext && base.toLowerCase().endsWith(ext) ? base.slice(0, -ext.length) : path.basename(base, path.extname(base));
  return (
    stem
      .replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, '_')
      .slice(0, 48) || 'iphone'
  );
}

function sniffVideoContainer(headBuf, contentType = '') {
  const ct = String(contentType || '').split(';')[0].trim().toLowerCase();
  const ctExt = RAW_VIDEO_CONTENT_TYPES.get(ct) || null;
  if (!Buffer.isBuffer(headBuf) || headBuf.length < 8) {
    return { valid: false, ext: ctExt };
  }

  // ISO BMFF (MP4 / QuickTime MOV): box type at offset 4..8
  const box4 = headBuf.toString('ascii', 4, 8);
  if (box4 === 'ftyp') {
    const brand = headBuf.length >= 12 ? headBuf.toString('ascii', 8, 12) : '';
    if (brand === 'qt  ' || ctExt === '.mov') {
      return { valid: true, ext: '.mov', format: 'quicktime' };
    }
    return { valid: true, ext: ctExt === '.m4v' ? '.m4v' : '.mp4', format: 'isobmff' };
  }
  if (box4 === 'moov' || box4 === 'mdat' || box4 === 'wide' || box4 === 'free' || box4 === 'skip') {
    return { valid: true, ext: ctExt || '.mov', format: 'isobmff' };
  }

  // EBML (WebM / Matroska): 0x1A 0x45 0xDF 0xA3
  if (headBuf[0] === 0x1a && headBuf[1] === 0x45 && headBuf[2] === 0xdf && headBuf[3] === 0xa3) {
    const ascii = headBuf.toString('latin1').toLowerCase();
    if (ascii.includes('webm') || ctExt === '.webm') {
      return { valid: true, ext: '.webm', format: 'ebml' };
    }
    if (ascii.includes('matroska') || ctExt === '.mkv') {
      return { valid: true, ext: '.mkv', format: 'ebml' };
    }
    return { valid: true, ext: '.webm', format: 'ebml' };
  }

  return { valid: false, ext: null };
}

function unlinkSafe(filePath) {
  if (!filePath) return Promise.resolve();
  return fs.promises.unlink(filePath).catch(() => {});
}

async function moveFileAcrossFs(
  srcPath,
  destPath,
  { renameFn = fs.promises.rename, copyFileFn = fs.promises.copyFile, unlinkFn = unlinkSafe } = {}
) {
  try {
    await renameFn(srcPath, destPath);
    return;
  } catch (err) {
    if (!err || err.code !== 'EXDEV') {
      throw err;
    }
  }

  // Windows cross-drive EXDEV fallback: copy to hidden temp file on destination volume,
  // atomically rename into place, then remove source so destination never holds partial files.
  const destDir = path.dirname(destPath);
  await fs.promises.mkdir(destDir, { recursive: true });
  const tmpDest = path.join(
    destDir,
    `.moving_${process.pid}_${Date.now()}_${crypto.randomBytes(6).toString('hex')}.tmp`
  );
  try {
    await copyFileFn(srcPath, tmpDest);
    await fs.promises.rename(tmpDest, destPath);
  } catch (copyErr) {
    await unlinkFn(tmpDest);
    throw copyErr;
  }
  await unlinkFn(srcPath);
}

async function checkDiskFreeSpace(targetDir, requiredBytes, headroomBytes = DEFAULT_MIN_DISK_HEADROOM_BYTES) {
  if (typeof fs.promises.statfs !== 'function') {
    return { ok: true, availableBytes: null };
  }
  try {
    const probeDir = fs.existsSync(targetDir) ? targetDir : path.dirname(targetDir);
    const st = await fs.promises.statfs(probeDir);
    const avail = Number(st.bavail) * Number(st.bsize);
    const needed = Math.max(0, Number(requiredBytes) || 0) + Math.max(0, Number(headroomBytes) || 0);
    if (Number.isFinite(avail) && avail > 0 && avail < needed) {
      return { ok: false, availableBytes: avail, neededBytes: needed };
    }
    return { ok: true, availableBytes: avail, neededBytes: needed };
  } catch {
    return { ok: true, availableBytes: null };
  }
}

class UploadEngine {
  constructor({
    uploadsDir,
    stagingDir = null,
    maxConcurrentUploads = DEFAULT_MAX_CONCURRENT_UPLOADS,
    maxResumableUploadBytes = DEFAULT_MAX_RESUMABLE_BYTES,
    minDiskHeadroomBytes = DEFAULT_MIN_DISK_HEADROOM_BYTES,
    staleTtlMs = DEFAULT_STALE_TTL_MS,
    defaultDeferCommitMs = DEFAULT_DEFER_COMMIT_MS,
    onVideoCommitted = null,
  }) {
    this.uploadsDir = uploadsDir;
    // Preserve C4: default stagingDir outside uploadsDir when provided; if inside uploadsDir, create LAZILY only on init!
    this.stagingDir = stagingDir || path.join(uploadsDir, '.staging');
    this._stagingInsideUploads = isPathInsideDir(this.stagingDir, this.uploadsDir);
    this.maxConcurrentUploads = Math.max(1, Number(maxConcurrentUploads) || DEFAULT_MAX_CONCURRENT_UPLOADS);
    this.maxResumableUploadBytes =
      Number.isFinite(maxResumableUploadBytes) && maxResumableUploadBytes > 0
        ? maxResumableUploadBytes
        : DEFAULT_MAX_RESUMABLE_BYTES;
    this.minDiskHeadroomBytes = Math.max(0, Number(minDiskHeadroomBytes ?? DEFAULT_MIN_DISK_HEADROOM_BYTES));
    this.staleTtlMs = Math.max(1000, Number(staleTtlMs) || DEFAULT_STALE_TTL_MS);
    this.defaultDeferCommitMs = Math.max(0, Number(defaultDeferCommitMs ?? DEFAULT_DEFER_COMMIT_MS));
    this.onVideoCommitted = typeof onVideoCommitted === 'function' ? onVideoCommitted : null;

    this.sessions = new Map(); // uploadId -> session
    this._autoCommitTimers = new Map(); // uploadId -> timer
    this._completing = new Map(); // uploadId -> Promise
    this._gcTimer = null;

    // Periodic 30-min GC for stale staging files
    this._gcTimer = setInterval(() => {
      this.cleanupStaleUploads().catch(() => {});
    }, 30 * 60 * 1000);
    if (this._gcTimer.unref) this._gcTimer.unref();
  }

  setUploadsDir(dirPath) {
    const clean = validateLocalPathString(dirPath, 'videoUploadDir', { allowEmpty: false });
    const resolved = path.resolve(clean);
    fs.mkdirSync(resolved, { recursive: true });
    this.uploadsDir = resolved;
    this._stagingInsideUploads = isPathInsideDir(this.stagingDir, this.uploadsDir);
    return this.uploadsDir;
  }

  _ensureStagingDir() {
    fs.mkdirSync(this.stagingDir, { recursive: true });
  }

  _maybeRemoveEmptyStagingDir() {
    if (!this._stagingInsideUploads) return;
    try {
      if (fs.existsSync(this.stagingDir) && fs.readdirSync(this.stagingDir).length === 0) {
        fs.rmdirSync(this.stagingDir);
      }
    } catch {}
  }

  _partPath(uploadId) {
    const p = path.join(this.stagingDir, `${uploadId}.part`);
    if (!isPathInsideDir(p, this.stagingDir)) {
      throw createUploadError(400, '非法 uploadId 路径');
    }
    return p;
  }

  _metaPath(uploadId) {
    const p = path.join(this.stagingDir, `${uploadId}.meta.json`);
    if (!isPathInsideDir(p, this.stagingDir)) {
      throw createUploadError(400, '非法 uploadId 路径');
    }
    return p;
  }

  _persistMeta(session) {
    try {
      this._ensureStagingDir();
      fs.writeFileSync(
        this._metaPath(session.uploadId),
        JSON.stringify({
          uploadId: session.uploadId,
          mode: session.mode,
          fileName: session.fileName,
          ext: session.ext,
          totalSize: session.totalSize,
          receivedBytes: session.receivedBytes,
          nextSeq: session.nextSeq,
          fingerprint: session.fingerprint,
          sessionId: session.sessionId,
          takeId: session.takeId,
          codecHint: session.codecHint,
          deferCommitMs: session.deferCommitMs,
          createdAtMs: session.createdAtMs,
          updatedAtMs: session.updatedAtMs,
        }),
        'utf8'
      );
    } catch {}
  }

  _loadSessionIfPresent(uploadId) {
    if (!isValidUploadId(uploadId)) return null;
    if (this.sessions.has(uploadId)) return this.sessions.get(uploadId);
    const metaPath = this._metaPath(uploadId);
    const partPath = this._partPath(uploadId);
    if (!fs.existsSync(metaPath)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      const partSize = fs.existsSync(partPath) ? fs.statSync(partPath).size : 0;
      const sess = {
        ...parsed,
        receivedBytes: Math.max(Number(parsed.receivedBytes) || 0, partSize),
        completed: false,
      };
      this.sessions.set(uploadId, sess);
      return sess;
    } catch {
      return null;
    }
  }

  _clearAutoCommitTimer(uploadId) {
    const t = this._autoCommitTimers.get(uploadId);
    if (t) {
      clearTimeout(t);
      this._autoCommitTimers.delete(uploadId);
    }
  }

  async initUpload({
    fileName = 'iphone_video.mp4',
    totalSize = null,
    mode = 'resumable',
    mimeType = '',
    fingerprint = null,
    sessionId = null,
    takeId = null,
    deferCommitMs = null,
    codecHint = '',
  } = {}) {
    const cleanMode = mode === 'stream' ? 'stream' : 'resumable';

    // Resumable fingerprint dedup: reuse existing staging session so network drops resume cleanly
    if (cleanMode === 'resumable' && typeof fingerprint === 'string' && fingerprint.trim()) {
      const fp = fingerprint.trim().slice(0, 128);
      for (const existing of this.sessions.values()) {
        if (!existing.completed && existing.mode === 'resumable' && existing.fingerprint === fp) {
          const partPath = this._partPath(existing.uploadId);
          const onDisk = fs.existsSync(partPath) ? fs.statSync(partPath).size : 0;
          existing.receivedBytes = onDisk;
          existing.updatedAtMs = Date.now();
          this._persistMeta(existing);
          return {
            ok: true,
            uploadId: existing.uploadId,
            mode: existing.mode,
            ext: existing.ext,
            receivedBytes: existing.receivedBytes,
            nextSeq: existing.nextSeq,
            chunkSizeBytes: 8 * 1024 * 1024,
            resumed: true,
          };
        }
      }
    }

    const activeCount = Array.from(this.sessions.values()).filter((s) => !s.completed).length;
    if (activeCount >= this.maxConcurrentUploads) {
      throw createUploadError(429, `并发上传数已达上限 (${this.maxConcurrentUploads})，请稍后重试`);
    }

    const parsedSize = totalSize !== null && totalSize !== undefined ? Number(totalSize) : null;
    if (parsedSize !== null && (!Number.isFinite(parsedSize) || parsedSize < 0)) {
      throw createUploadError(400, '无效的 totalSize 参数');
    }
    if (parsedSize !== null && parsedSize > this.maxResumableUploadBytes) {
      throw createUploadError(413, '上传文件大小超出最大允许上限');
    }

    const rawBase = path.basename(String(fileName || '').trim());
    const hasIllegal = /[:\0\r\n<>|"?*\\/]/.test(rawBase);
    let ext = !hasIllegal ? path.extname(rawBase).toLowerCase() : '';
    if (!ALLOWED_VIDEO_EXTS.has(ext)) {
      if (cleanMode === 'stream') {
        const lowerMime = String(mimeType || '').toLowerCase();
        if (lowerMime.includes('webm')) ext = '.webm';
        else if (lowerMime.includes('quicktime')) ext = '.mov';
        else if (lowerMime.includes('matroska')) ext = '.mkv';
        else ext = '.mp4';
      } else {
        throw createUploadError(400, '不支持的视频文件格式，仅允许 .mp4、.mov、.m4v、.webm、.mkv');
      }
    }

    const disk = await checkDiskFreeSpace(this.uploadsDir, parsedSize || 0, this.minDiskHeadroomBytes);
    if (!disk.ok) {
      throw createUploadError(507, '磁盘剩余空间不足（需保留至少 512 MB 安全余量），无法开始上传');
    }

    const uploadId = crypto.randomBytes(16).toString('hex');
    const now = Date.now();
    const effectiveDefer =
      cleanMode === 'stream'
        ? (deferCommitMs !== null && deferCommitMs !== undefined ? Math.max(0, Number(deferCommitMs) || 0) : this.defaultDeferCommitMs)
        : 0;

    const session = {
      uploadId,
      mode: cleanMode,
      fileName: rawBase || `iphone_video${ext}`,
      ext,
      totalSize: parsedSize,
      receivedBytes: 0,
      nextSeq: 0,
      fingerprint: typeof fingerprint === 'string' && fingerprint.trim() ? fingerprint.trim().slice(0, 128) : null,
      sessionId: typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim().slice(0, 64) : null,
      takeId: typeof takeId === 'string' && takeId.trim() ? takeId.trim().slice(0, 64) : null,
      codecHint: typeof codecHint === 'string' ? codecHint.slice(0, 64) : '',
      deferCommitMs: effectiveDefer,
      createdAtMs: now,
      updatedAtMs: now,
      completed: false,
      result: null,
    };

    this._ensureStagingDir();
    fs.writeFileSync(this._partPath(uploadId), Buffer.alloc(0));
    this.sessions.set(uploadId, session);
    this._persistMeta(session);

    return {
      ok: true,
      uploadId,
      mode: session.mode,
      ext: session.ext,
      receivedBytes: 0,
      nextSeq: 0,
      chunkSizeBytes: 8 * 1024 * 1024,
      resumed: false,
    };
  }

  async writeChunk(uploadId, bodyBuf, { seq = null, offset = null, endOfStream = false } = {}) {
    if (!isValidUploadId(uploadId)) {
      throw createUploadError(400, '无效的 uploadId');
    }
    const session = this._loadSessionIfPresent(uploadId);
    if (!session || session.completed) {
      throw createUploadError(404, '找不到对应的上传会话或会话已完成');
    }

    const buf = Buffer.isBuffer(bodyBuf) ? bodyBuf : Buffer.from(bodyBuf || '');
    if (buf.length > DEFAULT_MAX_CHUNK_BYTES) {
      throw createUploadError(413, '单个分片超出最大体积限制');
    }

    const parsedSeq = seq !== null && seq !== undefined && seq !== '' ? Number(seq) : session.nextSeq;
    const writeOffset =
      offset !== null && offset !== undefined && offset !== ''
        ? Number(offset)
        : session.receivedBytes;
    if (!Number.isInteger(writeOffset) || writeOffset < 0) {
      throw createUploadError(400, '无效的 chunk offset');
    }
    if (writeOffset + buf.length > this.maxResumableUploadBytes) {
      throw createUploadError(413, '上传体积超出最大允许上限');
    }

    // Stream-mode seq===0 header sanity check (reject blatantly non-video payloads early)
    if (session.mode === 'stream' && parsedSeq === 0 && writeOffset === 0 && buf.length >= 12) {
      const sniff = sniffVideoContainer(buf);
      if (!sniff.valid) {
        await this.abortUpload(uploadId);
        throw createUploadError(400, '流式上传首片不是合法的视频容器头部 (ftyp/moov/EBML)');
      }
    }

    if (buf.length > 0) {
      const partPath = this._partPath(uploadId);
      const fh = await fs.promises.open(partPath, fs.existsSync(partPath) ? 'r+' : 'w+');
      try {
        await fh.write(buf, 0, buf.length, writeOffset);
      } finally {
        await fh.close();
      }
      session.receivedBytes = Math.max(session.receivedBytes, writeOffset + buf.length);
    }

    if (Number.isInteger(parsedSeq) && parsedSeq >= session.nextSeq) {
      session.nextSeq = parsedSeq + 1;
    }
    session.updatedAtMs = Date.now();
    this._persistMeta(session);

    let autoCommitScheduled = false;
    if (endOfStream && session.mode === 'stream' && session.deferCommitMs > 0) {
      this._clearAutoCommitTimer(uploadId);
      const timer = setTimeout(() => {
        this._autoCommitTimers.delete(uploadId);
        this.completeUpload(uploadId, { salvage: false }).catch(() => {});
      }, session.deferCommitMs);
      if (timer.unref) timer.unref();
      this._autoCommitTimers.set(uploadId, timer);
      autoCommitScheduled = true;
    }

    return {
      ok: true,
      uploadId,
      receivedBytes: session.receivedBytes,
      nextSeq: session.nextSeq,
      endOfStream: Boolean(endOfStream),
      autoCommitScheduled,
    };
  }

  getStatus(uploadId) {
    if (!isValidUploadId(uploadId)) {
      throw createUploadError(400, '无效的 uploadId');
    }
    const session = this._loadSessionIfPresent(uploadId);
    if (!session) {
      throw createUploadError(404, '找不到对应的上传会话');
    }
    return {
      ok: true,
      uploadId: session.uploadId,
      mode: session.mode,
      fileName: session.fileName,
      totalSize: session.totalSize,
      receivedBytes: session.receivedBytes,
      nextSeq: session.nextSeq,
      completed: Boolean(session.completed),
      updatedAtMs: session.updatedAtMs,
    };
  }

  async completeUpload(uploadId, { salvage = false } = {}) {
    if (!isValidUploadId(uploadId)) {
      throw createUploadError(400, '无效的 uploadId');
    }
    if (this._completing.has(uploadId)) {
      return this._completing.get(uploadId);
    }
    const session = this._loadSessionIfPresent(uploadId);
    if (!session) {
      throw createUploadError(404, '找不到对应的上传会话');
    }
    if (session.completed && session.result) {
      return session.result;
    }

    this._clearAutoCommitTimer(uploadId);

    const run = (async () => {
      const partPath = this._partPath(uploadId);
      if (!fs.existsSync(partPath)) {
        throw createUploadError(404, '暂存分片文件不存在');
      }
      const stat = fs.statSync(partPath);
      if (stat.size <= 0) {
        await this.abortUpload(uploadId);
        throw createUploadError(400, '上传的视频文件为空（0 字节）');
      }

      const targetUploadsDir = path.resolve(this.uploadsDir);
      fs.mkdirSync(targetUploadsDir, { recursive: true });
      const stem = sanitizeBaseStem(session.fileName, session.ext);
      const outName = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}_${stem}${session.ext}`;
      const finalPath = path.join(targetUploadsDir, outName);
      if (!isPathInsideDir(finalPath, targetUploadsDir)) {
        throw createUploadError(400, '非法输出文件路径');
      }

      try {
        if (session.mode === 'stream') {
          await remuxStreamRecording({
            inputPath: partPath,
            outputPath: finalPath,
            salvage: Boolean(salvage),
            codecHint: session.codecHint,
          });
        } else {
          await moveFileAcrossFs(partPath, finalPath);
        }

        const finalStat = fs.statSync(finalPath);
        const uploadInfo = {
          path: finalPath,
          fileName: outName,
          originalName: session.fileName,
          sizeBytes: finalStat.size,
          sessionId: session.sessionId,
          takeId: session.takeId,
          source: session.mode,
          salvage: Boolean(salvage),
        };

        if (this.onVideoCommitted) {
          await this.onVideoCommitted(uploadInfo);
        }

        await unlinkSafe(partPath);
        await unlinkSafe(this._metaPath(uploadId));
        this._maybeRemoveEmptyStagingDir();

        session.completed = true;
        session.result = {
          ok: true,
          uploadId,
          fileName: outName,
          sizeBytes: finalStat.size,
          salvage: Boolean(salvage),
        };
        this.sessions.delete(uploadId);
        return session.result;
      } catch (err) {
        await unlinkSafe(finalPath);
        await unlinkSafe(partPath);
        await unlinkSafe(this._metaPath(uploadId));
        this.sessions.delete(uploadId);
        this._maybeRemoveEmptyStagingDir();
        const status = Number.isInteger(err?.statusCode) ? err.statusCode : 422;
        throw createUploadError(status, err?.message || '视频合成或校验失败');
      }
    })();

    this._completing.set(uploadId, run);
    try {
      return await run;
    } finally {
      this._completing.delete(uploadId);
    }
  }

  async abortUpload(uploadId) {
    if (!isValidUploadId(uploadId)) {
      throw createUploadError(400, '无效的 uploadId');
    }
    this._clearAutoCommitTimer(uploadId);
    this.sessions.delete(uploadId);
    await unlinkSafe(this._partPath(uploadId));
    await unlinkSafe(this._metaPath(uploadId));
    this._maybeRemoveEmptyStagingDir();
    return { ok: true, uploadId, aborted: true };
  }

  async handleRawBinaryStream(req, { maxBytes = this.maxResumableUploadBytes, onCommitted = null } = {}) {
    const rawCt = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (!RAW_VIDEO_CONTENT_TYPES.has(rawCt)) {
      throw createUploadError(400, `不支持的原始视频 Content-Type: ${rawCt || '(空)'}`);
    }

    const rawNameHdr = typeof req.headers['x-file-name'] === 'string' ? req.headers['x-file-name'].trim() : '';
    let decodedName = rawNameHdr;
    try {
      if (rawNameHdr) decodedName = decodeURIComponent(rawNameHdr);
    } catch {}
    const baseName = decodedName ? path.basename(decodedName) : '';
    if (baseName && /[:\0\r\n<>|"?*\\/]/.test(baseName)) {
      throw createUploadError(400, '非法的文件名字符');
    }
    const hdrExt = baseName ? path.extname(baseName).toLowerCase() : '';
    if (hdrExt && !ALLOWED_VIDEO_EXTS.has(hdrExt)) {
      throw createUploadError(400, `不支持的视频文件格式: ${hdrExt}`);
    }

    const contentLength = Number(req.headers['content-length']);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      throw createUploadError(413, '上传视频超出大小限制');
    }

    const targetUploadsDir = path.resolve(this.uploadsDir);
    const disk = await checkDiskFreeSpace(
      targetUploadsDir,
      Number.isFinite(contentLength) ? contentLength : 0,
      this.minDiskHeadroomBytes
    );
    if (!disk.ok) {
      throw createUploadError(507, '磁盘剩余空间不足');
    }

    fs.mkdirSync(targetUploadsDir, { recursive: true });
    const tmpName = `.raw_${Date.now()}_${crypto.randomBytes(6).toString('hex')}.tmp`;
    const tmpPath = path.join(targetUploadsDir, tmpName);
    let finalPath = null;
    let totalBytes = 0;
    const headChunks = [];
    let headLen = 0;

    try {
      await new Promise((resolve, reject) => {
        const ws = fs.createWriteStream(tmpPath);
        let failed = false;
        const fail = (err) => {
          if (failed) return;
          failed = true;
          try { ws.destroy(); } catch {}
          reject(err);
        };

        req.on('data', (chunk) => {
          if (failed) return;
          totalBytes += chunk.length;
          if (totalBytes > maxBytes) {
            req.resume();
            fail(createUploadError(413, '上传视频超出大小限制'));
            return;
          }
          if (headLen < 64) {
            const need = Math.min(chunk.length, 64 - headLen);
            headChunks.push(chunk.subarray(0, need));
            headLen += need;
          }
          if (!ws.write(chunk)) {
            req.pause();
            ws.once('drain', () => {
              if (!failed) req.resume();
            });
          }
        });
        req.on('aborted', () => fail(createUploadError(499, '客户端中断了上传')));
        req.on('error', (err) => fail(createUploadError(400, `上传流异常: ${err.message}`)));
        ws.on('error', (err) => fail(createUploadError(500, `写盘失败: ${err.message}`)));
        req.on('end', () => {
          if (!failed) ws.end();
        });
        ws.on('finish', () => {
          if (!failed) resolve();
        });
      });

      if (totalBytes <= 0) {
        throw createUploadError(400, '上传的视频文件为空（0 字节）');
      }

      const headBuf = Buffer.concat(headChunks);
      const sniff = sniffVideoContainer(headBuf, rawCt);
      const chosenExt = hdrExt || sniff.ext || RAW_VIDEO_CONTENT_TYPES.get(rawCt);
      if (!chosenExt || !ALLOWED_VIDEO_EXTS.has(chosenExt)) {
        throw createUploadError(400, '无法识别有效的视频容器魔数 (ftyp/moov/EBML)');
      }

      const originalName = baseName || `shortcut_video_${Date.now()}${chosenExt}`;
      const stem = sanitizeBaseStem(originalName, chosenExt);
      const outName = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}_${stem}${chosenExt}`;
      finalPath = path.join(targetUploadsDir, outName);
      if (!isPathInsideDir(finalPath, targetUploadsDir)) {
        throw createUploadError(400, '非法目标上传路径');
      }
      await moveFileAcrossFs(tmpPath, finalPath);

      const sessionId = typeof req.headers['x-tonesync-session'] === 'string'
        ? req.headers['x-tonesync-session'].trim().slice(0, 64)
        : null;
      const takeId = typeof req.headers['x-tonesync-take'] === 'string'
        ? req.headers['x-tonesync-take'].trim().slice(0, 64)
        : null;

      const uploadInfo = {
        path: finalPath,
        fileName: outName,
        originalName,
        sizeBytes: totalBytes,
        sessionId: sessionId || null,
        takeId: takeId || null,
        source: 'raw_stream',
      };

      const handler = onCommitted || this.onVideoCommitted;
      if (handler) {
        await handler(uploadInfo);
      }

      return { ok: true, fileName: outName, sizeBytes: totalBytes, ext: chosenExt };
    } catch (err) {
      await unlinkSafe(tmpPath);
      if (finalPath) await unlinkSafe(finalPath);
      throw err;
    }
  }

  async cleanupStaleUploads({ maxAgeMs = this.staleTtlMs, nowMs = Date.now() } = {}) {
    if (!fs.existsSync(this.stagingDir)) return { removedCount: 0 };
    let entries;
    try {
      entries = fs.readdirSync(this.stagingDir, { withFileTypes: true });
    } catch {
      return { removedCount: 0 };
    }
    let removedCount = 0;
    for (const e of entries) {
      if (!e.isFile()) continue;
      const full = path.join(this.stagingDir, e.name);
      try {
        const st = fs.statSync(full);
        if (nowMs - st.mtimeMs >= maxAgeMs) {
          fs.unlinkSync(full);
          removedCount += 1;
          const match = /^([a-f0-9]{32})\.(part|meta\.json)$/.exec(e.name);
          if (match) {
            this._clearAutoCommitTimer(match[1]);
            this.sessions.delete(match[1]);
          }
        }
      } catch {}
    }
    this._maybeRemoveEmptyStagingDir();
    return { removedCount };
  }

  dispose() {
    if (this._gcTimer) {
      clearInterval(this._gcTimer);
      this._gcTimer = null;
    }
    for (const timer of this._autoCommitTimers.values()) {
      clearTimeout(timer);
    }
    this._autoCommitTimers.clear();
  }
}

module.exports = {
  DEFAULT_MAX_CONCURRENT_UPLOADS,
  DEFAULT_MAX_RESUMABLE_BYTES,
  DEFAULT_MIN_DISK_HEADROOM_BYTES,
  DEFAULT_STALE_TTL_MS,
  DEFAULT_DEFER_COMMIT_MS,
  isValidUploadId,
  sniffVideoContainer,
  checkDiskFreeSpace,
  moveFileAcrossFs,
  moveFileCrossDevice: moveFileAcrossFs,
  UploadEngine,
};
