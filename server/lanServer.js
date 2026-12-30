const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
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
  candidates.sort((a, b) => b.priority - a.priority);
  return candidates;
}

async function ensureSelfSignedCert(certDir, lanIps) {
  fs.mkdirSync(certDir, { recursive: true });
  const keyPath = path.join(certDir, 'lan-key.pem');
  const certPath = path.join(certDir, 'lan-cert.pem');
  const metaPath = path.join(certDir, 'lan-ips.json');
  const ipList = Array.from(new Set(['127.0.0.1', ...lanIps]));

  if (fs.existsSync(keyPath) && fs.existsSync(certPath) && fs.existsSync(metaPath)) {
    try {
      const prev = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      if (JSON.stringify(prev) === JSON.stringify(ipList)) {
        try { fs.chmodSync(keyPath, 0o600); } catch {}
        return {
          key: fs.readFileSync(keyPath, 'utf8'),
          cert: fs.readFileSync(certPath, 'utf8'),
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
  const attrs = [{ name: 'commonName', value: 'ToneSync Studio LAN' }];
  const generated = await Promise.resolve(
    selfsigned.generate(attrs, {
      days: 825,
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
  return { key: generated.private, cert: generated.cert };
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  if (res.headersSent) return;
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
    maxUploadBytes = DEFAULT_MAX_UPLOAD_BYTES,
    maxWsClients = DEFAULT_MAX_WS_CLIENTS,
  }) {
    super();
    this.uploadsDir = uploadsDir;
    this.certDir = certDir;
    this.httpPort = httpPort;
    this.httpsPort = httpsPort;
    this.maxUploadBytes = Number.isFinite(maxUploadBytes) && maxUploadBytes > 0 ? maxUploadBytes : DEFAULT_MAX_UPLOAD_BYTES;
    this.maxWsClients = Number.isInteger(maxWsClients) && maxWsClients > 0 ? maxWsClients : DEFAULT_MAX_WS_CLIENTS;
    this.pairingToken = crypto.randomBytes(24).toString('base64url');
    this.httpServer = null;
    this.httpsServer = null;
    this.wss = null;
    this.clients = new Set();
    this.selectedIp = null;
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
    const urls = this.getUrls();
    const targetUrl = mode === 'https' ? urls.httpsUrl : urls.httpUrl;
    const svg = await QRCode.toString(targetUrl, {
      type: 'svg',
      margin: 2,
      color: { dark: '#111215', light: '#f4f2ed' },
    });
    return { ...urls, mode, targetUrl, qrSvg: svg };
  }

  broadcast(payload) {
    const str = JSON.stringify(payload);
    for (const ws of this.clients) {
      if (ws.readyState === 1) {
        ws.send(str);
      }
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

  _handleHttpRequest(req, res, isHttps) {
    try {
      if (!isValidHostHeaderSyntax(req.headers.host)) {
        sendJson(res, 400, { error: 'Invalid Host header' });
        return;
      }

      let urlObj;
      try {
        urlObj = new URL(req.url, isHttps ? 'https://localhost' : 'http://localhost');
      } catch {
        sendJson(res, 400, { error: 'Invalid request URL' });
        return;
      }

      if (req.method === 'GET' && (urlObj.pathname === '/' || urlObj.pathname === '/mobile')) {
        if (!this._isAuthorized(req, urlObj)) {
          res.writeHead(401, {
            'Content-Type': 'text/plain; charset=utf-8',
            ...BASE_SECURITY_HEADERS,
          });
          res.end('Unauthorized: 请通过 ToneSync Studio 桌面端二维码完成配对后再访问');
          return;
        }
        const urls = this.getUrls();
        const cspNonce = crypto.randomBytes(16).toString('base64');
        const html = renderMobileCompanionHtml({
          httpUrl: urls.httpUrl,
          httpsUrl: urls.httpsUrl,
          isHttps,
          pairingToken: this.pairingToken,
          cspNonce,
        });
        const cookieAttrs = `${LAN_COOKIE_NAME}=${encodeURIComponent(this.pairingToken)}; HttpOnly; SameSite=Strict; Path=/${isHttps ? '; Secure' : ''}`;
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Set-Cookie': cookieAttrs,
          'Content-Security-Policy':
            `default-src 'self'; script-src 'nonce-${cspNonce}'; style-src 'unsafe-inline'; connect-src 'self' ws: wss:; media-src 'self' blob:; img-src 'self' data: blob:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'`,
          ...BASE_SECURITY_HEADERS,
        });
        res.end(html);
        return;
      }

      if (req.method === 'GET' && urlObj.pathname === '/api/health') {
        if (!this._isAuthorized(req, urlObj)) {
          sendJson(res, 401, { error: 'Unauthorized' });
          return;
        }
        sendJson(res, 200, { ok: true, connectedClients: this.clients.size });
        return;
      }

      if (req.method === 'POST' && urlObj.pathname === '/api/upload-video') {
        if (!this._isAuthorized(req, urlObj)) {
          sendJson(res, 401, { error: 'Unauthorized' });
          return;
        }
        if (!this._isAllowedOrigin(req, isHttps)) {
          sendJson(res, 403, { error: 'Forbidden origin' });
          return;
        }
        const secFetchSite = req.headers['sec-fetch-site'];
        if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
          sendJson(res, 403, { error: 'Cross-site upload forbidden' });
          return;
        }
        this._handleVideoUpload(req, res);
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'Internal Server Error' });
      } else {
        res.destroy();
      }
    }
  }

  _handleVideoUpload(req, res) {
    const contentType = String(req.headers['content-type'] || '');
    if (!/^multipart\/form-data\b/i.test(contentType) || !/boundary=/i.test(contentType)) {
      sendJson(res, 400, { error: '请求必须是 multipart/form-data 格式' });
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
    } catch {
      sendJson(res, 400, { error: '无效的 multipart/form-data 上传请求' });
      return;
    }

    let savedPath = null;
    let savedFileName = null;
    let originalName = 'iphone_video.mp4';
    let outStream = null;
    let writeDone = null;
    let uploadError = null;
    let cleanupPromise = null;

    const cleanupPartialFile = () => {
      if (cleanupPromise) return cleanupPromise;
      const target = savedPath;
      const stream = outStream;
      savedPath = null;
      outStream = null;

      cleanupPromise = new Promise((resolve) => {
        if (!target) {
          resolve();
          return;
        }
        const unlinkTarget = () => {
          fs.promises.unlink(target).catch(() => {}).finally(resolve);
        };
        if (stream && !stream.closed) {
          stream.once('close', unlinkTarget);
          stream.destroy();
        } else {
          unlinkTarget();
        }
      });
      return cleanupPromise;
    };

    const failUpload = async (statusCode, message) => {
      if (!uploadError) {
        uploadError = { statusCode, message };
      }
      await cleanupPartialFile();
      sendJson(res, uploadError.statusCode, { error: uploadError.message });
    };

    bb.on('file', (_field, fileStream, info) => {
      if (uploadError) {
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
      const stem = path.basename(baseOriginal, safeExt).replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, '_').slice(0, 48);
      const outName = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}_${stem || 'iphone'}${safeExt}`;
      const candidatePath = path.join(this.uploadsDir, outName);

      if (!isPathInsideDir(candidatePath, this.uploadsDir)) {
        uploadError = { statusCode: 400, message: '非法上传目标文件名' };
        fileStream.resume();
        return;
      }

      savedPath = candidatePath;
      savedFileName = outName;
      outStream = fs.createWriteStream(savedPath);
      outStream.on('error', () => {
        // Handled via writeDone / cleanupPartialFile
      });

      fileStream.on('limit', () => {
        uploadError = { statusCode: 413, message: '上传视频超出大小限制' };
        fileStream.unpipe(outStream);
        fileStream.resume();
        cleanupPartialFile();
      });

      writeDone = new Promise((resolve, reject) => {
        outStream.on('finish', resolve);
        outStream.on('error', reject);
        fileStream.on('error', reject);
      });
      // Prevent unhandled rejection when stream is destroyed due to size limit/abort
      writeDone.catch(() => {});

      fileStream.pipe(outStream);
    });

    bb.on('filesLimit', () => {
      if (!uploadError) {
        uploadError = { statusCode: 400, message: '单次仅允许上传一个视频文件' };
      }
      cleanupPartialFile();
    });

    bb.on('fieldsLimit', () => {
      if (!uploadError) {
        uploadError = { statusCode: 400, message: '上传表单字段数量超出限制' };
      }
      cleanupPartialFile();
    });

    req.on('aborted', () => {
      if (!uploadError) {
        uploadError = { statusCode: 499, message: '上传已中断' };
      }
      cleanupPartialFile();
    });

    req.on('error', () => {
      failUpload(400, '上传流读取失败');
    });

    bb.on('finish', async () => {
      try {
        if (uploadError) {
          await cleanupPartialFile();
          sendJson(res, uploadError.statusCode, { error: uploadError.message });
          return;
        }
        if (!savedPath || !savedFileName || !writeDone) {
          sendJson(res, 400, { error: '未收到视频文件' });
          return;
        }
        await writeDone;
        if (uploadError) {
          await cleanupPartialFile();
          sendJson(res, uploadError.statusCode, { error: uploadError.message });
          return;
        }
        const sizeBytes = fs.statSync(savedPath).size;
        this.emit('video-uploaded', {
          path: savedPath,
          fileName: savedFileName,
          originalName,
          sizeBytes,
        });
        sendJson(res, 200, { ok: true, fileName: savedFileName, sizeBytes });
      } catch (err) {
        await failUpload(500, err.message || '上传保存失败');
      }
    });

    bb.on('error', () => {
      failUpload(400, '解析 multipart 上传请求失败');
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

        if (urlObj.pathname !== '/ws') {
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

  async start() {
    this.wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD_BYTES });
    this.wss.on('connection', (ws) => {
      this.clients.add(ws);
      this.emit('clients-changed', this.clients.size);

      ws.on('error', () => {
        // Avoid uncaught error events from dropped mobile sockets
      });

      ws.on('message', (raw) => {
        let msg;
        try {
          msg = JSON.parse(raw.toString('utf8'));
        } catch {
          return;
        }
        if (msg.type === 'mobile_request_start') {
          this.emit('mobile-request-start', msg);
        } else if (msg.type === 'mobile_request_stop') {
          this.emit('mobile-request-stop', msg);
        } else if (msg.type === 'hello') {
          this.emit('client-hello', msg);
        }
      });

      ws.on('close', () => {
        this.clients.delete(ws);
        this.emit('clients-changed', this.clients.size);
      });
    });

    // Listen on HTTP (retry port 0 if default busy)
    this.httpServer = http.createServer((req, res) => this._handleHttpRequest(req, res, false));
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
    const lanIps = listLanIpv4Addresses().map((c) => c.address);
    const { key, cert } = await ensureSelfSignedCert(this.certDir, lanIps);
    this.httpsServer = https.createServer({ key, cert }, (req, res) =>
      this._handleHttpRequest(req, res, true)
    );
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
    for (const ws of this.clients) {
      try { ws.close(); } catch {}
    }
    this.clients.clear();
    if (this.wss) {
      try { this.wss.close(); } catch {}
    }
    if (this.httpServer) {
      await new Promise((r) => this.httpServer.close(r));
    }
    if (this.httpsServer) {
      await new Promise((r) => this.httpsServer.close(r));
    }
  }
}

module.exports = {
  LanCompanionServer,
  listLanIpv4Addresses,
  ensureSelfSignedCert,
};
