// sACN (ANSI E1.31) sender and receiver, no dependencies.
import dgram from 'node:dgram';
import crypto from 'node:crypto';

export const SACN_PORT = 5568;
const ACN_ID = Buffer.from([0x41, 0x53, 0x43, 0x2d, 0x45, 0x31, 0x2e, 0x31, 0x37, 0x00, 0x00, 0x00]);

export function multicastAddress(universe) {
  return `239.255.${(universe >> 8) & 0xff}.${universe & 0xff}`;
}

export function buildPacket({ cid, sourceName, priority = 100, sequence = 0, universe, data, terminated = false }) {
  const buf = Buffer.alloc(638);
  buf.writeUInt16BE(0x0010, 0);               // preamble size
  buf.writeUInt16BE(0x0000, 2);               // postamble size
  ACN_ID.copy(buf, 4);
  buf.writeUInt16BE(0x7000 | (638 - 16), 16); // root flags + length
  buf.writeUInt32BE(0x00000004, 18);          // VECTOR_ROOT_E131_DATA
  cid.copy(buf, 22);
  buf.writeUInt16BE(0x7000 | (638 - 38), 38); // framing flags + length
  buf.writeUInt32BE(0x00000002, 40);          // VECTOR_E131_DATA_PACKET
  buf.write(String(sourceName).slice(0, 63), 44, 'utf8');
  buf.writeUInt8(Math.max(0, Math.min(200, priority)), 108);
  buf.writeUInt16BE(0, 109);                  // sync address
  buf.writeUInt8(sequence & 0xff, 111);
  buf.writeUInt8(terminated ? 0x40 : 0x00, 112); // options: bit 6 = stream terminated
  buf.writeUInt16BE(universe, 113);
  buf.writeUInt16BE(0x7000 | (638 - 115), 115); // DMP flags + length
  buf.writeUInt8(0x02, 117);                  // VECTOR_DMP_SET_PROPERTY
  buf.writeUInt8(0xa1, 118);                  // address + data type
  buf.writeUInt16BE(0x0000, 119);             // first property address
  buf.writeUInt16BE(0x0001, 121);             // address increment
  buf.writeUInt16BE(513, 123);                // property count (start code + 512)
  buf.writeUInt8(0x00, 125);                  // DMX start code
  Buffer.from(data.buffer, data.byteOffset, Math.min(512, data.length)).copy(buf, 126);
  return buf;
}

export function parsePacket(buf) {
  if (buf.length < 126 || !buf.subarray(4, 16).equals(ACN_ID)) return null;
  if (buf.readUInt32BE(18) !== 4 || buf.readUInt32BE(40) !== 2) return null;
  if (buf.readUInt8(117) !== 0x02 || buf.readUInt8(125) !== 0x00) return null; // only DMX start code 0
  const count = buf.readUInt16BE(123) - 1;
  const options = buf.readUInt8(112);
  return {
    cid: buf.subarray(22, 38).toString('hex'),
    sourceName: buf.toString('utf8', 44, 108).replace(/\0.*$/s, ''),
    priority: buf.readUInt8(108),
    sequence: buf.readUInt8(111),
    preview: !!(options & 0x80),
    terminated: !!(options & 0x40),
    universe: buf.readUInt16BE(113),
    data: new Uint8Array(buf.subarray(126, 126 + Math.max(0, Math.min(512, count)))),
  };
}

// Sends every universe at least once a second, and up to ~30 times a second while levels change.
export class SacnSender {
  constructor({ sourceName = 'Lighting Controller', unicast = null, iface = undefined, onError = () => {} } = {}) {
    this.cid = crypto.randomBytes(16);
    this.sourceName = sourceName;
    this.unicast = unicast;
    this.seq = {};
    this.last = {};
    this.sentAt = {};
    this.onError = onError;
    this.stats = { packets: 0, errors: 0, lastError: null };
    this.sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.sock.on('error', e => this._err(e));
    this.sock.bind(() => {
      try { this.sock.setMulticastTTL(8); if (iface) this.sock.setMulticastInterface(iface); } catch (e) { this._err(e); }
    });
  }
  _err(e) { this.stats.errors++; this.stats.lastError = e.message; this.onError(e); }
  send(outputs, { force = false } = {}) {
    const now = Date.now();
    for (const [u, { data, priority }] of Object.entries(outputs)) {
      const key = `${u}:${priority}:${Buffer.from(data).toString('base64')}`;
      if (!force && this.last[u] === key && now - (this.sentAt[u] || 0) < 1000) continue;
      this.last[u] = key; this.sentAt[u] = now;
      this.seq[u] = ((this.seq[u] ?? -1) + 1) & 0xff;
      const pkt = buildPacket({ cid: this.cid, sourceName: this.sourceName, priority, sequence: this.seq[u], universe: +u, data });
      this.sock.send(pkt, SACN_PORT, this.unicast || multicastAddress(+u), err => { if (err) this._err(err); else this.stats.packets++; });
    }
  }
  close(outputs = {}) {
    // Tell receivers we are leaving (stream terminated), so a backup takes over at once
    for (const u of Object.keys(outputs)) {
      const pkt = buildPacket({ cid: this.cid, sourceName: this.sourceName, priority: 100, sequence: ((this.seq[u] ?? 0) + 1) & 0xff, universe: +u, data: new Uint8Array(512), terminated: true });
      for (let i = 0; i < 3; i++) this.sock.send(pkt, SACN_PORT, this.unicast || multicastAddress(+u), () => {});
    }
    setTimeout(() => this.sock.close(), 100);
  }
}

// Listens for other consoles (e.g. Eos) so a look can be captured, and for health monitoring.
export class SacnReceiver {
  constructor({ universes = [], ignoreCid = null, onError = () => {} } = {}) {
    this.frames = {};   // universe -> {cid, sourceName, priority, data, at}
    this.sources = {};  // cid -> {sourceName, universes:Set, at, priority}
    this.ignoreCid = ignoreCid ? ignoreCid.toString('hex') : null;
    this.sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.sock.on('error', e => onError(e));
    this.sock.on('message', msg => this.handle(msg));
    this.sock.bind(SACN_PORT, () => {
      for (const u of universes) { try { this.sock.addMembership(multicastAddress(u)); } catch (e) { onError(e); } }
    });
  }
  handle(msg) {
    const p = parsePacket(msg);
    if (!p || p.preview || p.cid === this.ignoreCid) return;
    const now = Date.now();
    const s = this.sources[p.cid] ||= { sourceName: p.sourceName, universes: new Set(), at: 0, priority: p.priority };
    s.at = now; s.priority = p.priority; s.universes.add(p.universe);
    if (p.terminated) { delete this.frames[p.universe]; return; }
    const cur = this.frames[p.universe];
    // keep the highest-priority foreign source for each universe
    if (!cur || cur.cid === p.cid || p.priority >= cur.priority || now - cur.at > 2500) {
      this.frames[p.universe] = { cid: p.cid, sourceName: p.sourceName, priority: p.priority, data: p.data, at: now };
    }
  }
  snapshot(universes) {
    const out = {};
    const now = Date.now();
    for (const u of universes) { const f = this.frames[u]; if (f && now - f.at < 2500) out[u] = f.data; }
    return out;
  }
  seen() {
    const now = Date.now();
    return Object.values(this.sources).filter(s => now - s.at < 5000).map(s => ({ sourceName: s.sourceName, priority: s.priority, universes: [...s.universes].sort((a, b) => a - b) }));
  }
  close() { this.sock.close(); }
}
