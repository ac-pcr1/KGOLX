// TSL UMD tally out: each space's live look as under-monitor text on the multiviewer, with tallies for on air,
// live and the work light. TSL 3.1 (18-byte packets, 16 characters) and TSL 5.0 (UTF-16, any length), over UDP or
// TCP. The encoders are pure; TslOut keeps the sockets and sends on change plus a refresh.
import dgram from 'node:dgram';
import net from 'node:net';

// Tally colours as TSL 5 numbers them.
export const TALLY = { off: 0, red: 1, green: 2, amber: 3 };

// What a space shows: text, and tallies (left = on air red, right = live green or work light amber).
export function umdFor(S, cfg = {}) {
  const live = S.look && S.look !== 'off';
  const what = S.panic ? 'WORK LIGHT' : S.chase ? `FX ${S.chase.label}` : live ? (S.lookLabel || S.look) : 'OFF';
  const prefix = cfg.label != null && cfg.label !== '' ? cfg.label : S.name;
  const text = (prefix ? `${prefix}: ${what}` : what).toUpperCase();
  const left = S.onAir ? TALLY.red : TALLY.off;
  const right = S.panic ? TALLY.amber : live || S.chase ? TALLY.green : TALLY.off;
  return { text, left, right, textTally: S.onAir ? TALLY.red : right, onAir: !!S.onAir, live: !!(live || S.chase), panic: !!S.panic };
}

const ascii = s => String(s).normalize('NFKD').replace(/[^\x20-\x7e]/g, '');

// TSL 3.1: byte 0 = 0x80 + address (0-126); byte 1 = tallies 1-4 in bits 0-3, brightness in bits 4-5;
// then 16 ASCII characters, space padded. Tally 1 = on air, tally 2 = live, tally 3 = work light.
export function encodeV31(index, umd, brightness = 3) {
  const b = Buffer.alloc(18, 0x20);
  b[0] = 0x80 + (Math.max(0, Math.min(126, index | 0)));
  b[1] = (umd.onAir ? 1 : 0) | (umd.live ? 2 : 0) | (umd.panic ? 4 : 0) | ((brightness & 3) << 4);
  b.write(ascii(umd.text).slice(0, 16).padEnd(16, ' '), 2, 'latin1');
  return b;
}

// TSL 5.0: PBC (uint16 LE, bytes after it), VER 0, FLAGS (bit 0 = UTF-16LE text), SCREEN (uint16 LE), then one
// display message: INDEX (uint16 LE), CONTROL (uint16 LE: right tally bits 0-1, text tally 2-3, left tally 4-5,
// brightness 6-7), LENGTH (uint16 LE), TEXT.
export function encodeV5(index, umd, { screen = 0, brightness = 3 } = {}) {
  const text = Buffer.from(String(umd.text).slice(0, 128), 'utf16le');
  const body = Buffer.alloc(4 + 6 + text.length);
  body[0] = 0; body[1] = 1; body.writeUInt16LE(screen & 0xffff, 2);
  body.writeUInt16LE(index & 0xffff, 4);
  body.writeUInt16LE((umd.right & 3) | ((umd.textTally & 3) << 2) | ((umd.left & 3) << 4) | ((brightness & 3) << 6), 6);
  body.writeUInt16LE(text.length, 8);
  text.copy(body, 10);
  const pkt = Buffer.alloc(2 + body.length);
  pkt.writeUInt16LE(body.length, 0);
  body.copy(pkt, 2);
  return pkt;
}
// TSL 5.0 over TCP: DLE STX before each packet, and every DLE (0xFE) inside it doubled.
export function wrapV5Tcp(pkt) {
  const out = [0xfe, 0x02];
  for (const b of pkt) { out.push(b); if (b === 0xfe) out.push(0xfe); }
  return Buffer.from(out);
}
export function decodeV5(pkt) {
  const n = pkt.readUInt16LE(0), flags = pkt[3], len = pkt.readUInt16LE(10), ctl = pkt.readUInt16LE(8);
  return { bytes: n, unicode: !!(flags & 1), screen: pkt.readUInt16LE(4), index: pkt.readUInt16LE(6), right: ctl & 3, textTally: (ctl >> 2) & 3, left: (ctl >> 4) & 3, brightness: (ctl >> 6) & 3,
    text: pkt.subarray(12, 12 + len).toString(flags & 1 ? 'utf16le' : 'latin1') };
}

export function packetFor(t, umd) {
  if (String(t.version) === '5') { const p = encodeV5(t.index, umd, { screen: t.screen || 0 }); return t.protocol === 'tcp' ? wrapV5Tcp(p) : p; }
  return encodeV31(t.index, umd);
}

// Sends every configured space. targets(): [{space, host, port, protocol, version, index, screen, umd}].
export class TslOut {
  constructor({ refreshMs = 2000, onStatus = () => {} } = {}) {
    this.refreshMs = refreshMs; this.onStatus = onStatus;
    this.udp = null; this.tcp = new Map(); this.last = new Map(); this.status = {};
  }
  _udp() {
    if (!this.udp) { this.udp = dgram.createSocket('udp4'); this.udp.on('error', e => (this.status.udpError = e.message)); }
    return this.udp;
  }
  _tcp(host, port) {
    const k = `${host}:${port}`;
    let c = this.tcp.get(k);
    if (c && !c.dead) return c;
    if (c && Date.now() - c.at < 5000) return c; // wait before reconnecting
    c = { sock: null, ok: false, dead: false, at: Date.now(), err: null };
    c.sock = net.connect({ host, port }, () => { c.ok = true; c.err = null; });
    c.sock.setNoDelay(true);
    c.sock.on('error', e => { c.err = e.message; });
    c.sock.on('close', () => { c.ok = false; c.dead = true; c.at = Date.now(); });
    c.sock.on('data', () => {});
    this.tcp.set(k, c);
    return c;
  }
  send(targets, { force = false } = {}) {
    const now = Date.now(), seen = new Set();
    for (const t of targets) {
      const key = `${t.protocol}|${t.host}|${t.port}|${t.version}|${t.screen || 0}|${t.index}`;
      seen.add(key);
      const pkt = packetFor(t, t.umd);
      const prev = this.last.get(key);
      const same = prev && prev.pkt.equals(pkt);
      if (same && !force && now - prev.at < this.refreshMs) continue;
      if (t.protocol === 'tcp') {
        const c = this._tcp(t.host, t.port);
        if (!c.ok) { this.status[key] = { ok: false, error: c.err || 'connecting' }; continue; }
        c.sock.write(pkt);
      } else {
        this._udp().send(pkt, t.port, t.host, e => { if (e) this.status[key] = { ok: false, error: e.message }; });
      }
      this.last.set(key, { pkt, at: now });
      this.status[key] = { ok: true, at: now, space: t.space, text: t.umd.text };
    }
    for (const k of [...this.last.keys()]) if (!seen.has(k)) { this.last.delete(k); delete this.status[k]; }
  }
  close() {
    try { this.udp?.close(); } catch {}
    for (const c of this.tcp.values()) c.sock?.destroy();
  }
}
