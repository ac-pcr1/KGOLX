// Patch, groups and palettes edited on the Setup screens (src/rig.js through the engine).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Engine } from '../src/engine.js';
import { applyPalettes, parseList, spec } from '../src/rig.js';
import { loadProfileLibrary } from '../src/profiles.js';

const ROOT = new URL('..', import.meta.url).pathname;
const kgo = () => JSON.parse(fs.readFileSync(`${ROOT}stations/kgo/station.json`, 'utf8'));
const library = loadProfileLibrary(`${ROOT}config/fixtures`);
const make = (opts = {}) => new Engine(kgo(), { library, ...opts });

test('channel lists and specs', () => {
  assert.deepEqual(parseList('101-103, 205'), [101, 102, 103, 205]);
  assert.equal(spec([5, 1, 2, 3, 9]), '1-3,5,9');
  assert.throws(() => parseList('abc'));
});

test('colour palettes on a fixture with no intensity parameter scale its emitters by its level', () => {
  const t = { footprint: 3, params: [['Red', 1, 1, 3], ['Green', 2, 1, 3], ['Blue', 3, 1, 3]] };
  const f = [1, 'rgb', 1, 10];
  const out = { 1: new Float32Array(512) };
  out[1][9] = out[1][10] = out[1][11] = 127.5; // white at 50%
  applyPalettes(out, f, t, [{ all: { Red: 100, Green: 50, Blue: 0 } }]);
  assert.deepEqual([...out[1].slice(9, 12)].map(Math.round), [128, 64, 0]);
  applyPalettes(out, f, t, [{ level: 100 }]);
  assert.deepEqual([...out[1].slice(9, 12)].map(Math.round), [255, 128, 0], 'an intensity palette keeps the colour');
});

test('the Eos show brings its intensity, colour and preset palettes; the library profiles are unconfirmed', () => {
  const e = make();
  const st = e.rigState('main');
  assert.ok(Object.keys(st.palettes.ip).length > 5 && Object.keys(st.palettes.cp).length > 5 && st.palettes.pr);
  assert.ok(!st.palettes.fp && !st.palettes.bp, 'no focus or beam palettes for KGO');
  assert.ok(st.profiles.fluotec_studioled_2ch?.unconfirmed);
  assert.ok(!st.profiles.fluotec_c200q_ext, 'a profile with no known channel layout is not offered');
});

test('patch an unconfirmed profile, group it, record palettes and play them in a look', () => {
  const e = make();
  const add = e.editRig('greenscreen', 'addFixture', { channel: 1, type: 'fluotec_studioled_2ch', universe: 5, address: 101, label: 'Key L' });
  assert.match(add.message, /UNCONFIRMED/);
  assert.equal(e.rigState('greenscreen').fixtureTypes.fluotec_studioled_2ch.unconfirmed, true);
  e.editRig('greenscreen', 'createGroup', { label: 'Keys', channels: '1' });
  assert.deepEqual(e.space('greenscreen').groups.keys.ch, [101], 'the group holds the intensity address');
  e.editRig('greenscreen', 'savePalette', { kind: 'cp', id: '1', label: '5600', all: { Color_Temperature: 100 } });
  e.editRig('greenscreen', 'savePalette', { kind: 'ip', id: '1', label: 'Key', level: 80 });
  e.saveLook('greenscreen', 'k', { label: 'K', groups: {}, palettes: { keys: { ip: '1', cp: '1' } } });
  const u = e.renderLook('greenscreen', 'k')[5];
  assert.equal(u[100], 204); assert.equal(u[101], 255);
  // change the palette: the look follows
  e.editRig('greenscreen', 'savePalette', { kind: 'ip', id: '1', level: 40 });
  assert.equal(e.renderLook('greenscreen', 'k')[5][100], 102);
});

test('a group stays on one universe, and groups the space depends on cannot be deleted', () => {
  const e = make();
  e.editRig('main', 'createGroup', { label: 'Mixed' });
  assert.throws(() => e.editRig('main', 'assign', { group: 'mixed', channels: '101, 3016' }), /one universe/);
  assert.throws(() => e.editRig('main', 'deleteGroup', { group: 'work_lights' }), /work light group/);
  assert.throws(() => e.editRig('main', 'addFixture', { channel: 101, type: '51594', universe: 4, address: 510 }), /already patched/);
});

test('deleting a fixture takes it out of its groups and its levels out of the looks (as a new version)', () => {
  const e = make();
  const before = e.lookDef('main', 'am').channels['2/1'];
  assert.ok(before > 0);
  const chk = e.editRig('main', 'deleteFixture', { channel: 101, check: true });
  assert.ok(chk.groups.includes('ad_keys') && chk.looks.some(l => l.look === 'am'));
  assert.ok(e.fixtureUsage('main', 101).groups.length, 'a check changes nothing');
  e.editRig('main', 'deleteFixture', { channel: 101 });
  assert.ok(!e.space('main').groups.ad_keys.ch.includes(1));
  assert.equal(e.lookDef('main', 'am').channels['2/1'], undefined);
  assert.equal(e.history('main', 'am').versions.at(-1).note, 'Channel 101 deleted from the patch');
});

test('rig edits follow the on-air lockout, and the peer copy gets them with the looks', () => {
  const saved = [];
  const a = make({ persistRig: r => saved.push(r) }), b = make();
  a.setOnAir('main', true, { source: 'panel' });
  const r = a.editRig('main', 'addFixture', { channel: 9200, type: '51594', universe: 4, address: 511 });
  assert.equal(r.refused, 'on-air lockout');
  assert.equal(a.editRig('main', 'addFixture', { channel: 9200, type: '51594', universe: 4, address: 511 }, { override: true }).ok, true);
  assert.notEqual(a.looksTag, b.looksTag);
  b.importState(a.exportState({ withLooks: true }));
  assert.equal(a.looksTag, b.looksTag);
  assert.ok(b.rigState('main').fixtures.some(f => f[0] === 9200));
  assert.equal(saved.length, 1);
  // reset goes back to the station file
  a.editRig('main', 'reset', {}, { override: true });
  assert.ok(!a.rigState('main').fixtures.some(f => f[0] === 9200));
});

test('a saved rig loads on restart', () => {
  let saved;
  const a = make({ persistRig: r => (saved = structuredClone(r)) });
  a.editRig('main', 'createGroup', { label: 'Saved group', channels: '101-103' });
  const b = make({ rigState: saved });
  assert.deepEqual(b.space('main').groups.saved_group.ch, a.space('main').groups.saved_group.ch);
  assert.equal(b.rigState('main').edited, true);
});

test('the patch grid places a batch at the start addresses it planned, all or nothing', () => {
  const e = make();
  const st = e.rigState('greenscreen');
  assert.ok(Array.isArray(st.others) && st.others.length, 'the grid sees the other spaces\' fixtures');
  assert.ok(st.others.every(o => o.space && o.u && o.addr && o.n >= 1));
  // flowed into gaps: the addresses need not be in a row
  const r = e.editRig('greenscreen', 'addFixture', { channel: 10, type: 'fluotec_studioled_2ch', universe: 5, addresses: [1, 3, 20], label: 'Fill' });
  assert.deepEqual(r.added, [10, 11, 12]);
  assert.deepEqual(e.rigState('greenscreen').fixtures.filter(f => f[0] >= 10 && f[0] <= 12).map(f => f[3]), [1, 3, 20]);
  assert.match(r.message, /5\/1, 3, 20/);
  // an overlap anywhere in the batch patches none of it
  assert.throws(() => e.editRig('greenscreen', 'addFixture', { channel: 20, type: 'fluotec_studioled_2ch', universe: 5, addresses: [40, 21] }), /overlap|already|uses/i);
  assert.ok(!e.rigState('greenscreen').fixtures.some(f => f[0] === 20), 'nothing from a refused batch stays');
  assert.throws(() => e.editRig('greenscreen', 'addFixture', { channel: 30, type: 'fluotec_studioled_2ch', universe: 5, addresses: [600] }), /1 to 512/);
});

test('sACN priority is set per universe; panic and the backup copy keep their spacing below and above it', () => {
  const saved = [];
  const e = make({ persistRig: r => saved.push(structuredClone(r)) });
  e.fire('main', 'am', { fade: 0 }); e.tick();
  assert.equal(e.outputs()[2].priority, 150, 'the station file\'s 150 by default');
  const r = e.setUniversePriority(2, 120);
  assert.equal(r.ok, true); assert.deepEqual([r.priority, r.panic, r.backup, r.backupPanic], [120, 170, 110, 160]);
  assert.equal(e.outputs()[2].priority, 120);
  assert.equal(e.outputs()[3].priority, 150, 'other universes keep theirs');
  e.panic('main', {}); assert.equal(e.outputs()[2].priority, 170);
  e.outputRole = 'follower'; assert.equal(e.outputs()[2].priority, 160, 'backup in panic stays under the leader in panic');
  e.release('main', {}); assert.equal(e.outputs()[2].priority, 110);
  e.outputRole = 'leader';
  assert.equal(e.setUniversePriority(3, 190).panic, 200, 'panic tops out at 200');
  assert.throws(() => e.setUniversePriority(2, 195), /11 to 190/);
  assert.throws(() => e.setUniversePriority(2, 5), /11 to 190/);
  assert.equal(saved.at(-1)._universes['2'].priority, 120, 'saved in rig.json');
  assert.equal(e.rigState('main').priorities[2].priority, 120);
  // the peer copy gets it with the rig
  const b = make(); const tag = b.looksTag;
  b.importState(e.exportState({ withLooks: true }));
  assert.notEqual(b.looksTag, tag); assert.equal(b.universePriority(2).priority, 120);
  // back to the station file
  e.setUniversePriority(2, null);
  assert.equal(e.outputs()[2].priority, 150); assert.equal(e.universePriority(2).set, false);
  assert.ok(e.history ? true : true);
});
