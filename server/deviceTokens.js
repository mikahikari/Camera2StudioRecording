const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ALLOWED_DEVICE_SCOPES = Object.freeze(new Set(['record:control', 'upload:write']));
const DEFAULT_DEVICE_SCOPES = Object.freeze(['record:control', 'upload:write']);
const TOKEN_PREFIX = 'tsdev_';
const MAX_TOKENS = 64;

function createTokenError(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function hashToken(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken || ''), 'utf8').digest('hex');
}

function normalizeScopes(scopes) {
  if (scopes === undefined || scopes === null) {
    return [...DEFAULT_DEVICE_SCOPES];
  }
  if (!Array.isArray(scopes) || scopes.length === 0) {
    throw createTokenError('scopes 必须是非空数组，仅支持 record:control 或 upload:write', 400);
  }
  const clean = new Set();
  for (const s of scopes) {
    if (typeof s !== 'string' || !ALLOWED_DEVICE_SCOPES.has(s.trim())) {
      throw createTokenError(`无效的设备 Token 权限 scope: ${String(s)}`, 400);
    }
    clean.add(s.trim());
  }
  return Array.from(clean).sort();
}

function sanitizeTokenName(name) {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  const cleaned = trimmed.replace(/[\r\n\t\0]/g, ' ').slice(0, 64);
  return cleaned || 'iOS Shortcut / Device';
}

function toPublicRecord(entry) {
  return {
    id: entry.id,
    name: entry.name,
    prefix: entry.prefix,
    scopes: Array.isArray(entry.scopes) ? [...entry.scopes] : [],
    createdAt: entry.createdAt,
    lastUsedAt: entry.lastUsedAt || null,
    revokedAt: entry.revokedAt || null,
    revoked: Boolean(entry.revokedAt),
  };
}

class DeviceTokenStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.filePath = path.join(dataDir, 'lan-tokens.json');
    this.tokens = [];
    fs.mkdirSync(this.dataDir, { recursive: true });
    this._load();
  }

  _load() {
    if (!fs.existsSync(this.filePath)) {
      this.tokens = [];
      return;
    }
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed?.tokens) ? parsed.tokens : Array.isArray(parsed) ? parsed : [];
      this.tokens = list
        .filter(
          (item) =>
            item &&
            typeof item === 'object' &&
            typeof item.id === 'string' &&
            typeof item.hash === 'string' &&
            /^[a-f0-9]{64}$/i.test(item.hash)
        )
        .map((item) => ({
          id: item.id,
          name: sanitizeTokenName(item.name),
          prefix: typeof item.prefix === 'string' ? item.prefix.slice(0, 16) : TOKEN_PREFIX,
          hash: item.hash.toLowerCase(),
          scopes: Array.isArray(item.scopes)
            ? item.scopes.filter((s) => ALLOWED_DEVICE_SCOPES.has(s))
            : [...DEFAULT_DEVICE_SCOPES],
          createdAt: typeof item.createdAt === 'string' ? item.createdAt : new Date().toISOString(),
          lastUsedAt: typeof item.lastUsedAt === 'string' ? item.lastUsedAt : null,
          revokedAt: typeof item.revokedAt === 'string' ? item.revokedAt : null,
        }));
    } catch {
      this.tokens = [];
    }
  }

  _persist() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const payload = JSON.stringify({ version: 1, tokens: this.tokens }, null, 2);
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
    try {
      fs.chmodSync(tmpPath, 0o600);
    } catch {}
    try {
      fs.renameSync(tmpPath, this.filePath);
      try {
        fs.chmodSync(this.filePath, 0o600);
      } catch {}
    } finally {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {}
    }
  }

  listTokens({ includeRevoked = false } = {}) {
    return this.tokens
      .filter((t) => includeRevoked || !t.revokedAt)
      .map(toPublicRecord);
  }

  createToken({ name, scopes } = {}) {
    const activeCount = this.tokens.filter((t) => !t.revokedAt).length;
    if (activeCount >= MAX_TOKENS) {
      throw createTokenError(`活跃设备 Token 数量已达上限 (${MAX_TOKENS})，请先吊销不再使用的设备`, 400);
    }
    const safeName = sanitizeTokenName(name);
    const safeScopes = normalizeScopes(scopes);
    const plaintext = `${TOKEN_PREFIX}${crypto.randomBytes(24).toString('base64url')}`;
    const entry = {
      id: `dtok_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
      name: safeName,
      prefix: plaintext.slice(0, 12),
      hash: hashToken(plaintext),
      scopes: safeScopes,
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
      revokedAt: null,
    };
    this.tokens.unshift(entry);
    this._persist();
    // Plaintext is returned ONLY once upon creation and never persisted to disk
    return {
      token: plaintext,
      record: toPublicRecord(entry),
    };
  }

  revokeToken(tokenId) {
    if (typeof tokenId !== 'string' || !tokenId.trim()) {
      throw createTokenError('tokenId 必须是非空字符串', 400);
    }
    const entry = this.tokens.find((t) => t.id === tokenId.trim());
    if (!entry) {
      throw createTokenError(`找不到指定的设备 Token: ${tokenId}`, 404);
    }
    if (!entry.revokedAt) {
      entry.revokedAt = new Date().toISOString();
      this._persist();
    }
    return toPublicRecord(entry);
  }

  revokeAllTokens() {
    const now = new Date().toISOString();
    let count = 0;
    for (const entry of this.tokens) {
      if (!entry.revokedAt) {
        entry.revokedAt = now;
        count += 1;
      }
    }
    if (count > 0) this._persist();
    return { revokedCount: count };
  }

  verify(rawToken, requiredScope = null) {
    if (typeof rawToken !== 'string' || !rawToken.trim()) {
      return { ok: false, reason: 'missing_token', statusCode: 401 };
    }
    const candidateHex = hashToken(rawToken.trim());
    const candidateBuf = Buffer.from(candidateHex, 'hex');

    let matched = null;
    for (const entry of this.tokens) {
      if (entry.revokedAt) continue;
      let storedBuf;
      try {
        storedBuf = Buffer.from(entry.hash, 'hex');
      } catch {
        continue;
      }
      if (storedBuf.length !== candidateBuf.length) continue;
      if (crypto.timingSafeEqual(candidateBuf, storedBuf)) {
        matched = entry;
        break;
      }
    }

    if (!matched) {
      return { ok: false, reason: 'invalid_token', statusCode: 401 };
    }

    if (requiredScope && !matched.scopes.includes(requiredScope)) {
      return {
        ok: false,
        reason: 'insufficient_scope',
        statusCode: 403,
        tokenId: matched.id,
        name: matched.name,
        scopes: [...matched.scopes],
      };
    }

    const nowMs = Date.now();
    const lastMs = matched.lastUsedAt ? Date.parse(matched.lastUsedAt) : 0;
    if (!Number.isFinite(lastMs) || nowMs - lastMs > 30000) {
      matched.lastUsedAt = new Date(nowMs).toISOString();
      try {
        this._persist();
      } catch {}
    }

    return {
      ok: true,
      tokenId: matched.id,
      name: matched.name,
      scopes: [...matched.scopes],
    };
  }
}

module.exports = {
  ALLOWED_DEVICE_SCOPES,
  DEFAULT_DEVICE_SCOPES,
  TOKEN_PREFIX,
  hashToken,
  DeviceTokenStore,
};
