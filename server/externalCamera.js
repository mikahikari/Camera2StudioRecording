/**
 * Pluggable external camera transport control adapters (Issue #27):
 *  - CameraControlAdapter (abstract base contract)
 *  - BlackmagicCameraAdapter (Blackmagic Camera Control REST API PoC skeleton)
 *  - WebhookCameraAdapter (generic HTTP/HTTPS start/stop webhook trigger)
 *  - ExternalCameraManager (integrates into ToneSyncCore FSM Pre-roll & Stop)
 */
const http = require('http');
const https = require('https');

function defaultHttpRequest({ method = 'GET', url, headers = {}, body = null, timeoutMs = 4000 }) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (err) {
      reject(new Error(`无效的外置相机 URL: ${url}`));
      return;
    }
    const mod = parsed.protocol === 'https:' ? https : http;
    const payload = body !== null && body !== undefined
      ? (typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body))
      : null;
    const reqHeaders = { ...headers };
    if (payload !== null && !reqHeaders['Content-Type']) {
      reqHeaders['Content-Type'] = 'application/json';
    }
    if (payload !== null) {
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = mod.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers: reqHeaders,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {}
          resolve({ status: res.statusCode || 0, headers: res.headers, text, json });
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error(`外置相机请求超时 (${timeoutMs}ms)`));
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

class CameraControlAdapter {
  constructor(type = 'none') {
    this.type = type;
    this.supportsDirectPull = false;
  }

  async probe() {
    return { ok: false, type: this.type, supportsDirectPull: this.supportsDirectPull, message: '未配置外置相机' };
  }

  async startRecording() {
    return { ok: false, type: this.type, message: '未配置外置相机' };
  }

  async stopRecording() {
    return { ok: false, type: this.type, message: '未配置外置相机' };
  }
}

class BlackmagicCameraAdapter extends CameraControlAdapter {
  constructor({ host = '', token = '', requestFn = null, timeoutMs = 4000 } = {}) {
    super('blackmagic_rest');
    this.host = String(host || '').trim();
    this.token = String(token || '').trim();
    this.supportsDirectPull = false;
    this.timeoutMs = timeoutMs;
    this._request = typeof requestFn === 'function' ? requestFn : defaultHttpRequest;
  }

  _recordEndpoint() {
    if (!this.host) throw new Error('未填写 Blackmagic Camera 局域网 IP / 主机地址');
    const cleanHost = this.host.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    return `http://${cleanHost}/control/api/v1/transports/0/record`;
  }

  _headers() {
    const h = { Accept: 'application/json' };
    if (this.token) h.Authorization = `Bearer ${this.token}`;
    return h;
  }

  async probe() {
    try {
      const res = await this._request({
        method: 'GET',
        url: this._recordEndpoint(),
        headers: this._headers(),
        timeoutMs: this.timeoutMs,
      });
      if (res.status >= 200 && res.status < 300) {
        return {
          ok: true,
          type: this.type,
          host: this.host,
          recording: Boolean(res.json?.recording),
          supportsDirectPull: false,
          message: 'Blackmagic Camera 控制接口已连通（成片请通过热目录 / USB / 相册回传）',
        };
      }
      return {
        ok: false,
        type: this.type,
        host: this.host,
        status: res.status,
        supportsDirectPull: false,
        message: `Blackmagic Camera 返回 HTTP ${res.status}`,
      };
    } catch (err) {
      return {
        ok: false,
        type: this.type,
        host: this.host,
        supportsDirectPull: false,
        message: `无法连接 Blackmagic Camera: ${err.message}`,
      };
    }
  }

  async startRecording(ctx = {}) {
    try {
      const res = await this._request({
        method: 'PUT',
        url: this._recordEndpoint(),
        headers: this._headers(),
        body: { recording: true, ...(ctx.clipName ? { clipName: String(ctx.clipName) } : {}) },
        timeoutMs: this.timeoutMs,
      });
      const ok = res.status >= 200 && res.status < 300;
      return {
        ok,
        type: this.type,
        status: res.status,
        recording: ok,
        supportsDirectPull: false,
        message: ok ? '已触发 Blackmagic Camera 开始录制' : `Blackmagic Camera 开录失败 (HTTP ${res.status})`,
      };
    } catch (err) {
      return {
        ok: false,
        type: this.type,
        supportsDirectPull: false,
        message: `Blackmagic Camera 开录请求失败: ${err.message}`,
      };
    }
  }

  async stopRecording() {
    try {
      const res = await this._request({
        method: 'PUT',
        url: this._recordEndpoint(),
        headers: this._headers(),
        body: { recording: false },
        timeoutMs: this.timeoutMs,
      });
      const ok = res.status >= 200 && res.status < 300;
      return {
        ok,
        type: this.type,
        status: res.status,
        recording: false,
        supportsDirectPull: false,
        message: ok ? '已触发 Blackmagic Camera 停止录制' : `Blackmagic Camera 停录失败 (HTTP ${res.status})`,
      };
    } catch (err) {
      return {
        ok: false,
        type: this.type,
        supportsDirectPull: false,
        message: `Blackmagic Camera 停录请求失败: ${err.message}`,
      };
    }
  }
}

class WebhookCameraAdapter extends CameraControlAdapter {
  constructor({ startUrl = '', stopUrl = '', token = '', requestFn = null, timeoutMs = 4000 } = {}) {
    super('webhook');
    this.startUrl = String(startUrl || '').trim();
    this.stopUrl = String(stopUrl || '').trim();
    this.token = String(token || '').trim();
    this.supportsDirectPull = false;
    this.timeoutMs = timeoutMs;
    this._request = typeof requestFn === 'function' ? requestFn : defaultHttpRequest;
  }

  _headers() {
    const h = { 'Content-Type': 'application/json' };
    if (this.token) h.Authorization = `Bearer ${this.token}`;
    return h;
  }

  async probe() {
    const ok = Boolean(this.startUrl && this.stopUrl);
    return {
      ok,
      type: this.type,
      supportsDirectPull: false,
      message: ok ? 'Webhook 外置相机地址已配置' : '请完整配置 Webhook 开始/停止 URL',
    };
  }

  async startRecording(ctx = {}) {
    if (!this.startUrl) {
      return { ok: false, type: this.type, message: '未配置 Webhook 开始录制 URL' };
    }
    try {
      const res = await this._request({
        method: 'POST',
        url: this.startUrl,
        headers: this._headers(),
        body: { event: 'record_start', sessionId: ctx.sessionId || null, takeId: ctx.takeId || null, timestampMs: Date.now() },
        timeoutMs: this.timeoutMs,
      });
      const ok = res.status >= 200 && res.status < 300;
      return {
        ok,
        type: this.type,
        status: res.status,
        supportsDirectPull: false,
        message: ok ? '已触发 Webhook 外置相机开录' : `Webhook 开录失败 (HTTP ${res.status})`,
      };
    } catch (err) {
      return { ok: false, type: this.type, supportsDirectPull: false, message: `Webhook 开录失败: ${err.message}` };
    }
  }

  async stopRecording(ctx = {}) {
    if (!this.stopUrl) {
      return { ok: false, type: this.type, message: '未配置 Webhook 停止录制 URL' };
    }
    try {
      const res = await this._request({
        method: 'POST',
        url: this.stopUrl,
        headers: this._headers(),
        body: { event: 'record_stop', sessionId: ctx.sessionId || null, takeId: ctx.takeId || null, timestampMs: Date.now() },
        timeoutMs: this.timeoutMs,
      });
      const ok = res.status >= 200 && res.status < 300;
      return {
        ok,
        type: this.type,
        status: res.status,
        supportsDirectPull: false,
        message: ok ? '已触发 Webhook 外置相机停录' : `Webhook 停录失败 (HTTP ${res.status})`,
      };
    } catch (err) {
      return { ok: false, type: this.type, supportsDirectPull: false, message: `Webhook 停录失败: ${err.message}` };
    }
  }
}

class ExternalCameraManager {
  constructor({ requestFn = null } = {}) {
    this._requestFn = requestFn;
    this.adapter = null;
    this.config = {
      type: 'none',
      host: '',
      startUrl: '',
      stopUrl: '',
      token: '',
    };
    this.lastStatus = { ok: false, enabled: false, type: 'none', supportsDirectPull: false };
  }

  configure(settings = {}) {
    const type = settings.externalCameraType || settings.type || 'none';
    const host = settings.externalCameraHost ?? settings.host ?? '';
    const startUrl = settings.externalCameraStartUrl ?? settings.startUrl ?? '';
    const stopUrl = settings.externalCameraStopUrl ?? settings.stopUrl ?? '';
    const token = settings.externalCameraToken ?? settings.token ?? '';

    this.config = { type, host, startUrl, stopUrl, token };
    if (type === 'blackmagic_rest') {
      this.adapter = new BlackmagicCameraAdapter({ host, token, requestFn: this._requestFn });
    } else if (type === 'webhook') {
      this.adapter = new WebhookCameraAdapter({ startUrl, stopUrl, token, requestFn: this._requestFn });
    } else {
      this.adapter = null;
    }
    this.lastStatus = {
      ok: false,
      enabled: Boolean(this.adapter),
      type,
      host,
      supportsDirectPull: false,
    };
    return this.lastStatus;
  }

  isEnabled() {
    return Boolean(this.adapter);
  }

  getStatus() {
    return {
      ...this.lastStatus,
      enabled: Boolean(this.adapter),
      type: this.config.type,
      supportsDirectPull: Boolean(this.adapter?.supportsDirectPull),
    };
  }

  async probe() {
    if (!this.adapter) {
      this.lastStatus = { ok: false, enabled: false, type: 'none', supportsDirectPull: false, message: '未启用外置相机控制' };
      return this.lastStatus;
    }
    const res = await this.adapter.probe();
    this.lastStatus = { ...res, enabled: true };
    return this.lastStatus;
  }

  async startRecording(ctx = {}) {
    if (!this.adapter) {
      return { ok: true, skipped: true, type: 'none' };
    }
    const res = await this.adapter.startRecording(ctx);
    this.lastStatus = { ...this.lastStatus, ...res, enabled: true };
    return res;
  }

  async stopRecording(ctx = {}) {
    if (!this.adapter) {
      return { ok: true, skipped: true, type: 'none' };
    }
    const res = await this.adapter.stopRecording(ctx);
    this.lastStatus = { ...this.lastStatus, ...res, enabled: true };
    return res;
  }
}

module.exports = {
  CameraControlAdapter,
  BlackmagicCameraAdapter,
  WebhookCameraAdapter,
  ExternalCameraManager,
};
