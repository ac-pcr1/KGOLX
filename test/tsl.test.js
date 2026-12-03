// TSL UMD out (src/tsl.js) and the trigger-to-look log. rust/tests/tsl.rs runs the same packet checks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import fs from 'node:fs';
import { encodeV31, encodeV5, wrapV5Tcp, decodeV5, umdFor, TslOut, TALLY } from '../src/tsl.js';
import { Engine, normTsl } from '../src/engine.js';
import { execCommand } from '../src/commands.js';

const S = { name: 'Studio', look: 'night', lookLabel: 'Night + ATG', onAir: true, panic: false, chase: null };

test('a space shows its live look, red when on air, green when live, amber for the work light', () => {
  const u = umdFor(S);
  assert.equal(u.text, 'STUDIO: NIGHT + ATG');
  assert.equal(u.left, TALLY.red); assert.equal(u.right, TALLY.green); assert.equal(u.textTally, TALLY.red);
  assert.equal(umdFor({ ...S, panic: true }).text, 'STUDIO: WORK LIGHT');
  assert.equal(umdFor({ ...S, panic: true }).right, TALLY.amber);
  assert.equal(umdFor({ ...S, look: 'off', onAir: false }).text, 'STUDIO: OFF');
  assert.equal(umdFor({ ...S, look: 'off', onAir: false }).right, TALLY.off);
  assert.equal(umdFor({ ...S, chase: { label: 'Niners' } }).text, 'STUDIO: FX NINERS');
  assert.equal(umdFor(S, { label: 'STB' }).text, 'STB: NIGHT + ATG');
});

test('TSL 3.1: 18 bytes, address, tallies and 16 characters', () => {
  const b = encodeV31(5, umdFor(S));
  assert.equal(b.length, 18);
  assert.equal(b[0], 0x85);
  assert.equal(b[1], 0b110011); // tally 1 on air, tally 2 live, full brightness
  assert.equal(b.subarray(2).toString('latin1'), 'STUDIO: NIGHT + ');
  assert.equal(encodeV31(200, umdFor(S))[0], 0x80 + 126);
});

test('TSL 5.0: length, UTF-16 text, index, screen and tally bits; DLE stuffing over TCP', () => {
  const p = encodeV5(12, umdFor(S), { screen: 2 });
  const d = decodeV5(p);
  assert.equal(d.bytes, p.length - 2);
  assert.equal(d.unicode, true); assert.equal(d.index, 12); assert.equal(d.screen, 2);
  assert.equal(d.text, 'STUDIO: NIGHT + ATG');
  assert.equal(d.left, TALLY.red); assert.equal(d.right, TALLY.green); assert.equal(d.textTally, TALLY.red); assert.equal(d.brightness, 3);
  assert.deepEqual([...wrapV5Tcp(Buffer.from([1, 0xfe, 2]))], [0xfe, 0x02, 1, 0xfe, 0xfe, 2]);
});

test('destinations: station file default, Setup override, checked and back to the station file', () => {
  const cfg = JSON.parse(fs.readFileSync(new URL('./fixtures/layers-station.json', import.meta.url)));
  cfg.spaces[0].tsl = { host: '10.0.0.9', port: 4003, index: 3 };
  const e = new Engine(cfg, {});
  assert.deepEqual(e.tslConfig('main'), { ...normTsl({ host: '10.0.0.9', port: 4003, index: 3 }), from: 'station' });
  const r = e.setTsl('main', { protocol: 'tcp', host: 'mv-pcr1', port: 8900, version: '5', index: 40, screen: 1 });
  assert.equal(r.ok, true); assert.equal(e.tslConfig('main').from, 'setup'); assert.equal(e.tslConfig('main').version, '5');
  assert.equal(e.rig._tsl.main.host, 'mv-pcr1');
  assert.throws(() => e.setTsl('main', { host: 'x', port: 4003, index: 127 }), /0 to 126/);
  assert.throws(() => e.setTsl('main', { host: 'bad host!', port: 4003 }), /host/);
  e.setTsl('main', null);
  assert.equal(e.tslConfig('main').from, 'station');
});

test('the tally goes out over UDP when the look changes', async () => {
  const sock = dgram.createSocket('udp4'); const got = [];
  await new Promise(r => sock.bind(0, '127.0.0.1', r));
  sock.on('message', m => got.push(m));
  const out = new TslOut();
  const t = { space: 'main', protocol: 'udp', host: '127.0.0.1', port: sock.address().port, version: '3.1', index: 1 };
  out.send([{ ...t, umd: umdFor(S) }]);
  out.send([{ ...t, umd: umdFor(S) }]); // unchanged: not sent again until the refresh
  out.send([{ ...t, umd: umdFor({ ...S, lookLabel: 'Morning' }) }]);
  await new Promise(r => setTimeout(r, 150));
  out.close(); sock.close();
  assert.equal(got.length, 2);
  assert.equal(got[1].subarray(2).toString('latin1').trim(), 'STUDIO: MORNING');
});

test('trigger-to-look log: each input with what it fired or why it was refused', () => {
  const cfg = JSON.parse(fs.readFileSync(new URL('./fixtures/layers-station.json', import.meta.url)));
  const e = new Engine(cfg, {});
  const trig = { rosstalk: { 'GPI 7': { space: 'main', look: 'am' } }, closures: { 2: { space: 'main', look: 'night' } } };
  execCommand(e, trig, { op: 'rosstalk', text: 'GPI 7', source: 'rosstalk', by: 'rosstalk 10.1.1.5' });
  execCommand(e, trig, { op: 'closure', n: 2, state: 'close', source: 'closure', by: 'closure 10.1.1.6' });
  execCommand(e, trig, { op: 'rosstalk', text: 'NOPE', source: 'rosstalk' });
  execCommand(e, trig, { op: 'onair', space: 'main', on: true, source: 'panel', by: 'panel' });
  execCommand(e, trig, { op: 'fire', space: 'main', look: 'am', source: 'companion', by: 'deck 1' });
  execCommand(e, trig, { op: 'saveLook', space: 'main', look: 'x', def: { groups: {} } }); // an edit, not a trigger
  const l = e.triggers(10);
  assert.equal(l.length, 5);
  const [comp, air, nope, clo, gpi] = l;
  assert.equal(gpi.input, 'RossTalk "GPI 7"'); assert.equal(gpi.by, 'rosstalk 10.1.1.5'); assert.equal(gpi.ok, true);
  assert.deepEqual(gpi.did.map(d => d.text), ['Studio: Morning']);
  assert.equal(clo.input, 'Closure 2 close'); assert.deepEqual(clo.did.map(d => d.text), ['Studio: Night']);
  assert.equal(nope.ok, false); assert.equal(nope.did[0].kind, 'unmapped');
  assert.equal(air.did[0].text, 'Studio: on air');
  assert.equal(comp.source, 'companion'); assert.equal(comp.ok, false); assert.match(comp.did[0].text, /refused \(on-air lockout\)/);
  assert.equal(e.triggers(10, { source: 'closure' }).length, 1);
});
