#!/usr/bin/env node
// Rust and Node parity check: starts one copy of each build on the same station (no sACN, TSL or inputs), sends both
// the same requests, and compares every answer and the state they end in: looks, levels on the wire, the patch,
// groups and palettes, priorities, tally settings, Companion keys and the trigger log. Key order doesn't count;
// clock times and session keys are left out. Exits 1 and prints the first differences if they disagree.
//   node tools/parity.js [--station=<id>] [--rust=rust/target/release/studio-lx] [--port=18800] [--verbose]
// With no --station it runs the default station (stations/default), as the server does.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultStation, stationIds } from '../src/stations.js';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const args = Object.fromEntries(process.argv.slice(2).map(a => { const [k, ...v] = a.replace(/^--/, '').split('='); return [k, v.length ? v.join('=') : true]; }));
const station = typeof args.station === 'string' ? args.station : defaultStation(ROOT) || stationIds(ROOT)[0];
const base = +(args.port || 18800);
const PIN = '2468';
const bin = [args.rust, 'rust/target/release/studio-lx', 'rust/target/debug/studio-lx', process.env.CARGO_TARGET_DIR && path.join(process.env.CARGO_TARGET_DIR, 'debug/studio-lx')]
  .filter(x => typeof x === 'string').map(p => path.resolve(ROOT, p)).find(p => fs.existsSync(p));
if (!bin) { console.error('No Rust build found: cargo build first, or pass --rust=<path to studio-lx>'); process.exit(2); }

// clock times, session keys and countdowns differ between two runs of the same build too
const SKIP = new Set(['t', 'time', 'at', 'started', 'session', 'seq', 'fadeProgress', 'remainingSec', 'uptimeSec', 'peer', 'expires', 'editedAt']);
const norm = v => Array.isArray(v) ? v.map(norm)
  : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).filter(k => !SKIP.has(k)).sort().map(k => [k, norm(v[k])]))
  : typeof v === 'number' ? Math.round(v * 1000) / 1000 : v;
function diffs(a, b, at = '', out = []) {
  if (out.length > 12) return out;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) out.push(`${at}: Node has ${a.length} items, Rust ${b.length}`);
    for (let i = 0; i < Math.min(a.length, b.length); i++) diffs(a[i], b[i], `${at}[${i}]`, out);
  } else if (a && b && typeof a === 'object' && typeof b === 'object') {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (!(k in a)) out.push(`${at}.${k}: only in Rust (${JSON.stringify(b[k]).slice(0, 80)})`);
      else if (!(k in b)) out.push(`${at}.${k}: only in Node (${JSON.stringify(a[k]).slice(0, 80)})`);
      else diffs(a[k], b[k], `${at}.${k}`, out);
    }
  } else if (JSON.stringify(a) !== JSON.stringify(b)) out.push(`${at}: Node ${JSON.stringify(a)?.slice(0, 100)}, Rust ${JSON.stringify(b)?.slice(0, 100)}`);
  return out;
}

const procs = [];
function start(cmd, argv, port) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-parity-'));
  const p = spawn(cmd, [...argv, `--station=${station}`, `--port=${port}`, `--data=${dir}`, '--no-sacn', '--no-tsl', '--no-rosstalk', '--no-closures', `--programmer-pin=${PIN}`],
    { cwd: ROOT, stdio: ['ignore', 'ignore', args.verbose ? 'inherit' : 'ignore'] });
  procs.push(p);
  return { port, dir, key: null };
}
const stop = () => procs.forEach(p => p.kill());
process.on('exit', stop);
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function call(c, method, p, body) {
  const r = await fetch(`http://127.0.0.1:${c.port}${p}`, { method, headers: { 'content-type': 'application/json', ...(c.key ? { 'x-lx-programmer': c.key } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json; try { json = JSON.parse(text); } catch { json = text; }
  return { status: r.status, body: json };
}
async function up(c) {
  for (let i = 0; i < 200; i++) { try { await call(c, 'GET', '/api/state'); return; } catch { await sleep(50); } }
  throw new Error(`copy on ${c.port} never answered`);
}

const node = start(process.execPath, ['src/server.js'], base);
const rust = start(bin, [], base + 10);
let fails = 0, checks = 0;
function compare(label, a, b) {
  checks++;
  const d = diffs(norm(a), norm(b));
  if (d.length) { fails++; console.log(`DIFFERENT  ${label}\n  ${d.join('\n  ')}`); }
  else if (args.verbose) console.log(`same       ${label}`);
}
// one request to both copies; the answers (status and body) must match
async function both(method, p, body, label = `${method} ${p}`) {
  const [a, b] = await Promise.all([call(node, method, p, body), call(rust, method, p, body)]);
  compare(label, a, b);
  return a.body;
}
// wait until neither copy is mid-fade, so levels are compared at rest
async function settled() {
  for (let i = 0; i < 100; i++) {
    const s = await Promise.all([node, rust].map(c => call(c, 'GET', '/api/state')));
    if (s.every(r => r.body.spaces.every(S => !S.fading))) return;
    await sleep(100);
  }
}
async function checkpoint(name) {
  await sleep(150);
  await settled();
  const st = await both('GET', '/api/state', undefined, `${name}: state`);
  await both('GET', '/api/levels?universes=1', undefined, `${name}: levels and universes`);
  for (const S of st.spaces) await both('GET', `/api/setup/${S.id}/rig`, undefined, `${name}: ${S.id} rig`);
  await both('GET', '/api/companion/vars', undefined, `${name}: companion vars`);
  await both('GET', '/api/triggers?n=300', undefined, `${name}: trigger log`);
  await both('GET', '/api/setup/tsl', undefined, `${name}: tally settings`);
  await both('GET', '/api/setup/universes', undefined, `${name}: universe priorities`);
  return st;
}

try {
  await Promise.all([up(node), up(rust)]);
  for (const c of [node, rust]) c.key = (await call(c, 'POST', '/api/setup/unlock', { pin: PIN })).body.session;
  const st = await checkpoint('start');
  const [S, B] = [st.spaces.find(x => x.id === st.panel?.studio) || st.spaces[0], st.spaces.find(x => x.id !== (st.panel?.studio || st.spaces[0].id))];
  const looks = S.looks.map(l => l.name).filter(n => n !== 'off');

  // ---- running the show ----
  await both('POST', `/api/spaces/${S.id}/fire`, { look: looks[0], fade: 0 });
  if (B) await both('GET', `/api/fire?space=${B.id}&look=${B.looks.find(l => l.name !== 'off')?.name}&by=deck`);
  await both('POST', `/api/spaces/${S.id}/onair`, { on: true });
  await both('POST', `/api/spaces/${S.id}/fire`, { look: looks[1] || looks[0], fade: 0 }, 'fire on air (refused)');
  await both('GET', `/api/fire?space=${S.id}&look=nope`, undefined, 'fire an unknown look');
  await both('POST', `/api/spaces/${S.id}/onair`, { on: false });
  if (S.hits?.length) { await both('POST', `/api/spaces/${S.id}/chase`, { chase: S.hits[0].name }); await both('POST', `/api/spaces/${S.id}/chase/stop`, {}); }
  await both('POST', '/api/panic', {});
  await both('POST', '/api/release', {});
  await both('POST', `/api/spaces/${S.id}/fire`, { look: looks[looks.length - 1], fade: 0 });
  await checkpoint('after the show');

  // ---- priorities ----
  const u = (await call(node, 'GET', '/api/setup/universes')).body.priorities;
  const first = Object.keys(u)[0];
  await both('POST', `/api/setup/universe/${first}/priority`, { priority: 120 });
  await both('POST', `/api/setup/universe/${first}/priority`, { priority: 5 }, 'priority out of range');
  await both('POST', `/api/spaces/${S.id}/looks/${looks[0]}/playback`, { priority: 7, intensity: 'htp' });
  await both('POST', `/api/spaces/${S.id}/fire`, { look: looks[0], fade: 0 });

  // ---- tally out ----
  await both('POST', `/api/setup/tsl/${S.id}`, { tsl: { host: '10.0.0.9', port: 4003, index: 3, label: 'STB' } });
  await both('POST', `/api/setup/tsl/${S.id}`, { tsl: { protocol: 'tcp', host: 'mv-pcr1', version: '5', index: 40, screen: 1 } });
  await both('POST', `/api/setup/tsl/${S.id}`, { tsl: { host: 'bad host!', port: 4003 } }, 'tally: bad host');
  await both('POST', `/api/setup/tsl/${S.id}`, { tsl: { host: 'x', index: 127 } }, 'tally: address out of range');
  await checkpoint('after priorities and tally');

  // ---- patch, groups and palettes ----
  const rig = (await call(node, 'GET', `/api/setup/${S.id}/rig`)).body;
  // a profile and universe the space already uses, or the first library profile on its first universe
  const [, type, uni] = rig.fixtures[0] || [null, Object.keys(rig.profiles)[0], +Object.keys(rig.priorities)[0]];
  let added = null;
  for (let addr = 501; addr > 300 && !added; addr -= 7) {
    const r = await both('POST', `/api/setup/${S.id}/addFixture`, { channel: 9900, type, universe: uni, address: addr, label: 'Parity' }, `addFixture at ${uni}/${addr}`);
    if (r.ok) added = addr;
  }
  await both('POST', `/api/setup/${S.id}/addFixture`, { channel: 9900, type, universe: uni, address: 1 }, 'addFixture: channel taken');
  await both('POST', `/api/setup/${S.id}/createGroup`, { label: 'Parity group', channels: '9900' });
  await both('POST', `/api/setup/${S.id}/savePalette`, { kind: 'ip', id: '901', label: 'Parity', level: 40 });
  await both('POST', `/api/setup/${S.id}/editGroup`, { group: 'parity_group', label: 'Parity keys' });
  await both('POST', `/api/spaces/${S.id}/looks/parity/save`, { def: { label: 'Parity', groups: { parity_group: 100 }, palettes: { parity_group: { ip: '901' } }, fade: 0 } });
  await both('POST', `/api/spaces/${S.id}/fire`, { look: 'parity', fade: 0 });
  await checkpoint('after patch edits');
  await both('POST', `/api/setup/${S.id}/check/deleteFixture`, { args: { channel: 9900 } });
  await both('POST', `/api/setup/${S.id}/deleteFixture`, { channel: 9900 });
  await both('POST', `/api/setup/${S.id}/deleteGroup`, { group: 'parity_group' });
  await both('POST', `/api/setup/${S.id}/deletePalette`, { kind: 'ip', id: '901' });
  await checkpoint('after deletes');
  await both('POST', `/api/setup/${S.id}/reset`, {});
  await both('POST', `/api/setup/tsl/${S.id}`, { tsl: null });
  await both('POST', `/api/setup/universe/${first}/priority`, { priority: null });
  await checkpoint('after reset');
  await sleep(600); // rig.json is written from the main loop
  const saved = c => { try { return JSON.parse(fs.readFileSync(path.join(c.dir, 'rig.json'), 'utf8')); } catch { return null; } };
  const strip = r => r && Object.fromEntries(Object.entries(r).filter(([k]) => k !== '_access'));
  compare('rig.json on disk', strip(saved(node)), strip(saved(rust)));
  if (!added) { fails++; console.log('Could not find a free address to patch the test fixture'); }
  console.log(`${station.toUpperCase()}: ${checks - fails} of ${checks} checks the same in both builds${fails ? `, ${fails} different` : ''}`);
} catch (e) {
  console.error(e.message); fails++;
} finally {
  stop();
  process.exit(fails ? 1 : 0);
}
