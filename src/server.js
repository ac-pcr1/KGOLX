#!/usr/bin/env node
// Studio lighting controller: HTTP API + director panel, RossTalk, closures, sACN out, WebSocket live feed,
// and a peer copy that takes over if this one stops.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Engine } from './engine.js';
import { SacnSender, SacnReceiver } from './sacn.js';
import { WsHub } from './ws.js';
import { startRossTalk, startClosureUdp } from './inputs.js';
import { execCommand, encodeB64 } from './commands.js';
import { TslOut, umdFor } from './tsl.js';
import { loadProfileLibrary } from './profiles.js';
import { PeerNode } from './peer.js';
import { simulationStart, defaultHitSpace } from './station.js';
import { stationIds, defaultStation, stationDir, stationFile, dataDirFor, brandFile } from './stations.js';
import '../public/v2/deckmap.js';
const { dialStep, dialText } = globalThis.LXDeckMap;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERSION = '0.3.0';

// ---------- options ----------
const args = Object.fromEntries(process.argv.slice(2).map(a => {
  const m = a.match(/^--([^=]+)(?:=(.*))?$/);
  return m ? [m[1], m[2] ?? true] : [a, true];
}));
// A station keeps everything of its own in stations/<id>/ (see src/stations.js): --station=<id> reads
// stations/<id>/station.json. With no --station: LX_STATION, then stations/default. --config=path reads any file.
const stationArg = typeof args.station === 'string' ? args.station : defaultStation(ROOT);
if (!stationArg && typeof args.config !== 'string') { console.error(`Say which station to run: --station=<id> (stations here: ${stationIds(ROOT).join(', ') || 'none'}), or put its id in stations/default`); process.exit(2); }
if (stationArg && !/^[a-z0-9_-]+$/i.test(stationArg)) { console.error(`Bad --station name: ${stationArg}`); process.exit(2); }
const configPath = path.resolve(typeof args.config === 'string' ? args.config : stationFile(ROOT, stationArg));
let config;
try { config = JSON.parse(fs.readFileSync(configPath, 'utf8')); }
catch (e) { console.error(`Cannot read station file ${configPath}: ${e.message}\nStations here: ${stationIds(ROOT).join(', ') || 'none'}`); process.exit(2); }
const ctl = config.controller || {};
const stationId = config.station?.id || (stationArg || 'default').toLowerCase();
// The station's own folder: its logo and fixture profiles. A --config file outside stations/ uses its own folder.
const stationHome = path.basename(configPath) === 'station.json' ? path.dirname(configPath) : (stationArg ? stationDir(ROOT, stationArg) : path.dirname(configPath));
// Each station keeps its own saved looks, log and state, so two stations can share a machine for testing.
const dataDir = path.resolve(typeof args.data === 'string' ? args.data : dataDirFor(ROOT, stationId));
fs.mkdirSync(dataDir, { recursive: true });
const logoFile = brandFile(stationHome, config.product?.logo);
const looksFile = path.join(dataDir, 'looks.json');
const logFile = path.join(dataDir, 'events.log');
const stateFile = path.join(dataDir, 'state.json');
const rigFile = path.join(dataDir, 'rig.json'); // patch, groups and palettes edited on the Setup screens
const httpPort = +(args.port || ctl.httpPort || 8080);
const nodeName = String(args.node || 'A').toUpperCase().slice(0, 1);
const peerUrl = typeof args.peer === 'string' ? args.peer.replace(/\/$/, '') : null;
if (args.backup) { console.error('--backup is gone: run two copies with --node=A --peer=http://B:8080 and --node=B --peer=http://A:8080'); process.exit(2); }
const token = args.token || process.env.LX_TOKEN || null;
// Programmer access. Running the show needs no sign-in: Studio, B Studios, Log, the panels, Companion and the
// PCR triggers are open to the control room. Setup (patch, groups, palettes, config) and editing looks unlock
// with one shared programmer PIN, typed on the Setup page (/setup). The first time Setup opens it asks for a
// PIN to be set; after that the PIN is kept hashed with the rig (rig.json) and goes to the peer copy. Unlocking
// gives that tab a session (the x-lx-programmer header) that ends after --programmer-timeout minutes without a
// Setup request (default 30) or when LOCK is pressed. --programmer-pin=1234 sets a PIN at start if none is set;
// --clear-programmer-pin forgets it (start the leader with it once), so Setup asks for a new one.
const PIN_ITER = 100000;
const progTimeoutMs = Math.max(1, Number(args['programmer-timeout'] || ctl.programmerTimeoutMin || 30)) * 60000;
const pinHash = (pin, salt, iter) => crypto.pbkdf2Sync(String(pin), salt, iter, 20, 'sha1').toString('hex');
const pinRecord = pin => { const salt = crypto.randomBytes(16).toString('hex'); return { salt, hash: pinHash(pin, salt, PIN_ITER), iter: PIN_ITER }; };
const pinOk = pin => { const a = engine.programmerAccess(); if (!a || typeof pin !== 'string') return false; return crypto.timingSafeEqual(Buffer.from(pinHash(pin, a.salt, a.iter), 'hex'), Buffer.from(a.hash, 'hex')); };
const pinShape = pin => typeof pin === 'string' && /^[^\s]{4,12}$/.test(pin);
const sessions = new Map(); // programmer session -> expiry time (this copy only: after a failover, unlock again)
const newSession = () => { const t = crypto.randomBytes(24).toString('hex'); sessions.set(t, Date.now() + progTimeoutMs); return t; };
// touch: a Setup request keeps the session alive; a panel's ordinary polling does not.
const isProgrammer = (req, touch = false) => {
  const t = req.headers['x-lx-programmer'], exp = t && sessions.get(t);
  if (!exp) return false;
  if (exp < Date.now()) { sessions.delete(t); return false; }
  if (touch) sessions.set(t, Date.now() + progTimeoutMs);
  return true;
};
const badPins = new Map(); // addr -> [times]: five wrong PINs in a minute locks that address out for a minute
const pinTries = addr => { const now = Date.now(), t = (badPins.get(addr) || []).filter(x => now - x < 60000); badPins.set(addr, t); return t; };
const sim = !!args.sim;
const bindHost = args.host || '0.0.0.0';

// ---------- engine ----------
let looksState = {};
try { looksState = JSON.parse(fs.readFileSync(looksFile, 'utf8')); } catch {}
let rigState = {};
try { rigState = JSON.parse(fs.readFileSync(rigFile, 'utf8')); } catch {}
const library = { ...loadProfileLibrary(path.join(ROOT, 'config/fixtures')), ...loadProfileLibrary(path.join(stationHome, 'fixtures'), path.relative(ROOT, path.join(stationHome, 'fixtures')).split(path.sep).join('/')) };
const recent = [];
let hub;
let stateDirty = true, lastLevels = 0, lastState = 0, lastSacnForce = 0;
let persisted = null;
try { persisted = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch {}
let engine;
try { engine = new Engine(config, {
  outputRole: peerUrl ? 'syncing' : 'leader',
  logoUrl: logoFile ? '/brand/logo' : null,
  looksState,
  rigState,
  library,
  persistRig(rig) {
    const tmp = rigFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(rig, null, 1));
    fs.renameSync(tmp, rigFile);
  },
  onRig(id) {
    // Visualizers that asked for the patch get it again; panels are told to reload theirs.
    hub?.broadcast({ type: 'patch', station: stationId, spaces: patchSpaces() }, c => c.opts.patch);
    hub?.broadcast({ type: 'rig', space: id, tag: engine.looksTag });
    stateDirty = true;
  },
  onLog(entry) {
    recent.push(entry); if (recent.length > 500) recent.shift();
    fs.appendFile(logFile, JSON.stringify(entry) + '\n', () => {});
    hub?.broadcast({ type: 'event', event: entry }, c => c.opts.events);
    stateDirty = true;
  },
  onChange() { stateDirty = true; },
  persist(looks) {
    const tmp = looksFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(looks, null, 1));
    fs.renameSync(tmp, looksFile);
  },
}); } catch (e) { console.error(`${configPath}: ${e.message}`); process.exit(2); }
for (const w of engine.warnings) console.warn(`Station file warning: ${w}`);
const health = engine.health;
health.started = Date.now();

// ---------- sACN ----------
const allUniverses = [...new Set([...engine.spaces.values()].flatMap(S => S.universes))].map(Number).sort((a, b) => a - b);
let sender = null, receiver = null;
if (!args['no-sacn']) {
  sender = new SacnSender({
    sourceName: `${(ctl.sacn?.sourceName || engine.product.name).replace(/-Primary$/, '')}-${nodeName}`,
    unicast: typeof args.unicast === 'string' ? args.unicast : null,
    iface: typeof args.iface === 'string' ? args.iface : undefined,
  });
  receiver = new SacnReceiver({ universes: allUniverses, ignoreCid: sender.cid, onError: e => { health.sacnIn = { error: e.message }; } });
}

// ---------- inputs ----------
const triggers = config.triggers || {};
// ---------- redundancy ----------
const red = ctl.redundancy || {};
const authHeaders = token ? { authorization: `Bearer ${token}` } : {};
async function peerPost(p, body, timeoutMs) {
  const r = await fetch(`${peerUrl}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok && r.status !== 409) throw new Error(`peer answered ${r.status}`);
  return r.json();
}
const execLocal = cmd => execCommand(engine, triggers, cmd, { onSensor: c => { if (health.sim) health.sim.lux = +c.lux; } });
const peer = new PeerNode({
  node: nodeName, engine, exec: execLocal, persisted, settings: red, station: stationId,
  transport: peerUrl ? {
    sync: body => peerPost('/api/peer/sync', body, Math.max(300, (red.failoverMs || 1500) / 2)),
    apply: body => peerPost('/api/peer/apply', body, 1500),
    promote: body => peerPost('/api/peer/promote', body, 3000),
  } : null,
  onRole() { stateDirty = true; },
});
if (peerUrl) {
  setInterval(() => { peer.poll(); }, red.pollMs || 200);
  setInterval(() => peer.evaluate(), 100);
}
const submit = cmd => peer.submit(cmd);
if (args['clear-programmer-pin'] && engine.programmerAccess()) engine.setProgrammerPin(null, { by: 'startup' });
else if (typeof args['programmer-pin'] === 'string' && !engine.programmerAccess()) {
  if (!pinShape(args['programmer-pin'])) { console.error('--programmer-pin must be 4 to 12 characters with no spaces'); process.exit(2); }
  engine.setProgrammerPin(pinRecord(args['programmer-pin']), { by: 'startup' });
}
// save the live state so a copy that restarts alone comes back with its last look
let lastPersist = '';
setInterval(() => {
  if (peer.role !== 'leader') return;
  const snap = engine.exportState();
  for (const sp of Object.values(snap.spaces)) { delete sp.idleMs; sp.fadeRemainingMs = 0; sp.cur = sp.target; }
  const body = JSON.stringify({ node: nodeName, term: peer.term, savedAt: new Date().toISOString(), state: snap });
  const key = body.replace(/"savedAt":"[^"]*",/, '');
  if (key === lastPersist) return;
  lastPersist = key;
  fs.writeFile(stateFile + '.tmp', body, e => { if (!e) fs.rename(stateFile + '.tmp', stateFile, () => {}); });
}, 1000);

const onInputError = (source, e) => engine.log('error', { source, message: e.message });
if (!args['no-rosstalk']) startRossTalk(submit, onInputError, +(args.rosstalk || ctl.rosstalkPort || 7788), health);
if (!args['no-closures']) startClosureUdp(submit, onInputError, +(args.closures || ctl.closureUdpPort || 7789), health);

if (sim && !peerUrl) {
  engine.log('system', { message: 'Simulation mode: starting looks from the station file, simulated light sensor' });
  simulationStart(engine, config);
  health.sim = { sensor: 'manual', lux: [...engine.spaces.values()].find(S => S.sensor)?.sensor.lux ?? null };
}

// ---------- WebSocket feed ----------
hub = new WsHub({
  path: '/ws',
  onOpen(c) {
    hub.send(c, hello());
    hub.send(c, { type: 'state', state: engine.state() });
    hub.send(c, levelsMsg(true, false));
  },
  onMessage(c, msg) {
    if (msg.type === 'subscribe') {
      if ('universes' in msg) c.opts.universes = !!msg.universes;
      if ('events' in msg) c.opts.events = !!msg.events;
      // patch: true sends each space's patch (fixtures, fixture types, groups) once, so a visualizer can read every
      // fixture's intensity and colour out of the universes (public/lx-fixtures.js decodes it). It turns universes on.
      if (msg.patch) {
        c.opts.universes = true;
        c.opts.patch = true; // and again whenever the patch is edited
        hub.send(c, { type: 'patch', station: stationId, spaces: patchSpaces() });
      }
      hub.send(c, levelsMsg(true, c.opts.universes));
    } else if (msg.type === 'render') {
      // A look's levels without firing it: the 3D model previews a look this way, and nothing reaches the studio.
      try {
        const u = engine.renderLook(String(msg.space || ''), String(msg.look || ''));
        hub.send(c, { type: 'render', station: stationId, space: msg.space, look: msg.look, label: engine.lookDef(msg.space, msg.look)?.label || msg.look, universes: Object.fromEntries(Object.entries(u).map(([k, a]) => [k, { data: Buffer.from(a).toString('base64') }])) });
      } catch (e) { hub.send(c, { type: 'render', space: msg.space, look: msg.look, error: e.message }); }
    } else if (msg.type === 'ping') hub.send(c, { type: 'pong', t: Date.now() });
    else if (msg.type === 'hello') { c.name = String(msg.client || '').slice(0, 40); engine.log('ws-client', { client: c.name, addr: c.addr }); }
  },
});
function hello() {
  return {
    type: 'hello', protocol: 1, controller: engine.product.name, product: engine.product, station: engine.station, version: VERSION, role: peer.role, node: nodeName,
    spaces: config.spaces.map(s => ({ id: s.id, name: s.name, kind: s.kind, groups: Object.fromEntries(Object.entries(engine.spaces.get(s.id).groups).map(([g, d]) => [g, { u: d.u, ch: d.ch }])), cct: s.cct || null })),
    universes: allUniverses,
  };
}
function patchSpaces() { return Object.fromEntries([...engine.spaces.keys()].map(id => [id, spacePatch(id)]).filter(([, p]) => p.fixtures.length)); }
function spacePatch(id) {
  const S = engine.space(id);
  return { id, name: S.cfg.name, groups: Object.fromEntries(Object.entries(S.groups).map(([g, d]) => [g, { u: d.u, ch: d.ch, label: S.cfg.groups[g]?.label || null }])), fixtures: S.cfg.fixtures || [], fixtureTypes: S.cfg.fixtureTypes || {}, palettes: S.cfg.palettes || {}, workLights: S.cfg.workLights?.group || null, looks: Object.keys(engine.looks[id] || {}).map(n => ({ name: n, label: engine.lookDef(id, n)?.label || n, layer: engine.lookDef(id, n)?.layer || null })) };
}
let levelSeq = 0;
function levelsMsg(full, withUniverses) {
  const lv = engine.groupLevels();
  for (const S of engine.spaces.values()) Object.assign(lv[S.id], { look: S.look, onAir: S.onAir, fading: S.fading, chase: S.chase ? S.chase.name : null });
  const msg = { type: 'levels', seq: ++levelSeq, t: Date.now(), station: stationId, spaces: lv };
  if (withUniverses) {
    const out = engine.outputs();
    msg.universes = Object.fromEntries(Object.entries(out).map(([u, o]) => [u, { priority: o.priority, data: Buffer.from(o.data).toString('base64') }]));
  }
  return msg;
}

// ---------- TSL UMD tally out ----------
// The leading copy sends each space's live look to the multiviewer (see src/tsl.js); the follower stays quiet so
// the multiviewer hears one source, and starts sending the moment it takes over.
const tslOut = args['no-tsl'] ? null : new TslOut();
let lastTsl = 0, lastTslForce = 0;
function tslTargets() {
  const st = engine.state();
  return st.spaces.flatMap(S => {
    const c = engine.tslConfig(S.id);
    if (!c || c.protocol === 'off' || !c.host) return [];
    return [{ space: S.id, ...c, umd: umdFor(S, c) }];
  });
}

// ---------- main loop ----------
setInterval(() => {
  if (tslOut && Date.now() - lastTsl >= 100) {
    lastTsl = Date.now();
    if (engine.outputRole === 'leader') {
      const force = lastTsl - lastTslForce > 2000; if (force) lastTslForce = lastTsl;
      try { tslOut.send(tslTargets(), { force }); } catch (e) { health.tsl = { error: e.message }; }
    }
  }
  const changed = engine.tick();
  const now = Date.now();
  if (sender) {
    const out = engine.outputs();
    sender.send(out, { force: now - lastSacnForce > 1000 });
    if (now - lastSacnForce > 1000) lastSacnForce = now;
  }
  if (hub.clients.size && (changed && now - lastLevels >= 50 || now - lastLevels >= 1000)) {
    lastLevels = now;
    const plain = levelsMsg(false, false), withU = [...hub.clients].some(c => c.opts.universes) ? levelsMsg(false, true) : null;
    for (const c of hub.clients) hub.send(c, c.opts.universes ? withU : plain);
  }
  if (hub.clients.size && (stateDirty && now - lastState >= 250 || now - lastState >= 1000)) {
    lastState = now; stateDirty = false;
    hub.broadcast({ type: 'state', state: engine.state() });
  }
}, 25);

// ---------- HTTP ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };
function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'access-control-allow-origin': '*' });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}
async function readBody(req) {
  let s = '';
  for await (const ch of req) { s += ch; if (s.length > 1e6) throw new Error('Body too large'); }
  return s ? JSON.parse(s) : {};
}
function fullHealth() {
  return {
    ...health,
    station: engine.station,
    peer: peer.status(),
    uptimeSec: Math.round((Date.now() - health.started) / 1000),
    sacnOut: sender ? { ...sender.stats, universes: allUniverses, source: sender.sourceName } : { disabled: true },
    sacnIn: receiver ? { sources: receiver.seen() } : { disabled: true },
    wsClients: [...hub.clients].map(c => ({ name: c.name || null, addr: c.addr, since: c.since })),
  };
}

const routes = [];
const route = (method, pattern, fn, opts = {}) => routes.push({ method, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), fn, ...opts });
// Programmer-only routes: refused here, on the server, unless Setup was unlocked with the programmer PIN.
const prog = (method, pattern, fn) => route(method, pattern, fn, { programmer: true });

route('GET', '/api/state', () => ({ ...engine.state(), node: nodeName, peer: peer.status() }));
route('GET', '/api/levels', (q) => levelsMsg(true, q.get('universes') === '1'));
route('GET', '/api/health', () => fullHealth());
// Read-only status for anyone in the control room (no PIN): what each universe sends and who else is on it, which
// copy leads, the inputs, the tally out and the trigger-to-look log.
route('GET', '/api/triggers', (q) => engine.triggers(+(q.get('n') || 100), { source: q.get('source') || null }));
route('GET', '/api/status', async (q) => {
  const st = engine.state(), out = engine.outputs(), seen = receiver ? receiver.seen() : [], ps = peer.status();
  const pri = engine.universePriorities();
  const universes = Object.keys(pri).map(Number).sort((a, b) => a - b).map(u => {
    const mine = out[u] ? { source: sender?.sourceName || `${engine.product.name}-${nodeName}`, priority: out[u].priority, me: true } : null;
    const others = seen.filter(x => x.universes.includes(u)).map(x => ({ source: x.sourceName, priority: x.priority }));
    const all = [mine, ...others].filter(Boolean);
    const top = all.length ? Math.max(...all.map(x => x.priority)) : null;
    const winners = all.filter(x => x.priority === top);
    return { universe: u, spaces: [...engine.spaces.values()].filter(S => S.universes.includes(u)).map(S => S.cfg.name), setting: pri[u], sending: mine, others,
      winner: winners.length > 1 ? `${winners.map(x => x.source).join(' + ')} (equal priority, receivers merge or pick one)` : winners[0]?.source || null,
      warning: others.some(x => mine && x.priority > mine.priority) ? `${others.filter(x => x.priority > mine.priority).map(x => x.source).join(', ')} outranks this controller` : null };
  });
  let trig = engine.triggers(+(q.get('n') || 50)), trigFrom = nodeName;
  if (engine.outputRole !== 'leader' && peerUrl && ps.peer?.ok) {
    try { const r = await fetch(`${peerUrl}/api/triggers?n=${+(q.get('n') || 50)}`, { headers: authHeaders, signal: AbortSignal.timeout(400) }); if (r.ok) { trig = await r.json(); trigFrom = ps.peer.node || 'peer'; } } catch {}
  }
  return {
    ok: true, product: st.product, station: engine.station, node: nodeName, role: engine.outputRole, peer: ps, time: new Date().toISOString(),
    spaces: st.spaces.map(S => ({ id: S.id, name: S.name, live: S.panic ? 'Work light' : S.chase ? `FX ${S.chase.label}` : S.look && S.look !== 'off' ? S.lookLabel || S.look : 'Off',
      onAir: S.onAir, panic: S.panic, preview: !!S.preview, universes: engine.space(S.id).universes, tsl: engine.tslConfig(S.id) })),
    universes,
    inputs: { rosstalk: health.rosstalk || null, closures: health.closures || null },
    tsl: tslOut ? { sending: engine.outputRole === 'leader', destinations: tslOut.status } : { disabled: true },
    triggers: trig, triggersFrom: trigFrom,
  };
});
route('GET', '/api/log', (q) => recent.slice(-Math.min(500, +(q.get('n') || 200))));
prog('GET', '/api/config', () => ({ ...hello(), triggers: config.triggers || {}, controllerCfg: { ...ctl, redundancy: undefined }, spaces: config.spaces.map(s => ({ id: s.id, name: s.name, priority: s.priority ?? 150, idleShutoffMin: s.idleShutoffMin || 0, universes: [...engine.space(s.id).universes], looks: Object.keys(s.looks || {}).length })) }));
route('GET', '/api/looks/:space/:look', (q, p) => engine.lookDef(p.space, p.look) || { error: 'not found' });
// Groups and fixture profiles of a space, for Edit Levels and the sACN view.
route('GET', '/api/spaces/:id/patch', (q, p) => spacePatch(p.id));
route('GET', '/api/looks/:space/:look/history', (q, p) => engine.history(p.space, p.look) || { error: 'not found' });

// ---------- Setup (programmer only): patch, groups, palettes ----------
route('GET', '/api/setup/whoami', (q, p, b, req) => ({ ok: true, programmer: isProgrammer(req), enabled: true, pinSet: !!engine.programmerAccess(), timeoutMin: progTimeoutMs / 60000 }));
// Unlock Setup with the shared PIN: the answer carries this tab's session.
route('POST', '/api/setup/unlock', (q, p, b, req) => {
  const addr = req.socket.remoteAddress || '?', tries = pinTries(addr);
  if (!engine.programmerAccess()) return { ok: false, pinSet: false, message: 'No programmer PIN yet: set one first' };
  if (tries.length >= 5) return { __status: 429, ok: false, message: 'Too many wrong PINs. Wait a minute.' };
  if (!pinOk(b.pin)) { tries.push(Date.now()); engine.log('refused', { message: `Wrong programmer PIN from ${addr}`, by: 'setup' }); return { __status: 403, ok: false, programmer: false, message: 'Wrong PIN' }; }
  badPins.delete(addr);
  engine.log('setup', { by: 'Programmer', message: `Setup unlocked from ${addr}` });
  return { ok: true, programmer: true, session: newSession(), timeoutMin: progTimeoutMs / 60000 };
});
route('POST', '/api/setup/lock', (q, p, b, req) => {
  const t = req.headers['x-lx-programmer'];
  if (t && sessions.delete(t)) engine.log('setup', { by: 'Programmer', message: 'Setup locked' });
  return { ok: true };
});
// Set the PIN (first time, from anyone at /setup) or change it (unlocked, with the current PIN).
route('POST', '/api/setup/pin', async (q, p, b, req) => {
  const had = !!engine.programmerAccess(), addr = req.socket.remoteAddress || '?';
  if (had) {
    if (!isProgrammer(req, true)) return { __status: 403, ok: false, programmer: false, message: 'Unlock Setup first' };
    const tries = pinTries(addr);
    if (tries.length >= 5) return { __status: 429, ok: false, message: 'Too many wrong PINs. Wait a minute.' };
    if (!pinOk(b.current)) { tries.push(Date.now()); return { ok: false, message: 'The current PIN is wrong' }; }
  }
  if (!pinShape(b.pin)) return { ok: false, message: 'A PIN is 4 to 12 characters, no spaces' };
  const r = await submit({ op: 'programmerPin', access: pinRecord(b.pin), source: 'panel', by: 'Programmer' });
  if (r && r.ok === false) return r;
  return { ok: true, message: had ? 'PIN changed' : 'PIN set', ...(had ? {} : { programmer: true, session: newSession(), timeoutMin: progTimeoutMs / 60000 }) };
});
prog('GET', '/api/setup/:id/rig', (q, p) => engine.rigState(p.id));
// sACN priority per universe (programmer only): {"priority": 11-190}, or null for the station file's.
// TSL UMD destination per space (programmer only): {"tsl": {protocol, host, port, version, index, screen, label}}, or null.
prog('GET', '/api/setup/tsl', () => ({ ok: true, spaces: engine.tslConfigs(), status: tslOut?.status || {}, sending: engine.outputRole === 'leader' }));
prog('POST', '/api/setup/tsl/:space', (q, p, b) => submit({ op: 'tsl', space: p.space, tsl: b.tsl ?? null, source: 'panel', by: 'Programmer' }));
prog('GET', '/api/setup/universes', () => ({ ok: true, priorities: engine.universePriorities() }));
prog('POST', '/api/setup/universe/:u/priority', (q, p, b) => submit({ op: 'universePriority', universe: Number(p.u), priority: b.priority ?? null, source: 'panel', by: 'Programmer' }));
// What an edit would affect, without making it: the confirm dialogs ask this first.
prog('POST', '/api/setup/:id/check/:action', (q, p, b) => engine.editRig(p.id, p.action, { ...(b.args || {}), check: true }));
prog('POST', '/api/setup/:id/reset', (q, p, b) => submit({ op: 'rig', space: p.id, action: 'reset', args: {}, override: !!b.override, source: 'panel', by: 'Programmer' }));
prog('POST', '/api/setup/:id/:action', (q, p, b) => {
  if (!['addFixture', 'editFixture', 'deleteFixture', 'createGroup', 'editGroup', 'deleteGroup', 'assign', 'unassign', 'savePalette', 'deletePalette'].includes(p.action)) throw new Error(`Unknown setup action ${p.action}`);
  const { override, by: _b, ...a } = b.args || b;
  return submit({ op: 'rig', space: p.id, action: p.action, args: a, override: !!b.override, source: 'panel', by: 'Programmer' });
});

// Every change goes through submit(): run here if this copy leads, otherwise passed to the leader.
const panelSrc = b => (b.source === 'companion' ? 'companion' : 'panel');
const by = (b, d = 'panel') => String(b.by || d).slice(0, 60);
route('POST', '/api/spaces/:id/fire', (q, p, b) => submit({ op: 'fire', space: p.id, look: b.look, fade: b.fade, override: !!b.override, source: panelSrc(b), by: by(b) }));
route('POST', '/api/spaces/:id/onair', (q, p, b) => submit({ op: 'onair', space: p.id, on: !!b.on, source: 'panel', by: by(b) }));
route('POST', '/api/spaces/:id/panic', (q, p, b) => submit({ op: 'panic', space: p.id, source: 'panel', by: by(b) }));
route('POST', '/api/spaces/:id/release', (q, p, b) => submit({ op: 'release', space: p.id, source: 'panel', by: by(b) }));
route('POST', '/api/panic', (q, p, b) => submit({ op: 'panic', space: 'all', source: 'panel', by: by(b) }));
route('POST', '/api/release', (q, p, b) => submit({ op: 'release', space: 'all', source: 'panel', by: by(b) }));
route('POST', '/api/spaces/:id/trim', (q, p, b) => submit({ op: 'trim', space: p.id, group: b.group, value: b.value, by: by(b) }));
route('POST', '/api/spaces/:id/cct', (q, p, b) => submit({ op: 'cct', space: p.id, kelvin: b.kelvin, by: by(b) }));
route('POST', '/api/cct', (q, p, b) => submit({ op: 'cctAll', kelvin: b.kelvin, by: by(b) }));
route('POST', '/api/spaces/:id/sensor', (q, p, b) => submit({ op: 'sensor', space: p.id, lux: b.lux, by: by(b, 'sensor') }));
route('POST', '/api/spaces/:id/sensor-mode', (q, p, b) => submit({ op: 'sensorMode', space: p.id, mode: { auto: b.auto, hold: b.hold, trim: b.trim, floor: b.floor, ceiling: b.ceiling }, source: 'panel', override: !!b.override, by: by(b) }));
route('POST', '/api/spaces/:id/keep-on', (q, p, b) => submit({ op: 'keepOn', space: p.id, by: by(b) }));
route('POST', '/api/spaces/:id/link', (q, p, b) => submit({ op: 'link', space: p.id, to: b.to || null, by: by(b) }));
prog('POST', '/api/spaces/:id/looks/:look/save', (q, p, b) => submit(b.def
  ? { op: 'saveLook', space: p.id, look: p.look, def: b.def, note: b.note || '', by: by(b) }
  : { op: 'saveCurrent', space: p.id, look: p.look, label: b.label, note: b.note, by: by(b) }));
// Playback priority and intensity merge for one look (programmer only): {"priority": 1-10, "intensity": "ltp"|"htp"}.
prog('POST', '/api/spaces/:id/looks/:look/playback', (q, p, b) => submit({ op: 'lookPlayback', space: p.id, look: p.look, priority: b.priority, intensity: b.intensity, override: !!b.override, by: 'Programmer' }));
prog('POST', '/api/spaces/:id/looks/:look/capture', (q, p, b) => {
  if (!receiver) throw new Error('sACN input is off');
  const frames = receiver.snapshot(engine.space(p.id).universes);
  return submit({ op: 'capture', space: p.id, look: p.look, label: b.label, by: by(b), frames: Object.fromEntries(Object.entries(frames).map(([u, f]) => [u, encodeB64(f)])) });
});
prog('POST', '/api/spaces/:id/looks/:look/delete', (q, p, b) => submit({ op: 'deleteLook', space: p.id, look: p.look, by: by(b) }));
prog('POST', '/api/spaces/:id/preview', (q, p, b) => submit({ op: 'preview', space: p.id, def: b.def || null, override: !!b.override, source: 'panel', by: by(b) }));
prog('POST', '/api/spaces/:id/looks/:look/rollback', (q, p, b) => submit({ op: 'rollback', space: p.id, look: p.look, version: b.version, by: by(b) }));
route('POST', '/api/spaces/:id/chase', (q, p, b) => submit({ op: 'chase', space: p.id, chase: b.chase, loop: b.loop, override: !!b.override, source: panelSrc(b), by: by(b) }));
route('POST', '/api/spaces/:id/chase/stop', (q, p, b) => submit({ op: 'stopChase', space: p.id, override: !!b.override, source: panelSrc(b), by: by(b) }));
route('POST', '/api/closure/:n', (q, p, b) => submit({ op: 'closure', n: +p.n, state: b.state === 'open' ? 'open' : 'close', source: 'closure', by: by(b, 'closure-http') }));
route('POST', '/api/rosstalk', (q, p, b) => submit({ op: 'rosstalk', text: String(b.text || ''), source: 'rosstalk', by: by(b, 'rosstalk-http') }));

// Redundancy (copy to copy)
route('GET', '/api/peer', () => peer.status());
route('POST', '/api/peer/sync', (q, p, b) => peer.handleSync(b));
route('POST', '/api/peer/apply', (q, p, b) => peer.handleApply(b));
route('POST', '/api/peer/promote', (q, p, b) => peer.handlePromote(b));
route('POST', '/api/peer/handover', (q, p, b) => peer.handover(by(b)));

// Companion-friendly GETs (Generic HTTP module, "GET" action): one URL per button.
const hitSpace = defaultHitSpace(config);
const qby = q => String(q.get('by') || 'companion').slice(0, 60);
route('GET', '/api/fire', (q) => submit({ op: 'fire', space: q.get('space'), look: q.get('look'), override: q.get('override') === '1', source: 'companion', by: qby(q) }));
route('GET', '/api/onair', (q) => submit({ op: 'onair', space: q.get('space'), on: q.get('on') === '1', source: 'companion', by: qby(q) }));
route('GET', '/api/panic', (q) => submit({ op: 'panic', space: q.get('space') || 'all', source: 'companion', by: qby(q) }));
route('GET', '/api/release', (q) => submit({ op: 'release', space: q.get('space') || 'all', source: 'companion', by: qby(q) }));
route('GET', '/api/trim', (q) => submit({ op: 'trimStep', space: q.get('space'), group: q.get('group'), step: +(q.get('step') || 0), by: qby(q) }));
route('GET', '/api/chase', (q) => submit({ op: 'chase', space: q.get('space') || hitSpace, chase: q.get('chase'), override: q.get('override') === '1', ...(q.has('loop') ? { loop: q.get('loop') === '1' } : {}), source: 'companion', by: qby(q) }));
route('GET', '/api/chase/stop', (q) => submit({ op: 'stopChase', space: q.get('space') || hitSpace, override: q.get('override') === '1', source: 'companion', by: qby(q) }));
// Companion feedback (no PIN): GET /api/companion/vars is every space's live look, on air, work light and hit as flat
// JSON for Generic HTTP's JSON variables; /api/companion/tally?space=main&look=night answers 1 while it is live (look,
// or fx=, or what=onair|panic), so a key stays lit for a look fired from the switcher or the panel too.
route('GET', '/api/companion/vars', () => globalThis.LXDeckMap.companionVars(engine.state()));
route('GET', '/api/companion/tally', (q) => {
  const sp = q.get('space') || globalThis.LXDeckMap.studioOf(engine.state()).id;
  const kind = q.get('fx') ? 'fx' : ['onair', 'panic'].includes(q.get('what')) ? q.get('what') : 'look';
  const r = globalThis.LXDeckMap.tally(engine.state(), sp, q.get('fx') || q.get('look'), kind);
  if (r == null) throw new Error('Unknown space');
  return { __text: String(r) };
});
route('GET', '/api/companion/:id', (q, p) => {
  const s = engine.state().spaces.find(x => x.id === p.id);
  if (!s) throw new Error('Unknown space');
  return { __text: `${s.panic ? 'WORK LIGHT' : (s.lookLabel || 'Off')}${s.onAir ? ' · ON AIR' : ''}${s.chase && s.chase.remainingSec != null ? ` · ${s.chase.remainingSec}s` : ''}` };
});
// Stream Deck Studio dials: turn moves a pointer (nothing changes on air), push fires it, feedback shows it.
const dialPos = {};
const dialCheck = d => { if (!d) throw new Error('dial is required'); return String(d).slice(0, 40); };
route('GET', '/api/dial', (q) => {
  const d = dialCheck(q.get('dial')); const r = dialStep(engine.state(), d, dialPos[d], +(q.get('step') || 0));
  dialPos[d] = r.pos; return { __text: dialText(r) };
});
route('GET', '/api/dial/push', (q) => {
  const d = dialCheck(q.get('dial')); const r = dialStep(engine.state(), d, dialPos[d], 0);
  if (!r.item) throw new Error('Nothing to fire on that dial');
  dialPos[d] = r.pos;
  return submit({ op: 'fire', space: r.item.space, look: r.item.look, override: q.get('override') === '1', source: 'companion', by: qby(q) });
});
route('GET', '/api/companion-dial/:dial', (q, p) => { const r = dialStep(engine.state(), p.dial, dialPos[p.dial], 0); return { __text: dialText(r) }; });
// Shared rundown: the cue list every panel, the Stream Deck and PCR triggers use. GO fires NEXT and moves it on.
route('GET', '/api/rundown', () => engine.rundownState());
route('POST', '/api/rundown', (q, p, b) => submit({ op: 'rundown', rows: b.rows ?? null, source: 'panel', by: by(b) }));
route('POST', '/api/rundown/cue', (q, p, b) => submit({ op: 'rundownCue', row: b.row, step: b.step, source: 'panel', by: by(b) }));
route('POST', '/api/rundown/go', (q, p, b) => submit({ op: 'rundownGo', row: b.row, override: !!b.override, source: panelSrc(b), by: by(b) }));
// The same as GET for Companion or a playlist system that can only send URLs; on-air lockout applies (override=1 to confirm).
route('GET', '/api/rundown/go', (q) => submit({ op: 'rundownGo', row: q.get('row') ? +q.get('row') : undefined, override: q.get('override') === '1', source: 'companion', by: qby(q) }));
route('GET', '/api/rundown/next', (q) => submit({ op: 'rundownCue', step: 1, source: 'companion', by: qby(q) }));
route('GET', '/api/rundown/back', (q) => submit({ op: 'rundownCue', step: -1, source: 'companion', by: qby(q) }));
route('GET', '/api/companion-rundown', () => {
  const r = engine.rundownState(), x = r.rows[r.next];
  return { __text: x ? `NEXT ${r.next + 1}: ${engine.lookDef(x.space, x.look)?.label || x.look}` : 'NO RUNDOWN' };
});
// Companion text for the leader/follower state of this copy, e.g. on a status button.
route('GET', '/api/companion-peer', () => {
  const st = peer.status();
  return { __text: st.standalone ? `${nodeName} single` : `${nodeName} ${st.role.toUpperCase()} · peer ${st.peer.ok ? st.peer.role || '?' : 'DOWN'}` };
});

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (req.method === 'OPTIONS') { res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type, authorization, x-lx-programmer', 'access-control-allow-methods': 'GET, POST' }); return res.end(); }
    if (url.pathname.startsWith('/api/')) {
      const writes = req.method === 'POST' || /^\/api\/(fire|onair|panic|release|trim|chase|chase\/stop)$/.test(url.pathname);
      const programmer = isProgrammer(req);
      if (token && writes && !programmer && req.headers.authorization !== `Bearer ${token}` && url.searchParams.get('token') !== token) return send(res, 401, { ok: false, message: 'Token required' });
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = url.pathname.match(r.re);
        if (!m) continue;
        if (r.programmer && !programmer) {
          const pinSet = !!engine.programmerAccess();
          return send(res, 403, { ok: false, programmer: false, pinSet, message: pinSet ? 'Setup is locked: enter the programmer PIN on the Setup page' : 'Set a programmer PIN on the Setup page first' });
        }
        if (r.programmer) isProgrammer(req, true); // a Setup request keeps the session alive
        const body = req.method === 'POST' ? await readBody(req) : {};
        if (r.programmer && body && typeof body === 'object') body.by = 'Programmer'; // Setup and look edits log as the programmer
        const out = await r.fn(url.searchParams, m.groups || {}, body, req);
        if (out && out.__status) { const { __status, ...rest } = out; return send(res, __status, rest); }
        if (out && out.__text != null) return send(res, 200, out.__text, 'text/plain; charset=utf-8');
        return send(res, out && out.ok === false && out.refused ? 409 : 200, out);
      }
      return send(res, 404, { ok: false, message: 'No such API route' });
    }
    // static files
    let p = url.pathname === '/' ? '/index.html' : url.pathname;
    if (p === '/monitor') p = '/monitor.html';
    if (p === '/status') p = '/status.html'; // read-only status for anyone in the control room
    if (p === '/brand/logo') { // the station's logo, from its profile
      if (!logoFile) return send(res, 404, 'No logo', 'text/plain');
      return fs.readFile(logoFile, (err, data) => err ? send(res, 404, 'Not found', 'text/plain') : send(res, 200, data, MIME[path.extname(logoFile).toLowerCase()] || 'application/octet-stream'));
    }
    if (p === '/setup/') { res.writeHead(302, { location: '/setup' }); return res.end(); }
    if (p === '/setup') p = '/index.html'; // the programmer's entry: same panel, opens on the unlock page
    const file = path.join(ROOT, 'public', path.normalize(p).replace(/^(\.\.[/\\])+/, ''));
    if (!file.startsWith(path.join(ROOT, 'public'))) return send(res, 403, 'Forbidden', 'text/plain');
    const isEngine = p === '/engine.js';
    const real = isEngine ? path.join(ROOT, 'src/engine.js') : file;
    fs.readFile(real, (err, data) => {
      if (err) return send(res, 404, 'Not found', 'text/plain');
      send(res, 200, data, MIME[path.extname(real)] || 'application/octet-stream');
    });
  } catch (e) {
    send(res, 400, { ok: false, message: e.message });
  }
});
hub.attach(server);
server.listen(httpPort, bindHost, () => {
  console.log(`${engine.product.name} ${VERSION}, station ${engine.station.name} (${path.relative(ROOT, configPath)}), copy ${nodeName}${peerUrl ? `, peer ${peerUrl}` : ', no peer'}`);
  console.log(`  Director panel   http://localhost:${httpPort}/`);
  console.log(`  Output monitor   http://localhost:${httpPort}/monitor`);
  console.log(`  Status           http://localhost:${httpPort}/status`);
  console.log(`  Live feed        ws://localhost:${httpPort}/ws`);
  console.log(`  RossTalk TCP ${ctl.rosstalkPort || 7788}, closures UDP ${ctl.closureUdpPort || 7789}, sACN universes ${allUniverses.join(', ')}${sender ? '' : ' (sACN off)'}`);
  engine.log('system', { message: `Started ${engine.station.id.toUpperCase()} copy ${nodeName} (${peer.role})${peerUrl ? `, peer ${peerUrl}` : ''}${sim ? ', simulation' : ''}` });
});

function shutdown() {
  engine.log('system', { message: 'Stopping' });
  hub.close();
  if (sender) sender.close(engine.outputs());
  setTimeout(() => process.exit(0), 300);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
