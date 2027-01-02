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
const { WebSocketServer } = require('ws');
const { renderMobileCompanionHtml } = require('./mobilePage');
const {
  CERT_VALIDITY_DAYS,
  CERT_MIN_REMAINING_DAYS,
  normalizeIpList,
  normalizeDnsNames,
  extractSanIpsFromX509,
  isCertValidForTargets,
  ensureTwoTierCert,
  getCaInfo,
  resetLocalCa,
} = require('./localPki');
const { MdnsResponder, sanitizeMdnsHostname } = require('./mdnsService');
const { UploadEngine } = require('./uploadEngine');
const {
  ALLOWED_VIDEO_EXTS,
  timingSafeTokenEqual,
  isPathInsideDir,
  parseCookies,
  validateLocalPathString,
} = require('./security');

const LAN_COOKIE_NAME = 'tonesync_lan_token';
const DEFAULT_MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB for legacy single-shot multipart
const DEFAULT_MAX_WS_CLIENTS = 8;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 12000;
const MAX_WS_PAYLOAD_BYTES = 64 * 1024;
const MAX_JSON_BODY_BYTES = 256 * 1024;
const MAX_DYNAMIC_SAN_IPS = 24;
const IDEMPOTENCY_TTL_MS = 30 * 1000;

const VIRTUAL_IFACE_PATTERN =
  /vethernet|wsl|hyper-v|virtualbox|vmware|docker|tailscale|loopback|clash|mihomo|sing-?box|wireguard|\bwg\d*\b|zerotier|\bzt[a-z0-9]*\b|\btun\d*\b|\btap\d*\b|\butun\d*\b|wintun|v2ray|nekoray|surge|nordlynx|proton|hamachi|radmin|\bmeta\b/i;

const BASE_SECURITY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
});

function isRfc1918PrivateIpv4(ip) {
  if (typeof ip !== 'string' || !net.isIPv4(ip)) return false;
  return (
    ip.startsWith('192.168.') ||
    ip.startsWith('10.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(ip)
  );
}

function isVirtualOrProxyIpv4(ip) {
  if (typeof ip !== 'string' || !net.isIPv4(ip)) return true;
  // Fake-IP benchmark range 198.18.0.0/15 (Clash/Mihomo/Surge TUN)
  if (/^198\.1[89]\./.test(ip)) return true;
  // APIPA link-local 169.254.0.0/16
  if (ip.startsWith('169.254.')) return true;
  // CGNAT / Tailscale 100.64.0.0/10
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)) return true;
  return false;
}

function scoreLanInterface(name, address) {
  const lower = String(name || '').toLowerCase();
  const isVirtualName = VIRTUAL_IFACE_PATTERN.test(lower);
  const isVirtualIp = isVirtualOrProxyIpv4(address);
  const isVirtual = isVirtualName || isVirtualIp;
  const isPrivate = isRfc1918PrivateIpv4(address);
  const isPhysicalHint = /wi-?fi|wlan|ethernet|以太网|en0|eth0|wlp/.test(lower);
  const priority =
    (isVirtual ? -10 : 10) +
    (isPrivate ? 5 : 0) +
    (!isVirtual && isPhysicalHint ? 4 : 0);
  return { name, address, isVirtual, isPrivate, priority };
}

function listLanIpv4Addresses(ifacesInput = null) {
  const ifaces = ifacesInput || os.networkInterfaces();
  const candidates = [];
  for (const [name, addrs] of Object.entries(ifaces)) {
    for (const addr of addrs || []) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      candidates.push(scoreLanInterface(name, addr.address));
    }
  }
  candidates.sort((a, b) => b.priority - a.priority || a.address.localeCompare(b.address));
  return candidates;
}

function isCertValidForIps(
  certPem,
  keyPem,
  requiredIps,
  { minRemainingDays = CERT_MIN_REMAINING_DAYS, nowMs = Date.now(), requiredDns = [], caCertPem = null } = {}
) {
  return isCertValidForTargets(certPem, keyPem, requiredIps, {
    requiredDns,
    caCertPem,
    minRemainingDays,
    nowMs,
  });
}

async function ensureSelfSignedCert(
  certDir,
  lanIps,
  {
    days = CERT_VALIDITY_DAYS,
    minRemainingDays = CERT_MIN_REMAINING_DAYS,
    nowMs = Date.now(),
    dnsNames = [],
    forceRegenerate = false,
  } = {}
) {
  // Two-tier local Root CA + 365-day leaf cert; enforces private key file permissions (mode: 0o600)
  const result = ensureTwoTierCert(certDir, lanIps, {
    dnsNames,
    days,
    minRemainingDays,
    nowMs,
    forceRegenerate,
  });
  const keyPath = path.join(certDir, 'lan-key.pem');
  if (fs.existsSync(keyPath)) {
    try {
      fs.chmodSync(keyPath, 0o600);
    } catch {}
  } else {
    fs.writeFileSync(keyPath, result.key, { encoding: 'utf8', mode: 0o600 });
  }
  return {
    key: result.key,
    cert: result.cert,
    caCert: result.caCert,
    caDer: result.caDer,
    caFingerprintSha256: result.caFingerprintSha256,
    ips: result.ips,
    dnsNames: result.dnsNames,
    validTo: result.validTo,
    regenerated: result.regenerated,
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

function readRawBodyBuffer(req, maxBytes = MAX_JSON_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (statusCode, message) => {
      if (settled) return;
      settled = true;
      const err = new Error(message);
      err.statusCode = statusCode;
      reject(err);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        req.resume();
        fail(413, '请求体超出最大限制');
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('aborted', () => fail(499, '客户端中断了请求'));
    req.on('error', (err) => fail(400, `读取请求失败: ${err.message}`));
  });
}

async function readJsonBody(req, maxBytes = MAX_JSON_BODY_BYTES) {
  const buf = await readRawBodyBuffer(req, maxBytes);
  const raw = buf.toString('utf8').trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      const err = new Error('JSON 请求体必须是对象');
      err.statusCode = 400;
      throw err;
    }
    return parsed;
  } catch (err) {
    if (err.statusCode) throw err;
    const parseErr = new Error('无效的 JSON 请求体');
    parseErr.statusCode = 400;
    throw parseErr;
  }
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

function sanitizeClientId(raw) {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
  return clean.length >= 4 ? clean : null;
}

class LanCompanionServer extends EventEmitter {
  constructor({
    uploadsDir,
    stagingDir = null,
    certDir,
    httpPort = 38470,
    httpsPort = 38471,
    heartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS,
    maxUploadBytes = DEFAULT_MAX_UPLOAD_BYTES,
    maxResumableUploadBytes,
    maxConcurrentUploads,
    maxWsClients = DEFAULT_MAX_WS_CLIENTS,
    deviceTokenStore = null,
    mdnsEnabled = false,
    mdnsHostLabel = os.hostname(),
  }) {
    super();
    this.uploadsDir = uploadsDir;
    this.stagingDir = stagingDir;
    this.certDir = certDir;
    this.requestedHttpPort = httpPort;
    this.requestedHttpsPort = httpsPort;
    this.httpPort = httpPort;
    this.httpsPort = httpsPort;
    this.httpPortFallback = false;
    this.httpsPortFallback = false;
    this.heartbeatIntervalMs = Math.max(50, Number(heartbeatIntervalMs) || DEFAULT_HEARTBEAT_INTERVAL_MS);
    this.maxUploadBytes = Number.isFinite(maxUploadBytes) && maxUploadBytes > 0 ? maxUploadBytes : DEFAULT_MAX_UPLOAD_BYTES;
    this.maxWsClients = Number.isInteger(maxWsClients) && maxWsClients > 0 ? maxWsClients : DEFAULT_MAX_WS_CLIENTS;
    this.pairingToken = crypto.randomBytes(24).toString('base64url');
    this.deviceTokenStore = deviceTokenStore || null;
    this.mdnsEnabled = Boolean(mdnsEnabled);
    this.mdnsResponder = new MdnsResponder({ hostLabel: mdnsHostLabel });
    this.mdnsHostname = this.mdnsResponder.hostname;

    this.uploadEngine = new UploadEngine({
      uploadsDir: this.uploadsDir,
      stagingDir: this.stagingDir,
      maxResumableUploadBytes,
      maxConcurrentUploads,
      onVideoCommitted: async (info) => this._dispatchVideoUploaded(info),
    });

    this.httpServer = null;
    this.httpsServer = null;
    this.wss = null;
    this.clients = new Set();
    this.selectedIp = null;
    this._heartbeatTimer = null;
    this.activeCertPem = null;
    this.activeKeyPem = null;
    this.activeCaCertPem = null;
    this.activeCaFingerprint = null;
    this.activeCertIps = new Set();
    this._certRefreshPromise = null;
    this._idempotencyCache = new Map(); // key -> { status, body, expiresAt }

    // Pluggable callbacks wired by ToneSyncCore
    this.onVideoUploaded = null;
    this.onStatusRequest = null;
    this.onRecordingControl = null;

    fs.mkdirSync(this.uploadsDir, { recursive: true });
  }

  setUploadsDir(dirPath) {
    const clean = validateLocalPathString(dirPath, 'videoUploadDir', { allowEmpty: false });
    const resolved = path.resolve(clean);
    fs.mkdirSync(resolved, { recursive: true });
    this.uploadsDir = resolved;
    if (this.uploadEngine && typeof this.uploadEngine.setUploadsDir === 'function') {
      this.uploadEngine.setUploadsDir(resolved);
    }
    return this.uploadsDir;
  }

  async _dispatchVideoUploaded(uploadInfo) {
    if (typeof this.onVideoUploaded === 'function') {
      await this.onVideoUploaded(uploadInfo);
    } else {
      this.emit('video-uploaded', uploadInfo);
    }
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
    this.mdnsResponder.update({ ip: this.getActiveIp(), httpPort: this.httpPort, httpsPort: this.httpsPort });
    if (this.httpsServer) {
      return this.ensureCertUpToDate(this.selectedIp ? [this.selectedIp] : []).catch(() => ({ updated: false }));
    }
    return Promise.resolve({ updated: false });
  }

  _collectDesiredCertIps(extraIps = []) {
    const detected = listLanIpv4Addresses().map((c) => c.address);
    const merged = [...detected, ...extraIps];
    if (this.selectedIp) merged.push(this.selectedIp);
    return normalizeIpList(merged).slice(0, MAX_DYNAMIC_SAN_IPS);
  }

  _collectDesiredCertDnsNames() {
    return normalizeDnsNames(['localhost', this.mdnsHostname]);
  }

  async ensureCertUpToDate(extraIps = []) {
    const desiredIps = this._collectDesiredCertIps(extraIps);
    const desiredDns = this._collectDesiredCertDnsNames();
    if (
      this.activeCertPem &&
      this.activeKeyPem &&
      isCertValidForIps(this.activeCertPem, this.activeKeyPem, desiredIps, {
        requiredDns: desiredDns,
        caCertPem: this.activeCaCertPem,
      })
    ) {
      return { updated: false, ips: Array.from(this.activeCertIps).sort() };
    }

    if (this._certRefreshPromise) {
      await this._certRefreshPromise;
      const recheckIps = this._collectDesiredCertIps(extraIps);
      if (
        this.activeCertPem &&
        this.activeKeyPem &&
        isCertValidForIps(this.activeCertPem, this.activeKeyPem, recheckIps, {
          requiredDns: desiredDns,
          caCertPem: this.activeCaCertPem,
        })
      ) {
        return { updated: false, ips: Array.from(this.activeCertIps).sort() };
      }
    }

    const run = (async () => {
      const unionIps = normalizeIpList([...desiredIps, ...this.activeCertIps]).slice(0, MAX_DYNAMIC_SAN_IPS);
      const result = await ensureSelfSignedCert(this.certDir, unionIps, { dnsNames: desiredDns });
      this.activeCertPem = result.cert;
      this.activeKeyPem = result.key;
      this.activeCaCertPem = result.caCert;
      this.activeCaFingerprint = result.caFingerprintSha256;
      this.activeCertIps = new Set(result.ips);
      if (this.httpsServer && typeof this.httpsServer.setSecureContext === 'function') {
        this.httpsServer.setSecureContext({ key: result.key, cert: result.cert });
      }
      this.emit('cert-updated', {
        ips: result.ips,
        dnsNames: result.dnsNames,
        validTo: result.validTo,
        caFingerprintSha256: result.caFingerprintSha256,
        regenerated: result.regenerated,
      });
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

  async resetLocalCa() {
    const desiredIps = this._collectDesiredCertIps();
    const desiredDns = this._collectDesiredCertDnsNames();
    const result = resetLocalCa(this.certDir, desiredIps, { dnsNames: desiredDns });
    this.activeCertPem = result.cert;
    this.activeKeyPem = result.key;
    this.activeCaCertPem = result.caCert;
    this.activeCaFingerprint = result.caFingerprintSha256;
    this.activeCertIps = new Set(result.ips);
    if (this.httpsServer && typeof this.httpsServer.setSecureContext === 'function') {
      this.httpsServer.setSecureContext({ key: result.key, cert: result.cert });
    }
    this.emit('cert-updated', {
      ips: result.ips,
      dnsNames: result.dnsNames,
      validTo: result.validTo,
      caFingerprintSha256: result.caFingerprintSha256,
      regenerated: true,
      caReset: true,
    });
    return {
      ok: true,
      caFingerprintSha256: result.caFingerprintSha256,
      validTo: result.validTo,
      ips: result.ips,
    };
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

  getConnectedClientsInfo() {
    return Array.from(this.clients).map((ws) => ({
      clientId: ws.clientId || null,
      mode: ws.clientMode || 'native',
      camReady: Boolean(ws.camReady),
      connectedAt: ws.connectedAt || 0,
    }));
  }

  getUrls() {
    const ip = this.getActiveIp();
    const tokenParam = encodeURIComponent(this.pairingToken);
    const httpBaseUrl = `http://${ip}:${this.httpPort}`;
    const httpsBaseUrl = `https://${ip}:${this.httpsPort}`;
    const mdnsHttpBaseUrl = `http://${this.mdnsHostname}:${this.httpPort}`;
    const mdnsHttpsBaseUrl = `https://${this.mdnsHostname}:${this.httpsPort}`;
    const caInfo = this.activeCaFingerprint
      ? { fingerprintSha256: this.activeCaFingerprint }
      : getCaInfo(this.certDir);
    return {
      ip,
      interfaces: listLanIpv4Addresses(),
      httpPort: this.httpPort,
      httpsPort: this.httpsPort,
      httpPortFallback: this.httpPortFallback,
      httpsPortFallback: this.httpsPortFallback,
      portFallback: Boolean(this.httpPortFallback || this.httpsPortFallback),
      pairingToken: this.pairingToken,
      httpBaseUrl,
      httpsBaseUrl,
      httpUrl: `${httpBaseUrl}/?token=${tokenParam}`,
      httpsUrl: `${httpsBaseUrl}/?token=${tokenParam}`,
      mdnsHostname: this.mdnsHostname,
      mdnsActive: Boolean(this.mdnsResponder?.active),
      mdnsHttpBaseUrl,
      mdnsHttpsBaseUrl,
      mdnsHttpUrl: `${mdnsHttpBaseUrl}/?token=${tokenParam}`,
      mdnsHttpsUrl: `${mdnsHttpsBaseUrl}/?token=${tokenParam}`,
      caCertUrl: `${httpBaseUrl}/api/ca.cer?token=${tokenParam}`,
      caFingerprintSha256: caInfo.fingerprintSha256 || null,
      connectedClients: this.clients.size,
      clients: this.getConnectedClientsInfo(),
    };
  }

  async getQrInfo() {
    if (this.httpsServer) {
      await this.ensureCertUpToDate();
    }
    const urls = this.getUrls();
    const targetUrl = urls.httpsUrl;
    const svg = await QRCode.toString(targetUrl, {
      type: 'svg',
      margin: 2,
      color: { dark: '#111215', light: '#f4f2ed' },
    });
    return {
      ...urls,
      mode: 'https',
      targetUrl,
      qrSvg: svg,
      httpsQrSvg: svg,
      qrHttpsSvg: svg,
    };
  }

  async getQrData() {
    return this.getQrInfo();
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

  /**
   * Validates the HTTP/WS Host header against DNS rebinding, host reflection, and SAN pollution (C3).
   */
  _validateHostHeader(hostHeader, isHttps) {
    if (hostHeader === undefined) {
      return { ok: true, hostname: null, isDynamicPrivateIp: false };
    }
    if (!isValidHostHeaderSyntax(hostHeader)) {
      return { ok: false, status: 400, error: 'Invalid Host header' };
    }
    let parsed;
    try {
      parsed = new URL(`http://${hostHeader}`);
    } catch {
      return { ok: false, status: 400, error: 'Invalid Host header' };
    }

    const hostname = parsed.hostname.toLowerCase();
    const expectedPort = String(isHttps ? this.httpsPort : this.httpPort);
    const actualPort = parsed.port || (isHttps ? '443' : '80');

    if (expectedPort !== '0' && parsed.port && actualPort !== expectedPort) {
      return { ok: false, status: 403, error: 'Forbidden Host port' };
    }

    const knownHosts = new Set([
      '127.0.0.1',
      'localhost',
      '[::1]',
      '::1',
      this.mdnsHostname.toLowerCase(),
      this.getActiveIp(),
      ...listLanIpv4Addresses().map((c) => c.address),
    ]);
    if (this.selectedIp) knownHosts.add(this.selectedIp);

    if (knownHosts.has(hostname)) {
      return { ok: true, hostname, isDynamicPrivateIp: false };
    }

    // Allow dynamic RFC1918 private LAN IPv4 (e.g. Windows Mobile Hotspot 192.168.137.1)
    // ONLY when port strictly matches the active listening port
    if (isRfc1918PrivateIpv4(hostname) && (expectedPort === '0' || actualPort === expectedPort)) {
      return { ok: true, hostname, isDynamicPrivateIp: true };
    }

    return { ok: false, status: 403, error: 'Forbidden Host header' };
  }

  _extractToken(req, urlObj = null, { allowCookie = true, allowQuery = true } = {}) {
    const headerToken = req.headers['x-tonesync-token'];
    if (typeof headerToken === 'string' && headerToken.trim()) return headerToken.trim();

    const auth = req.headers.authorization;
    if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
      const bearer = auth.slice(7).trim();
      if (bearer) return bearer;
    }

    if (allowQuery && urlObj) {
      const qToken = urlObj.searchParams.get('token');
      if (qToken) return qToken;
    }

    if (allowCookie) {
      const cookies = parseCookies(req.headers.cookie);
      if (cookies[LAN_COOKIE_NAME]) return cookies[LAN_COOKIE_NAME];
    }

    return null;
  }

  _authorizeRequest(req, urlObj = null, { allowCookie = true, allowQuery = true, requiredScope = null } = {}) {
    const candidate = this._extractToken(req, urlObj, { allowCookie, allowQuery });
    if (!candidate) {
      return { ok: false, statusCode: 401, error: 'Unauthorized' };
    }
    if (timingSafeTokenEqual(candidate, this.pairingToken)) {
      return { ok: true, kind: 'pairing', scopes: ['record:control', 'upload:write'] };
    }
    if (this.deviceTokenStore) {
      const verdict = this.deviceTokenStore.verify(candidate, requiredScope);
      if (verdict.ok) {
        return { ok: true, kind: 'device', tokenId: verdict.tokenId, name: verdict.name, scopes: verdict.scopes };
      }
      if (verdict.statusCode === 403) {
        return { ok: false, statusCode: 403, error: `Forbidden: token lacks required scope (${requiredScope})` };
      }
    }
    return { ok: false, statusCode: 401, error: 'Unauthorized' };
  }

  _isAuthorized(req, urlObj = null) {
    return this._authorizeRequest(req, urlObj, { allowCookie: true, allowQuery: true }).ok;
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

    const host = parsed.hostname.toLowerCase();
    const allowedHosts = new Set([
      '127.0.0.1',
      'localhost',
      '[::1]',
      '::1',
      this.mdnsHostname.toLowerCase(),
      this.getActiveIp(),
      ...listLanIpv4Addresses().map((c) => c.address),
    ]);
    if (this.selectedIp) allowedHosts.add(this.selectedIp);
    if (allowedHosts.has(host)) return true;
    if (isRfc1918PrivateIpv4(host)) return true;
    return false;
  }

  _checkWriteCsrfHeaders(req, isHttps) {
    if (!this._isAllowedOrigin(req, isHttps)) {
      return { ok: false, status: 403, error: 'Forbidden origin' };
    }
    const secFetchSite = req.headers['sec-fetch-site'];
    if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
      return { ok: false, status: 403, error: 'Cross-site request forbidden' };
    }
    return { ok: true };
  }

  _getIdempotencyCached(scopeKey, rawKey) {
    if (typeof rawKey !== 'string' || !rawKey.trim()) return null;
    const key = `${scopeKey}::${rawKey.trim().slice(0, 128)}`;
    const now = Date.now();
    // Prune expired entries opportunistically
    if (this._idempotencyCache.size > 128) {
      for (const [k, v] of this._idempotencyCache.entries()) {
        if (v.expiresAt <= now) this._idempotencyCache.delete(k);
      }
    }
    const hit = this._idempotencyCache.get(key);
    if (hit && hit.expiresAt > now) {
      return hit;
    }
    return null;
  }

  _setIdempotencyCache(scopeKey, rawKey, status, body) {
    if (typeof rawKey !== 'string' || !rawKey.trim()) return;
    const key = `${scopeKey}::${rawKey.trim().slice(0, 128)}`;
    this._idempotencyCache.set(key, { status, body, expiresAt: Date.now() + IDEMPOTENCY_TTL_MS });
  }

  async _handleHttpRequest(req, res, isHttps) {
    try {
      const hostCheck = this._validateHostHeader(req.headers.host, isHttps);
      if (!hostCheck.ok) {
        sendJson(res, hostCheck.status, { ok: false, error: hostCheck.error });
        return;
      }

      let urlObj;
      try {
        urlObj = new URL(req.url, isHttps ? 'https://localhost' : 'http://localhost');
      } catch {
        sendJson(res, 400, { ok: false, error: 'Invalid request URL' });
        return;
      }

      const p = urlObj.pathname;

      // 1. Mobile Companion HTML page (strictly pairing token only; device tokens MUST NOT receive pairingToken/cookie)
      if (req.method === 'GET' && (p === '/' || p === '/mobile')) {
        const auth = this._authorizeRequest(req, urlObj, { allowCookie: true, allowQuery: true });
        if (!auth.ok) {
          if (!res.headersSent) {
            res.writeHead(401, {
              'Content-Type': 'text/plain; charset=utf-8',
              ...BASE_SECURITY_HEADERS,
            });
            res.end('Unauthorized: 请通过 Camera2StudioRecording 桌面端二维码完成配对后再访问');
          }
          return;
        }
        if (auth.kind !== 'pairing') {
          if (!res.headersSent) {
            res.writeHead(403, {
              'Content-Type': 'text/plain; charset=utf-8',
              ...BASE_SECURITY_HEADERS,
            });
            res.end('Forbidden: 设备 API Token 不可访问交互配对页，请使用桌面端二维码配对');
          }
          return;
        }
        const urls = this.getUrls();
        const effectiveHost = hostCheck.hostname || urls.ip;

        // Ensure HTTPS certificate SAN covers verified private LAN IP (capped at MAX_DYNAMIC_SAN_IPS)
        if (
          this.httpsServer &&
          net.isIPv4(effectiveHost) &&
          (isRfc1918PrivateIpv4(effectiveHost) || effectiveHost === '127.0.0.1') &&
          !this.activeCertIps.has(effectiveHost) &&
          this.activeCertIps.size < MAX_DYNAMIC_SAN_IPS
        ) {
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
        const caInfo = getCaInfo(this.certDir);
        const html = renderMobileCompanionHtml({
          httpUrl: `http://${formattedHost}:${this.httpPort}/?token=${tokenParam}`,
          httpsUrl: `https://${formattedHost}:${this.httpsPort}/?token=${tokenParam}`,
          isHttps,
          pairingToken: this.pairingToken,
          cspNonce,
          caCertUrl: `/api/ca.cer?token=${tokenParam}`,
          caFingerprintSha256: this.activeCaFingerprint || caInfo.fingerprintSha256 || '',
          mdnsHostname: this.mdnsHostname,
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

      // 2. Local Root CA public certificate download (DER .cer for iOS profile install)
      if (req.method === 'GET' && p === '/api/ca.cer') {
        const auth = this._authorizeRequest(req, urlObj, { allowCookie: true, allowQuery: true });
        if (!auth.ok) {
          sendJson(res, auth.statusCode, { ok: false, error: auth.error });
          return;
        }
        const caInfo = getCaInfo(this.certDir);
        if (!caInfo.exists || !caInfo.caDer) {
          sendJson(res, 404, { ok: false, error: 'Local Root CA not initialized' });
          return;
        }
        if (!res.headersSent) {
          res.writeHead(200, {
            'Content-Type': 'application/pkix-cert',
            'Content-Disposition': 'attachment; filename="Camera2StudioRecording-RootCA.cer"',
            'Content-Length': caInfo.caDer.length,
            'X-CA-Fingerprint-SHA256': caInfo.fingerprintSha256 || '',
            ...BASE_SECURITY_HEADERS,
          });
          res.end(caInfo.caDer);
        }
        return;
      }

      // 3. Health check
      if (req.method === 'GET' && p === '/api/health') {
        const auth = this._authorizeRequest(req, urlObj, { allowCookie: true, allowQuery: true });
        if (!auth.ok) {
          sendJson(res, auth.statusCode, { ok: false, error: auth.error });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          connectedClients: this.clients.size,
          mdnsHostname: this.mdnsHostname,
          mdnsActive: Boolean(this.mdnsResponder?.active),
        });
        return;
      }

      // 4. v1 Status endpoint (for Shortcuts & external automation)
      if (req.method === 'GET' && p === '/api/v1/status') {
        const auth = this._authorizeRequest(req, urlObj, { allowCookie: true, allowQuery: true });
        if (!auth.ok) {
          sendJson(res, auth.statusCode, { ok: false, error: auth.error });
          return;
        }
        const payload =
          typeof this.onStatusRequest === 'function'
            ? await this.onStatusRequest()
            : { ok: true, phase: 'idle', isRecording: false, serverTimeMs: Date.now() };
        sendJson(res, 200, { ok: true, ...payload });
        return;
      }

      // 5. v1 Recording control endpoints (Header token strictly required; scope = record:control)
      if (
        req.method === 'POST' &&
        (p === '/api/v1/recording/start' || p === '/api/v1/recording/stop' || p === '/api/v1/recording/toggle')
      ) {
        const auth = this._authorizeRequest(req, urlObj, {
          allowCookie: false,
          allowQuery: false,
          requiredScope: 'record:control',
        });
        if (!auth.ok) {
          sendJson(res, auth.statusCode, { ok: false, error: auth.error });
          return;
        }
        const csrf = this._checkWriteCsrfHeaders(req, isHttps);
        if (!csrf.ok) {
          sendJson(res, csrf.status, { ok: false, error: csrf.error });
          return;
        }

        const idemKey = req.headers['idempotency-key'];
        const cached = this._getIdempotencyCached(p, idemKey);
        if (cached) {
          sendJson(res, cached.status, { ...cached.body, idempotentReplay: true });
          return;
        }

        const body = await readJsonBody(req);
        const action = p.endsWith('/start') ? 'start' : p.endsWith('/stop') ? 'stop' : 'toggle';
        if (typeof this.onRecordingControl !== 'function') {
          sendJson(res, 503, { ok: false, error: 'Recording controller unavailable' });
          return;
        }
        const result = await this.onRecordingControl(action, body, { auth });
        const status = Number.isInteger(result?.statusCode) ? result.statusCode : (result?.ok === false ? 409 : 200);
        const cleanBody = { ...result };
        delete cleanBody.statusCode;
        this._setIdempotencyCache(p, idemKey, status, cleanBody);
        sendJson(res, status, cleanBody);
        return;
      }

      // 6. v1 Unified Upload Engine endpoints (Header token strictly required on writes; scope = upload:write)
      if (req.method === 'POST' && p === '/api/v1/uploads/init') {
        const auth = this._authorizeRequest(req, urlObj, {
          allowCookie: false,
          allowQuery: false,
          requiredScope: 'upload:write',
        });
        if (!auth.ok) {
          sendJson(res, auth.statusCode, { ok: false, error: auth.error });
          return;
        }
        const csrf = this._checkWriteCsrfHeaders(req, isHttps);
        if (!csrf.ok) {
          sendJson(res, csrf.status, { ok: false, error: csrf.error });
          return;
        }
        const body = await readJsonBody(req);
        const result = await this.uploadEngine.initUpload(body);
        sendJson(res, 200, result);
        return;
      }

      const uploadChunkMatch = /^\/api\/v1\/uploads\/([a-zA-Z0-9_-]+)\/chunk$/.exec(p);
      if (req.method === 'PUT' && uploadChunkMatch) {
        const auth = this._authorizeRequest(req, urlObj, {
          allowCookie: false,
          allowQuery: false,
          requiredScope: 'upload:write',
        });
        if (!auth.ok) {
          sendJson(res, auth.statusCode, { ok: false, error: auth.error });
          return;
        }
        const csrf = this._checkWriteCsrfHeaders(req, isHttps);
        if (!csrf.ok) {
          sendJson(res, csrf.status, { ok: false, error: csrf.error });
          return;
        }
        const bodyBuf = await readRawBodyBuffer(req, 64 * 1024 * 1024);
        const seq = urlObj.searchParams.get('seq');
        const offset = urlObj.searchParams.get('offset');
        const endOfStream = urlObj.searchParams.get('endOfStream') === '1' || urlObj.searchParams.get('endOfStream') === 'true';
        const result = await this.uploadEngine.writeChunk(uploadChunkMatch[1], bodyBuf, {
          seq,
          offset,
          endOfStream,
        });
        sendJson(res, 200, result);
        return;
      }

      const uploadStatusMatch = /^\/api\/v1\/uploads\/([a-zA-Z0-9_-]+)\/status$/.exec(p);
      if (req.method === 'GET' && uploadStatusMatch) {
        const auth = this._authorizeRequest(req, urlObj, {
          allowCookie: true,
          allowQuery: true,
          requiredScope: 'upload:write',
        });
        if (!auth.ok) {
          sendJson(res, auth.statusCode, { ok: false, error: auth.error });
          return;
        }
        const result = this.uploadEngine.getStatus(uploadStatusMatch[1]);
        sendJson(res, 200, result);
        return;
      }

      const uploadCompleteMatch = /^\/api\/v1\/uploads\/([a-zA-Z0-9_-]+)\/complete$/.exec(p);
      if (req.method === 'POST' && uploadCompleteMatch) {
        const auth = this._authorizeRequest(req, urlObj, {
          allowCookie: false,
          allowQuery: false,
          requiredScope: 'upload:write',
        });
        if (!auth.ok) {
          sendJson(res, auth.statusCode, { ok: false, error: auth.error });
          return;
        }
        const csrf = this._checkWriteCsrfHeaders(req, isHttps);
        if (!csrf.ok) {
          sendJson(res, csrf.status, { ok: false, error: csrf.error });
          return;
        }
        const body = await readJsonBody(req);
        const result = await this.uploadEngine.completeUpload(uploadCompleteMatch[1], {
          salvage: Boolean(body.salvage),
        });
        sendJson(res, 200, result);
        return;
      }

      const uploadDeleteMatch = /^\/api\/v1\/uploads\/([a-zA-Z0-9_-]+)$/.exec(p);
      if (req.method === 'DELETE' && uploadDeleteMatch) {
        const auth = this._authorizeRequest(req, urlObj, {
          allowCookie: false,
          allowQuery: false,
          requiredScope: 'upload:write',
        });
        if (!auth.ok) {
          sendJson(res, auth.statusCode, { ok: false, error: auth.error });
          return;
        }
        const csrf = this._checkWriteCsrfHeaders(req, isHttps);
        if (!csrf.ok) {
          sendJson(res, csrf.status, { ok: false, error: csrf.error });
          return;
        }
        const result = await this.uploadEngine.abortUpload(uploadDeleteMatch[1]);
        sendJson(res, 200, result);
        return;
      }

      // 7. Shortcuts / Mobile single-shot upload (/api/v1/upload-video supports multipart AND raw binary stream)
      if (req.method === 'POST' && (p === '/api/upload-video' || p === '/api/v1/upload-video')) {
        const auth = this._authorizeRequest(req, urlObj, {
          allowCookie: false,
          allowQuery: false,
          requiredScope: 'upload:write',
        });
        if (!auth.ok) {
          sendJson(res, auth.statusCode, { ok: false, error: auth.error });
          return;
        }
        const csrf = this._checkWriteCsrfHeaders(req, isHttps);
        if (!csrf.ok) {
          sendJson(res, csrf.status, { ok: false, error: csrf.error });
          return;
        }
        const contentType = String(req.headers['content-type'] || '');
        if (p === '/api/v1/upload-video' && !/^multipart\/form-data\b/i.test(contentType)) {
          const result = await this.uploadEngine.handleRawBinaryStream(req, {
            maxBytes: this.uploadEngine.maxResumableUploadBytes,
            onCommitted: async (info) => this._dispatchVideoUploaded(info),
          });
          sendJson(res, 200, result);
          return;
        }
        this._handleVideoUpload(req, res);
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch (err) {
      const status = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
      if (!res.headersSent) {
        sendJson(res, status, { ok: false, error: err?.message || 'Internal Server Error' });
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
      const targetUploadsDir = path.resolve(this.uploadsDir);
      fs.mkdirSync(targetUploadsDir, { recursive: true });
      const outName = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}_${stem || 'iphone'}${safeExt}`;
      const candidatePath = path.join(targetUploadsDir, outName);

      if (!isPathInsideDir(candidatePath, targetUploadsDir)) {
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

        const sessionId = typeof req.headers['x-tonesync-session'] === 'string'
          ? req.headers['x-tonesync-session'].trim().slice(0, 64)
          : null;
        const takeId = typeof req.headers['x-tonesync-take'] === 'string'
          ? req.headers['x-tonesync-take'].trim().slice(0, 64)
          : null;

        const uploadInfo = {
          path: savedPath,
          fileName: savedFileName,
          originalName,
          sizeBytes,
          sessionId: sessionId || null,
          takeId: takeId || null,
          source: 'multipart',
        };

        await this._dispatchVideoUploaded(uploadInfo);

        finished = true;
        sendJson(res, 200, { ok: true, fileName: savedFileName, sizeBytes });
      } catch (err) {
        const status = err && Number.isInteger(err.statusCode) ? err.statusCode : 422;
        await failUpload(status, err.message || '视频校验失败');
      }
    });

    req.pipe(bb);
  }

  _evictDuplicateClientId(clientId, exceptWs = null) {
    if (!clientId) return 0;
    let evicted = 0;
    for (const existing of Array.from(this.clients)) {
      if (existing === exceptWs) continue;
      if (existing.clientId === clientId) {
        this._removeClient(existing);
        try { existing.close(1000, 'Superseded by reconnect'); } catch {}
        try { existing.terminate(); } catch {}
        evicted += 1;
      }
    }
    return evicted;
  }

  _bindUpgrade(server, isHttps) {
    server.on('upgrade', (request, socket, head) => {
      try {
        const hostCheck = this._validateHostHeader(request.headers.host, isHttps);
        if (!hostCheck.ok) {
          rejectUpgrade(socket, hostCheck.status === 400 ? '400 Bad Request' : '403 Forbidden');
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

        const auth = this._authorizeRequest(request, urlObj, {
          allowCookie: true,
          allowQuery: true,
          requiredScope: 'record:control',
        });
        if (!auth.ok) {
          rejectUpgrade(socket, auth.statusCode === 403 ? '403 Forbidden' : '401 Unauthorized');
          return;
        }

        if (!this._isAllowedOrigin(request, isHttps)) {
          rejectUpgrade(socket, '403 Forbidden');
          return;
        }

        // Pre-evict stale socket with the same clientId BEFORE checking maxWsClients (C5, #17)
        const clientId = sanitizeClientId(urlObj.searchParams.get('clientId'));
        if (clientId) {
          this._evictDuplicateClientId(clientId);
        }

        if (this.clients.size >= this.maxWsClients) {
          rejectUpgrade(socket, '429 Too Many Requests');
          return;
        }

        this.wss.handleUpgrade(request, socket, head, (ws) => {
          ws.clientId = clientId || null;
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
      ws.connectedAt = Date.now();
      ws.clientMode = ws.clientMode || 'native';
      ws.camReady = Boolean(ws.camReady);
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
        } else if (msg.type === 'mobile_request_cancel') {
          this.emit('mobile-request-cancel', msg, ws);
        } else if (msg.type === 'mobile_request_discard_restart') {
          this.emit('mobile-request-discard-restart', msg, ws);
        } else if (msg.type === 'mobile_rec_failed') {
          this.emit('mobile-rec-failed', msg, ws);
        } else if (msg.type === 'mobile_webcam_interrupted') {
          this.emit('mobile-webcam-interrupted', msg, ws);
        } else if (msg.type === 'client_status') {
          if (msg.mode === 'webcam' || msg.mode === 'native') ws.clientMode = msg.mode;
          if (typeof msg.camReady === 'boolean') ws.camReady = msg.camReady;
          this.emit('client-status', msg, ws);
        } else if (msg.type === 'hello') {
          const cid = sanitizeClientId(msg.clientId);
          if (cid) {
            ws.clientId = cid;
            this._evictDuplicateClientId(cid, ws);
          }
          if (msg.mode === 'webcam' || msg.mode === 'native') ws.clientMode = msg.mode;
          if (typeof msg.camReady === 'boolean') ws.camReady = msg.camReady;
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
    // Issue #19: remove Node's 5-minute default requestTimeout so multi-GB 4K uploads never cut off
    this.httpServer.requestTimeout = 0;
    this.httpServer.headersTimeout = 30000;
    this._bindUpgrade(this.httpServer, false);
    await new Promise((resolve, reject) => {
      this.httpServer.once('error', (err) => {
        if (err.code === 'EADDRINUSE') {
          this.httpPortFallback = true;
          this.httpServer.listen(0, '0.0.0.0', resolve);
        } else {
          reject(err);
        }
      });
      this.httpServer.listen(this.httpPort, '0.0.0.0', resolve);
    });
    this.httpPort = this.httpServer.address().port;

    // Listen on HTTPS with two-tier local Root CA + 365-day leaf cert
    const desiredIps = this._collectDesiredCertIps();
    const desiredDns = this._collectDesiredCertDnsNames();
    const certInfo = await ensureSelfSignedCert(this.certDir, desiredIps, { dnsNames: desiredDns });
    this.activeCertPem = certInfo.cert;
    this.activeKeyPem = certInfo.key;
    this.activeCaCertPem = certInfo.caCert;
    this.activeCaFingerprint = certInfo.caFingerprintSha256;
    this.activeCertIps = new Set(certInfo.ips);

    this.httpsServer = https.createServer({ key: certInfo.key, cert: certInfo.cert }, (req, res) => {
      this._handleHttpRequest(req, res, true).catch((err) => {
        if (!res.headersSent && !res.writableEnded) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: err.message }));
        }
      });
    });
    this.httpsServer.requestTimeout = 0;
    this.httpsServer.headersTimeout = 30000;
    this._bindUpgrade(this.httpsServer, true);
    await new Promise((resolve, reject) => {
      this.httpsServer.once('error', (err) => {
        if (err.code === 'EADDRINUSE') {
          this.httpsPortFallback = true;
          this.httpsServer.listen(0, '0.0.0.0', resolve);
        } else {
          reject(err);
        }
      });
      this.httpsServer.listen(this.httpsPort, '0.0.0.0', resolve);
    });
    this.httpsPort = this.httpsServer.address().port;

    if (this.mdnsEnabled) {
      await this.mdnsResponder
        .start({ ip: this.getActiveIp(), httpPort: this.httpPort, httpsPort: this.httpsPort })
        .catch(() => {});
    }

    return this.getUrls();
  }

  async stop() {
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
    this.uploadEngine.dispose();
    await this.mdnsResponder.stop().catch(() => {});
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
  DEFAULT_MAX_WS_CLIENTS,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  LanCompanionServer,
  isRfc1918PrivateIpv4,
  isVirtualOrProxyIpv4,
  scoreLanInterface,
  listLanIpv4Addresses,
  normalizeIpList,
  extractSanIpsFromX509,
  isCertValidForIps,
  ensureSelfSignedCert,
  sanitizeMdnsHostname,
};
