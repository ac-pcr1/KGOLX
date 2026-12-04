// Two copies of the controller, linked in memory, on one fake clock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Engine } from '../src/engine.js';
import { PeerNode } from '../src/peer.js';
import { execCommand } from '../src/commands.js';

const config = JSON.parse(fs.readFileSync(new URL('./fixtures/engine-station.json', import.meta.url)));

function rig(cfg = config) {
  const clock = { t: 1_000_000 };
  const now = () => clock.t;
  const copies = {};
  const link = from => ({
    async call(method, body) {
      const to = copies[from === 'A' ? 'B' : 'A'];
      if (!to || !to.alive || !copies[from].alive || rigState.cut) throw new Error('no answer');
      return structuredClone(to.peer[method](structuredClone(body)));
    },
  });
  const rigState = { cut: false };
  function start(name, persisted = null, own = cfg) {
    const log = [];
    const engine = new Engine(structuredClone(own), { now, onLog: x => log.push(x) });
    const l = link(name);
    const peer = new PeerNode({
      node: name, engine, now, persisted,
      exec: cmd => execCommand(engine, own.triggers, cmd),
      transport: { sync: b => l.call('handleSync', b), apply: b => l.call('handleApply', b), promote: b => l.call('handlePromote', b) },
    });
    copies[name] = { name, engine, peer, log, alive: true, outputs: [] };
    return copies[name];
  }
  // Advance time in 50 ms ticks; each live copy ticks its engine and polls every 200 ms.
  async function run(ms) {
    for (let i = 0; i < ms / 50; i++) {
      clock.t += 50;
      for (const c of Object.values(copies)) {
        if (!c.alive) continue;
        c.engine.tick();
        if (clock.t % 200 === 0) await c.peer.poll();
        else c.peer.evaluate();
        await Promise.resolve(); await Promise.resolve();
        c.outputs.push({ t: clock.t, role: c.peer.role, out: c.engine.outputs() });
      }
    }
  }
  const kill = name => { copies[name].alive = false; };
  // what the copy would have saved to data/state.json
  const saved = name => ({ term: copies[name].peer.term, state: copies[name].engine.exportState() });
  return { clock, copies, start, run, kill, saved, rigState };
}

const lvl = (c, u, ch) => c.engine.outputs()[u]?.data[ch - 1] ?? null;
const pri = (c, u) => c.engine.outputs()[u]?.priority ?? null;

test('two copies starting together: A leads, B follows and sends the same levels at 140', async () => {
  const r = rig();
  const A = r.start('A'), B = r.start('B');
  await r.run(600);
  assert.equal(A.peer.role, 'leader');
  assert.equal(B.peer.role, 'follower');
  await A.peer.submit({ op: 'fire', space: 'main', look: 'am', fade: 0, source: 'panel' });
  await r.run(400);
  assert.equal(pri(A, 2), 150);
  assert.equal(pri(B, 2), 140);
  assert.equal(lvl(B, 2, 1), lvl(A, 2, 1));
  assert.equal(lvl(B, 2, 1), Math.round(85 * 2.55));
});

test('the leader dies: the follower takes over within the failover time, mid-hit, and logs it', async () => {
  const r = rig();
  const A = r.start('A'), B = r.start('B');
  await r.run(600);
  await A.peer.submit({ op: 'fire', space: 'main', look: 'night', fade: 0, source: 'rosstalk' });
  await A.peer.submit({ op: 'chase', space: 'main', chase: 'series', source: 'rosstalk' });
  await r.run(1000);
  r.kill('A');
  const killedAt = r.clock.t;
  await r.run(1400);
  assert.equal(B.peer.role, 'follower', 'not before the failover time');
  await r.run(400);
  assert.equal(B.peer.role, 'leader');
  const took = B.log.find(x => x.type === 'takeover');
  assert.ok(took, 'takeover logged');
  assert.match(took.reason, /not answering/);
  assert.ok(new Date(took.t).getTime() - killedAt <= 1500 + 250);
  assert.equal(B.peer.term, 2);
  assert.equal(pri(B, 3), 150);
  assert.equal(B.engine.space('main').chase.name, 'series', 'the hit carries on');
  assert.equal(B.engine.space('main').chase.prevLook, 'night');
  // and the follower never sent a different look from the leader while both were up
  const both = B.outputs.filter(o => o.t < killedAt && o.role === 'follower');
  const lead = new Map(A.outputs.map(o => [o.t, o.out]));
  for (const o of both.slice(-10)) {
    const a = lead.get(o.t);
    if (!a) continue;
    for (const u of [2, 3]) for (let i = 0; i < 512; i++) assert.ok(Math.abs(a[u].data[i] - o.out[u].data[i]) <= 40, `u${u} ch${i + 1} drift`);
  }
});

test('the old leader comes back with stale state: it syncs, follows, and never sends its old look', async () => {
  const r = rig();
  r.start('A'); const B = r.start('B');
  await r.run(600);
  await r.copies.A.peer.submit({ op: 'fire', space: 'main', look: 'night', fade: 0, source: 'panel' });
  await r.run(400);
  const staleSave = r.saved('A');            // A's last saved state: night
  r.kill('A');
  await r.run(2000);
  assert.equal(B.peer.role, 'leader');
  await B.peer.submit({ op: 'fire', space: 'main', look: 'am', fade: 0, source: 'panel' });
  await r.run(200);
  const A2 = r.start('A', staleSave);        // restart with the stale state on disk
  await r.run(1500);
  assert.equal(A2.peer.role, 'follower');
  assert.equal(B.peer.role, 'leader', 'no automatic grab back');
  assert.equal(A2.engine.space('main').look, 'am');
  for (const o of A2.outputs) {
    if (o.role === 'syncing') assert.deepEqual(o.out, {}, 'silent while syncing');
    else for (const u of Object.keys(o.out)) assert.notEqual(o.out[u].priority, 150, 'never at leader priority');
  }
  const nightKey = Math.round(80 * 2.55), amKey = Math.round(85 * 2.55);
  assert.ok(!A2.outputs.some(o => o.out[2] && o.out[2].data[0] === nightKey), 'the stale night look never went out');
  assert.equal(lvl(A2, 2, 1), amKey);
});

test('a cue that arrives during the takeover is run once the follower leads', async () => {
  const r = rig();
  const A = r.start('A'), B = r.start('B');
  await r.run(600);
  await A.peer.submit({ op: 'fire', space: 'main', look: 'am', fade: 0, source: 'panel' });
  await r.run(400);
  r.kill('A');
  await r.run(700);
  // the switcher sends to both copies; only B is alive to hear it
  const res = await B.peer.submit({ op: 'rosstalk', text: 'macro on STUDIO_A-NIGHT', source: 'rosstalk', by: 'switcher', broadcast: true });
  assert.equal(res.pending, true);
  assert.equal(B.engine.space('main').look, 'am');
  await r.run(1200);
  assert.equal(B.peer.role, 'leader');
  assert.equal(B.engine.space('main').look, 'night');
  assert.ok(B.log.some(x => x.type === 'replay' && /STUDIO_A-NIGHT/.test(x.input)));
});

test('a cue both copies hear runs exactly once, even when the leader dies right after', async () => {
  const r = rig();
  const A = r.start('A'), B = r.start('B');
  await r.run(600);
  const cmd = { op: 'rosstalk', text: 'macro on STUDIO_A-HIT4', source: 'rosstalk', by: 'switcher', broadcast: true };
  await A.peer.submit(structuredClone(cmd));
  await B.peer.submit(structuredClone(cmd));
  await r.run(400);                           // B sees A ran it
  assert.equal(B.peer.pending.length, 0);
  r.kill('A');
  await r.run(2000);
  assert.equal(B.peer.role, 'leader');
  const runs = [...A.log, ...B.log].filter(x => x.type === 'chase' && x.chase === 'flash');
  assert.equal(runs.length, 1);
  assert.ok(!B.log.some(x => x.type === 'replay'));
});

test('a cue only the follower heard is forwarded to the leader, once', async () => {
  const r = rig();
  const A = r.start('A'), B = r.start('B');
  await r.run(600);
  await B.peer.submit({ op: 'closure', n: 2, state: 'close', source: 'closure', by: 'gpi box', broadcast: true });
  await r.run(1400);
  assert.equal(A.engine.space('flashcam1').look, 'on');
  assert.equal(B.engine.space('flashcam1').look, 'on');
  assert.equal(A.log.filter(x => x.type === 'fire' && x.space === 'flashcam1').length, 1);
});

test('panel commands sent to the follower are run by the leader', async () => {
  const r = rig();
  const A = r.start('A'), B = r.start('B');
  await r.run(600);
  const res = await B.peer.submit({ op: 'chase', space: 'main', chase: 'bigwin', source: 'panel', by: 'director' });
  assert.equal(res.ok, true);
  assert.equal(A.engine.space('main').chase.name, 'bigwin');
  await r.run(400);
  assert.equal(B.engine.space('main').chase.name, 'bigwin');
  assert.ok(A.log.some(x => x.type === 'chase' && x.by === 'director'));
});

test('after a network split both lead; when it heals the higher term keeps the lead', async () => {
  const r = rig();
  const A = r.start('A'), B = r.start('B');
  await r.run(600);
  r.rigState.cut = true;
  await r.run(2000);
  assert.equal(A.peer.role, 'leader');
  assert.equal(B.peer.role, 'leader');       // B took over at term 2
  await B.peer.submit({ op: 'fire', space: 'main', look: 'pm', fade: 0, source: 'panel' });
  r.rigState.cut = false;
  await r.run(800);
  assert.equal(B.peer.role, 'leader');
  assert.equal(A.peer.role, 'follower');
  assert.equal(A.engine.space('main').look, 'pm');
  assert.ok(A.log.some(x => x.type === 'role' && /keeps the lead/.test(x.reason)));
});

test('a planned handover moves the lead with no gap', async () => {
  const r = rig();
  const A = r.start('A'), B = r.start('B');
  await r.run(600);
  await A.peer.submit({ op: 'fire', space: 'main', look: 'midday', fade: 0, source: 'panel' });
  await r.run(400);
  const h = await A.peer.handover('engineer');
  assert.equal(h.ok, true);
  assert.equal(B.peer.role, 'leader');
  assert.equal(A.peer.role, 'follower');
  await r.run(600);
  assert.equal(B.peer.role, 'leader');
  assert.equal(B.engine.space('main').look, 'midday');
  assert.ok(B.log.some(x => x.type === 'takeover' && /handed over by A/.test(x.reason)));
});

test('a copy that starts with no peer answering leads after the grace time with its saved look', async () => {
  const r = rig();
  const save = { term: 4, state: (() => { const e = new Engine(structuredClone(config), { now: () => 0 }); e.fire('main', 'night', { fade: 0 }); return e.exportState(); })() };
  const B = r.start('B', save);
  await r.run(2500);
  assert.equal(B.peer.role, 'syncing');
  assert.deepEqual(B.engine.outputs(), {});
  await r.run(1000);
  assert.equal(B.peer.role, 'leader');
  assert.equal(B.peer.term, 5);
  assert.equal(B.engine.space('main').look, 'night');
  assert.equal(lvl(B, 2, 1), Math.round(80 * 2.55));
});

// ---------- station profiles ----------
const kfsn = JSON.parse(fs.readFileSync(new URL('../stations/kfsn/station.json', import.meta.url)));

test('KFSN: two copies fail over the same way, mid-hit, with KFSN universes', async () => {
  const r = rig(kfsn);
  const A = r.start('A'), B = r.start('B');
  await r.run(600);
  assert.equal(A.peer.role, 'leader');
  assert.equal(B.peer.role, 'follower');
  await A.peer.submit({ op: 'rosstalk', text: 'macro on KFSN-NIGHT', source: 'rosstalk', by: 'switcher' });
  await A.peer.submit({ op: 'rosstalk', text: 'macro on KFSN-FLASHCAM-ON', source: 'rosstalk', by: 'switcher' });
  await A.peer.submit({ op: 'rosstalk', text: 'macro on KFSN-HIT1', source: 'rosstalk', by: 'switcher' });
  await r.run(600);
  assert.equal(B.engine.spaces.get('main').chase?.name, 'bigwin');
  assert.equal(pri(B, 3), 140);
  r.kill('A');
  await r.run(2000);
  assert.equal(B.peer.role, 'leader');
  assert.equal(pri(B, 1), 150);
  assert.equal(B.engine.spaces.get('main').chase?.name, 'bigwin', 'the hit carries on through the takeover');
  assert.ok(lvl(B, 3, 1) > 0, 'FlashCam stays on');
  await r.run(19000);
  assert.equal(B.engine.spaces.get('main').chase, null);
  assert.equal(B.engine.spaces.get('main').look, 'night', 'and returns to the look underneath');
});

test('a copy for another station is not taken as the peer', async () => {
  const r = rig(config);
  const A = r.start('A', null, config), B = r.start('B', null, kfsn);
  await r.run(4000);
  assert.equal(A.peer.role, 'leader');
  assert.equal(B.peer.role, 'leader', 'each leads its own station alone');
  assert.match(A.peer.status().peer.error, /kfsn station file, not kgo/);
  assert.equal(B.engine.spaces.has('greenscreen'), false, 'no KGO state was copied into KFSN');
});
