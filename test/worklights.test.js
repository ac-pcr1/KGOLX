// Work lights default to off in every look (AC, Dec 3: they come up only once the broadcast day is over).
// The KGO Studio holds its work light group at zero unless the work look is up or the work light is on.
// rust/tests/layers.rs runs the same checks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Engine } from '../src/engine.js';

const kgo = JSON.parse(fs.readFileSync(new URL('../stations/kgo/station.json', import.meta.url)));
const WL = [17, 33, 330]; // universe 1: the Eos Work Lights group (69)
function make() {
  let t = 1_000_000;
  const e = new Engine(structuredClone(kgo), { now: () => t });
  return { e, adv: ms => { t += ms; e.tick(); }, wl: () => WL.map(c => e.outputs()[1].data[c - 1]) };
}

test('the KGO Studio holds work lights off in looks whose Eos cue has them up', () => {
  const main = kgo.spaces.find(s => s.id === 'main');
  assert.deepEqual(main.workLights, { group: 'work_lights', inLooks: 'off' });
  assert.ok(main.looks.am.channels['1/33'] > 0, 'the recorded am look keeps its Eos work light level');
  const { e, adv, wl } = make();
  e.fire('main', 'am'); adv(20000);
  assert.deepEqual(wl(), [0, 0, 0]);
  assert.equal(e.groupLevels().main.groups.work_lights, 0);
});

test('the work look adds work lights over what is up, and the next base look takes them out', () => {
  const { e, adv, wl } = make();
  e.fire('main', 'night'); adv(20000);
  const before = e.outputs()[2].data.slice();
  e.fire('main', 'work'); adv(1000);
  assert.deepEqual(wl(), [255, 255, 255]);
  assert.deepEqual([...e.outputs()[2].data], [...before], 'talent light stays as it was');
  e.fire('main', 'am'); adv(20000);
  assert.deepEqual(wl(), [0, 0, 0]);
});

test('the WORK LIGHT button brings the work lights up, and they go back off on release', () => {
  const { e, adv, wl } = make();
  e.fire('main', 'midday'); adv(20000);
  e.panic('main'); adv(1000);
  assert.deepEqual(wl(), [255, 255, 255]);
  e.release('main'); adv(20000);
  assert.deepEqual(wl(), [0, 0, 0]);
});
