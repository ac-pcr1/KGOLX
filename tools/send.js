#!/usr/bin/env node
// Test sender, so you don't need a switcher or a GPI box on the bench.
//   node tools/send.js rosstalk "macro on STUDIO_A-NIGHT"   [host] [port]
//   node tools/send.js closure 2 close|open                  [host] [port]
import net from 'node:net';
import dgram from 'node:dgram';

const [kind, a, b, hostArg, portArg] = process.argv.slice(2);
const host = hostArg || '127.0.0.1';
if (kind === 'rosstalk') {
  const s = net.connect(+(portArg || 7788), host, () => { s.end(`${a}\r\n`); console.log(`RossTalk -> ${host}: ${a}`); });
  s.on('error', e => { console.error(e.message); process.exit(1); });
} else if (kind === 'closure') {
  const s = dgram.createSocket('udp4');
  const msg = `${(b || 'close').toUpperCase()} ${a}`;
  s.send(msg, +(portArg || 7789), host, err => { s.close(); if (err) { console.error(err.message); process.exit(1); } console.log(`Closure -> ${host}: ${msg}`); });
} else {
  console.log('Usage:\n  node tools/send.js rosstalk "macro on STUDIO_A-NIGHT" [host] [port]\n  node tools/send.js closure 2 close|open [host] [port]');
}
