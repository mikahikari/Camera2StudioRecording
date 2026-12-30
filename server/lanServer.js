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

const CERT_VALIDITY_DAYS = 365;
const CERT_MIN_REMAINING_DAYS = 30;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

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
  const attrs = [{ name: 'commonName', value: 'ToneSync Studio LAN' }];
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
  fs.writeFileSync(keyPath, generated.private, 'utf8');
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

class LanCompanionServer extends EventEmitter {
  constructor({ uploadsDir, certDir, httpPort = 38470, httpsPort = 38471, heartbeatIntervalMs = 30000 }) {
    super();
    this.uploadsDir = uploadsDir;
    this.certDir = certDir;
    this.httpPort = httpPort;
    this.httpsPort = httpsPort;
    this.heartbeatIntervalMs = Math.max(50, Number(heartbeatIntervalMs) || 30000);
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

  getUrls() {
    const ip = this.getActiveIp();
    return {
      ip,
      interfaces: listLanIpv4Addresses(),
      httpPort: this.httpPort,
      httpsPort: this.httpsPort,
      httpUrl: `http://${ip}:${this.httpPort}`,
      httpsUrl: `https://${ip}:${this.httpsPort}`,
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

  async _handleHttpRequest(req, res, isHttps) {
    let urlObj;
    try {
      urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Invalid request URL' }));
      return;
    }

    if (req.method === 'GET' && (urlObj.pathname === '/' || urlObj.pathname === '/mobile')) {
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
      const html = renderMobileCompanionHtml({
        httpUrl: `http://${formattedHost}:${this.httpPort}`,
        httpsUrl: `https://${formattedHost}:${this.httpsPort}`,
        isHttps,
      });
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
      return;
    }

    if (req.method === 'GET' && urlObj.pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, connectedClients: this.clients.size }));
      return;
    }

    if (req.method === 'POST' && urlObj.pathname === '/api/upload-video') {
      this._handleVideoUpload(req, res);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Not found' }));
  }

  _handleVideoUpload(req, res) {
    const sendJsonOnce = (statusCode, body) => {
      if (res.headersSent || res.writableEnded || res.destroyed) return;
      res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };

    let bb;
    try {
      bb = Busboy({ headers: req.headers, limits: { files: 1 } });
    } catch (err) {
      sendJsonOnce(400, { ok: false, error: `无效的上传请求头: ${err.message}` });
      return;
    }

    let savedPath = null;
    let outStream = null;
    let fileStreamRef = null;
    let originalName = 'iphone_video.mp4';
    let writeDone = null;
    let cleanedUp = false;
    let finished = false;
    let aborted = false;

    const cleanupPartialFile = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      const streamToClose = outStream;
      const pathToRemove = savedPath;
      outStream = null;

      if (fileStreamRef) {
        try { fileStreamRef.unpipe(); } catch {}
        try { fileStreamRef.resume(); } catch {}
        fileStreamRef = null;
      }

      if (streamToClose) {
        let unlinked = false;
        const doUnlink = () => {
          if (unlinked) return;
          unlinked = true;
          unlinkWithRetry(pathToRemove);
        };
        streamToClose.once('close', doUnlink);
        try { streamToClose.destroy(); } catch {}
        if (streamToClose.closed || streamToClose.destroyed) {
          setImmediate(doUnlink);
        }
      } else if (pathToRemove) {
        unlinkWithRetry(pathToRemove);
      }
    };

    const failUpload = (statusCode, message) => {
      if (finished) return;
      finished = true;
      aborted = true;
      cleanupPartialFile();
      sendJsonOnce(statusCode, { ok: false, error: message });
    };

    req.on('aborted', () => {
      failUpload(499, '客户端中断了上传');
    });

    req.on('close', () => {
      if (!finished && !req.complete) {
        failUpload(499, '上传连接提前关闭');
      }
    });

    req.on('error', (err) => {
      failUpload(400, `上传连接异常: ${err.message}`);
    });

    bb.on('file', (_field, fileStream, info) => {
      if (aborted || finished) {
        fileStream.resume();
        return;
      }
      fileStreamRef = fileStream;
      originalName = info.filename || originalName;
      const rawExt = path.extname(originalName).toLowerCase();
      const ext = /^\.[a-z0-9]{1,8}$/.test(rawExt) ? rawExt : '.mp4';
      const safeStem = path.basename(originalName, path.extname(originalName))
        .replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, '_')
        .slice(0, 48);
      const outName = `${Date.now()}_${safeStem || 'iphone'}${ext}`;
      savedPath = path.join(this.uploadsDir, outName);
      outStream = fs.createWriteStream(savedPath);

      writeDone = new Promise((resolve, reject) => {
        outStream.once('finish', resolve);
        outStream.once('error', reject);
        outStream.once('close', () => {
          if (aborted) reject(new Error('上传已中止'));
        });
        fileStream.once('error', reject);
      });
      // Immediately attach catch handler to prevent UnhandledPromiseRejection if bb errors before finish
      writeDone.catch(() => {});

      outStream.on('error', (err) => {
        failUpload(500, `视频写盘失败: ${err.message}`);
      });

      fileStream.on('error', (err) => {
        failUpload(500, `视频读取流失败: ${err.message}`);
      });

      fileStream.pipe(outStream);
    });

    bb.on('error', (err) => {
      failUpload(500, `上传解析失败: ${err.message}`);
    });

    bb.on('finish', async () => {
      if (aborted || finished) return;
      try {
        if (!savedPath || !writeDone) {
          failUpload(400, '未收到视频文件');
          return;
        }
        await writeDone;
        if (aborted || finished) {
          cleanupPartialFile();
          return;
        }
        const sizeBytes = fs.statSync(savedPath).size;
        if (sizeBytes <= 0) {
          failUpload(400, '上传的视频文件为空（0 字节）');
          return;
        }

        const uploadInfo = {
          path: savedPath,
          originalName,
          sizeBytes,
        };

        if (typeof this.onVideoUploaded === 'function') {
          await this.onVideoUploaded(uploadInfo);
        } else {
          this.emit('video-uploaded', uploadInfo);
        }

        finished = true;
        sendJsonOnce(200, { ok: true, path: savedPath, sizeBytes });
      } catch (err) {
        const status = err && Number.isInteger(err.statusCode) ? err.statusCode : 422;
        failUpload(status, err.message || '视频校验失败');
      }
    });

    req.pipe(bb);
  }

  _bindUpgrade(server) {
    server.on('upgrade', (request, socket, head) => {
      let urlObj;
      try {
        urlObj = new URL(request.url, 'http://localhost');
      } catch {
        socket.destroy();
        return;
      }
      if (urlObj.pathname !== '/ws' || !this.wss) {
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(request, socket, head, (ws) => {
        this.wss.emit('connection', ws, request);
      });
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
    this.wss = new WebSocketServer({ noServer: true });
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
    this._bindUpgrade(this.httpServer);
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
    this._bindUpgrade(this.httpsServer);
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
