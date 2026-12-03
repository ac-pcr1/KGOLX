// Network inputs: RossTalk over TCP and contact closures over UDP. Each line or closure is handed to
// onInput as a command; the caller decides which copy runs it.
import net from 'node:net';
import dgram from 'node:dgram';

// onInput(cmd) returns a promise or a value; errors are reported through onError.
export function startRossTalk(onInput, onError, port, health) {
  health.rosstalk = { port, clients: 0, last: null, lastText: null, listening: false };
  const server = net.createServer(sock => {
    health.rosstalk.clients++;
    const who = `rosstalk ${sock.remoteAddress}`;
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', d => {
      buf += d;
      if (buf.length > 65536) { sock.destroy(); return; }
      let i;
      while ((i = buf.search(/\r\n|\n|\r/)) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + (buf[i] === '\r' && buf[i + 1] === '\n' ? 2 : 1));
        health.rosstalk.last = Date.now(); health.rosstalk.lastText = line.slice(0, 80);
        if (!line.trim()) continue;
        Promise.resolve().then(() => onInput({ op: 'rosstalk', text: line, source: 'rosstalk', by: who, broadcast: true })).catch(e => onError('rosstalk', e));
      }
    });
    sock.on('close', () => { health.rosstalk.clients--; });
    sock.on('error', () => {});
  });
  server.on('error', e => { health.rosstalk.error = e.message; onError('rosstalk', e); });
  server.listen(port, () => { health.rosstalk.listening = true; });
  return server;
}

export function startClosureUdp(onInput, onError, port, health) {
  health.closures = { port, last: null, listening: false };
  const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  sock.on('message', (msg, rinfo) => {
    const m = msg.toString('utf8').trim().match(/^(CLOSE|OPEN)\s+(\d+)$/i);
    if (!m) return;
    health.closures.last = Date.now();
    Promise.resolve().then(() => onInput({ op: 'closure', n: +m[2], state: m[1].toLowerCase() === 'open' ? 'open' : 'close', source: 'closure', by: `closure ${rinfo.address}`, broadcast: true }))
      .catch(e => onError('closure', e));
  });
  sock.on('error', e => { health.closures.error = e.message; });
  sock.bind(port, () => { health.closures.listening = true; });
  return sock;
}
