import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Engine, parseChannels, luxToLevel } from '../src/engine.js';
import { handleRossTalk, handleClosure } from '../src/triggers.js';

const config = JSON.parse(fs.readFileSync(new URL('./fixtures/engine-station.json', import.meta.url)));
function make(opts = {}) {
  let t = 1_000_000;
  const log = [];
  const e = new Engine(structuredClone(config), { now: () => t, onLog: x => log.push(x), ...opts });
  return { e, log, adv: ms => { t += ms; e.tick(); } };
}
const ch = (e, u, c) => Math.round(e.outputs()[u].data[c - 1]);

test('channel lists parse ranges and steps', () => {
  assert.deepEqual(parseChannels('1-7/2'), [1, 3, 5, 7]);
  assert.deepEqual(parseChannels('3,5-6'), [3, 5, 6]);
  assert.throws(() => parseChannels('0-3'));
});

test('a RossTalk trigger fades the main studio to the look', () => {
  const { e, adv } = make();
  handleRossTalk(e, config.triggers, 'macro on STUDIO_A-AM');
  adv(1500); // halfway through a 3 s fade
  assert.ok(Math.abs(ch(e, 2, 1) - Math.round(85 * 2.55 / 2)) <= 1);
  adv(2000);
  assert.equal(ch(e, 2, 1), Math.round(85 * 2.55)); // key, talent universe 2
  assert.equal(ch(e, 2, 17), Math.round(60 * 2.55)); // fill
  assert.equal(ch(e, 3, 25), Math.round(100 * 2.55)); // cyc blue, set universe 3
  assert.equal(e.outputs()[2].priority, 150);
});

test('on air: the panel is refused, the switcher is not, an override is logged', () => {
  const { e, log, adv } = make();
  e.setOnAir('main', true);
  const r = e.fire('main', 'night', { source: 'panel' });
  assert.equal(r.ok, false);
  assert.equal(r.refused, 'on-air lockout');
  assert.equal(e.fire('main', 'night', { source: 'companion' }).ok, false);
  assert.equal(handleRossTalk(e, config.triggers, 'GPI 2').ok, true);
  assert.equal(e.fire('main', 'am', { source: 'panel', override: true }).ok, true);
  assert.ok(log.some(x => x.type === 'refused'));
  assert.ok(log.some(x => x.type === 'fire' && x.override));
  adv(5000);
});

test('work light goes to priority 200 at once and release restores the look', () => {
  const { e, adv } = make();
  e.fire('main', 'am', { fade: 0 });
  e.panic('all');
  assert.equal(e.outputs()[1].priority, 200);
  assert.equal(ch(e, 1, 1), 255);   // house dimmers full in the work look
  assert.equal(ch(e, 2, 1), 0);     // key off in the work look
  e.release('all');
  adv(3500);
  assert.equal(e.outputs()[2].priority, 150);
  assert.equal(ch(e, 2, 1), Math.round(85 * 2.55));
});

test('timed shutoff warns, then fades the space off; activity resets it', () => {
  const { e, log, adv } = make();
  e.fire('interview', 'standard', { fade: 0 });          // 90 min idle shutoff
  adv(84 * 60000);
  assert.ok(!log.some(x => x.type === 'shutoff-warning'));
  adv(2 * 60000);
  assert.ok(log.some(x => x.type === 'shutoff-warning' && x.space === 'interview'));
  e.touch('interview');                                  // "Keep on"
  adv(10 * 60000);
  assert.equal(e.space('interview').look, 'standard');
  adv(80 * 60000 + 6000);
  assert.equal(e.space('interview').look, 'off');
  adv(6000); // 5 s fade to off
  assert.equal(ch(e, 6, 1), 0);
});

test('timed shutoff never fires while on air', () => {
  const { e, adv } = make();
  e.fire('interview', 'standard', { fade: 0 });
  e.setOnAir('interview', true);
  adv(200 * 60000);
  assert.equal(e.space('interview').look, 'standard');
});

test('rooftop sensor blends between presets and respects trim and floor', () => {
  const { e, adv } = make();
  assert.equal(Math.round(luxToLevel(config.spaces[3].sensor.curve, 0)), 25);
  e.sensorReading('rooftop', 2000);
  e.setSensorMode('rooftop', { auto: true });
  adv(2000);
  const lvl = e.space('rooftop').sensor.level;
  assert.ok(Math.abs(lvl - 65) < 0.5, `level ${lvl}`);
  assert.ok(Math.abs(ch(e, 7, 1) - Math.round(65 * 2.55)) <= 1); // key = level, between P2 (80) and P3 (60)
  e.setSensorMode('rooftop', { trim: 10 });
  adv(2000);
  assert.ok(Math.abs(ch(e, 7, 1) - Math.round(75 * 2.55)) <= 1);
  e.setSensorMode('rooftop', { trim: 0, floor: 30 });
  e.sensorReading('rooftop', 0);
  for (let i = 0; i < 20; i++) adv(60000);               // smoothing takes minutes, not seconds
  assert.ok(Math.abs(e.space('rooftop').sensor.level - 30) < 0.5);
});

test('rooftop sensor ignores a passing cloud (smoothing) and hold freezes it', () => {
  const { e, adv } = make();
  e.sensorReading('rooftop', 10000);
  e.setSensorMode('rooftop', { auto: true });
  adv(1000);
  const before = e.space('rooftop').sensor.level;
  e.sensorReading('rooftop', 200);  // cloud
  adv(5000);
  assert.ok(before - e.space('rooftop').sensor.level < 5);
  e.setSensorMode('rooftop', { hold: true });
  const held = e.space('rooftop').sensor.level;
  for (let i = 0; i < 10; i++) adv(60000);
  assert.equal(e.space('rooftop').sensor.level, held);
});

test('green screen trims scale only their group', () => {
  const { e, adv } = make();
  e.fire('greenscreen', 'standard', { fade: 0 });
  e.setTrim('greenscreen', 'backing', 20);
  adv(500);
  assert.equal(ch(e, 5, 1), Math.round(70 * 1.2 * 2.55));   // backing up 20%
  assert.equal(ch(e, 5, 13), Math.round(80 * 2.55));        // key untouched
  assert.throws(() => e.setTrim('greenscreen', 'nope', 5));
});

test('color temperature sets the CCT channels and matching applies to every space', () => {
  const { e, adv } = make();
  e.fire('main', 'am', { fade: 0 });
  e.fire('greenscreen', 'standard', { fade: 0 });
  e.setCctAll(3200);
  adv(1500);
  assert.equal(ch(e, 2, 2), Math.round((3200 - 2700) / (6500 - 2700) * 255));
  assert.equal(ch(e, 5, 31), 0); // 3200 is the green screen's warm end
  assert.equal(e.space('main').cct, 3200);
});

test('each FlashCam has its own universe (8-11) set at the space level', () => {
  const { e } = make();
  e.fire('flashcam1', 'on', { fade: 0 });
  e.fire('flashcam3', 'work', { fade: 0 });
  assert.equal(ch(e, 8, 1), Math.round(80 * 2.55));
  assert.equal(ch(e, 10, 1), 255);
  assert.equal(ch(e, 9, 1), 0);
  assert.deepEqual(Object.keys(e.outputs()).map(Number).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
});

test('a group can override its space universe, and a space with no universe is refused', () => {
  const c = structuredClone(config);
  c.spaces[1].groups.key.u = 20;
  const e = new Engine(c, { now: () => 0 });
  assert.equal(e.space('greenscreen').groups.key.u, 20);
  assert.equal(e.space('greenscreen').groups.backing.u, 5);
  delete c.spaces[1].universe;
  assert.throws(() => new Engine(c, { now: () => 0 }), /no valid universe/);
});

test('closures fire on close and run onOpen on open', () => {
  const { e } = make();
  handleClosure(e, config.triggers, 2, 'close');
  assert.equal(e.space('flashcam1').look, 'on');
  handleClosure(e, config.triggers, 2, 'open');
  assert.equal(e.space('flashcam1').look, 'off');
  handleClosure(e, config.triggers, 1, 'close');
  assert.equal(e.space('main').onAir, true);
});

test('saving makes a new version and rollback copies an old one forward', () => {
  const { e, adv } = make();
  e.fire('interview', 'standard', { fade: 0 });
  e.saveLook('interview', 'standard', { groups: { key: 40 } }, { by: 'AC' });
  adv(1500);
  assert.equal(ch(e, 6, 1), Math.round(40 * 2.55)); // live look updated
  const r = e.rollback('interview', 'standard', 1, { by: 'AC' });
  assert.equal(r.version, 3);
  adv(1500);
  assert.equal(ch(e, 6, 1), Math.round(75 * 2.55));
  const h = e.history('interview', 'standard');
  assert.deepEqual(h.versions.map(v => v.v), [1, 2, 3]);
  assert.match(h.versions[2].note, /Rollback to v1/);
});

test('capture turns sACN frames into a look', () => {
  const { e, adv } = make();
  const f = new Uint8Array(512); f[0] = 255; f[4] = 128;
  const r = e.captureLook('interview', 'fromeos', { 6: f }, { by: 'AC' });
  assert.equal(r.ok, true);
  e.fire('interview', 'fromeos', { fade: 0 });
  adv(10);
  assert.equal(ch(e, 6, 1), 255);
  assert.equal(ch(e, 6, 5), 128);
  assert.throws(() => e.captureLook('interview', 'x', {}));
});

test('output priority follows the role: leader 150, follower 140, syncing sends nothing', () => {
  const { e } = make();
  e.fire('main', 'am', { fade: 0 });
  assert.equal(e.outputs()[2].priority, 150);
  e.outputRole = 'follower';
  assert.equal(e.outputs()[2].priority, 140);
  e.panic('main');
  assert.equal(e.outputs()[2].priority, 190);
  e.outputRole = 'syncing';
  assert.deepEqual(e.outputs(), {});
});

// ---------- hits (chases) ----------
test('a hit chases the set over the look, then fades back to it when its run time is over', () => {
  const { e, log, adv } = make();
  e.fire('main', 'night', { fade: 0 });
  adv(10);
  const r = handleRossTalk(e, config.triggers, 'macro on STUDIO_A-HIT1'); // Sports FX, 20 s
  assert.equal(r.ok, true);
  adv(400);
  assert.equal(ch(e, 3, 1), 255);                      // step 1: cyc red full
  assert.equal(ch(e, 2, 1), Math.round(80 * 2.55));    // talent key stays at the night level
  adv(1000);
  assert.equal(ch(e, 3, 25), 255);                     // step 2: cyc blue
  assert.equal(e.state().spaces[0].chase.name, 'bigwin');
  adv(19000);
  assert.ok(log.some(x => x.type === 'chase-stop' && x.reason === 'run time over'));
  adv(2500);                                           // 2 s return fade
  assert.equal(e.space('main').look, 'night');
  assert.equal(ch(e, 3, 1), Math.round(20 * 2.55));
});

test('a looping hit runs until stopped, and a stop fades back to the look underneath', () => {
  const { e, adv } = make();
  e.fire('main', 'am', { fade: 0 });
  e.fireChase('main', 'series', { source: 'panel' });
  adv(120000);
  assert.equal(e.space('main').chase.name, 'series');
  e.stopChase('main', { source: 'panel' });
  adv(2500);
  assert.equal(e.space('main').chase, null);
  assert.equal(e.space('main').look, 'am');
  assert.equal(ch(e, 3, 1), Math.round(70 * 2.55));
});

test('hits obey on-air lockout and the work light; a look fired during a hit ends it', () => {
  const { e, log } = make();
  e.fire('main', 'am', { fade: 0 });
  e.setOnAir('main', true);
  assert.equal(e.fireChase('main', 'flash', { source: 'panel' }).refused, 'on-air lockout');
  assert.equal(e.fireChase('main', 'flash', { source: 'companion' }).refused, 'on-air lockout');
  assert.equal(handleClosure(e, config.triggers, 5, 'close').ok, true);    // the control room may
  assert.equal(e.stopChase('main', { source: 'panel' }).refused, 'on-air lockout');
  e.panic('main');
  assert.equal(e.space('main').chase, null);
  assert.ok(log.some(x => x.type === 'panic' && x.chasesStopped));
  assert.equal(e.fireChase('main', 'flash', { source: 'rosstalk' }).refused, 'work light');
  e.release('main');
  e.fireChase('main', 'series', { source: 'rosstalk' });
  e.fire('main', 'night', { source: 'rosstalk' });
  assert.equal(e.space('main').chase, null);
  assert.ok(log.some(x => x.type === 'chase-stop' && /look night/.test(x.reason)));
});

test('a hit survives a state snapshot: the copy that imports it carries on in step', () => {
  const a = make(), b = make();
  a.e.fire('main', 'night', { fade: 0 });
  a.e.fireChase('main', 'superbowl', { source: 'rosstalk' });
  a.adv(1600);
  b.e.importState(a.e.exportState({ withLooks: true }));
  for (let i = 0; i < 40; i++) { a.adv(100); b.adv(100); }
  assert.equal(b.e.space('main').chase.step, a.e.space('main').chase.step);
  assert.deepEqual([...b.e.outputs()[3].data], [...a.e.outputs()[3].data]);
  for (let i = 0; i < 300; i++) { a.adv(100); b.adv(100); }   // past the 30 s run time
  assert.equal(a.e.space('main').chase, null);
  assert.equal(b.e.space('main').chase, null);
  assert.equal(b.e.space('main').look, 'night');
});

test('linked spaces follow each other', () => {
  const { e } = make();
  e.setLink('flashcam1', 'flashcam2');
  e.fire('flashcam1', 'on', { fade: 0 });
  assert.equal(e.space('flashcam2').look, 'on');
});
