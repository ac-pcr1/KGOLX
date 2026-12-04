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

test('on-air edit lock: preview is refused even with an override, and going on air ends one', () => {
  const { e, adv, ch, st } = make();
  e.fire('main', 'am'); adv(5000);
  e.setPreview('main', { channels: { '1/1': 25 } }, { fade: 0 }); adv(10);
  assert.equal(ch(1), v(25));
  e.setOnAir('main', true); adv(1000);
  assert.equal(st().preview, false);
  assert.equal(ch(1), v(80));
  assert.equal(e.setPreview('main', { channels: { '1/1': 25 } }, { source: 'panel' }).refused, 'on-air edit lock');
  assert.equal(e.setPreview('main', { channels: { '1/1': 25 } }, { source: 'panel', override: true }).ok, false);
});

test('on-air edit lock: saving a live look holds the old version on output until it is fired', () => {
  const { e, adv, ch, st } = make();
  e.fire('main', 'am'); adv(5000);
  e.setOnAir('main', true);
  const def = structuredClone(e.lookDef('main', 'am'));
  def.channels = { ...(def.channels || {}), '1/1': 20 };
  const r = e.saveLook('main', 'am', def);
  assert.equal(r.held, true);
  adv(3000);
  assert.equal(ch(1), v(80));
  assert.deepEqual(st().held, [{ look: 'am', onOutput: 1, saved: 2 }]);
  // a held version survives a hand-over to the peer
  const b = make(); b.e.importState(e.exportState({ withLooks: true })); b.adv(10);
  assert.equal(b.st().held.length, 1);
  const f = e.fire('main', 'am', { source: 'rosstalk' });
  assert.equal(f.version, 2); assert.equal(typeof f.fade, 'number'); assert.equal(f.onAir, true);
  adv(5000);
  assert.equal(ch(1), v(20));
  assert.deepEqual(st().held, []);
  // off air, a save goes straight out as before
  e.setOnAir('main', false);
  def.channels['1/1'] = 30; e.saveLook('main', 'am', def); adv(3000);
  assert.equal(ch(1), v(30));
  const h = e.history('main', 'am');
  assert.equal(h.versions[0].version, 1); assert.equal(h.versions[0].v, 1); assert.equal(h.versions[0].by, 'config');
});

test('shared rundown: defaults to the dayparts, GO fires NEXT and moves on, rows can be set and cued', () => {
  const { e, st } = make();
  const rd = () => e.state().rundown;
  assert.deepEqual(rd().rows.map(r => r.look), (config.spaces[0].dayparts || []));
  assert.equal(rd().custom, false);
  const g = e.rundownGo({ source: 'panel' });
  assert.equal(g.ok, true); assert.equal(st().look, rd().rows[0].look); assert.equal(rd().next, 1);
  e.setRundown([{ space: 'main', look: 'am' }, { space: 'main', look: 'atg' }]);
  assert.equal(rd().custom, true);
  assert.throws(() => e.setRundown([{ space: 'main', look: 'nope' }]), /Unknown cue/);
  assert.equal(e.rundownCue({ row: 2 }).next, 2);
  e.setOnAir('main', true);
  assert.equal(e.rundownGo({ source: 'panel' }).refused, 'on-air lockout');
  assert.equal(rd().next, 1);
  assert.equal(e.rundownGo({ source: 'rundown' }).ok, true);
  assert.equal(st().look, 'atg'); assert.equal(rd().next, 0);
  assert.equal(e.rundownCue({ step: -1 }).next, 2);
  const b = make(); b.e.importState(e.exportState());
  assert.deepEqual(b.e.state().rundown.rows.map(r => r.look), ['am', 'atg']);
  e.setRundown(null); assert.equal(rd().custom, false);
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

test('playback priority: a higher-priority look keeps its addresses, HTP looks take the higher intensity', () => {
  const { e, adv, ch, st } = make();
  // atg at priority 8: couch and set_am fired later at the normal 5 can't take 5 and 7 from it.
  assert.equal(e.saveLook('main', 'atg', { ...e.lookDef('main', 'atg'), priority: 8 }).ok, true);
  assert.equal(e.lookDef('main', 'atg').priority, 8);
  e.fire('main', 'night'); e.fire('main', 'atg'); e.fire('main', 'set_am'); adv(10);
  assert.equal(ch(5), v(100)); // atg holds it
  assert.equal(ch(6), v(0));
  assert.equal(ch(1), v(60)); // night's own addresses are untouched
  // A higher look still wins over it; equal priority falls back to latest takes precedence.
  e.saveLook('main', 'couch', { ...e.lookDef('main', 'couch'), channels: { '1/3': 40, '1/5': 30 }, priority: 9 });
  e.fire('main', 'couch'); adv(10);
  assert.equal(ch(5), v(30));
  // A base look clears the stack, priorities and all.
  e.fire('main', 'night'); adv(10);
  assert.deepEqual(st().stack, ['night']);
  assert.equal(ch(5), 0);
  // HTP: set_am at the same priority as night merges intensity by the higher level.
  e.saveLook('main', 'set_am', { ...e.lookDef('main', 'set_am'), channels: { '1/1': 30, '1/5': 80 }, intensity: 'htp' });
  e.fire('main', 'set_am'); adv(10);
  assert.equal(ch(1), v(60)); // night's 60 beats set_am's 30
  assert.equal(ch(5), v(80));
  e.saveLook('main', 'set_am', { ...e.lookDef('main', 'set_am'), intensity: 'ltp' });
  e.fire('main', 'set_am'); adv(10);
  assert.equal(ch(1), v(30)); // latest takes precedence again
  assert.equal(e.lookDef('main', 'set_am').intensity, undefined); // the default isn't stored
  assert.throws(() => e.saveLook('main', 'atg', { ...e.lookDef('main', 'atg'), priority: 11 }), /1 to 10/);
  assert.throws(() => e.saveLook('main', 'atg', { ...e.lookDef('main', 'atg'), intensity: 'max' }), /ltp or htp/);
  // Previewing a look on its own applies the same rules to the looks it brings with it.
  e.saveLook('main', 'am', { ...e.lookDef('main', 'am'), priority: 7 });
  assert.equal(e.renderLook('main', 'am')[1][4], v(40)); // am at 7 keeps 5 from set_am at 5
});
