// In-browser backend for the demo build: the real engine runs in the page, no server needed.
// Mirrors the server's HTTP routes the panel uses, and pushes the same WebSocket messages.
import { Engine } from './engine.js';
import { simulationStart } from './station.js';

export function createDemoBackend(config, library = {}, brand = {}) {
  const listeners = [];
  const log = [];
  const emit = m => listeners.forEach(f => f(m));
  const engine = new Engine(config, { logoUrl: brand.logo || null, onLog: e => { log.push(e); if (log.length > 300) log.shift(); emit({ type: 'event', event: e }); dirty = true; }, onChange: () => { dirty = true; }, library, onRig: space => emit({ type: 'rig', space, tag: engine.looksTag }) });
  let dirty = true;
  const peerStatus = { node: 'A', role: 'leader', standalone: true, takeovers: 0, pending: 0, peer: null };
  simulationStart(engine, config);
  engine.log('system', { message: `Demo: the ${engine.station.name} controller is running inside this page with simulated studios` });

  const levelsMsg = () => {
    const lv = engine.groupLevels();
    for (const S of engine.spaces.values()) Object.assign(lv[S.id], { look: S.look, onAir: S.onAir, fading: S.fading, chase: S.chase ? S.chase.name : null });
    return { type: 'levels', t: Date.now(), spaces: lv };
  };
  let lastL = 0, lastS = 0;
  setInterval(() => {
    const ch = engine.tick(), now = Date.now();
    if (ch && now - lastL > 50 || now - lastL > 1000) { lastL = now; emit(levelsMsg()); }
    if (dirty && now - lastS > 200 || now - lastS > 1000) { lastS = now; dirty = false; emit({ type: 'state', state: stateMsg() }); }
  }, 25);
  function stateMsg() { return { ...engine.state(), node: 'A', peer: peerStatus }; }

  const P = (b, k = 'by') => ({ by: b[k] || 'panel', source: 'panel', override: !!b.override });
  const routes = [
    ['GET', /^\/api\/health$/, () => ({ demo: true, station: engine.station, peer: peerStatus, rosstalk: { listening: true, clients: 0 }, sacnOut: { disabled: true }, sacnIn: { sources: [] }, wsClients: [] })],
    ['GET', /^\/api\/log/, () => log.slice(-150)],
    ['GET', /^\/api\/looks\/([^/]+)\/([^/]+)\/history$/, (b, m) => engine.history(m[1], m[2])],
    ['GET', /^\/api\/looks\/([^/]+)\/([^/]+)$/, (b, m) => engine.lookDef(m[1], m[2]) || { error: 'not found' }],
    ['GET', /^\/api\/spaces\/([^/]+)\/patch$/, (b, m) => { const S = engine.space(m[1]); return { id: S.id, name: S.cfg.name, groups: Object.fromEntries(Object.entries(S.groups).map(([g, d]) => [g, { u: d.u, ch: d.ch, label: S.cfg.groups[g]?.label || null }])), fixtures: S.cfg.fixtures || [], fixtureTypes: S.cfg.fixtureTypes || {}, palettes: S.cfg.palettes || {}, workLights: S.cfg.workLights?.group || null }; }],
    // Setup (programmer): the demo page is always in programmer mode, so these need no key here.
    ['GET', /^\/api\/setup\/whoami$/, () => ({ ok: true, programmer: true, enabled: true, pinSet: true, demo: true })],
    ['POST', /^\/api\/setup\/(lock|unlock|pin)$/, () => ({ ok: true, programmer: true, message: 'The demo has no PIN' })],
    ['GET', /^\/api\/setup\/tsl$/, () => ({ ok: true, spaces: engine.tslConfigs(), status: {}, sending: false })],
    ['POST', /^\/api\/setup\/tsl\/([^/]+)$/, (b, m) => engine.setTsl(m[1], b.tsl ?? null, { by: 'Programmer' })],
    ['GET', /^\/api\/setup\/universes$/, () => ({ ok: true, priorities: engine.universePriorities() })],
    ['POST', /^\/api\/setup\/universe\/(\d+)\/priority$/, (b, m) => engine.setUniversePriority(Number(m[1]), b.priority ?? null, { by: 'Programmer' })],
    ['GET', /^\/api\/setup\/([^/]+)\/rig$/, (b, m) => engine.rigState(m[1])],
    ['POST', /^\/api\/setup\/([^/]+)\/check\/([^/]+)$/, (b, m) => engine.editRig(m[1], m[2], { ...(b.args || {}), check: true })],
    ['POST', /^\/api\/setup\/([^/]+)\/reset$/, (b, m) => engine.editRig(m[1], 'reset', {}, { by: 'programmer', override: !!b.override })],
    ['POST', /^\/api\/setup\/([^/]+)\/([A-Za-z]+)$/, (b, m) => { const { override, by, ...a } = b.args || b; return engine.editRig(m[1], m[2], a, { by: 'programmer', override: !!b.override }); }],
    ['GET', /^\/api\/levels/, () => ({ ...levelsMsg(), universes: Object.fromEntries(Object.entries(engine.outputs()).map(([u, o]) => [u, { priority: o.priority, data: btoa(String.fromCharCode(...o.data)) }])) })],
    ['GET', /^\/api\/config$/, () => ({ controller: engine.product.name, product: engine.product, station: engine.station, triggers: config.triggers || {}, controllerCfg: config.controller || {}, spaces: config.spaces.map(s => ({ id: s.id, name: s.name, priority: s.priority ?? 150, idleShutoffMin: s.idleShutoffMin || 0, universes: [...engine.space(s.id).universes], looks: Object.keys(s.looks || {}).length })) })],
    ['POST', /^\/api\/spaces\/([^/]+)\/preview$/, (b, m) => engine.setPreview(m[1], b.def || null, { ...P(b), fade: b.fade })],
    ['POST', /^\/api\/spaces\/([^/]+)\/looks\/([^/]+)\/delete$/, (b, m) => engine.deleteLook(m[1], m[2], { by: 'panel' })],
    ['POST', /^\/api\/spaces\/([^/]+)\/fire$/, (b, m) => engine.fire(m[1], b.look, { ...P(b), fade: b.fade })],
    ['POST', /^\/api\/spaces\/([^/]+)\/onair$/, (b, m) => engine.setOnAir(m[1], !!b.on, P(b))],
    ['POST', /^\/api\/spaces\/([^/]+)\/panic$/, (b, m) => engine.panic(m[1], P(b))],
    ['POST', /^\/api\/spaces\/([^/]+)\/release$/, (b, m) => engine.release(m[1], P(b))],
    ['POST', /^\/api\/panic$/, b => engine.panic('all', P(b))],
    ['POST', /^\/api\/release$/, b => engine.release('all', P(b))],
    ['POST', /^\/api\/spaces\/([^/]+)\/trim$/, (b, m) => engine.setTrim(m[1], b.group, b.value, P(b))],
    ['POST', /^\/api\/spaces\/([^/]+)\/cct$/, (b, m) => engine.setCct(m[1], b.kelvin, P(b))],
    ['POST', /^\/api\/cct$/, b => engine.setCctAll(b.kelvin, P(b))],
    ['POST', /^\/api\/spaces\/([^/]+)\/sensor$/, (b, m) => engine.sensorReading(m[1], b.lux)],
    ['POST', /^\/api\/spaces\/([^/]+)\/sensor-mode$/, (b, m) => engine.setSensorMode(m[1], b, P(b))],
    ['POST', /^\/api\/spaces\/([^/]+)\/keep-on$/, (b, m) => engine.touch(m[1], P(b))],
    ['POST', /^\/api\/spaces\/([^/]+)\/looks\/([^/]+)\/playback$/, (b, m) => engine.setLookPlayback(m[1], m[2], { priority: b.priority, intensity: b.intensity }, { by: 'Programmer' })],
    ['POST', /^\/api\/spaces\/([^/]+)\/looks\/([^/]+)\/save$/, (b, m) => b.def ? engine.saveLook(m[1], m[2], b.def, { by: 'panel', note: b.note || '' }) : engine.saveCurrentAsLook(m[1], m[2], { by: 'panel', note: b.note || 'Saved from current output' })],
    ['POST', /^\/api\/spaces\/([^/]+)\/looks\/([^/]+)\/capture$/, () => ({ ok: false, message: 'Capture from Eos needs the real controller on the lighting network' })],
    ['POST', /^\/api\/spaces\/([^/]+)\/looks\/([^/]+)\/rollback$/, (b, m) => engine.rollback(m[1], m[2], b.version, P(b))],
    ['POST', /^\/api\/spaces\/([^/]+)\/chase$/, (b, m) => engine.fireChase(m[1], b.chase, { ...P(b), loop: b.loop })],
    ['POST', /^\/api\/spaces\/([^/]+)\/chase\/stop$/, (b, m) => engine.stopChase(m[1], P(b))],
    ['GET', /^\/api\/rundown$/, () => engine.rundownState()],
    ['POST', /^\/api\/rundown$/, b => engine.setRundown(b.rows ?? null, P(b))],
    ['POST', /^\/api\/rundown\/cue$/, b => engine.rundownCue({ row: b.row, step: b.step, by: 'panel' })],
    ['POST', /^\/api\/rundown\/go$/, b => engine.rundownGo({ ...P(b), row: b.row })],
    // Companion-style GETs and the Stream Deck Studio dials (public/v2/deckmap.js must be loaded first).
    ['GET', /^\/api\/fire\?/, (b, m, q) => engine.fire(q.get('space'), q.get('look'), { by: 'companion', source: 'companion', override: q.get('override') === '1' })],
    ['GET', /^\/api\/onair\?/, (b, m, q) => engine.setOnAir(q.get('space'), q.get('on') === '1', { by: 'companion', source: 'companion' })],
    ['GET', /^\/api\/dial\/push\?/, (b, m, q) => { const d = q.get('dial'); const r = globalThis.LXDeckMap.dialStep(engine.state(), d, dialPos[d], 0); if (!r.item) return { ok: false, message: 'Nothing to fire on that dial' }; dialPos[d] = r.pos; return engine.fire(r.item.space, r.item.look, { by: 'companion', source: 'companion', override: q.get('override') === '1' }); }],
    ['GET', /^\/api\/dial\?/, (b, m, q) => { const d = q.get('dial'); const r = globalThis.LXDeckMap.dialStep(engine.state(), d, dialPos[d], +(q.get('step') || 0)); dialPos[d] = r.pos; return globalThis.LXDeckMap.dialText(r); }],
    ['GET', /^\/api\/companion-dial\/([^/?]+)/, (b, m) => globalThis.LXDeckMap.dialText(globalThis.LXDeckMap.dialStep(engine.state(), m[1], dialPos[m[1]], 0))],
  ];
  const dialPos = {};
  return {
    demo: true,
    engine,
    async call(method, path, body = {}) {
      for (const [mm, re, fn] of routes) {
        const m = path.match(re);
        if (mm === method && m) { try { return fn(body || {}, m, new URL(path, 'http://x').searchParams); } catch (e) { return { ok: false, message: e.message }; } }
      }
      return { ok: false, message: 'Not available in the demo' };
    },
    onMessage(f) { listeners.push(f); setTimeout(() => { f({ type: 'state', state: stateMsg() }); f(levelsMsg()); }, 0); },
  };
}
