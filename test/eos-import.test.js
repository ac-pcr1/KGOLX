// The Eos ASCII importer: parsing, tracking, palettes, layering, 16-bit, hits, and the real KGO show if it's here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseShow, makeRenderer, buildSpace, spec, toChannels } from '../tools/eos-import.js';
import { checkStation } from '../src/station.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mini = parseShow(fs.readFileSync(path.join(ROOT, 'test/fixtures/mini-show.asc'), 'utf8'));
const dmx = (ids) => makeRenderer(mini).cue(ids).dmx;

test('parses the patch, personalities, palettes, presets, groups, cues and effects', () => {
  assert.equal(mini.title, 'Mini Show');
  assert.equal(Object.keys(mini.patch).length, 6);
  assert.equal(mini.patch[2].proportion, 0.5);
  assert.equal(mini.patch[3].addr, 0);
  assert.equal(mini.personalities[2].virtualInt, true);
  assert.deepEqual(mini.groups[1].chans, [101, 102]);
  assert.equal(mini.lists[1].cues.length, 3);
  assert.equal(mini.lists[1].cues[1].label, 'Night');
  assert.deepEqual(mini.lists[1].cues[1].moved, [2, 201]);
  assert.equal(mini.effects[9].steps.length, 2);
  assert.equal(mini.palettes.CP[6].typeChans[0], 101);
});

test('a cue renders to DMX: dimmers, proportion, virtual intensity, 16-bit', () => {
  const d = dmx('1/1');
  assert.equal(d.get('1/1'), 255);
  assert.equal(d.get('1/2'), 128, 'house 2 is patched at 50%');
  assert.equal(d.get('2/1'), 255);
  assert.equal(d.get('2/5'), 128, 'key R at half: its RGB emitters are scaled');
  assert.equal(d.get('2/4'), 100, 'colour temperature is not scaled by intensity');
  assert.equal(d.get('3/2'), 1000 >> 8);
  assert.equal(d.get('3/3'), 1000 & 255);
  assert.ok(!d.has('1/3'), 'an unpatched channel sends nothing');
});

test('parameters track through the list; palettes, by-type palettes and presets resolve', () => {
  const d = dmx('1/2');
  assert.equal(d.get('1/2'), 0);
  assert.deepEqual([d.get('2/1'), d.get('2/2'), d.get('2/3')], [255, 255, 255], 'red from palette 5, green and blue tracked');
  assert.equal(d.get('2/4'), 200, 'colour temperature from preset 7');
  assert.deepEqual([d.get('2/5'), d.get('2/6'), d.get('2/7')], [0, 0, 255], 'key R takes the by-type blue palette');
  const d3 = dmx('1/3');
  assert.equal(d3.get('2/4'), 200, 'still tracking in cue 3');
  assert.equal(d3.get('2/1'), 0, 'key L is out in cue 3');
  assert.equal(d3.get('3/2'), 1000 >> 8, 'the mover keeps its tracked position');
});

test('layered cues: the later list takes only the channels it holds', () => {
  const d = dmx(['1/1', '2/1']);
  assert.deepEqual([d.get('2/1'), d.get('2/2'), d.get('2/3')], [0, 0, 64], 'key L from the overlay');
  assert.equal(d.get('2/5'), 128, 'key R stays from the base');
  assert.equal(d.get('1/1'), 255);
});

test('spec and toChannels compact and round-trip', () => {
  assert.equal(spec([5, 1, 2, 3, 9, 10]), '1-3,5,9-10');
  const m = new Map([['1/1', 255], ['1/2', 128], ['1/3', 0]]);
  assert.deepEqual(toChannels(m), { '1/1': 100, '1/2': 50.2 });
  assert.equal(Math.round(50.2 * 2.55), 128);
});

const map = {
  station: 'mini', space: 'main', universes: { 1: 'House', 2: 'Talent', 3: 'Set', 4: 'Overflow' },
  dayparts: ['am', 'night'], specials: ['colour'],
  looks: { am: { cue: '1/1' }, night: { cue: '1/2', label: 'Night' }, colour: { cue: ['1/1', '2/1'] }, work: { groups: { house: 100 } } },
  hits: { team: { label: 'Team', kind: 'palettes', effect: '9', base: '1/1', runSec: 10 } },
};

test('buildSpace makes a valid KGOLX space, a hit and a report', () => {
  const { space, report } = buildSpace(mini, map, { id: 'main', name: 'Studio', kind: 'show', priority: 150 });
  assert.deepEqual(Object.keys(space.universes), ['1', '2', '3', '4']);
  assert.deepEqual(space.groups.keys, { u: 2, ch: '1-3,5-7', eos: 1, label: 'Keys' });
  assert.equal(space.groups.house.ch, '1-2');
  assert.equal(space.looks.am.fade, 3);
  assert.equal(space.looks.night.channels['2/4'], 78.4);
  assert.deepEqual(space.hits, ['team']);
  assert.equal(space.chases.team.steps.length, 2);
  assert.equal(space.chases.team.steps[0].channels['2/2'], 50.2, 'amber green on key L at full');
  assert.equal(space.chases.team.steps[1].fade, 1);
  assert.ok(report.notes.some(n => /Universe 4/.test(n)));
  assert.ok(report.skipped.some(s => /List 1.*1 cue with no label/.test(s)));
  assert.ok(report.unclear.some(u => u.id === '2/1' && u.label === 'Set colour') === false, 'a mapped overlay cue is not listed as unclear');
  const station = { station: { id: 'mini', name: 'Mini' }, controller: { name: 'X' }, spaces: [space], triggers: {} };
  assert.deepEqual(checkStation(station).errors, []);
});

const REAL = process.env.KGO_SHOW || '';
test('the real KGO show imports into the KGO station file the same way it was written', { skip: !(REAL && fs.existsSync(REAL)) && 'set KGO_SHOW to the KGO show export to run this' }, () => {
  const show = parseShow(fs.readFileSync(REAL, 'utf8'));
  assert.equal(show.title, 'KGO Studio 022024');
  const kgoMap = JSON.parse(fs.readFileSync(path.join(ROOT, 'config/eos/kgo.map.json'), 'utf8'));
  kgoMap._path = 'config/eos/kgo.map.json';
  const station = JSON.parse(fs.readFileSync(path.join(ROOT, 'config/stations/kgo.json'), 'utf8'));
  const { space } = buildSpace(show, kgoMap, station.spaces[0]);
  assert.deepEqual(space.looks, station.spaces[0].looks, 'rerun the importer: config/stations/kgo.json is out of date');
  assert.deepEqual(space.chases, station.spaces[0].chases);
  assert.equal(space.groups.ad_keys.u, 2);
});
