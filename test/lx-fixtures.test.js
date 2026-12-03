// The fixture decoder KGO 3D uses on the live feed: patch + universes -> intensity and colour per Eos channel.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
// a classic browser script: load it the way a page does
const LXF = (() => { const root = {}; new Function('self', 'module', fs.readFileSync(new URL('../public/lx-fixtures.js', import.meta.url), 'utf8'))(root, undefined); return root.KGOLXFixtures; })();

const patch = { spaces: { main: {
  fixtures: [[1, 'dim', 1, 1, 'Key'], [2, 'rgb', 1, 2, 'Cyc'], [3, 'cwww', 1, 5, 'Panel'], [4, 'hsi', 1, 7, 'Lustr'], [5, 'ct', 1, 14, 'Bicolor'], [6, 'none', 1, 20, 'Fan']],
  fixtureTypes: {
    dim: { model: 'Dim', footprint: 1, params: [['Intens', 1, 1, 1]] },
    rgb: { model: 'RGB', footprint: 3, params: [['Red', 1, 1, 3], ['Green', 2, 1, 3], ['Blue', 3, 1, 3]] },
    cwww: { model: 'CWWW', footprint: 2, params: [['Cool_White', 1, 1, 3], ['Warm_White', 2, 1, 3]] },
    hsi: { model: 'HSI', footprint: 7, params: [['Hue', 1, 2, 3, 2], ['Saturation', 3, 1, 3], ['Intens', 4, 1, 1]] },
    ct: { model: 'Bi', footprint: 2, params: [['Intens', 1, 1, 1], ['Color_Temperature', 2, 1, 3]] },
    none: { model: 'Fan', footprint: 1, params: [['Cooling_Fan', 1, 1, 3]] },
  } } } };

test('intensity, RGB, cool/warm, HSI and colour temperature decode by channel', () => {
  const u = new Uint8Array(512);
  u[0] = 255;                              // ch 1 full
  u[1] = 128; u[2] = 64; u[3] = 0;         // ch 2 RGB at half: intensity 50, colour scaled to red 100
  u[4] = 255; u[5] = 0;                    // ch 3 all cool
  u[6] = 0x80; u[7] = 0x00; u[8] = 255; u[9] = 51; // ch 4 hue ~180, sat 100, intensity 20
  u[13] = 255; u[14] = 0;                  // ch 5 full at the warm end
  const lx = LXF.create(patch);
  const st = lx.decode({ 1: { data: Buffer.from(u).toString('base64') } }).main;
  assert.deepEqual(st['1'], { intens: 100 });
  assert.equal(st['2'].intens, 50.2); assert.equal(st['2'].red, 100); assert.equal(st['2'].green, 50); assert.equal(st['2'].blue, 0);
  assert.deepEqual(st['3'], { cct: 5600, intens: 100 });
  assert.equal(Math.round(st['4'].hue), 180); assert.equal(st['4'].sat, 100); assert.equal(st['4'].intens, 20);
  assert.deepEqual(st['5'], { cct: 2700, intens: 100 });
  assert.equal(st['6'], undefined, 'a fixture with nothing to show is left out');
  assert.deepEqual(lx.channels().main.map(f => f.ch), ['1', '2', '3', '4', '5']);
});
