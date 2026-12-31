/**
 * Zero-dependency two-tier local PKI using Node.js 22 built-in `crypto` + pure ASN.1 DER X.509 v3 encoding.
 *
 * Hierarchy:
 *  - Persistent Local Root CA (`ca-key.pem` mode 0o600, `ca-cert.pem`, `ca.cer` DER) — 10-year validity
 *  - Dynamic LAN Leaf TLS Certificate (`lan-key.pem` mode 0o600, `lan-cert.pem`, `lan-ips.json`) — 365-day validity
 *    signed by the Local Root CA, covering localhost, `<hostname>.local`, and all physical LAN IPv4s.
 */
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');

const CERT_VALIDITY_DAYS = 365;
const CERT_MIN_REMAINING_DAYS = 30;
const CA_VALIDITY_DAYS = 3650;
const CA_MIN_REMAINING_DAYS = 180;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

// --- Minimal ASN.1 DER Encoder ---

function derLength(len) {
  if (len < 0x80) return Buffer.from([len]);
  const bytes = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTlv(tag, valueBuf) {
  const body = Buffer.isBuffer(valueBuf) ? valueBuf : Buffer.from(valueBuf);
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
}

function derSeq(items) {
  return derTlv(0x30, Buffer.concat(items));
}

function derSet(items) {
  return derTlv(0x31, Buffer.concat(items));
}

function derNull() {
  return Buffer.from([0x05, 0x00]);
}

function derBool(val) {
  return Buffer.from([0x01, 0x01, val ? 0xff : 0x00]);
}

function derInt(numOrBuf) {
  let buf;
  if (Buffer.isBuffer(numOrBuf)) {
    buf = Buffer.from(numOrBuf);
  } else {
    let n = Number(numOrBuf);
    if (!Number.isInteger(n) || n < 0) throw new RangeError(`Unsupported DER integer: ${numOrBuf}`);
    if (n === 0) {
      buf = Buffer.from([0x00]);
    } else {
      const arr = [];
      while (n > 0) {
        arr.unshift(n & 0xff);
        n = Math.floor(n / 256);
      }
      buf = Buffer.from(arr);
    }
  }
  // Strip redundant leading zero bytes while preserving positive sign bit
  let start = 0;
  while (start < buf.length - 1 && buf[start] === 0x00 && (buf[start + 1] & 0x80) === 0) {
    start += 1;
  }
  buf = buf.subarray(start);
  if (buf[0] & 0x80) {
    buf = Buffer.concat([Buffer.from([0x00]), buf]);
  }
  return derTlv(0x02, buf);
}

function derOid(dotStr) {
  const parts = String(dotStr).split('.').map(Number);
  if (parts.length < 2) throw new Error(`Invalid OID: ${dotStr}`);
  const out = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i++) {
    let v = parts[i];
    if (v < 0x80) {
      out.push(v);
    } else {
      const stack = [v & 0x7f];
      v = Math.floor(v / 128);
      while (v > 0) {
        stack.unshift(0x80 | (v & 0x7f));
        v = Math.floor(v / 128);
      }
      out.push(...stack);
    }
  }
  return derTlv(0x06, Buffer.from(out));
}

function derUtf8(str) {
  return derTlv(0x0c, Buffer.from(String(str), 'utf8'));
}

function derOctetString(buf) {
  return derTlv(0x04, buf);
}

function derBitString(buf, unusedBits = 0) {
  return derTlv(0x03, Buffer.concat([Buffer.from([unusedBits]), buf]));
}

function derTime(dateObj) {
  const d = new Date(dateObj);
  const year = d.getUTCFullYear();
  const pad2 = (n) => String(n).padStart(2, '0');
  const mm = pad2(d.getUTCMonth() + 1);
  const dd = pad2(d.getUTCDate());
  const hh = pad2(d.getUTCHours());
  const mi = pad2(d.getUTCMinutes());
  const ss = pad2(d.getUTCSeconds());
  if (year >= 1950 && year <= 2049) {
    const yy = pad2(year % 100);
    return derTlv(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, 'ascii'));
  }
  return derTlv(0x18, Buffer.from(`${year}${mm}${dd}${hh}${mi}${ss}Z`, 'ascii'));
}

function derContext(tagNum, valueBuf, constructed = true) {
  const tag = (constructed ? 0xa0 : 0x80) | (tagNum & 0x1f);
  return derTlv(tag, valueBuf);
}

function derName(attrs) {
  const oidMap = {
    CN: '2.5.4.3',
    O: '2.5.4.10',
    OU: '2.5.4.11',
  };
  const rdns = attrs.map(({ type, value }) =>
    derSet([derSeq([derOid(oidMap[type] || type), derUtf8(value)])])
  );
  return derSeq(rdns);
}

function derExtension(oid, valueDer, critical = false) {
  const parts = [derOid(oid)];
  if (critical) parts.push(derBool(true));
  parts.push(derOctetString(valueDer));
  return derSeq(parts);
}

function extractSpkiPublicKeyBits(spkiDer) {
  // SPKI = SEQUENCE { AlgorithmIdentifier, BIT STRING (public key) }
  // Walk outer SEQUENCE header, skip AlgorithmIdentifier SEQUENCE, read BIT STRING payload (skip 1 unused-bits byte)
  let offset = 0;
  function readTagLen(buf, pos) {
    const tag = buf[pos++];
    let len = buf[pos++];
    if (len & 0x80) {
      const count = len & 0x7f;
      len = 0;
      for (let i = 0; i < count; i++) {
        len = (len << 8) | buf[pos++];
      }
    }
    return { tag, len, headerEnd: pos, end: pos + len };
  }
  const outer = readTagLen(spkiDer, offset);
  const algId = readTagLen(spkiDer, outer.headerEnd);
  const bitStr = readTagLen(spkiDer, algId.end);
  return spkiDer.subarray(bitStr.headerEnd + 1, bitStr.end);
}

function computeSki(publicKeyObj) {
  const spkiDer = publicKeyObj.export({ type: 'spki', format: 'der' });
  const keyBits = extractSpkiPublicKeyBits(spkiDer);
  return crypto.createHash('sha1').update(keyBits).digest();
}

function derToPem(derBuf, label = 'CERTIFICATE') {
  const b64 = derBuf.toString('base64');
  const lines = [];
  for (let i = 0; i < b64.length; i += 64) {
    lines.push(b64.slice(i, i + 64));
  }
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

function pemToDer(pemStr) {
  const body = String(pemStr || '')
    .replace(/-----BEGIN [^-]+-----/g, '')
    .replace(/-----END [^-]+-----/g, '')
    .replace(/\s+/g, '');
  return Buffer.from(body, 'base64');
}

function buildSanExtensionValue(dnsNames = [], ipList = []) {
  const generalNames = [];
  for (const dns of dnsNames) {
    if (typeof dns === 'string' && dns.trim()) {
      generalNames.push(derContext(2, Buffer.from(dns.trim().toLowerCase(), 'ascii'), false));
    }
  }
  for (const ip of ipList) {
    if (typeof ip === 'string' && net.isIPv4(ip.trim())) {
      const octets = ip.trim().split('.').map((p) => Number(p) & 0xff);
      generalNames.push(derContext(7, Buffer.from(octets), false));
    }
  }
  return derSeq(generalNames);
}

function signX509Certificate({
  subjectAttrs,
  issuerAttrs,
  subjectPublicKey,
  issuerPrivateKey,
  notBeforeDate,
  notAfterDate,
  extensions = [],
}) {
  // Random positive 16-byte serial number with MSB cleared to avoid negative sign
  const serialBytes = crypto.randomBytes(16);
  serialBytes[0] = (serialBytes[0] & 0x7f) | 0x01;

  const sha256WithRsaAlgId = derSeq([derOid('1.2.840.113549.1.1.11'), derNull()]);
  const spkiDer = subjectPublicKey.export({ type: 'spki', format: 'der' });

  const tbsItems = [
    derContext(0, derInt(2), true), // version v3 (2)
    derInt(serialBytes),
    sha256WithRsaAlgId,
    derName(issuerAttrs),
    derSeq([derTime(notBeforeDate), derTime(notAfterDate)]),
    derName(subjectAttrs),
    spkiDer,
  ];
  if (extensions.length > 0) {
    tbsItems.push(derContext(3, derSeq(extensions), true));
  }

  const tbsDer = derSeq(tbsItems);
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(tbsDer);
  signer.end();
  const signature = signer.sign(issuerPrivateKey);

  const certDer = derSeq([tbsDer, sha256WithRsaAlgId, derBitString(signature, 0)]);
  return {
    der: certDer,
    pem: derToPem(certDer, 'CERTIFICATE'),
  };
}

// --- Normalization & Validation Helpers ---

function normalizeIpList(lanIps = []) {
  const set = new Set(['127.0.0.1']);
  for (const ip of lanIps || []) {
    if (typeof ip === 'string' && net.isIPv4(ip.trim())) {
      set.add(ip.trim());
    }
  }
  return Array.from(set).sort();
}

function normalizeDnsNames(dnsNames = []) {
  const set = new Set(['localhost']);
  for (const raw of dnsNames || []) {
    if (typeof raw !== 'string') continue;
    const clean = raw.trim().toLowerCase().replace(/\.$/, '');
    if (/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/.test(clean)) {
      set.add(clean);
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

function extractSanDnsFromX509(x509) {
  const san = x509.subjectAltName || '';
  const names = new Set();
  for (const part of san.split(',')) {
    const trimmed = part.trim();
    if (trimmed.startsWith('DNS:')) {
      names.add(trimmed.slice('DNS:'.length).trim().toLowerCase());
    }
  }
  return names;
}

function writeSecretPemFile(filePath, content) {
  fs.writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {}
}

function isCaValid(caCertPem, caKeyPem, { minRemainingDays = CA_MIN_REMAINING_DAYS, nowMs = Date.now() } = {}) {
  try {
    if (!caCertPem || !caKeyPem) return false;
    const x509 = new crypto.X509Certificate(caCertPem);
    if (!x509.ca) return false;
    const validFromMs = x509.validFromDate ? x509.validFromDate.getTime() : Date.parse(x509.validFrom);
    const validToMs = x509.validToDate ? x509.validToDate.getTime() : Date.parse(x509.validTo);
    if (!Number.isFinite(validFromMs) || !Number.isFinite(validToMs)) return false;
    if (validFromMs > nowMs + 5 * 60 * 1000) return false;
    if (validToMs - nowMs <= minRemainingDays * MS_PER_DAY) return false;
    const privKey = crypto.createPrivateKey(caKeyPem);
    if (!x509.checkPrivateKey(privKey)) return false;
    return true;
  } catch {
    return false;
  }
}

function isCertValidForTargets(
  certPem,
  keyPem,
  requiredIps,
  {
    requiredDns = [],
    caCertPem = null,
    minRemainingDays = CERT_MIN_REMAINING_DAYS,
    nowMs = Date.now(),
  } = {}
) {
  try {
    if (!certPem || !keyPem) return false;
    const x509 = new crypto.X509Certificate(certPem);
    const validFromMs = x509.validFromDate ? x509.validFromDate.getTime() : Date.parse(x509.validFrom);
    const validToMs = x509.validToDate ? x509.validToDate.getTime() : Date.parse(x509.validTo);
    if (!Number.isFinite(validFromMs) || !Number.isFinite(validToMs)) return false;
    if (validFromMs > nowMs + 5 * 60 * 1000) return false;
    if (validToMs - nowMs <= minRemainingDays * MS_PER_DAY) return false;

    const privKey = crypto.createPrivateKey(keyPem);
    if (!x509.checkPrivateKey(privKey)) return false;

    if (caCertPem) {
      const caX509 = new crypto.X509Certificate(caCertPem);
      if (!x509.verify(caX509.publicKey)) return false;
    }

    const sanIps = extractSanIpsFromX509(x509);
    const normalizedIps = normalizeIpList(requiredIps);
    for (const ip of normalizedIps) {
      if (!sanIps.has(ip)) return false;
    }

    if (Array.isArray(requiredDns) && requiredDns.length > 0) {
      const sanDns = extractSanDnsFromX509(x509);
      for (const d of normalizeDnsNames(requiredDns)) {
        if (!sanDns.has(d)) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function ensureLocalCa(certDir, { nowMs = Date.now(), forceRegenerate = false } = {}) {
  fs.mkdirSync(certDir, { recursive: true });
  const caKeyPath = path.join(certDir, 'ca-key.pem');
  const caCertPath = path.join(certDir, 'ca-cert.pem');
  const caCerPath = path.join(certDir, 'ca.cer');

  if (!forceRegenerate && fs.existsSync(caKeyPath) && fs.existsSync(caCertPath)) {
    try {
      const caKeyPem = fs.readFileSync(caKeyPath, 'utf8');
      const caCertPem = fs.readFileSync(caCertPath, 'utf8');
      if (isCaValid(caCertPem, caKeyPem, { nowMs })) {
        try { fs.chmodSync(caKeyPath, 0o600); } catch {}
        const caDer = pemToDer(caCertPem);
        if (!fs.existsSync(caCerPath)) {
          fs.writeFileSync(caCerPath, caDer);
        }
        const caX509 = new crypto.X509Certificate(caCertPem);
        return {
          caKeyPem,
          caCertPem,
          caDer,
          caFingerprintSha256: caX509.fingerprint256,
          caValidTo: caX509.validTo,
          caRegenerated: false,
        };
      }
    } catch {
      // Regenerate below
    }
  }

  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const caKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const caSki = computeSki(publicKey);
  const caAttrs = [
    { type: 'O', value: 'Camera2StudioRecording' },
    { type: 'CN', value: 'Camera2StudioRecording Local Root CA' },
  ];
  const notBefore = new Date(nowMs - 5 * 60 * 1000);
  const notAfter = new Date(nowMs + CA_VALIDITY_DAYS * MS_PER_DAY);

  const basicConstraintsVal = derSeq([derBool(true), derInt(0)]);
  // keyCertSign (bit 5) + cRLSign (bit 6) => 0b00000110 = 0x06, 1 unused bit
  const keyUsageVal = derBitString(Buffer.from([0x06]), 1);
  const skiVal = derOctetString(caSki);
  const akiVal = derSeq([derContext(0, caSki, false)]);

  const signed = signX509Certificate({
    subjectAttrs: caAttrs,
    issuerAttrs: caAttrs,
    subjectPublicKey: publicKey,
    issuerPrivateKey: privateKey,
    notBeforeDate: notBefore,
    notAfterDate: notAfter,
    extensions: [
      derExtension('2.5.29.19', basicConstraintsVal, true),
      derExtension('2.5.29.15', keyUsageVal, true),
      derExtension('2.5.29.14', skiVal, false),
      derExtension('2.5.29.35', akiVal, false),
    ],
  });

  writeSecretPemFile(caKeyPath, caKeyPem);
  fs.writeFileSync(caCertPath, signed.pem, 'utf8');
  fs.writeFileSync(caCerPath, signed.der);

  const caX509 = new crypto.X509Certificate(signed.pem);
  return {
    caKeyPem,
    caCertPem: signed.pem,
    caDer: signed.der,
    caFingerprintSha256: caX509.fingerprint256,
    caValidTo: caX509.validTo,
    caRegenerated: true,
  };
}

function ensureTwoTierCert(
  certDir,
  lanIps,
  {
    dnsNames = [],
    days = CERT_VALIDITY_DAYS,
    minRemainingDays = CERT_MIN_REMAINING_DAYS,
    nowMs = Date.now(),
    forceRegenerate = false,
  } = {}
) {
  fs.mkdirSync(certDir, { recursive: true });
  const ca = ensureLocalCa(certDir, { nowMs, forceRegenerate });
  const keyPath = path.join(certDir, 'lan-key.pem');
  const certPath = path.join(certDir, 'lan-cert.pem');
  const metaPath = path.join(certDir, 'lan-ips.json');
  const ipList = normalizeIpList(lanIps);
  const dnsList = normalizeDnsNames(dnsNames);

  if (!forceRegenerate && !ca.caRegenerated && fs.existsSync(keyPath) && fs.existsSync(certPath)) {
    try {
      const cachedKey = fs.readFileSync(keyPath, 'utf8');
      const cachedCert = fs.readFileSync(certPath, 'utf8');
      let metaOk = true;
      if (fs.existsSync(metaPath)) {
        const prev = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        const prevIps = normalizeIpList(Array.isArray(prev) ? prev : Array.isArray(prev?.ips) ? prev.ips : []);
        const prevSet = new Set(prevIps);
        metaOk = ipList.every((ip) => prevSet.has(ip));
      }
      if (
        metaOk &&
        isCertValidForTargets(cachedCert, cachedKey, ipList, {
          requiredDns: dnsList,
          caCertPem: ca.caCertPem,
          minRemainingDays,
          nowMs,
        })
      ) {
        try { fs.chmodSync(keyPath, 0o600); } catch {}
        const x509 = new crypto.X509Certificate(cachedCert);
        return {
          key: cachedKey,
          cert: cachedCert,
          caCert: ca.caCertPem,
          caDer: ca.caDer,
          caFingerprintSha256: ca.caFingerprintSha256,
          ips: Array.from(extractSanIpsFromX509(x509)).sort(),
          dnsNames: Array.from(extractSanDnsFromX509(x509)).sort(),
          validTo: x509.validTo,
          regenerated: false,
        };
      }
    } catch {
      // Regenerate leaf below
    }
  }

  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const leafKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const caPrivKey = crypto.createPrivateKey(ca.caKeyPem);
  const caPubKey = crypto.createPublicKey(ca.caCertPem);
  const caSki = computeSki(caPubKey);
  const leafSki = computeSki(publicKey);

  const issuerAttrs = [
    { type: 'O', value: 'Camera2StudioRecording' },
    { type: 'CN', value: 'Camera2StudioRecording Local Root CA' },
  ];
  const subjectAttrs = [
    { type: 'O', value: 'Camera2StudioRecording' },
    { type: 'CN', value: 'Camera2StudioRecording LAN' },
  ];

  // Keep total validity <= days (365d) while tolerating minor mobile clock skew
  const notBefore = new Date(nowMs - 5 * 60 * 1000);
  const notAfter = new Date(nowMs + Math.max(1, Number(days) || CERT_VALIDITY_DAYS) * MS_PER_DAY);

  const basicConstraintsVal = derSeq([]); // cA = false
  // digitalSignature (bit 0) + keyEncipherment (bit 2) => 0b10100000 = 0xA0, 5 unused bits
  const keyUsageVal = derBitString(Buffer.from([0xa0]), 5);
  const extKeyUsageVal = derSeq([derOid('1.3.6.1.5.5.7.3.1')]); // id-kp-serverAuth
  const sanVal = buildSanExtensionValue(dnsList, ipList);
  const skiVal = derOctetString(leafSki);
  const akiVal = derSeq([derContext(0, caSki, false)]);

  const signedLeaf = signX509Certificate({
    subjectAttrs,
    issuerAttrs,
    subjectPublicKey: publicKey,
    issuerPrivateKey: caPrivKey,
    notBeforeDate: notBefore,
    notAfterDate: notAfter,
    extensions: [
      derExtension('2.5.29.19', basicConstraintsVal, true),
      derExtension('2.5.29.15', keyUsageVal, true),
      derExtension('2.5.29.37', extKeyUsageVal, false),
      derExtension('2.5.29.17', sanVal, false),
      derExtension('2.5.29.14', skiVal, false),
      derExtension('2.5.29.35', akiVal, false),
    ],
  });

  writeSecretPemFile(keyPath, leafKeyPem);
  fs.writeFileSync(certPath, signedLeaf.pem, 'utf8');
  fs.writeFileSync(metaPath, JSON.stringify(ipList), 'utf8');

  const x509 = new crypto.X509Certificate(signedLeaf.pem);
  return {
    key: leafKeyPem,
    cert: signedLeaf.pem,
    caCert: ca.caCertPem,
    caDer: ca.caDer,
    caFingerprintSha256: ca.caFingerprintSha256,
    ips: ipList,
    dnsNames: dnsList,
    validTo: x509.validTo,
    regenerated: true,
  };
}

function getCaInfo(certDir) {
  const caCertPath = path.join(certDir, 'ca-cert.pem');
  const caCerPath = path.join(certDir, 'ca.cer');
  if (!fs.existsSync(caCertPath)) {
    return { exists: false, caCertPem: null, caDer: null, fingerprintSha256: null, validTo: null };
  }
  try {
    const caCertPem = fs.readFileSync(caCertPath, 'utf8');
    const caDer = fs.existsSync(caCerPath) ? fs.readFileSync(caCerPath) : pemToDer(caCertPem);
    const x509 = new crypto.X509Certificate(caCertPem);
    return {
      exists: true,
      caCertPem,
      caDer,
      fingerprintSha256: x509.fingerprint256,
      validTo: x509.validTo,
      subject: x509.subject,
    };
  } catch {
    return { exists: false, caCertPem: null, caDer: null, fingerprintSha256: null, validTo: null };
  }
}

function resetLocalCa(certDir, lanIps = [], opts = {}) {
  for (const name of ['ca-key.pem', 'ca-cert.pem', 'ca.cer', 'lan-key.pem', 'lan-cert.pem', 'lan-ips.json']) {
    try {
      fs.unlinkSync(path.join(certDir, name));
    } catch {}
  }
  return ensureTwoTierCert(certDir, lanIps, { ...opts, forceRegenerate: true });
}

module.exports = {
  CERT_VALIDITY_DAYS,
  CERT_MIN_REMAINING_DAYS,
  CA_VALIDITY_DAYS,
  normalizeIpList,
  normalizeDnsNames,
  extractSanIpsFromX509,
  extractSanDnsFromX509,
  isCaValid,
  isCertValidForTargets,
  ensureLocalCa,
  ensureTwoTierCert,
  getCaInfo,
  resetLocalCa,
};
