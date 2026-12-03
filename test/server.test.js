// End to end: start the real server, drive it with RossTalk, UDP closures, HTTP and a fake Eos on sACN,
// and read the WebSocket feed the way KGO 3D does.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import dgram from 'node:dgram';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildPacket, parsePacket, SACN_PORT } from '../src/sacn.js';

const HTTP = 18080, RT = 17788, CL = 17789;
const base = `http://127.0.0.1:${HTTP}`;
let proc, dataDir;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const PIN = '2468';
let KEY = null; // the programmer session, from unlocking with the PIN
const post = (p, b = {}, key = KEY) => fetch(base + p, { method: 'POST', headers: key ? { 'x-lx-programmer': key } : {}, body: JSON.stringify(b) }).then(r => r.json());
const get = (p, key = KEY) => fetch(base + p, { headers: key ? { 'x-lx-programmer': key } : {} }).then(r => r.json());
const status = (p, method = 'GET', key = null) => fetch(base + p, { method, headers: key ? { 'x-lx-programmer': key } : {}, ...(method === 'POST' ? { body: '{}' } : {}) }).then(r => r.status);
const ROOT = new URL('..', import.meta.url).pathname;

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-'));
  proc = spawn(process.execPath, ['src/server.js', `--port=${HTTP}`, `--rosstalk=${RT}`, `--closures=${CL}`, `--data=${dataDir}`, '--unicast=127.0.0.1', `--programmer-pin=${PIN}`], { cwd: ROOT, stdio: 'pipe' });
  for (let i = 0; i < 50; i++) { try { await get('/api/state'); KEY = (await post('/api/setup/unlock', { pin: PIN }, null)).session; return; } catch { await sleep(100); } }
  throw new Error('server did not start');
});
after(() => { proc.kill('SIGTERM'); });

test('sACN packets round-trip', () => {
  const data = new Uint8Array(512); data[0] = 10; data[511] = 255;
  const p = parsePacket(buildPacket({ cid: Buffer.alloc(16, 7), sourceName: 'ETC Eos', priority: 100, sequence: 9, universe: 3, data }));
  assert.equal(p.universe, 3); assert.equal(p.priority, 100); assert.equal(p.sourceName, 'ETC Eos');
  assert.equal(p.data[0], 10); assert.equal(p.data[511], 255); assert.equal(p.sequence, 9);
});

test('RossTalk over TCP fires a look and the WebSocket feed shows it', async () => {
  const ws = new WebSocket(`ws://127.0.0.1:${HTTP}/ws`);
  const msgs = [];
  ws.onmessage = e => msgs.push(JSON.parse(e.data));
  await new Promise(r => (ws.onopen = r));
  ws.send(JSON.stringify({ type: 'hello', client: 'test-visualizer' }));
  await sleep(100);
  assert.equal(msgs[0].type, 'hello');
  assert.ok(msgs[0].spaces.find(s => s.id === 'main').groups.ad_keys.ch.length > 0);
  const sock = net.connect(RT, '127.0.0.1');
  await new Promise(r => sock.on('connect', r));
  sock.write('macro on STUDIO_A-ATG\r\n');
  await sleep(3500);
  sock.end();
  const last = msgs.filter(m => m.type === 'levels').at(-1);
  assert.equal(last.spaces.main.look, 'atg');
  assert.ok(Object.values(last.spaces.main.groups).some(v => v > 0), 'the ATG look from the Eos show lights something');
  assert.ok(msgs.some(m => m.type === 'event' && m.event.type === 'fire' && m.event.look === 'atg'));
  const health = await get('/api/health');
  assert.ok(health.wsClients.some(c => c.name === 'test-visualizer'));
  ws.close();
});

test('KGO 3D link: subscribe with patch: true, then every fixture decodes from the universes by Eos channel', async () => {
  const LXF = (() => { const root = {}; new Function('self', 'module', fs.readFileSync(path.join(ROOT, 'public/lx-fixtures.js'), 'utf8'))(root, undefined); return root.LXFixtures; })();
  const ws = new WebSocket(`ws://127.0.0.1:${HTTP}/ws`);
  const msgs = [];
  ws.onmessage = e => msgs.push(JSON.parse(e.data));
  await new Promise(r => (ws.onopen = r));
  ws.send(JSON.stringify({ type: 'subscribe', patch: true }));
  await post('/api/spaces/main/fire', { look: 'atg', override: true, by: 'test' });
  await sleep(3500);
  const patch = msgs.find(m => m.type === 'patch');
  assert.ok(patch && patch.spaces.main.fixtures.length > 100, 'patch message with the Studio fixtures');
  const lv = msgs.filter(m => m.type === 'levels' && m.universes).at(-1);
  assert.ok(lv, 'levels carry the universes');
  const lx = LXF.create(patch);
  const st = lx.decode(lv.universes);
  assert.equal(typeof st.main['101'].intens, 'number');
  assert.ok(Object.values(st.main).some(o => o.intens > 0), 'the fired look lights fixtures');
  ws.close();
});

test('KGO 3D look preview: render sends a look\'s levels without touching output, work lights held off', async () => {
  const LXF = (() => { const root = {}; new Function('self', 'module', fs.readFileSync(path.join(ROOT, 'public/lx-fixtures.js'), 'utf8'))(root, undefined); return root.LXFixtures; })();
  const ws = new WebSocket(`ws://127.0.0.1:${HTTP}/ws`);
  const msgs = [];
  ws.onmessage = e => msgs.push(JSON.parse(e.data));
  await new Promise(r => (ws.onopen = r));
  ws.send(JSON.stringify({ type: 'subscribe', patch: true }));
  await sleep(300);
  const before = (await get('/api/state')).spaces.find(x => x.id === 'main').look;
  ws.send(JSON.stringify({ type: 'render', space: 'main', look: 'am' }));
  ws.send(JSON.stringify({ type: 'render', space: 'main', look: 'nope' }));
  await sleep(400);
  const patch = msgs.find(m => m.type === 'patch');
  assert.equal(patch.spaces.main.workLights, 'work_lights');
  assert.ok(patch.spaces.main.looks.some(l => l.name === 'work'), 'the patch lists the looks to preview');
  const r = msgs.find(m => m.type === 'render' && m.look === 'am');
  assert.ok(r && r.universes, 'render reply with universes');
  const st = LXF.create(patch).decode(r.universes).main;
  assert.ok(Object.values(st).some(o => o.intens > 0), 'the previewed look lights fixtures');
  for (const ch of ['3016', '3032', '3329']) assert.equal(st[ch]?.intens ?? 0, 0, `work light ${ch} held off`);
  assert.ok(msgs.find(m => m.type === 'render' && m.look === 'nope')?.error, 'unknown look answers with an error');
  assert.equal((await get('/api/state')).spaces.find(x => x.id === 'main').look, before, 'output untouched');
  ws.close();
});

test('UDP closure and Companion GET', async () => {
  const s = dgram.createSocket('udp4');
  await new Promise(r => s.send('CLOSE 3', CL, '127.0.0.1', r));
  s.close();
  await sleep(150);
  let st = await get('/api/state');
  assert.equal(st.spaces.find(x => x.id === 'flashcam2').look, 'on');
  const r = await get('/api/fire?space=flashcam2&look=off');
  assert.equal(r.ok, true);
  const txt = await fetch(`${base}/api/companion/flashcam2`).then(r => r.text());
  assert.equal(txt, 'Off');
});

test('Stream Deck Studio dials: turn picks, push fires, feedback text follows', async () => {
  const txt = p => fetch(base + p).then(r => r.text());
  const st = await get('/api/state');
  const S = st.spaces.find(x => x.id === 'main');
  const lbl = n => S.looks.find(l => l.name === n).label;
  const live = S.stack?.length ? S.stack : [S.look];
  const order = [...S.dayparts, ...S.specials];
  const start = order.findIndex(n => live.includes(n));
  const want = order[(start + 1 + order.length) % order.length];
  assert.equal((await txt('/api/dial?dial=studio&step=1')).replace(' · LIVE', ''), lbl(want));
  assert.equal(await txt('/api/companion-dial/studio'), await txt('/api/dial?dial=studio&step=0'));
  // B studio dial: first turn from nothing live lands on the first B-studio look; push fires it.
  await get('/api/fire?space=greenscreen&look=off');
  for (const sp of st.spaces.filter(x => x.id !== 'main')) await get(`/api/fire?space=${sp.id}&look=off`);
  assert.equal(await txt('/api/dial?dial=interview&step=1'), 'Interview Space Standard');
  assert.equal(await txt('/api/dial?dial=interview&step=1'), 'Interview Space Warm');
  const r = await get('/api/dial/push?dial=interview');
  assert.equal(r.ok, true);
  assert.equal((await get('/api/state')).spaces.find(x => x.id === 'interview').look, 'warm');
  assert.equal(await txt('/api/companion-dial/interview'), 'Interview Space Warm · LIVE');
  assert.equal(await txt('/api/dial?dial=interview&step=-2'), 'Interview Space Off');
  await get('/api/fire?space=interview&look=off');
  assert.match(await txt('/api/dial?dial=b&step=1'), /^Green Screen VR /);
  assert.equal((await fetch(base + '/api/dial/push')).status >= 400, true);
});

test('on-air lockout answers 409 to the panel', async () => {
  await post('/api/spaces/interview/onair', { on: true });
  const r = await fetch(`${base}/api/spaces/interview/fire`, { method: 'POST', body: JSON.stringify({ look: 'warm' }) });
  assert.equal(r.status, 409);
  await post('/api/spaces/interview/onair', { on: false });
});

test('capture a look from a fake Eos on sACN, then roll it back', async () => {
  const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  const data = new Uint8Array(512); data[0] = 200; data[8] = 77;
  const cid = Buffer.alloc(16, 0xee);
  for (let i = 0; i < 5; i++) {
    await new Promise(r => sock.send(buildPacket({ cid, sourceName: 'ETC Eos', priority: 100, sequence: i, universe: 6, data }), SACN_PORT, '127.0.0.1', r));
    await sleep(50);
  }
  sock.close();
  const health = await get('/api/health');
  assert.ok(health.sacnIn.sources.some(s => s.sourceName === 'ETC Eos'));
  const r = await post('/api/spaces/interview/looks/standard/capture', { by: 'test' });
  assert.equal(r.ok, true);
  assert.equal(r.version, 2);
  const rb = await post('/api/spaces/interview/looks/standard/rollback', { version: 1 });
  assert.equal(rb.version, 3);
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'looks.json'), 'utf8'));
  assert.equal(saved.interview.standard.versions.length, 3);
  const log = fs.readFileSync(path.join(dataDir, 'events.log'), 'utf8');
  assert.match(log, /"type":"save"/);
});

test('hits from Companion: fire, show the countdown, stop', async () => {
  await get('/api/fire?space=main&look=night');
  const r = await get('/api/chase?space=main&chase=niners');
  assert.equal(r.ok, true);
  await sleep(200);
  const txt = await fetch(`${base}/api/companion/main`).then(r => r.text());
  assert.match(txt, /^FX: 49ers FX · (19|20)s$/);
  const st = await get('/api/state');
  assert.deepEqual(st.spaces.find(x => x.id === 'main').hits.map(h => h.name), ['niners', 'warriors', 'disco', 'flash']);
  const stop = await get('/api/chase/stop?space=main');
  assert.equal(stop.returnTo, 'night');
  const st2 = await get('/api/state');
  assert.equal(st2.spaces.find(x => x.id === 'main').chase, null);
  assert.equal(st2.node, 'A');
  assert.equal(st2.peer.standalone, true);
});

// ---------- two real copies ----------
function startCopy(node, port, peerPort, dir) {
  const p = spawn(process.execPath, ['src/server.js', `--node=${node}`, `--peer=http://127.0.0.1:${peerPort}`, `--port=${port}`,
    `--rosstalk=${port + 1}`, `--closures=${port + 2}`, `--data=${dir}`, '--no-sacn'], { cwd: ROOT, stdio: 'pipe' });
  return p;
}
const at = port => ({
  get: p => fetch(`http://127.0.0.1:${port}${p}`, { signal: AbortSignal.timeout(500) }).then(r => r.json()),
  post: (p, b = {}) => fetch(`http://127.0.0.1:${port}${p}`, { method: 'POST', body: JSON.stringify(b), signal: AbortSignal.timeout(2000) }).then(r => r.json()),
});
async function waitFor(fn, ms = 6000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { if (await fn()) return true; } catch {} await sleep(100); }
  return false;
}

test('two copies: the follower passes commands on, takes over when the leader dies, and the old leader comes back as follower', async () => {
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'lxA-')), dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'lxB-'));
  const PA = 18280, PB = 18380, A = at(PA), B = at(PB);
  let procA = startCopy('A', PA, PB, dirA);
  const procB = startCopy('B', PB, PA, dirB);
  try {
    assert.ok(await waitFor(async () => (await A.get('/api/peer')).role === 'leader' && (await B.get('/api/peer')).role === 'follower'), 'A leads, B follows');
    // first run: the Setup PIN is set on B, goes through A, and is kept (hashed) by both
    assert.equal((await B.get('/api/setup/whoami')).pinSet, false);
    const set = await B.post('/api/setup/pin', { pin: '1357' });
    assert.equal(set.ok, true, set.message); assert.ok(set.session, 'setting the first PIN unlocks that tab');
    assert.ok(await waitFor(async () => (await B.get('/api/setup/whoami')).pinSet && (await A.get('/api/setup/whoami')).pinSet), 'both copies have the PIN');
    assert.ok((await A.post('/api/setup/unlock', { pin: '1357' })).session, 'the same PIN unlocks the other copy');
    const saved = fs.readFileSync(path.join(dirA, 'rig.json'), 'utf8');
    assert.ok(/"_access"/.test(saved) && !saved.includes('1357'), 'kept hashed');
    // a panel on B: run by A
    const r = await B.post('/api/spaces/main/fire', { look: 'night', fade: 0, by: 'director on B' });
    assert.equal(r.ok, true);
    assert.equal((await A.get('/api/state')).spaces.find(s => s.id === 'main').look, 'night');
    assert.ok(await waitFor(async () => (await B.get('/api/state')).spaces.find(s => s.id === 'main').look === 'night'));
    const lv = await B.get('/api/levels?universes=1');
    assert.equal(lv.universes['2'].priority, 140);
    await sleep(1200); // A saves its state
    // the leader dies hard
    procA.kill('SIGKILL');
    // a switcher cue reaches B while it is still following
    const sock = net.connect(PB + 1, '127.0.0.1');
    await new Promise(r => sock.on('connect', r));
    sock.write('macro on STUDIO_A-AM\r\n');
    sock.end();
    assert.ok(await waitFor(async () => (await B.get('/api/peer')).role === 'leader', 4000), 'B takes over');
    const stB = await B.get('/api/state');
    assert.equal(stB.spaces.find(s => s.id === 'main').look, 'am', 'the cue sent during the takeover ran');
    const logB = await B.get('/api/log');
    assert.ok(logB.some(e => e.type === 'takeover' && /not answering/.test(e.reason)));
    // the old leader restarts with its saved (now stale) state
    procA = startCopy('A', PA, PB, dirA);
    const seen = [];
    assert.ok(await waitFor(async () => { const p = await A.get('/api/peer'); seen.push(p.role); return p.role === 'follower'; }), 'A comes back as follower');
    assert.ok(!seen.includes('leader'), `A never led: ${seen.join(',')}`);
    assert.equal((await B.get('/api/peer')).role, 'leader');
    assert.ok(await waitFor(async () => (await A.get('/api/state')).spaces.find(s => s.id === 'main').look === 'am'));
    // planned handover back to A
    const h = await B.post('/api/peer/handover', { by: 'test' });
    assert.equal(h.ok, true);
    assert.equal((await A.get('/api/peer')).role, 'leader');
  } finally {
    procA.kill('SIGKILL'); procB.kill('SIGKILL');
  }
});

test('Setup is programmer only: the server refuses patch, look editing and config until the PIN unlocks it', async () => {
  const who = await get('/api/setup/whoami', null);
  assert.equal(who.programmer, false); assert.equal(who.pinSet, true); assert.equal(who.timeoutMin, 30);
  assert.equal((await get('/api/setup/whoami')).programmer, true);
  assert.equal(await status('/api/setup/main/rig'), 403);
  assert.equal(await status('/api/config'), 403);
  assert.equal(await status('/api/setup/main/addFixture', 'POST'), 403);
  assert.equal(await status('/api/spaces/interview/looks/standard/save', 'POST'), 403);
  assert.equal(await status('/api/spaces/interview/preview', 'POST'), 403);
  assert.equal(await status('/api/setup/main/rig', 'GET', 'made-up-session'), 403);
  // operators keep the Studio: firing a look needs no PIN
  assert.equal((await post('/api/spaces/interview/fire', { look: 'standard' }, null)).ok, true);
  // a wrong PIN is refused and logged; LOCK ends a session
  assert.equal((await fetch(base + '/api/setup/unlock', { method: 'POST', body: JSON.stringify({ pin: '0000' }) })).status, 403);
  assert.ok((await get('/api/log?n=20', null)).some(e => e.type === 'refused' && /Wrong programmer PIN/.test(e.message)));
  const tmp = (await post('/api/setup/unlock', { pin: PIN }, null)).session;
  assert.equal(await status('/api/setup/main/rig', 'GET', tmp), 200);
  await post('/api/setup/lock', {}, tmp);
  assert.equal(await status('/api/setup/main/rig', 'GET', tmp), 403);
  // changing the PIN needs the current one
  assert.equal((await post('/api/setup/pin', { current: '9999', pin: '13579' })).ok, false);
  assert.equal((await post('/api/setup/pin', { pin: '13579' }, null)).ok, false);
  assert.equal((await post('/api/setup/pin', { current: PIN, pin: '13579' })).ok, true);
  assert.ok((await post('/api/setup/unlock', { pin: '13579' }, null)).session);
  assert.equal((await post('/api/setup/pin', { current: '13579', pin: PIN })).ok, true);
  // edits made unlocked log as the programmer
  await post('/api/setup/main/createGroup', { label: 'Log test', by: 'someone' });
  assert.ok((await get('/api/log?n=10', null)).some(e => e.type === 'rig' && e.by === 'Programmer'));
  await post('/api/setup/main/reset', {});
  // look playback priority and per-universe sACN priority are programmer only too
  assert.equal(await status('/api/spaces/interview/looks/standard/playback', 'POST'), 403);
  assert.equal(await status('/api/setup/universe/1/priority', 'POST'), 403);
  const pb = await post('/api/spaces/interview/looks/standard/playback', { priority: 8, intensity: 'htp' });
  assert.equal(pb.ok, true); assert.equal(pb.priority, 8); assert.equal(pb.intensity, 'htp');
  const lk = (await get('/api/state', null)).spaces.find(x => x.id === 'interview').looks.find(l => l.name === 'standard');
  assert.equal(lk.priority, 8); assert.equal(lk.intensity, 'htp');
  assert.equal((await post('/api/spaces/interview/looks/standard/playback', { priority: 12 })).ok, false);
  await post('/api/spaces/interview/looks/standard/playback', { priority: 5, intensity: 'ltp' });
  const up = await post('/api/setup/universe/1/priority', { priority: 120 });
  assert.equal(up.ok, true); assert.equal(up.priority, 120); assert.equal(up.panic, 170);
  assert.equal((await get('/api/setup/universes')).priorities['1'].priority, 120);
  await post('/api/setup/universe/1/priority', { priority: null });
});

test('Patch, groups and palettes: edits reach the output, the saved rig and the KGO 3D link', async () => {
  const ws = new WebSocket(`ws://127.0.0.1:${HTTP}/ws`);
  const msgs = [];
  ws.onmessage = e => msgs.push(JSON.parse(e.data));
  await new Promise(r => (ws.onopen = r));
  ws.send(JSON.stringify({ type: 'subscribe', patch: true }));
  await sleep(200);
  const rig = await get('/api/setup/main/rig');
  assert.ok(rig.fixtures.length > 600 && rig.palettes.cp, 'the Eos patch and palettes are there');
  assert.ok(Object.values(rig.profiles).some(t => t.unconfirmed), 'library profiles are marked unconfirmed');
  // overlap is refused
  const clash = await post('/api/setup/main/addFixture', { channel: 9100, type: '70686', universe: 2, address: 1 });
  assert.equal(clash.ok, false); assert.match(clash.message, /already used/);
  const add = await post('/api/setup/main/addFixture', { channel: 9100, type: '70686', universe: 4, address: 480, label: 'Test cube', count: 2 });
  assert.equal(add.ok, true, add.message); assert.deepEqual(add.added, [9100, 9101]);
  const g = await post('/api/setup/main/createGroup', { label: 'Test cubes', channels: '9100-9101' });
  assert.equal(g.ok, true, g.message);
  const cp = await post('/api/setup/main/savePalette', { kind: 'cp', id: '900', label: 'Test blue', all: { Red: 0, Green: 0, Blue: 100, White: 0 } });
  assert.equal(cp.ok, true, cp.message);
  await post('/api/spaces/main/looks/cubes/save', { def: { label: 'Cubes', groups: { test_cubes: 100 }, palettes: { test_cubes: { cp: '900' } }, fade: 0 } });
  await sleep(300);
  const patch = msgs.filter(m => m.type === 'patch').at(-1);
  assert.ok(patch.spaces.main.fixtures.some(f => f[0] === 9100), 'the 3D link got the new fixture');
  assert.ok(patch.spaces.main.groups.test_cubes, 'and the new group');
  const r = await new Promise(res => { ws.onmessage = e => { const m = JSON.parse(e.data); if (m.type === 'render') res(m); }; ws.send(JSON.stringify({ type: 'render', space: 'main', look: 'cubes' })); });
  const u4 = Buffer.from(r.universes[4].data, 'base64');
  assert.deepEqual([...u4.subarray(479, 483)], [0, 0, 255, 0], 'blue from the colour palette at full');
  const chk = await post('/api/setup/main/check/deleteFixture', { args: { channel: 9100 } });
  assert.deepEqual(chk.groups, ['test_cubes']);
  const del = await post('/api/setup/main/deleteFixture', { channel: 9100 });
  assert.equal(del.ok, true);
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'rig.json'), 'utf8'));
  assert.ok(saved.main.fixtures.some(f => f[0] === 9101) && !saved.main.fixtures.some(f => f[0] === 9100));
  const reset = await post('/api/setup/main/reset', {});
  assert.equal(reset.ok, true);
  assert.equal((await get('/api/setup/main/rig')).edited, false);
  ws.close();
});

test('control room state out: TSL tally to the multiviewer, Companion keys lit by the live look, status and trigger log', async () => {
  // a fake multiviewer listening for TSL 3.1 over UDP
  const mv = dgram.createSocket('udp4'); const got = [];
  await new Promise(r => mv.bind(0, '127.0.0.1', r)); mv.on('message', m => got.push(m));
  assert.equal(await status('/api/setup/tsl/interview', 'POST'), 403);
  const t = await post('/api/setup/tsl/interview', { tsl: { protocol: 'udp', host: '127.0.0.1', port: mv.address().port, version: '3.1', index: 6, label: 'INT' } });
  assert.equal(t.ok, true);
  await get('/api/fire?space=interview&look=standard', null);
  await sleep(400);
  const last = got.at(-1);
  assert.ok(last, 'a TSL packet arrived');
  assert.equal(last[0], 0x86);
  assert.match(last.subarray(2).toString('latin1'), /^INT: /);
  assert.equal(last[1] & 2, 2, 'live tally');
  await post('/api/setup/tsl/interview', { tsl: null }); mv.close();
  // Companion: lit from what is live, whoever fired it
  const vars = await get('/api/companion/vars', null);
  assert.equal(vars.interview__standard, 1);
  assert.equal(vars.interview_look, 'standard');
  assert.equal(await fetch(`${base}/api/companion/tally?space=interview&look=standard`).then(r => r.text()), '1');
  await get('/api/fire?space=interview&look=off', null);
  assert.equal(await fetch(`${base}/api/companion/tally?space=interview&look=standard`).then(r => r.text()), '0');
  // status: no PIN, every universe with its priority and who sends it, the trigger log
  const st = await get('/api/status', null);
  assert.equal(st.ok, true); assert.equal(st.role, 'leader');
  const iu = st.spaces.find(x => x.id === 'interview').universes[0];
  const u6 = st.universes.find(u => u.universe === iu);
  assert.ok(u6.sending.priority >= 1); assert.equal(u6.setting.priority, u6.sending.priority);
  assert.ok(st.triggers.some(x => x.source === 'companion' && x.did.some(d => /Interview/.test(d.text))));
  const html = await fetch(`${base}/status`).then(r => r.text());
  assert.match(html, /<title>/);
});

test('the station profile names the product: title, colour, logo, status page and sACN source', async () => {
  const st = await get('/api/state', null);
  const prof = JSON.parse(fs.readFileSync(path.join(ROOT, 'stations', st.station.id, 'station.json'), 'utf8'));
  assert.equal(st.product.name, prof.product.name);
  assert.equal(st.controller, prof.product.name);
  assert.equal(st.product.logo, '/brand/logo');
  const logo = await fetch(base + '/brand/logo');
  assert.equal(logo.status, 200);
  assert.match(logo.headers.get('content-type'), /svg/);
  assert.equal(await logo.text(), fs.readFileSync(path.join(ROOT, 'stations', st.station.id, prof.product.logo), 'utf8'));
  const s = await get('/api/status', null);
  assert.equal(s.product.name, prof.product.name);
  assert.equal((await fetch(base + '/../stations/kgo/station.json')).status === 200, false, 'station files are not served');
});
