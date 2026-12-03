// Minimal WebSocket server (RFC 6455), text frames only, no dependencies.
// Used for the live levels feed that the 3D viewers and the director panel subscribe to.
import crypto from 'node:crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function frame(opcode, payload) {
  const len = payload.length;
  let head;
  if (len < 126) { head = Buffer.alloc(2); head[1] = len; }
  else if (len < 65536) { head = Buffer.alloc(4); head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
  head[0] = 0x80 | opcode;
  return Buffer.concat([head, payload]);
}

export class WsHub {
  constructor({ path = '/ws', onMessage = () => {}, onOpen = () => {} } = {}) {
    this.path = path;
    this.clients = new Set();
    this.onMessage = onMessage;
    this.onOpen = onOpen;
  }

  attach(server) {
    server.on('upgrade', (req, socket) => {
      const url = new URL(req.url, 'http://x');
      const key = req.headers['sec-websocket-key'];
      if (url.pathname !== this.path || !key || (req.headers.upgrade || '').toLowerCase() !== 'websocket') {
        socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
        return;
      }
      const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      socket.setNoDelay(true);
      const client = { socket, buf: Buffer.alloc(0), opts: { universes: false, events: true }, addr: req.socket.remoteAddress, since: Date.now() };
      this.clients.add(client);
      socket.on('data', d => this._data(client, d));
      socket.on('close', () => this.clients.delete(client));
      socket.on('error', () => { this.clients.delete(client); socket.destroy(); });
      this.onOpen(client);
    });
  }

  _data(client, d) {
    client.buf = Buffer.concat([client.buf, d]);
    while (client.buf.length >= 2) {
      const b = client.buf;
      const opcode = b[0] & 0x0f, masked = !!(b[1] & 0x80);
      let len = b[1] & 0x7f, off = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); off = 10; }
      if (len > 1 << 20) { client.socket.destroy(); return; } // 1 MB cap on incoming messages
      const need = off + (masked ? 4 : 0) + len;
      if (b.length < need) return;
      let payload = b.subarray(off + (masked ? 4 : 0), need);
      if (masked) {
        const mask = b.subarray(off, off + 4);
        payload = Buffer.from(payload.map((x, i) => x ^ mask[i & 3]));
      }
      client.buf = b.subarray(need);
      if (opcode === 0x8) { try { client.socket.end(frame(0x8, Buffer.alloc(0))); } catch {} this.clients.delete(client); return; }
      if (opcode === 0x9) { this._write(client, frame(0xA, payload)); continue; }
      if (opcode === 0x1) {
        let msg;
        try { msg = JSON.parse(payload.toString('utf8')); } catch { continue; }
        this.onMessage(client, msg);
      }
    }
  }

  _write(client, buf) {
    if (client.socket.writableLength > 4 << 20) return; // slow client: drop frames rather than queue forever
    try { client.socket.write(buf); } catch { this.clients.delete(client); }
  }

  send(client, obj) { this._write(client, frame(0x1, Buffer.from(JSON.stringify(obj)))); }

  broadcast(obj, filter = () => true) {
    if (!this.clients.size) return;
    const buf = frame(0x1, Buffer.from(JSON.stringify(obj)));
    for (const c of this.clients) if (filter(c)) this._write(c, buf);
  }

  close() { for (const c of this.clients) { try { c.socket.end(frame(0x8, Buffer.alloc(0))); } catch {} } this.clients.clear(); }
}
