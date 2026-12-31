/**
 * Zero-dependency RFC 6762 / RFC 6763 mDNS responder over UDP 224.0.0.251:5353.
 * Advertises `<hostname>.local` (A) and `_tonesync._tcp.local` (PTR/SRV/TXT).
 *
 * Security invariant: TXT records NEVER contain pairingToken or any device credentials.
 */
const dgram = require('dgram');
const net = require('net');
const os = require('os');

const MDNS_ADDR = '224.0.0.251';
const MDNS_PORT = 5353;
const SERVICE_TYPE = '_tonesync._tcp.local';
const META_QUERY_TYPE = '_services._dns-sd._udp.local';

const DNS_TYPE = Object.freeze({
  A: 1,
  PTR: 12,
  TXT: 16,
  SRV: 33,
  ANY: 255,
});

const DNS_CLASS_IN = 1;
const DNS_CLASS_IN_FLUSH = 0x8001;

function sanitizeMdnsHostname(raw = os.hostname()) {
  const base = String(raw || '')
    .toLowerCase()
    .replace(/\.local$/i, '')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return base || 'tonesync';
}

function encodeDnsName(name) {
  const clean = String(name || '').replace(/\.$/, '');
  if (!clean) return Buffer.from([0]);
  const labels = clean.split('.');
  const chunks = [];
  for (const label of labels) {
    const buf = Buffer.from(label, 'utf8');
    if (buf.length === 0 || buf.length > 63) continue;
    chunks.push(Buffer.from([buf.length]), buf);
  }
  chunks.push(Buffer.from([0]));
  return Buffer.concat(chunks);
}

function decodeDnsName(packet, startOffset) {
  const labels = [];
  let offset = startOffset;
  let jumped = false;
  let nextOffset = startOffset;
  const visited = new Set();

  while (offset < packet.length) {
    if (visited.has(offset)) break;
    visited.add(offset);
    const len = packet[offset];
    if (len === 0) {
      if (!jumped) nextOffset = offset + 1;
      break;
    }
    if ((len & 0xc0) === 0xc0) {
      if (offset + 1 >= packet.length) break;
      const ptr = ((len & 0x3f) << 8) | packet[offset + 1];
      if (!jumped) nextOffset = offset + 2;
      offset = ptr;
      jumped = true;
      continue;
    }
    offset += 1;
    if (offset + len > packet.length) break;
    labels.push(packet.subarray(offset, offset + len).toString('utf8'));
    offset += len;
    if (!jumped) nextOffset = offset;
  }

  return { name: labels.join('.').toLowerCase(), nextOffset };
}

function buildResourceRecord({ name, type, cls = DNS_CLASS_IN, ttl = 120, rdata }) {
  const nameBuf = encodeDnsName(name);
  const header = Buffer.alloc(10);
  header.writeUInt16BE(type, 0);
  header.writeUInt16BE(cls, 2);
  header.writeUInt32BE(Math.max(0, Number(ttl) || 0) >>> 0, 4);
  header.writeUInt16BE(rdata.length, 8);
  return Buffer.concat([nameBuf, header, rdata]);
}

function encodeTxtRdata(entries = []) {
  const parts = [];
  for (const item of entries) {
    const buf = Buffer.from(String(item), 'utf8').subarray(0, 255);
    parts.push(Buffer.from([buf.length]), buf);
  }
  if (parts.length === 0) return Buffer.from([0]);
  return Buffer.concat(parts);
}

function encodeSrvRdata(port, targetHost, priority = 0, weight = 0) {
  const head = Buffer.alloc(6);
  head.writeUInt16BE(priority, 0);
  head.writeUInt16BE(weight, 2);
  head.writeUInt16BE(port & 0xffff, 4);
  return Buffer.concat([head, encodeDnsName(targetHost)]);
}

function encodeIpv4Rdata(ip) {
  if (!net.isIPv4(String(ip || ''))) {
    throw new Error(`Invalid IPv4 for mDNS A record: ${ip}`);
  }
  return Buffer.from(ip.split('.').map((n) => Number(n) & 0xff));
}

function buildMdnsResponsePacket({ hostLabel, instanceName, ip, httpPort, httpsPort, ttl = 120 }) {
  const safeHost = sanitizeMdnsHostname(hostLabel);
  const fqdn = `${safeHost}.local`;
  const serviceInstance = `${instanceName || safeHost}.${SERVICE_TYPE}`;

  const answers = [
    buildResourceRecord({
      name: META_QUERY_TYPE,
      type: DNS_TYPE.PTR,
      cls: DNS_CLASS_IN,
      ttl,
      rdata: encodeDnsName(SERVICE_TYPE),
    }),
    buildResourceRecord({
      name: SERVICE_TYPE,
      type: DNS_TYPE.PTR,
      cls: DNS_CLASS_IN,
      ttl,
      rdata: encodeDnsName(serviceInstance),
    }),
    buildResourceRecord({
      name: serviceInstance,
      type: DNS_TYPE.SRV,
      cls: DNS_CLASS_IN_FLUSH,
      ttl,
      rdata: encodeSrvRdata(Number(httpPort) || 38470, fqdn),
    }),
    buildResourceRecord({
      name: serviceInstance,
      type: DNS_TYPE.TXT,
      cls: DNS_CLASS_IN_FLUSH,
      ttl,
      // Explicitly token-free metadata only
      rdata: encodeTxtRdata([
        'app=Camera2StudioRecording',
        'ver=0.0.4',
        `http=${Number(httpPort) || 38470}`,
        `https=${Number(httpsPort) || 38471}`,
      ]),
    }),
  ];

  if (ip && net.isIPv4(ip)) {
    answers.push(
      buildResourceRecord({
        name: fqdn,
        type: DNS_TYPE.A,
        cls: DNS_CLASS_IN_FLUSH,
        ttl,
        rdata: encodeIpv4Rdata(ip),
      })
    );
  }

  const header = Buffer.alloc(12);
  header.writeUInt16BE(0, 0); // ID = 0 for mDNS
  header.writeUInt16BE(0x8400, 2); // QR=1, AA=1
  header.writeUInt16BE(0, 4); // QDCOUNT = 0
  header.writeUInt16BE(answers.length, 6); // ANCOUNT
  header.writeUInt16BE(0, 8); // NSCOUNT
  header.writeUInt16BE(0, 10); // ARCOUNT
  return Buffer.concat([header, ...answers]);
}

function parseMdnsPacket(packet) {
  if (!Buffer.isBuffer(packet) || packet.length < 12) return null;
  const flags = packet.readUInt16BE(2);
  const isResponse = Boolean(flags & 0x8000);
  const qdCount = packet.readUInt16BE(4);
  const anCount = packet.readUInt16BE(6);

  let offset = 12;
  const questions = [];
  for (let i = 0; i < qdCount && offset < packet.length; i++) {
    const decoded = decodeDnsName(packet, offset);
    offset = decoded.nextOffset;
    if (offset + 4 > packet.length) break;
    const type = packet.readUInt16BE(offset);
    const cls = packet.readUInt16BE(offset + 2) & 0x7fff;
    offset += 4;
    questions.push({ name: decoded.name, type, cls });
  }

  const answers = [];
  for (let i = 0; i < anCount && offset < packet.length; i++) {
    const decoded = decodeDnsName(packet, offset);
    offset = decoded.nextOffset;
    if (offset + 10 > packet.length) break;
    const type = packet.readUInt16BE(offset);
    const cls = packet.readUInt16BE(offset + 2) & 0x7fff;
    const ttl = packet.readUInt32BE(offset + 4);
    const rdLen = packet.readUInt16BE(offset + 8);
    offset += 10;
    if (offset + rdLen > packet.length) break;
    const rdata = packet.subarray(offset, offset + rdLen);
    let parsedData = null;
    if (type === DNS_TYPE.A && rdLen === 4) {
      parsedData = `${rdata[0]}.${rdata[1]}.${rdata[2]}.${rdata[3]}`;
    } else if (type === DNS_TYPE.PTR) {
      parsedData = decodeDnsName(packet, offset).name;
    } else if (type === DNS_TYPE.SRV && rdLen >= 6) {
      parsedData = {
        priority: rdata.readUInt16BE(0),
        weight: rdata.readUInt16BE(2),
        port: rdata.readUInt16BE(4),
        target: decodeDnsName(packet, offset + 6).name,
      };
    } else if (type === DNS_TYPE.TXT) {
      const texts = [];
      let p = 0;
      while (p < rdata.length) {
        const l = rdata[p++];
        if (p + l > rdata.length) break;
        texts.push(rdata.subarray(p, p + l).toString('utf8'));
        p += l;
      }
      parsedData = texts;
    }
    offset += rdLen;
    answers.push({ name: decoded.name, type, cls, ttl, data: parsedData });
  }

  return { isResponse, questions, answers };
}

class MdnsResponder {
  constructor({ hostLabel = os.hostname(), instanceName = null } = {}) {
    this.hostLabel = sanitizeMdnsHostname(hostLabel);
    this.hostname = `${this.hostLabel}.local`;
    this.instanceName = sanitizeMdnsHostname(instanceName || `camera2studio-${this.hostLabel}`);
    this.serviceInstance = `${this.instanceName}.${SERVICE_TYPE}`;
    this.ip = '127.0.0.1';
    this.httpPort = 38470;
    this.httpsPort = 38471;
    this.socket = null;
    this.active = false;
    this.lastError = null;
    this._lastReplyMs = 0;
  }

  getInfo() {
    return {
      active: this.active,
      hostname: this.hostname,
      serviceType: SERVICE_TYPE,
      instanceName: this.instanceName,
      ip: this.ip,
      httpPort: this.httpPort,
      httpsPort: this.httpsPort,
      error: this.lastError,
    };
  }

  async start({ ip, httpPort, httpsPort } = {}) {
    if (ip && net.isIPv4(ip)) this.ip = ip;
    if (Number.isInteger(httpPort) && httpPort > 0) this.httpPort = httpPort;
    if (Number.isInteger(httpsPort) && httpsPort > 0) this.httpsPort = httpsPort;

    if (this.socket) {
      this.announce();
      return this.getInfo();
    }

    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve(this.getInfo());
      };

      let sock;
      try {
        sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      } catch (err) {
        this.active = false;
        this.lastError = err.message;
        done();
        return;
      }

      sock.on('error', (err) => {
        this.lastError = err.message;
        if (!this.active) {
          try { sock.close(); } catch {}
          if (this.socket === sock) this.socket = null;
          done();
        }
      });

      sock.on('message', (msg) => {
        this._handlePacket(msg);
      });

      try {
        sock.bind(MDNS_PORT, '0.0.0.0', () => {
          try {
            sock.addMembership(MDNS_ADDR);
            sock.setMulticastTTL(255);
            sock.setMulticastLoopback(true);
            if (typeof sock.unref === 'function') sock.unref();
            this.socket = sock;
            this.active = true;
            this.lastError = null;
            this.announce();
          } catch (err) {
            this.active = false;
            this.lastError = err.message;
            try { sock.close(); } catch {}
          }
          done();
        });
      } catch (err) {
        this.active = false;
        this.lastError = err.message;
        try { sock.close(); } catch {}
        done();
      }
    });
  }

  update({ ip, httpPort, httpsPort } = {}) {
    let changed = false;
    if (ip && net.isIPv4(ip) && ip !== this.ip) {
      this.ip = ip;
      changed = true;
    }
    if (Number.isInteger(httpPort) && httpPort > 0 && httpPort !== this.httpPort) {
      this.httpPort = httpPort;
      changed = true;
    }
    if (Number.isInteger(httpsPort) && httpsPort > 0 && httpsPort !== this.httpsPort) {
      this.httpsPort = httpsPort;
      changed = true;
    }
    if (changed && this.active) {
      this.announce();
    }
  }

  announce(ttl = 120) {
    if (!this.socket || !this.active || !net.isIPv4(this.ip)) return false;
    try {
      const pkt = buildMdnsResponsePacket({
        hostLabel: this.hostLabel,
        instanceName: this.instanceName,
        ip: this.ip,
        httpPort: this.httpPort,
        httpsPort: this.httpsPort,
        ttl,
      });
      this.socket.send(pkt, 0, pkt.length, MDNS_PORT, MDNS_ADDR, () => {});
      return true;
    } catch {
      return false;
    }
  }

  _handlePacket(msg) {
    const parsed = parseMdnsPacket(msg);
    if (!parsed || parsed.isResponse || parsed.questions.length === 0) return;
    const match = parsed.questions.some(
      (q) =>
        q.name === this.hostname ||
        q.name === SERVICE_TYPE ||
        q.name === META_QUERY_TYPE ||
        q.name === this.serviceInstance
    );
    if (!match) return;
    const now = Date.now();
    if (now - this._lastReplyMs < 150) return;
    this._lastReplyMs = now;
    this.announce(120);
  }

  async stop() {
    if (this.socket && this.active) {
      // RFC 6762 goodbye packet (TTL = 0)
      this.announce(0);
    }
    const sock = this.socket;
    this.socket = null;
    this.active = false;
    if (!sock) return;
    await new Promise((resolve) => {
      try {
        sock.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }
}

module.exports = {
  MDNS_ADDR,
  MDNS_PORT,
  SERVICE_TYPE,
  DNS_TYPE,
  sanitizeMdnsHostname,
  encodeDnsName,
  decodeDnsName,
  buildMdnsResponsePacket,
  parseMdnsPacket,
  MdnsResponder,
};
