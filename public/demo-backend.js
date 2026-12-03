// In-browser backend for the demo build: the real engine runs in the page, no server needed.
// Mirrors the server's HTTP routes the panel uses, and pushes the same WebSocket messages.
import { Engine } from './engine.js';
import { simulationStart } from './station.js';

export function createDemoBackend(config) {
  const listeners = [];
  const log = [];
  const emit = m => listeners.forEach(f => f(m));
  const engine = new Engine(config, { onLog: e => { log.push(e); if (log.length > 300) log.shift(); emit({ type: 'event', event: e }); dirty = true; }, onChange: () => { dirty = true; } });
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
    ['POST', /^\/api\/spaces\/([^/]+)\/looks\/([^/]+)\/save$/, (b, m) => engine.saveCurrentAsLook(m[1], m[2], { by: 'panel', note: b.note || 'Saved from current output' })],
    ['POST', /^\/api\/spaces\/([^/]+)\/looks\/([^/]+)\/capture$/, () => ({ ok: false, message: 'Capture from Eos needs the real controller on the lighting network' })],
    ['POST', /^\/api\/spaces\/([^/]+)\/looks\/([^/]+)\/rollback$/, (b, m) => engine.rollback(m[1], m[2], b.version, P(b))],
    ['POST', /^\/api\/spaces\/([^/]+)\/chase$/, (b, m) => engine.fireChase(m[1], b.chase, { ...P(b), loop: b.loop })],
    ['POST', /^\/api\/spaces\/([^/]+)\/chase\/stop$/, (b, m) => engine.stopChase(m[1], P(b))],
  ];
  return {
    demo: true,
    engine,
    async call(method, path, body = {}) {
      for (const [mm, re, fn] of routes) {
        const m = path.match(re);
        if (mm === method && m) { try { return fn(body || {}, m); } catch (e) { return { ok: false, message: e.message }; } }
      }
      return { ok: false, message: 'Not available in the demo' };
    },
    onMessage(f) { listeners.push(f); setTimeout(() => { f({ type: 'state', state: stateMsg() }); f(levelsMsg()); }, 0); },
  };
}
