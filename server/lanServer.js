const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const EventEmitter = require('events');
const Busboy = require('busboy');
const QRCode = require('qrcode');
const selfsigned = require('selfsigned');
const { WebSocketServer } = require('ws');
const { renderMobileCompanionHtml } = require('./mobilePage');
const {
  ALLOWED_VIDEO_EXTS,
  timingSafeTokenEqual,
  isPathInsideDir,
  parseCookies,
} = require('./security');

const CERT_VALIDITY_DAYS = 365;
const CERT_MIN_REMAINING_DAYS = 30;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const LAN_COOKIE_NAME = 'tonesync_lan_token';
const DEFAULT_MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
const DEFAULT_MAX_WS_CLIENTS = 4;
const MAX_WS_PAYLOAD_BYTES = 64 * 1024;

const BASE_SECURITY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
});

function listLanIpv4Addresses() {
  const ifaces = os.networkInterfaces();
  const candidates = [];
  for (const [name, addrs] of Object.entries(ifaces)) {
    for (const addr of addrs || []) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      const lower = name.toLowerCase();
      const isVirtual = /vethernet|wsl|hyper-v|virtualbox|vmware|docker|tailscale|loopback/.test(lower);
      const isPrivate =
        addr.address.startsWith('192.168.') ||
        addr.address.startsWith('10.') ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(addr.address);
      const priority = (isVirtual ? 0 : 10) + (isPrivate ? 5 : 0) + (/wi-fi|wlan|ethernet|以太网/.test(lower) ? 4 : 0);
      candidates.push({ name, address: addr.address, isVirtual, priority });
    }
  }
  candidates.sort((a, b) => b.priority - a.priority || a.address.localeCompare(b.address));
  return candidates;
}

function normalizeIpList(lanIps = []) {
  const set = new Set(['127.0.0.1']);
  for (const ip of lanIps || []) {
    if (typeof ip === 'string' && net.isIPv4(ip.trim())) {
      set.add(ip.trim());
    }
  }
  return Array.from(set).sort();
}

function extractSanIpsFromX509(x509) {
  const san = x509.subjectAltName || '';
  const ips = new Set();
  for (const part of san.split(',')) {
    const trimmed = part.trim();
    if (trimmed.startsWith('IP Address:')) {
      ips.add(trimmed.slice('IP Address:'.length).trim());
    }
  }
  return ips;
}

function isCertValidForIps(certPem, keyPem, requiredIps, { minRemainingDays = CERT_MIN_REMAINING_DAYS, nowMs = Date.now() } = {}) {
  try {
    if (!certPem || !keyPem) return false;
    const x509 = new crypto.X509Certificate(certPem);
    const validFromMs = x509.validFromDate ? x509.validFromDate.getTime() : Date.parse(x509.validFrom);
    const validToMs = x509.validToDate ? x509.validToDate.getTime() : Date.parse(x509.validTo);
    if (!Number.isFinite(validFromMs) || !Number.isFinite(validToMs)) return false;
    // Reject future-dated or expired/near-expiry certs (<= 30 days remaining)
    if (validFromMs > nowMs + 5 * 60 * 1000) return false;
    if (validToMs - nowMs <= minRemainingDays * MS_PER_DAY) return false;

    const privKey = crypto.createPrivateKey(keyPem);
    if (!x509.checkPrivateKey(privKey)) return false;

    const sanIps = extractSanIpsFromX509(x509);
    const normalized = normalizeIpList(requiredIps);
    for (const ip of normalized) {
      if (!sanIps.has(ip)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function ensureSelfSignedCert(certDir, lanIps, { days = CERT_VALIDITY_DAYS, minRemainingDays = CERT_MIN_REMAINING_DAYS, nowMs = Date.now() } = {}) {
  fs.mkdirSync(certDir, { recursive: true });
  const keyPath = path.join(certDir, 'lan-key.pem');
  const certPath = path.join(certDir, 'lan-cert.pem');
  const metaPath = path.join(certDir, 'lan-ips.json');
  const ipList = normalizeIpList(lanIps);

  if (fs.existsSync(keyPath) && fs.existsSync(certPath)) {
    try {
      const cachedKey = fs.readFileSync(keyPath, 'utf8');
      const cachedCert = fs.readFileSync(certPath, 'utf8');
      let metaOk = true;
      if (fs.existsSync(metaPath)) {
        const prev = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        const prevSorted = normalizeIpList(Array.isArray(prev) ? prev : []);
        // Allow reuse when cached SAN already covers every required IP (or matches sorted list)
        const prevSet = new Set(prevSorted);
        metaOk = ipList.every((ip) => prevSet.has(ip));
      }
      if (metaOk && isCertValidForIps(cachedCert, cachedKey, ipList, { minRemainingDays, nowMs })) {
        try { fs.chmodSync(keyPath, 0o600); } catch {}
        const x509 = new crypto.X509Certificate(cachedCert);
        return {
          key: cachedKey,
          cert: cachedCert,
          ips: Array.from(extractSanIpsFromX509(x509)).sort(),
          validTo: x509.validTo,
          regenerated: false,
        };
      }
    } catch {
      // Regenerate below
    }
  }

  const altNames = [
    { type: 2, value: 'localhost' },
    ...ipList.map((ip) => ({ type: 7, ip })),
  ];
  const attrs = [{ name: 'commonName', value: 'Camera2StudioRecording LAN' }];
  const generated = await Promise.resolve(
    selfsigned.generate(attrs, {
      days,
      keySize: 2048,
      algorithm: 'sha256',
      extensions: [
        { name: 'basicConstraints', cA: false },
        { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
        { name: 'extKeyUsage', serverAuth: true },
        { name: 'subjectAltName', altNames },
      ],
    })
  );
  fs.writeFileSync(keyPath, generated.private, { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(keyPath, 0o600); } catch {}
  fs.writeFileSync(certPath, generated.cert, 'utf8');
  fs.writeFileSync(metaPath, JSON.stringify(ipList), 'utf8');
  const x509 = new crypto.X509Certificate(generated.cert);
  return {
    key: generated.private,
    cert: generated.cert,
    ips: ipList,
    validTo: x509.validTo,
    regenerated: true,
  };
}

function unlinkWithRetry(filePath, retries = 5) {
  if (!filePath) return Promise.resolve();
  return fs.promises.unlink(filePath).catch((err) => {
    if (!err || err.code === 'ENOENT') return;
    if ((err.code === 'EBUSY' || err.code === 'EPERM') && retries > 0) {
      return new Promise((r) => setTimeout(r, 40)).then(() => unlinkWithRetry(filePath, retries - 1));
    }
  });
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    ...BASE_SECURITY_HEADERS,
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

function rejectUpgrade(socket, statusLine) {
  try {
    socket.write(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\n\r\n`);
  } catch {}
  try {
    socket.destroy();
  } catch {}
}

function isValidHostHeaderSyntax(hostHeader) {
  if (hostHeader === undefined) return true;
  if (typeof hostHeader !== 'string' || !hostHeader.trim()) return false;
  if (/[\s\/\\@\r\n]/.test(hostHeader)) return false;
  try {
    const parsed = new URL(`http://${hostHeader}`);
    return Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

class LanCompanionServer extends EventEmitter {
  constructor({
    uploadsDir,
    certDir,
    httpPort = 38470,
    httpsPort = 38471,
    heartbeatIntervalMs = 30000,
    maxUploadBytes = DEFAULT_MAX_UPLOAD_BYTES,
    maxWsClients = DEFAULT_MAX_WS_CLIENTS,
  }) {
    super();
    this.uploadsDir = uploadsDir;
    this.certDir = certDir;
    this.httpPort = httpPort;
    this.httpsPort = httpsPort;
    this.heartbeatIntervalMs = Math.max(50, Number(heartbeatIntervalMs) || 30000);
    this.maxUploadBytes = Number.isFinite(maxUploadBytes) && maxUploadBytes > 0 ? maxUploadBytes : DEFAULT_MAX_UPLOAD_BYTES;
    this.maxWsClients = Number.isInteger(maxWsClients) && maxWsClients > 0 ? maxWsClients : DEFAULT_MAX_WS_CLIENTS;
    this.pairingToken = crypto.randomBytes(24).toString('base64url');
    this.httpServer = null;
    this.httpsServer = null;
    this.wss = null;
    this.clients = new Set();
    this.selectedIp = null;
    this._heartbeatTimer = null;
    this.activeCertPem = null;
    this.activeKeyPem = null;
    this.activeCertIps = new Set();
    this._certRefreshPromise = null;
    this.onVideoUploaded = null;
    fs.mkdirSync(this.uploadsDir, { recursive: true });
  }

  getActiveIp() {
    const list = listLanIpv4Addresses();
    if (this.selectedIp && list.some((c) => c.address === this.selectedIp)) {
      return this.selectedIp;
    }
    return list[0]?.address || '127.0.0.1';
  }

  setPreferredIp(ip) {
    this.selectedIp = ip || null;
    if (this.httpsServer) {
      return this.ensureCertUpToDate(this.selectedIp ? [this.selectedIp] : []).catch(() => ({ updated: false }));
    }
    return Promise.resolve({ updated: false });
  }

  _collectDesiredCertIps(extraIps = []) {
    const detected = listLanIpv4Addresses().map((c) => c.address);
    const merged = [...detected, ...extraIps];
    if (this.selectedIp) merged.push(this.selectedIp);
    return normalizeIpList(merged);
  }

  async ensureCertUpToDate(extraIps = []) {
    const desiredIps = this._collectDesiredCertIps(extraIps);
    if (
      this.activeCertPem &&
      this.activeKeyPem &&
      isCertValidForIps(this.activeCertPem, this.activeKeyPem, desiredIps)
    ) {
      return { updated: false, ips: Array.from(this.activeCertIps).sort() };
    }

    if (this._certRefreshPromise) {
      await this._certRefreshPromise;
      // Re-check in case a newer IP was requested while previous refresh ran
      const recheckIps = this._collectDesiredCertIps(extraIps);
      if (
        this.activeCertPem &&
        this.activeKeyPem &&
        isCertValidForIps(this.activeCertPem, this.activeKeyPem, recheckIps)
      ) {
        return { updated: false, ips: Array.from(this.activeCertIps).sort() };
      }
    }

    const run = (async () => {
      // Union with previously active SAN IPs when regenerating so existing trusted clients stay covered
      const unionIps = normalizeIpList([...desiredIps, ...this.activeCertIps]);
      const result = await ensureSelfSignedCert(this.certDir, unionIps);
      this.activeCertPem = result.cert;
      this.activeKeyPem = result.key;
      this.activeCertIps = new Set(result.ips);
      if (this.httpsServer && typeof this.httpsServer.setSecureContext === 'function') {
        this.httpsServer.setSecureContext({ key: result.key, cert: result.cert });
      }
      this.emit('cert-updated', { ips: result.ips, validTo: result.validTo, regenerated: result.regenerated });
      return { updated: true, ips: result.ips, validTo: result.validTo, regenerated: result.regenerated };
    })();

    this._certRefreshPromise = run;
    try {
      return await run;
    } finally {
      if (this._certRefreshPromise === run) {
        this._certRefreshPromise = null;
      }
    }
  }

  rotatePairingToken() {
    this.pairingToken = crypto.randomBytes(24).toString('base64url');
    for (const ws of Array.from(this.clients)) {
      try { ws.close(1008, 'Pairing token rotated'); } catch {}
    }
    this.clients.clear();
    this.emit('clients-changed', 0);
    return this.getUrls();
  }

  getUrls() {
    const ip = this.getActiveIp();
    const tokenParam = encodeURIComponent(this.pairingToken);
    const httpBaseUrl = `http://${ip}:${this.httpPort}`;
    const httpsBaseUrl = `https://${ip}:${this.httpsPort}`;
    return {
      ip,
      interfaces: listLanIpv4Addresses(),
      httpPort: this.httpPort,
      httpsPort: this.httpsPort,
      pairingToken: this.pairingToken,
      httpBaseUrl,
      httpsBaseUrl,
      httpUrl: `${httpBaseUrl}/?token=${tokenParam}`,
      httpsUrl: `${httpsBaseUrl}/?token=${tokenParam}`,
      connectedClients: this.clients.size,
    };
  }

  async getQrInfo(mode = 'http') {
    if (mode === 'https' && this.httpsServer) {
      await this.ensureCertUpToDate();
    }
    const urls = this.getUrls();
    const targetUrl = mode === 'https' ? urls.httpsUrl : urls.httpUrl;
    const svg = await QRCode.toString(targetUrl, {
      type: 'svg',
      margin: 2,
      color: { dark: '#111215', light: '#f4f2ed' },
    });
    return { ...urls, mode, targetUrl, qrSvg: svg };
  }

  _removeClient(ws) {
    if (this.clients.delete(ws)) {
      this.emit('clients-changed', this.clients.size);
    }
  }

  sendTo(ws, payload) {
    if (!ws || ws.readyState !== 1) return false;
    try {
      const str = typeof payload === 'string' ? payload : JSON.stringify(payload);
      ws.send(str, (err) => {
        if (err) {
          this._removeClient(ws);
          try { ws.terminate(); } catch {}
        }
      });
      return true;
    } catch {
      this._removeClient(ws);
      try { ws.terminate(); } catch {}
      return false;
    }
  }

  broadcast(payload) {
    const str = JSON.stringify(payload);
    for (const ws of Array.from(this.clients)) {
      this.sendTo(ws, str);
    }
  }

  _extractRequestHostname(req) {
    const rawHost = req.headers && req.headers.host;
    if (!rawHost || typeof rawHost !== 'string') return null;
    try {
      const parsed = new URL(`http://${rawHost}`);
      return parsed.hostname || null;
    } catch {
      return null;
    }
  }

  _extractToken(req, urlObj = null) {
    if (urlObj) {
      const qToken = urlObj.searchParams.get('token');
      if (qToken) return qToken;
    }
    const headerToken = req.headers['x-tonesync-token'];
    if (typeof headerToken === 'string' && headerToken) return headerToken;

    const auth = req.headers.authorization;
    if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
      const bearer = auth.slice(7).trim();
      if (bearer) return bearer;
    }

    const cookies = parseCookies(req.headers.cookie);
    if (cookies[LAN_COOKIE_NAME]) return cookies[LAN_COOKIE_NAME];

    return null;
  }

  _isAuthorized(req, urlObj = null) {
    const candidate = this._extractToken(req, urlObj);
    return timingSafeTokenEqual(candidate, this.pairingToken);
  }

  _isAllowedOrigin(req, isHttps) {
    const origin = req.headers.origin;
    if (origin === undefined) return true;
    if (typeof origin !== 'string' || !origin || origin === 'null') return false;
    let parsed;
    try {
      parsed = new URL(origin);
    } catch {
      return false;
    }
    const expectedProto = isHttps ? 'https:' : 'http:';
    if (parsed.protocol !== expectedProto) return false;
    const expectedPort = String(isHttps ? this.httpsPort : this.httpPort);
    const actualPort = parsed.port || (isHttps ? '443' : '80');
    if (actualPort !== expectedPort) return false;

    const allowedHosts = new Set([
      '127.0.0.1',
      'localhost',
      '[::1]',
      '::1',
      this.getActiveIp(),
      ...listLanIpv4Addresses().map((c) => c.address),
    ]);
    return allowedHosts.has(parsed.hostname.toLowerCase());
  }

  async _handleHttpRequest(req, res, isHttps) {
    try {
      if (!isValidHostHeaderSyntax(req.headers.host)) {
        sendJson(res, 400, { ok: false, error: 'Invalid Host header' });
        return;
      }

      let urlObj;
      try {
        urlObj = new URL(req.url, isHttps ? 'https://localhost' : 'http://localhost');
      } catch {
        sendJson(res, 400, { ok: false, error: 'Invalid request URL' });
        return;
      }

      if (req.method === 'GET' && (urlObj.pathname === '/' || urlObj.pathname === '/mobile')) {
        if (!this._isAuthorized(req, urlObj)) {
          if (!res.headersSent) {
            res.writeHead(401, {
              'Content-Type': 'text/plain; charset=utf-8',
              ...BASE_SECURITY_HEADERS,
            });
            res.end('Unauthorized: 请通过 Camera2StudioRecording 桌面端二维码完成配对后再访问');
          }
          return;
        }
        const urls = this.getUrls();
        const reqHost = this._extractRequestHostname(req);
        const effectiveHost = reqHost || urls.ip;

        // Ensure HTTPS certificate SAN covers the host IP currently used by the mobile client
        if (this.httpsServer && net.isIPv4(effectiveHost) && !this.activeCertIps.has(effectiveHost)) {
          try {
            await this.ensureCertUpToDate([effectiveHost]);
          } catch {
            // Non-fatal: still serve mobile page
          }
        }

        const formattedHost = effectiveHost.includes(':') && !effectiveHost.startsWith('[')
          ? `[${effectiveHost}]`
          : effectiveHost;
        const tokenParam = encodeURIComponent(this.pairingToken);
        const cspNonce = crypto.randomBytes(16).toString('base64');
        const html = renderMobileCompanionHtml({
          httpUrl: `http://${formattedHost}:${this.httpPort}/?token=${tokenParam}`,
          httpsUrl: `https://${formattedHost}:${this.httpsPort}/?token=${tokenParam}`,
          isHttps,
          pairingToken: this.pairingToken,
          cspNonce,
        });
        const cookieAttrs = `${LAN_COOKIE_NAME}=${tokenParam}; HttpOnly; SameSite=Strict; Path=/${isHttps ? '; Secure' : ''}`;
        if (!res.headersSent) {
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Set-Cookie': cookieAttrs,
            'Content-Security-Policy':
              `default-src 'self'; script-src 'nonce-${cspNonce}'; style-src 'unsafe-inline'; connect-src 'self' ws: wss:; media-src 'self' blob:; img-src 'self' data: blob:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'`,
            ...BASE_SECURITY_HEADERS,
          });
          res.end(html);
        }
        return;
      }

      if (req.method === 'GET' && urlObj.pathname === '/api/health') {
        if (!this._isAuthorized(req, urlObj)) {
          sendJson(res, 401, { ok: false, error: 'Unauthorized' });
          return;
        }
        sendJson(res, 200, { ok: true, connectedClients: this.clients.size });
        return;
      }

      if (req.method === 'POST' && urlObj.pathname === '/api/upload-video') {
        if (!this._isAuthorized(req, urlObj)) {
          sendJson(res, 401, { ok: false, error: 'Unauthorized' });
          return;
        }
        if (!this._isAllowedOrigin(req, isHttps)) {
          sendJson(res, 403, { ok: false, error: 'Forbidden origin' });
          return;
        }
        const secFetchSite = req.headers['sec-fetch-site'];
        if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
          sendJson(res, 403, { ok: false, error: 'Cross-site upload forbidden' });
          return;
        }
        this._handleVideoUpload(req, res);
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch {
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: 'Internal Server Error' });
      } else {
        res.destroy();
      }
    }
  }

  _handleVideoUpload(req, res) {
    const contentType = String(req.headers['content-type'] || '');
    if (!/^multipart\/form-data\b/i.test(contentType) || !/boundary=/i.test(contentType)) {
      sendJson(res, 400, { ok: false, error: '请求必须是 multipart/form-data 格式' });
      return;
    }

    let bb;
    try {
      bb = Busboy({
        headers: req.headers,
        limits: {
          files: 1,
          fields: 5,
          fieldSize: 16 * 1024,
          fileSize: this.maxUploadBytes,
        },
      });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: `无效的 multipart/form-data 上传请求: ${err.message}` });
      return;
    }

    let savedPath = null;
    let savedFileName = null;
    let outStream = null;
    let fileStreamRef = null;
    let originalName = 'iphone_video.mp4';
    let writeDone = null;
    let uploadError = null;
    let cleanupPromise = null;
    let finished = false;
    let aborted = false;

    const cleanupPartialFile = () => {
      if (cleanupPromise) return cleanupPromise;
      const streamToClose = outStream;
      const pathToRemove = savedPath;
      outStream = null;
      savedPath = null;

      if (fileStreamRef) {
        try { fileStreamRef.unpipe(); } catch {}
        try { fileStreamRef.resume(); } catch {}
        fileStreamRef = null;
      }

      cleanupPromise = new Promise((resolve) => {
        if (!pathToRemove) {
          if (streamToClose) {
            try { streamToClose.destroy(); } catch {}
          }
          resolve();
          return;
        }
        let unlinked = false;
        const doUnlink = () => {
          if (unlinked) return;
          unlinked = true;
          unlinkWithRetry(pathToRemove).finally(resolve);
        };
        if (streamToClose && !streamToClose.closed) {
          streamToClose.once('close', doUnlink);
          try { streamToClose.destroy(); } catch {}
          if (streamToClose.closed || streamToClose.destroyed) {
            setImmediate(doUnlink);
          }
        } else {
          doUnlink();
        }
      });
      return cleanupPromise;
    };

    const failUpload = async (statusCode, message) => {
      if (!uploadError) {
        uploadError = { statusCode, message };
      }
      if (finished) return;
      finished = true;
      aborted = true;
      await cleanupPartialFile();
      sendJson(res, uploadError.statusCode, { ok: false, error: uploadError.message });
    };

    req.on('aborted', () => {
      void failUpload(499, '客户端中断了上传');
    });

    req.on('close', () => {
      if (!finished && !req.complete) {
        void failUpload(499, '上传连接提前关闭');
      }
    });

    req.on('error', (err) => {
      void failUpload(400, `上传连接异常: ${err.message}`);
    });

    bb.on('file', (_field, fileStream, info) => {
      if (aborted || finished || uploadError) {
        fileStream.resume();
        return;
      }

      const rawName = typeof info?.filename === 'string' ? info.filename.trim() : '';
      const baseOriginal = path.basename(rawName);
      const hasIllegalChars = !baseOriginal || /[:\0\r\n<>|"?*\\/]/.test(baseOriginal);
      const rawExt = hasIllegalChars ? '' : path.extname(baseOriginal).toLowerCase();
      const safeExt = ALLOWED_VIDEO_EXTS.has(rawExt)
        ? Array.from(ALLOWED_VIDEO_EXTS).find((e) => e === rawExt)
        : null;

      if (!safeExt) {
        uploadError = {
          statusCode: 400,
          message: '不支持的视频文件格式，仅允许 .mp4、.mov、.m4v、.webm、.mkv',
        };
        fileStream.resume();
        return;
      }

      originalName = baseOriginal;
      const stem = path.basename(baseOriginal, safeExt)
        .replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, '_')
        .slice(0, 48);
      const outName = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}_${stem || 'iphone'}${safeExt}`;
      const candidatePath = path.join(this.uploadsDir, outName);

      if (!isPathInsideDir(candidatePath, this.uploadsDir)) {
        uploadError = { statusCode: 400, message: '非法上传目标文件名' };
        fileStream.resume();
        return;
      }

      fileStreamRef = fileStream;
      savedPath = candidatePath;
      savedFileName = outName;
      outStream = fs.createWriteStream(savedPath);

      writeDone = new Promise((resolve, reject) => {
        outStream.once('finish', resolve);
        outStream.once('error', reject);
        outStream.once('close', () => {
          if (aborted || uploadError) reject(new Error('上传已中止'));
        });
        fileStream.once('error', reject);
      });
      // Immediately attach catch handler to prevent UnhandledPromiseRejection if bb errors before finish
      writeDone.catch(() => {});

      fileStream.on('limit', () => {
        uploadError = { statusCode: 413, message: '上传视频超出大小限制' };
        try { fileStream.unpipe(outStream); } catch {}
        fileStream.resume();
        void cleanupPartialFile();
      });

      outStream.on('error', (err) => {
        if (!uploadError) {
          void failUpload(500, `视频写盘失败: ${err.message}`);
        }
      });

      fileStream.on('error', (err) => {
        if (!uploadError) {
          void failUpload(500, `视频读取流失败: ${err.message}`);
        }
      });

      fileStream.pipe(outStream);
    });

    bb.on('filesLimit', () => {
      if (!uploadError) {
        uploadError = { statusCode: 400, message: '单次仅允许上传一个视频文件' };
      }
      void cleanupPartialFile();
    });

    bb.on('fieldsLimit', () => {
      if (!uploadError) {
        uploadError = { statusCode: 400, message: '上传表单字段数量超出限制' };
      }
      void cleanupPartialFile();
    });

    bb.on('error', () => {
      void failUpload(400, '解析 multipart 上传请求失败');
    });

    bb.on('finish', async () => {
      if (aborted || finished) return;
      try {
        if (uploadError) {
          finished = true;
          await cleanupPartialFile();
          sendJson(res, uploadError.statusCode, { ok: false, error: uploadError.message });
          return;
        }
        if (!savedPath || !savedFileName || !writeDone) {
          await failUpload(400, '未收到视频文件');
          return;
        }
        await writeDone;
        if (aborted || finished || uploadError) {
          finished = true;
          await cleanupPartialFile();
          if (uploadError) {
            sendJson(res, uploadError.statusCode, { ok: false, error: uploadError.message });
          }
          return;
        }
        const sizeBytes = fs.statSync(savedPath).size;
        if (sizeBytes <= 0) {
          await failUpload(400, '上传的视频文件为空（0 字节）');
          return;
        }

        const uploadInfo = {
          path: savedPath,
          fileName: savedFileName,
          originalName,
          sizeBytes,
        };

        if (typeof this.onVideoUploaded === 'function') {
          await this.onVideoUploaded(uploadInfo);
        } else {
          this.emit('video-uploaded', uploadInfo);
        }

        finished = true;
        sendJson(res, 200, { ok: true, fileName: savedFileName, sizeBytes });
      } catch (err) {
        const status = err && Number.isInteger(err.statusCode) ? err.statusCode : 422;
        await failUpload(status, err.message || '视频校验失败');
      }
    });

    req.pipe(bb);
  }

  _bindUpgrade(server, isHttps) {
    server.on('upgrade', (request, socket, head) => {
      try {
        if (!isValidHostHeaderSyntax(request.headers.host)) {
          rejectUpgrade(socket, '400 Bad Request');
          return;
        }

        let urlObj;
        try {
          urlObj = new URL(request.url, isHttps ? 'https://localhost' : 'http://localhost');
        } catch {
          rejectUpgrade(socket, '400 Bad Request');
          return;
        }

        if (urlObj.pathname !== '/ws' || !this.wss) {
          rejectUpgrade(socket, '404 Not Found');
          return;
        }

        if (!this._isAuthorized(request, urlObj)) {
          rejectUpgrade(socket, '401 Unauthorized');
          return;
        }

        if (!this._isAllowedOrigin(request, isHttps)) {
          rejectUpgrade(socket, '403 Forbidden');
          return;
        }

        if (this.clients.size >= this.maxWsClients) {
          rejectUpgrade(socket, '429 Too Many Requests');
          return;
        }

        this.wss.handleUpgrade(request, socket, head, (ws) => {
          this.wss.emit('connection', ws, request);
        });
      } catch {
        rejectUpgrade(socket, '400 Bad Request');
      }
    });
  }

  _startHeartbeat() {
    if (this._heartbeatTimer) clearInterval(this._heartbeatTimer);
    this._heartbeatTimer = setInterval(() => {
      for (const ws of Array.from(this.clients)) {
        if (ws.isAlive === false) {
          this._removeClient(ws);
          try { ws.terminate(); } catch {}
          continue;
        }
        ws.isAlive = false;
        try {
          if (ws.readyState === 1) {
            ws.ping();
          } else if (ws.readyState > 1) {
            this._removeClient(ws);
          }
        } catch {
          this._removeClient(ws);
          try { ws.terminate(); } catch {}
        }
      }
    }, this.heartbeatIntervalMs);
    if (this._heartbeatTimer.unref) this._heartbeatTimer.unref();
  }

  async start() {
    this.wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD_BYTES });
    this.wss.on('connection', (ws) => {
      ws.isAlive = true;
      this.clients.add(ws);
      this.emit('clients-changed', this.clients.size);

      ws.on('pong', () => {
        ws.isAlive = true;
      });

      ws.on('error', () => {
        this._removeClient(ws);
        try { ws.terminate(); } catch {}
      });

      ws.on('message', (raw) => {
        ws.isAlive = true;
        let msg;
        try {
          msg = JSON.parse(raw.toString('utf8'));
        } catch {
          return;
        }
        if (msg.type === 'ping') {
          this.sendTo(ws, { type: 'pong', ts: msg.ts || Date.now(), serverTimeMs: Date.now() });
        } else if (msg.type === 'mobile_request_start') {
          this.emit('mobile-request-start', msg, ws);
        } else if (msg.type === 'mobile_request_stop') {
          this.emit('mobile-request-stop', msg, ws);
        } else if (msg.type === 'hello') {
          this.emit('client-hello', msg, ws);
        }
      });

      ws.on('close', () => {
        this._removeClient(ws);
      });
    });

    this._startHeartbeat();

    // Listen on HTTP (retry port 0 if default busy)
    this.httpServer = http.createServer((req, res) => {
      this._handleHttpRequest(req, res, false).catch((err) => {
        if (!res.headersSent && !res.writableEnded) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: err.message }));
        }
      });
    });
    this._bindUpgrade(this.httpServer, false);
    await new Promise((resolve, reject) => {
      this.httpServer.once('error', (err) => {
        if (err.code === 'EADDRINUSE') {
          this.httpServer.listen(0, '0.0.0.0', resolve);
        } else {
          reject(err);
        }
      });
      this.httpServer.listen(this.httpPort, '0.0.0.0', resolve);
    });
    this.httpPort = this.httpServer.address().port;

    // Listen on HTTPS with self-signed cert (for iPhone Safari live camera)
    const desiredIps = this._collectDesiredCertIps();
    const certInfo = await ensureSelfSignedCert(this.certDir, desiredIps);
    this.activeCertPem = certInfo.cert;
    this.activeKeyPem = certInfo.key;
    this.activeCertIps = new Set(certInfo.ips);

    this.httpsServer = https.createServer({ key: certInfo.key, cert: certInfo.cert }, (req, res) => {
      this._handleHttpRequest(req, res, true).catch((err) => {
        if (!res.headersSent && !res.writableEnded) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: err.message }));
        }
      });
    });
    this._bindUpgrade(this.httpsServer, true);
    await new Promise((resolve, reject) => {
      this.httpsServer.once('error', (err) => {
        if (err.code === 'EADDRINUSE') {
          this.httpsServer.listen(0, '0.0.0.0', resolve);
        } else {
          reject(err);
        }
      });
      this.httpsServer.listen(this.httpsPort, '0.0.0.0', resolve);
    });
    this.httpsPort = this.httpsServer.address().port;

    return this.getUrls();
  }

  async stop() {
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
    for (const ws of Array.from(this.clients)) {
      try { ws.terminate(); } catch {}
    }
    this.clients.clear();
    if (this.wss) {
      try { this.wss.close(); } catch {}
      this.wss = null;
    }
    if (this.httpServer) {
      const srv = this.httpServer;
      this.httpServer = null;
      const closePromise = new Promise((r) => srv.close(r));
      if (typeof srv.closeIdleConnections === 'function') srv.closeIdleConnections();
      if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
      await closePromise;
    }
    if (this.httpsServer) {
      const srv = this.httpsServer;
      this.httpsServer = null;
      const closePromise = new Promise((r) => srv.close(r));
      if (typeof srv.closeIdleConnections === 'function') srv.closeIdleConnections();
      if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
      await closePromise;
    }
  }
}

module.exports = {
  CERT_VALIDITY_DAYS,
  CERT_MIN_REMAINING_DAYS,
  LanCompanionServer,
  listLanIpv4Addresses,
  normalizeIpList,
  extractSanIpsFromX509,
  isCertValidForIps,
  ensureSelfSignedCert,
};
