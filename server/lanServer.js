const http = require('http');
const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');
const EventEmitter = require('events');
const Busboy = require('busboy');
const QRCode = require('qrcode');
const selfsigned = require('selfsigned');
const { WebSocketServer } = require('ws');
const { renderMobileCompanionHtml } = require('./mobilePage');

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
  fs.writeFileSync(keyPath, generated.private, 'utf8');
  fs.writeFileSync(certPath, generated.cert, 'utf8');
  fs.writeFileSync(metaPath, JSON.stringify(ipList), 'utf8');
  return { key: generated.private, cert: generated.cert };
}

class LanCompanionServer extends EventEmitter {
  constructor({ uploadsDir, certDir, httpPort = 38470, httpsPort = 38471 }) {
    super();
    this.uploadsDir = uploadsDir;
    this.certDir = certDir;
    this.httpPort = httpPort;
    this.httpsPort = httpsPort;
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

  _handleHttpRequest(req, res, isHttps) {
    const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (req.method === 'GET' && (urlObj.pathname === '/' || urlObj.pathname === '/mobile')) {
      const urls = this.getUrls();
      const html = renderMobileCompanionHtml({
        httpUrl: urls.httpUrl,
        httpsUrl: urls.httpsUrl,
        isHttps,
      });
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
      return;
    }

    if (req.method === 'GET' && urlObj.pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, connectedClients: this.clients.size }));
      return;
    }

    if (req.method === 'POST' && urlObj.pathname === '/api/upload-video') {
      this._handleVideoUpload(req, res);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  }

  _handleVideoUpload(req, res) {
    const bb = Busboy({ headers: req.headers, limits: { files: 1 } });
    let savedPath = null;
    let originalName = 'iphone_video.mp4';
    let writeDone = null;

    bb.on('file', (_field, fileStream, info) => {
      originalName = info.filename || originalName;
      const ext = path.extname(originalName) || '.mp4';
      const safeStem = path.basename(originalName, ext).replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, '_').slice(0, 48);
      const outName = `${Date.now()}_${safeStem || 'iphone'}${ext}`;
      savedPath = path.join(this.uploadsDir, outName);
      const outStream = fs.createWriteStream(savedPath);
      writeDone = new Promise((resolve, reject) => {
        outStream.on('finish', resolve);
        outStream.on('error', reject);
        fileStream.on('error', reject);
      });
      fileStream.pipe(outStream);
    });

    bb.on('finish', async () => {
      try {
        if (!savedPath || !writeDone) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: '未收到视频文件' }));
          return;
        }
        await writeDone;
        const sizeBytes = fs.statSync(savedPath).size;
        this.emit('video-uploaded', {
          path: savedPath,
          originalName,
          sizeBytes,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, path: savedPath, sizeBytes }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });

    bb.on('error', (err) => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    });

    req.pipe(bb);
  }

  _bindUpgrade(server) {
    server.on('upgrade', (request, socket, head) => {
      const urlObj = new URL(request.url, 'http://localhost');
      if (urlObj.pathname !== '/ws') {
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(request, socket, head, (ws) => {
        this.wss.emit('connection', ws, request);
      });
    });
  }

  async start() {
    this.wss = new WebSocketServer({ noServer: true });
    this.wss.on('connection', (ws) => {
      this.clients.add(ws);
      this.emit('clients-changed', this.clients.size);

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
    const lanIps = listLanIpv4Addresses().map((c) => c.address);
    const { key, cert } = await ensureSelfSignedCert(this.certDir, lanIps);
    this.httpsServer = https.createServer({ key, cert }, (req, res) =>
      this._handleHttpRequest(req, res, true)
    );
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
};
