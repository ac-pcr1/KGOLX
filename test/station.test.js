// Station profiles: every station file loads, its triggers all land, a new space is config only,
// and a KFSN copy runs end to end (panel tabs, Companion, live feed).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { Engine } from '../src/engine.js';
import { checkStation, resolvePanel, productOf, PRODUCT_DEFAULT } from '../src/station.js';
import { stationIds, defaultStation, stationFile, dataDirFor, brandFile } from '../src/stations.js';
import { handleRossTalk, handleClosure } from '../src/triggers.js';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const load = id => JSON.parse(fs.readFileSync(path.join(ROOT, 'stations', id, 'station.json'), 'utf8'));
const ids = stationIds(ROOT);
const sleep = ms => new Promise(r => setTimeout(r, ms));

test('every station file loads with no errors', () => {
  assert.deepEqual(ids.sort(), ['kfsn', 'kgo']);
  for (const id of ids) {
    const cfg = load(id);
    const { errors } = checkStation(cfg);
    assert.deepEqual(errors, [], id);
    const e = new Engine(cfg);
    assert.equal(e.station.id, id);
  }
});

test('KFSN: a main studio and one FlashCam, on their own universes and tabs', () => {
  const e = new Engine(load('kfsn'));
  assert.deepEqual([...e.spaces.keys()], ['main', 'flashcam1']);
  assert.deepEqual(e.spaces.get('main').universes.map(Number), [1, 2]);
  assert.deepEqual(e.spaces.get('flashcam1').universes.map(Number), [3]);
  const st = e.state();
  assert.equal(st.station.name, 'KFSN ABC30 Fresno');
  assert.equal(st.panel.title, 'KFSN LX');
  assert.equal(st.product.name, 'KFSN LX');
  assert.equal(st.panel.studio, 'main');
  assert.deepEqual(st.panel.tabs.map(t => [t.id, t.view]), [['main', 'space'], ['flashcam', 'grid']]);
  const main = st.spaces.find(s => s.id === 'main');
  assert.deepEqual(main.dayparts, ['am', 'midday', 'pm', 'night']);
  assert.deepEqual(main.hits.map(h => h.name), ['bigwin', 'flash']);
});

test('every mapped RossTalk string and closure in every station does what it says', () => {
  for (const id of ids) {
    const cfg = load(id);
    for (const text of Object.keys(cfg.triggers.rosstalk || {})) {
      if (text.startsWith('_')) continue;
      const e = new Engine(structuredClone(cfg));
      const r = handleRossTalk(e, cfg.triggers, text);
      assert.notEqual(r?.ok, false, `${id}: "${text}" → ${r?.message}`);
    }
    for (const n of Object.keys(cfg.triggers.closures || {})) {
      const e = new Engine(structuredClone(cfg));
      const r = handleClosure(e, cfg.triggers, n, 'closed');
      assert.notEqual(r?.ok, false, `${id}: closure ${n} → ${r?.message}`);
    }
  }
});

test('a bad station file is refused with every problem listed', () => {
  const cfg = load('kfsn');
  cfg.spaces[0].dayparts.push('dawn');
  cfg.spaces[0].hits.push('fireworks');
  cfg.triggers.rosstalk['macro on KFSN-WX'] = { space: 'weather', look: 'on' };
  cfg.triggers.closures['3'] = { space: 'main', look: 'nope' };
  cfg.panel.tabs.push({ id: 'log', label: 'x', spaces: ['main'] });
  const { errors } = checkStation(cfg);
  assert.equal(errors.length, 5, errors.join('\n'));
  assert.throws(() => new Engine(cfg), /5 problems/);
});

test('two spaces on the same universe and channel give a warning, not a failure', () => {
  const cfg = load('kfsn');
  cfg.spaces[1].universe = 1;
  const e = new Engine(cfg);
  assert.ok(e.warnings.some(w => /Universe 1 channel 1 is patched in both main and flashcam1/.test(w)), e.warnings.join('\n'));
});

test('adding a space is a config-only change: it gets output, a tab, triggers and the feed', () => {
  const cfg = load('kfsn');
  // exactly what the README says to add
  cfg.spaces.push({
    id: 'weather', name: 'Weather Wall', kind: 'set', universe: 4, priority: 150, idleShutoffMin: 120,
    groups: { key: { ch: '1-6' }, fill: { ch: '7-12' } },
    presets: ['standard', 'severe'],
    looks: {
      standard: { label: 'Standard', fade: 2, groups: { key: 80, fill: 50 } },
      severe: { label: 'Severe weather', fade: 1, groups: { key: 100, fill: 70 } },
      work: { label: 'Work light', fade: 0, groups: { key: 100, fill: 100 } },
      off: { label: 'Off', fade: 2, groups: {} },
    },
  });
  cfg.triggers.rosstalk['macro on KFSN-WX-SEVERE'] = { space: 'weather', look: 'severe' };
  cfg.spaces.push({ id: 'flashcam2', name: 'FlashCam 2', kind: 'onoff', universe: 5, groups: { all: { ch: '1-4' } }, looks: { on: { label: 'On', fade: 1, groups: { all: 80 } }, off: { label: 'Off', fade: 1, groups: {} } } });
  cfg.panel.tabs.find(t => t.id === 'flashcam').spaces.push('flashcam2');
  const e = new Engine(cfg, { now: () => 0 });
  assert.deepEqual(checkStation(cfg).warnings, []);
  handleRossTalk(e, cfg.triggers, 'macro on KFSN-WX-SEVERE');
  e.fire('flashcam2', 'on', { source: 'panel', fade: 0 });
  e.tick(); e.now = () => 5000; e.tick();
  assert.equal(e.outputs()[4].data[0], 255);
  assert.equal(e.outputs()[5].data[0], Math.round(80 * 2.55));
  const p = resolvePanel(cfg);
  assert.deepEqual(p.tabs.map(t => t.id), ['main', 'flashcam', 'weather'], 'a space left out of the tabs still gets one');
  assert.deepEqual(p.tabs.find(t => t.id === 'flashcam').spaces, ['flashcam1', 'flashcam2']);
  assert.equal(Math.round(e.groupLevels().weather.master), 85, "the feed carries it (key 100, fill 70)");
});

test('with no panel block, tabs come from the spaces and on/off spaces share one', () => {
  const cfg = load('kgo');
  delete cfg.panel;
  const p = resolvePanel(cfg);
  assert.deepEqual(p.tabs.map(t => t.id), ['main', 'greenscreen', 'interview', 'rooftop', 'onoff']);
  assert.equal(p.tabs.at(-1).view, 'grid');
  assert.equal(p.tabOf.flashcam3, 'onoff');
});


// ---------- branding and station folders ----------
test('the product name, colour and logo come from the station profile, never the code', () => {
  assert.deepEqual(productOf(load('kgo')), { name: 'KGO LX', short: 'KGO', colour: '#2d8cff', logo: 'brand/logo.svg' });
  assert.equal(productOf(load('kfsn')).name, 'KFSN LX');
  assert.equal(productOf({ spaces: [] }).name, PRODUCT_DEFAULT, 'a profile with no product block gets the neutral name');
  assert.equal(productOf({ controller: { name: 'Old Name' } }).name, 'Old Name', 'older profiles that only set controller.name keep it');
  const bad = load('kfsn'); bad.product = { name: '', logo: '../../etc/passwd', colour: 'blue' };
  const chk = checkStation(bad);
  assert.ok(chk.errors.some(e => /product\.name/.test(e)) && chk.errors.some(e => /product\.logo/.test(e)));
  assert.ok(chk.warnings.some(w => /product\.colour/.test(w)));
  const studio = load('kfsn'); studio.panel.studio = 'nowhere';
  assert.ok(checkStation(studio).errors.some(e => /panel\.studio/.test(e)));
  // The Studio page, Stream Deck and rundown follow panel.studio, not a space called "main".
  const moved = load('kfsn'); moved.spaces.reverse(); moved.panel.studio = 'main';
  assert.equal(resolvePanel(moved).studio, 'main');
  delete moved.panel.studio;
  assert.equal(resolvePanel(moved).studio, 'main', 'with no panel.studio: the first space that is not on/off');
});

test('each station keeps its profile, branding, Eos map and data in its own folder', () => {
  for (const id of ids) {
    assert.equal(stationFile(ROOT, id), path.join(ROOT, 'stations', id, 'station.json'));
    assert.ok(brandFile(path.join(ROOT, 'stations', id), load(id).product.logo), `${id} logo`);
  }
  assert.equal(defaultStation(ROOT, {}), fs.readFileSync(path.join(ROOT, 'stations/default'), 'utf8').trim());
  assert.equal(defaultStation(ROOT, { LX_STATION: 'kfsn' }), 'kfsn');
  assert.ok(!fs.existsSync(path.join(ROOT, 'config/stations')), 'station files live in stations/<id>/ now');
  assert.equal(brandFile(path.join(ROOT, 'stations/kgo'), '../kfsn/brand/logo.svg'), null, 'a logo outside the station folder is refused');
  // An older checkout's data/<id>/ keeps working until it is moved.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lxS-'));
  fs.mkdirSync(path.join(tmp, 'data/kgo'), { recursive: true });
  assert.equal(dataDirFor(tmp, 'kgo'), path.join(tmp, 'data/kgo'));
  assert.equal(dataDirFor(tmp, 'kfsn'), path.join(tmp, 'stations/kfsn/data'));
  fs.mkdirSync(path.join(tmp, 'config/stations'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'config/stations/old.json'), '{}');
  assert.deepEqual(stationIds(tmp), ['old']);
  assert.equal(stationFile(tmp, 'old'), path.join(tmp, 'config/stations/old.json'));
});

test('core code names no station: a fork changes only its own stations/<id>/ folder', () => {
  // Every station id and name, and the old product names, must stay out of the code, so upstream fixes merge
  // into a station's fork without touching its folder.
  const words = [...new Set(ids.flatMap(id => { const c = load(id); return [c.station.name, c.product.name]; })), 'KGOLX', 'KFSNLX'];
  const files = [];
  const walk = d => { for (const f of fs.readdirSync(path.join(ROOT, d), { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) walk(p); else if (/\.(js|rs|html|css)$/.test(f.name)) files.push(p); } };
  for (const d of ['src', 'public', 'tools', 'rust/src']) walk(d);
  const LEGACY = new Set(['public/kgo3d-lighting-link.js']); // the KGO 3D app's own add-on, named for that app
  for (const f of files.filter(f => !LEGACY.has(f))) {
    const text = fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/KGOLXFixtures/g, '');
    for (const w of words) assert.ok(!text.includes(w), `${f} names "${w}"`);
    assert.ok(!/stations?\/(kgo|kfsn)\b|['"](kgo|kfsn)['"]/i.test(text), `${f} names a station id`);
  }
});

// ---------- a real KFSN copy ----------
test('KFSN server: --station=kfsn, panel tabs, Companion hits, live feed, RossTalk', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lxK-'));
  const P = 18480;
  const proc = spawn(process.execPath, ['src/server.js', '--station=kfsn', `--port=${P}`, `--rosstalk=${P + 1}`, `--closures=${P + 2}`, `--data=${dir}`, '--no-sacn', '--sim'], { cwd: ROOT, stdio: 'pipe' });
  let out = '';
  proc.stdout.on('data', d => { out += d; });
  proc.stderr.on('data', d => { out += d; });
  const get = p => fetch(`http://127.0.0.1:${P}${p}`).then(r => (r.headers.get('content-type') || '').includes('json') ? r.json() : r.text());
  try {
    for (let i = 0; i < 50 && !/Director panel/.test(out); i++) await sleep(100);
    assert.match(out, /KFSN LX .*station KFSN ABC30 Fresno/);
    const st = await get('/api/state');
    assert.equal(st.station.id, 'kfsn');
    assert.deepEqual(st.spaces.map(s => s.id), ['main', 'flashcam1']);
    assert.equal(st.spaces[0].look, 'am', 'simulation start comes from the station file');
    assert.deepEqual(st.panel.tabs.map(t => t.label), ['Main Studio', 'FlashCam']);
    // Companion: no space given means the station's hit space
    const r = await get('/api/chase?chase=flash');
    assert.equal(r.ok, true);
    assert.match(await get('/api/companion/main'), /^FX: Flash · \ds$/);
    await get('/api/chase/stop');
    // RossTalk
    const sock = net.connect(P + 1, '127.0.0.1');
    await new Promise(res => sock.on('connect', res));
    sock.write('macro on KFSN-BREAKING\r\n'); sock.end();
    await sleep(200);
    assert.equal((await get('/api/state')).spaces[0].look, 'breaking');
    // live feed (what KGO 3D reads): hello and levels carry the station
    const ws = new WebSocket(`ws://127.0.0.1:${P}/ws`);
    const msgs = [];
    ws.onmessage = e => msgs.push(JSON.parse(e.data));
    for (let i = 0; i < 30 && !msgs.some(m => m.type === 'levels'); i++) await sleep(100);
    ws.close();
    const hello = msgs.find(m => m.type === 'hello');
    assert.equal(hello.station.id, 'kfsn');
    assert.deepEqual(hello.spaces.map(s => s.id), ['main', 'flashcam1']);
    assert.equal(msgs.find(m => m.type === 'levels').station, 'kfsn');
    assert.ok(fs.existsSync(path.join(dir, 'events.log')));
  } finally {
    proc.kill('SIGKILL');
  }
});

test('an unknown station name stops with the list of stations', async () => {
  const proc = spawn(process.execPath, ['src/server.js', '--station=wxyz', '--port=18499', '--no-sacn'], { cwd: ROOT, stdio: 'pipe' });
  let err = '';
  proc.stderr.on('data', d => { err += d; });
  const code = await new Promise(res => proc.on('exit', res));
  assert.equal(code, 2);
  assert.match(err, /Stations here: kfsn, kgo|Stations here: kgo, kfsn/);
});

test('Stream Deck Studio map: 2 x 16 keys, page key top right, AIR and BLACK OUT bottom right, dials walk looks', async () => {
  await import('../public/v2/deckmap.js');
  const M = globalThis.LXDeckMap;
  for (const id of ['kgo', 'kfsn']) {
    const cfg = JSON.parse(fs.readFileSync(new URL(`../stations/${id}/station.json`, import.meta.url)));
    const st = new Engine(cfg, {}).state();
    const P = M.deckPages(st, 'http://x');
    assert.equal(M.KEYS, 32); assert.equal(M.COLS, 16);
    for (const p of P) {
      assert.equal(p.keys.length, 32);
      assert.equal(p.keys[15].kind, 'pg');
      if (p.name.startsWith('STUDIO')) { assert.equal(p.keys[30].kind, 'air'); assert.equal(p.keys[31].kind, 'bo'); }
    }
    const S = st.spaces[0];
    const looks = P.filter(p => p.name.startsWith('STUDIO')).flatMap(p => p.keys).filter(k => k && (k.kind === 't' || k.kind === 's')).map(k => k.act.look);
    assert.deepEqual(looks.sort(), [...(S.dayparts || []), ...(S.specials || [])].sort());
    const bKeys = P.filter(p => p.name.startsWith('B STUDIOS')).flatMap(p => p.keys).filter(k => k && k.kind === 'b');
    assert.equal(bKeys.length, st.spaces.slice(1).reduce((n, s) => n + s.looks.length, 0));
    const d = M.dialStep(st, 'studio', null, 1);
    assert.ok(d.item && d.count === looks.length);
    assert.equal(M.dialStep(st, 'studio', d.pos, -1).pos, (d.pos - 1 + d.count) % d.count);
  }
});
