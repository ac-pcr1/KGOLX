// Layered Studio (latest takes precedence), live preview and deleting recorded looks.
// rust/tests/layers.rs runs the same checks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Engine } from '../src/engine.js';

const config = JSON.parse(fs.readFileSync(new URL('./fixtures/layers-station.json', import.meta.url)));
function make() {
  let t = 1_000_000;
  const e = new Engine(structuredClone(config), { now: () => t });
  return { e, adv: ms => { t += ms; e.tick(); }, ch: c => e.outputs()[1].data[c - 1], st: () => e.state().spaces[0] };
}
const v = pct => Math.round(pct * 2.55);

test('a talent look with "then" fires its scenic look on top', () => {
  const { e, adv, ch, st } = make();
  e.fire('main', 'am'); adv(10);
  assert.deepEqual(st().stack, ['am', 'set_am']);
  assert.equal(st().lookLabel, 'Morning + Morning Set');
  assert.equal(ch(1), v(80));
  assert.equal(ch(5), v(80)); // the set look wins the set channels
  assert.equal(ch(9), v(20)); // talent-only address stays
});

test('a scenic look changes only the addresses it names', () => {
  const { e, adv, ch, st } = make();
  e.fire('main', 'night'); e.fire('main', 'atg'); adv(10);
  assert.deepEqual(st().stack, ['night', 'atg']);
  assert.equal(ch(1), v(60));
  assert.equal(ch(5), v(100));
  assert.equal(ch(7), v(100));
  e.fire('main', 'couch'); adv(10);
  assert.equal(ch(3), v(40));
  assert.equal(ch(5), v(100));
  e.fire('main', 'night'); adv(10); // a base look clears the stack
  assert.deepEqual(st().stack, ['night']);
  assert.equal(ch(3), 0);
  assert.equal(ch(7), 0);
  e.fire('main', 'off'); adv(10);
  assert.deepEqual(st().stack, ['off']);
  assert.equal(ch(1), 0);
});

test('preview shows the edit live, and firing a look ends it', () => {
  const { e, adv, ch, st } = make();
  e.fire('main', 'night'); adv(10);
  assert.equal(e.setPreview('main', { channels: { '1/1': 25 } }, { fade: 0 }).ok, true);
  adv(10);
  assert.equal(st().preview, true);
  assert.equal(ch(1), v(25));
  assert.equal(ch(2), 0);
  e.fire('main', 'night'); adv(10);
  assert.equal(st().preview, false);
  assert.equal(ch(1), v(60));
});

test('preview is refused on air without the override', () => {
  const { e } = make();
  e.setOnAir('main', true);
  assert.equal(e.setPreview('main', { channels: { '1/1': 25 } }, { source: 'panel' }).refused, 'on-air lockout');
  assert.equal(e.setPreview('main', { channels: { '1/1': 25 } }, { source: 'panel', override: true }).ok, true);
});

test('recorded looks keep their layer and can be deleted; station looks cannot', () => {
  const { e, st } = make();
  e.saveLook('main', 'promo2', { label: 'Promo 2', layer: 'talent', channels: { '1/4': 30 } });
  assert.equal(e.lookDef('main', 'promo2').layer, 'talent');
  assert.equal(st().looks.find(l => l.name === 'promo2').recorded, true);
  assert.equal(st().looks.find(l => l.name === 'am').recorded, false);
  e.fire('main', 'promo2');
  assert.throws(() => e.deleteLook('main', 'promo2'), /live/);
  e.fire('main', 'night');
  assert.equal(e.deleteLook('main', 'promo2').ok, true);
  assert.equal(e.lookDef('main', 'promo2'), null);
  assert.throws(() => e.deleteLook('main', 'am'), /station file/);
});

test('the stack and preview travel in the state snapshot', () => {
  const a = make(), b = make();
  a.e.fire('main', 'am'); a.adv(10);
  a.e.setPreview('main', { channels: { '1/2': 33 } }, { fade: 0 }); a.adv(10);
  b.e.importState(a.e.exportState());
  assert.deepEqual(b.st().stack, ['am', 'set_am']);
  assert.equal(b.st().preview, true);
  b.e.fire('main', 'atg'); b.adv(10);
  assert.equal(b.ch(5), v(100));
  assert.equal(b.ch(1), v(80));
});
