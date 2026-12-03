// Core engine: looks, fades, on-air lockout, work light (panic), timed shutoff, rooftop sensor,
// green screen trims, color temperature, versioned looks with rollback, and chases (the main studio's "hits").
// Pure JavaScript with no Node imports, so the same file runs in the browser demo.

import { checkStation, resolvePanel, productOf } from './station.js';
import { editRig, groupFixtures, applyPalettes, keyFixtures, fixtureUsage, expand, PALETTE_KINDS, intensityAddrs, footprintAddrs } from './rig.js';

export const SOURCES_ALLOWED_ON_AIR = new Set(['rosstalk', 'gpi', 'cc', 'closure', 'rundown', 'shutoff', 'system']);

export function parseChannels(spec) {
  if (Array.isArray(spec)) return spec.flatMap(parseChannels);
  if (typeof spec === 'number') return [spec];
  const out = [];
  for (const part of String(spec).split(',')) {
    const m = part.trim().match(/^(\d+)(?:-(\d+))?(?:\/(\d+))?$/);
    if (!m) throw new Error(`Bad channel list: ${part}`);
    const a = +m[1], b = m[2] ? +m[2] : a, step = m[3] ? +m[3] : 1;
    for (let c = a; c <= b; c += step) {
      if (c < 1 || c > 512) throw new Error(`Channel out of range: ${c}`);
      out.push(c);
    }
  }
  return out;
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const round1 = v => Math.round(v * 10) / 10;
// Playback priority per look, 1 to 10 as on Eos; 5 unless set. Intensity merges latest-takes-precedence
// unless the look says htp. Submasters, when they come, are meant to default to htp.
export const LOOK_PRIORITY_DEFAULT = 5;
export const lookPriority = d => (Number.isInteger(d?.priority) ? d.priority : LOOK_PRIORITY_DEFAULT);
// A TSL UMD destination, tidied: UDP by default, TSL 3.1 unless "5".
export function normTsl(c = {}) {
  const protocol = ['udp', 'tcp', 'off'].includes(String(c.protocol).toLowerCase()) ? String(c.protocol).toLowerCase() : 'udp';
  const version = String(c.version) === '5' || String(c.version) === '5.0' ? '5' : '3.1';
  return { protocol, host: String(c.host || '').trim(), port: Number(c.port) || (version === '5' ? 8900 : 4003), version,
    index: Number.isInteger(Number(c.index)) ? Number(c.index) : 0, screen: Number(c.screen) || 0, label: c.label == null ? null : String(c.label).slice(0, 40) };
}
export const lookMerge = d => (d?.intensity === 'htp' ? 'htp' : 'ltp');

// Piecewise-linear on log10(lux + 1), so dusk and night get most of the resolution.
export function luxToLevel(curve, lux) {
  const x = Math.log10(Math.max(0, lux) + 1);
  const pts = curve.map(([l, v]) => [Math.log10(l + 1), v]);
  if (x <= pts[0][0]) return pts[0][1];
  for (let i = 1; i < pts.length; i++) {
    if (x <= pts[i][0]) {
      const [x0, y0] = pts[i - 1], [x1, y1] = pts[i];
      return y0 + (y1 - y0) * (x - x0) / (x1 - x0);
    }
  }
  return pts[pts.length - 1][1];
}

export class Engine {
  constructor(config, opts = {}) {
    this.config = config;
    this.ctl = config.controller || {};
    // Station profile: which station this file is for, checked before anything runs.
    const chk = checkStation(config);
    if (chk.errors.length) throw new Error(`Station file has ${chk.errors.length} problem${chk.errors.length > 1 ? 's' : ''}:\n  ${chk.errors.join('\n  ')}`);
    this.warnings = chk.warnings;
    // Product name, colour and logo come from the station profile; logoUrl is where this copy serves the logo.
    this.product = { ...productOf(config), logo: opts.logoUrl || null };
    this.station = { id: config.station?.id || 'default', name: config.station?.name || this.product.name };
    this.panel = resolvePanel(config);
    this.now = opts.now || (() => Date.now());
    this.onLog = opts.onLog || (() => {});
    this.triggerLog = [];    // the last 300 triggers (RossTalk, closures, Companion, panel) and what each one fired
    this.onChange = opts.onChange || (() => {});
    this.persist = opts.persist || (() => {});
    // Rig edits (patch, groups, palettes) made on the Setup screens, kept per space beside the looks.
    this.persistRig = opts.persistRig || (() => {});
    this.onRig = opts.onRig || (() => {});
    this.library = opts.library || {}; // extra fixture profiles (config/fixtures), shown as UNCONFIRMED
    this.rig = structuredClone(opts.rigState || {});
    // Redundancy: 'leader' sends at each universe's priority, 'follower' 10 lower (see universePriority), 'syncing' nothing.
    this.outputRole = opts.outputRole || 'leader';
    this.passive = false; // a follower mirrors the leader: no sensor or shutoff decisions of its own
    this.looksTag = '';      // fingerprint of the saved looks, so a peer knows when to resend them
    this.spaces = new Map();
    this.looks = {};          // looks[space][name] = {versions:[{v, at, by, note, def}], current}
    this.health = {};
    this.rundown = { rows: null, next: 0 }; // shared rundown: null rows = the Studio's dayparts
    const saved = opts.looksState || {};
    for (const cfg of config.spaces) this._addSpace(cfg, saved[cfg.id] || {});
    this._updateLooksTag();
    this._lastTick = this.now();
  }

  // A space's settings with its edited rig (if any) in place of the station file's patch, groups and palettes.
  _effectiveCfg(cfg) {
    const r = this.rig[cfg.id];
    if (!r) return cfg;
    return { ...cfg, fixtures: r.fixtures, fixtureTypes: r.fixtureTypes, groups: r.groups, palettes: r.palettes };
  }
  _rigOf(S) {
    return { fixtures: S.cfg.fixtures || [], fixtureTypes: S.cfg.fixtureTypes || {}, groups: S.cfg.groups || {}, palettes: S.cfg.palettes || {} };
  }
  // Groups as addresses, plus the fixtures each holds (for palettes). Universes only ever grow while running.
  _buildGroups(S, cfg) {
    const groups = {};
    const universes = new Set(S.universes || []);
    const rig = { fixtures: cfg.fixtures || [], fixtureTypes: cfg.fixtureTypes || {} };
    for (const [g, def] of Object.entries(cfg.groups || {})) {
      // A group may name its own universe; otherwise it uses the space's "universe".
      const empty = def.ch === '' || def.ch == null || (Array.isArray(def.ch) && !def.ch.length);
      const u = Number(def.u ?? cfg.universe);
      if (empty && !(Number.isInteger(u) && u >= 1)) { groups[g] = { u: null, ch: [], fixtures: [] }; continue; }
      if (!Number.isInteger(u) || u < 1 || u > 63999) throw new Error(`Space ${cfg.id}, group ${g}: no valid universe (set "u" on the group or "universe" on the space)`);
      const ch = empty ? [] : parseChannels(def.ch);
      groups[g] = { u, ch, fixtures: groupFixtures(rig, { u, chList: ch }) };
      universes.add(u);
    }
    for (const f of rig.fixtures) universes.add(Number(f[2]));
    S.groups = groups;
    S.universes = [...universes];
    for (const k of ['cur', 'from', 'target']) { S[k] ||= {}; for (const u of S.universes) S[k][u] ||= new Float32Array(512); }
  }

  _addSpace(baseCfg, savedLooks) {
    const cfg = this._effectiveCfg(baseCfg);
    const S = {
      cfg, baseCfg, id: cfg.id, groups: {}, universes: [],
      look: null, onAir: false, panic: false, linkedTo: null,
      cur: {}, from: {}, target: {}, fadeStart: 0, fadeMs: 0, fading: false,
      trims: Object.fromEntries(Object.keys(cfg.trims || {}).map(k => [k, 0])),
      cct: cfg.cct ? cfg.cct.default : null,
      sensor: cfg.sensor ? { auto: false, lux: null, smooth: null, hold: false, trim: 0, floor: cfg.sensor.floor ?? 0, ceiling: cfg.sensor.ceiling ?? 100, level: null, applied: null } : null,
      lastActivity: this.now(), shutoffWarned: false,
      chase: null, // {name, step, stepAt, startedAt, endsAt, loop, prevLook, source, by}
      preview: null, // a look being edited, shown live in place of the look
      held: {},      // on-air edit lock: look name -> version still on output until the look is fired again
      stack: [],     // "ltp" spaces: looks in the order fired; each holds only the addresses it names
    };
    this._buildGroups(S, cfg);
    this.spaces.set(cfg.id, S);
    this.looks[cfg.id] = {};
    for (const [name, def] of Object.entries(cfg.looks || {})) {
      this.looks[cfg.id][name] = savedLooks[name] || { current: 1, versions: [{ v: 1, at: new Date(this.now()).toISOString(), by: 'config', note: 'From config', def }] };
    }
    // looks saved at runtime that are not in config
    for (const [name, rec] of Object.entries(savedLooks)) if (!this.looks[cfg.id][name]) this.looks[cfg.id][name] = rec;
  }

  // ---------- helpers ----------
  space(id) {
    const S = this.spaces.get(id);
    if (!S) throw new Error(`Unknown space: ${id}`);
    return S;
  }
  // The version a space is putting out: the saved one, unless an edit was saved while the space was on air.
  _liveDef(S, name) {
    const v = S.held?.[name];
    return v ? this.looks[S.id]?.[name]?.versions.find(x => x.v === v)?.def || this.lookDef(S.id, name) : this.lookDef(S.id, name);
  }
  lookDef(spaceId, name) {
    const rec = this.looks[spaceId]?.[name];
    if (!rec) return null;
    return rec.versions.find(v => v.v === rec.current).def;
  }
  _updateLooksTag() {
    // FNV-1a over the looks as JSON: cheap, and only compared for equality.
    const str = JSON.stringify(this.looks) + (Object.keys(this.rig).length ? JSON.stringify(this.rig) : '');
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    this.looksTag = h.toString(16).padStart(8, '0') + ':' + str.length;
  }
  log(type, data) {
    const entry = { t: new Date(this.now()).toISOString(), type, ...data };
    if (this._cap && type !== 'trigger') this._cap.push(entry);
    this.onLog(entry);
    return entry;
  }
  // Trigger-to-look log: execCommand wraps each trigger so the log lines it causes are tied to the input that caused
  // them, e.g. RossTalk "GPI 3" from 10.1.2.3 fired Studio Night, or was refused by the on-air lockout.
  beginTrigger() { const prev = this._cap; this._cap = []; return prev; }
  endTrigger(prev, input, result, err) {
    const caused = this._cap || [];
    this._cap = prev;
    const name = id => this.spaces.get(id)?.cfg.name || id;
    const look = (sp, n) => (n && this.spaces.has(sp) ? this.lookDef(sp, n)?.label || n : n);
    const did = caused.map(e => {
      const where = e.space === 'all' ? 'All spaces' : e.space ? name(e.space) : '';
      switch (e.type) {
        case 'fire': return { kind: 'fire', space: e.space, look: e.look, text: `${where}: ${look(e.space, e.look)}` };
        case 'chase': return { kind: 'fx', space: e.space, chase: e.chase, text: `${where}: FX ${e.chase}` };
        case 'onair': return { kind: 'onair', space: e.space, text: `${where}: ${e.on ? 'on air' : 'off air'}` };
        case 'panic': return { kind: 'panic', space: e.space, text: `${where}: work light on` };
        case 'release': return { kind: 'release', space: e.space, text: `${where}: work light off` };
        case 'rundown': return { kind: 'rundown', text: 'Rundown changed' };
        case 'refused': return { kind: 'refused', space: e.space, text: `${where ? where + ': ' : ''}refused (${e.reason})` };
        case 'unmapped': return { kind: 'unmapped', text: 'Not mapped to anything' };
        default: return null;
      }
    }).filter(Boolean);
    const ok = !err && result?.ok !== false && !result?.refused && !did.some(d => d.kind === 'refused' || d.kind === 'unmapped');
    const entry = { t: new Date(this.now()).toISOString(), ...input, ok, did,
      ...(err || (!did.length && result?.message) ? { message: String(err?.message || result.message).slice(0, 160) } : {}) };
    this.triggerLog.push(entry);
    if (this.triggerLog.length > 300) this.triggerLog.splice(0, this.triggerLog.length - 300);
    this.log('trigger', { source: input.source, input: input.input, by: input.by, ok, did: did.map(d => d.text).join('; ') || entry.message || 'nothing' });
    return entry;
  }
  triggers(n = 100, { source = null } = {}) {
    const l = source ? this.triggerLog.filter(e => e.source === source) : this.triggerLog;
    return l.slice(-Math.max(1, Math.min(300, n))).reverse();
  }
  _touch(S) { S.lastActivity = this.now(); S.shutoffWarned = false; }

  // ---------- rendering a look to channel levels (0-255) ----------
  _render(S, def, { mods = true } = {}) {
    const out = Object.fromEntries(S.universes.map(u => [u, new Float32Array(512)]));
    if (!def) return out;
    this._applyDef(S, def, out, { mods });
    return out;
  }
  // Write a look (or one chase step) into out. Only the groups and channels it names are touched.
  _applyDef(S, def, out, { mods = true, cct = true } = {}) {
    const trimMult = g => (mods && g in S.trims ? (100 + S.trims[g]) / 100 : 1);
    let any = false;
    for (const [g, pct] of Object.entries(def.groups || {})) {
      const grp = S.groups[g];
      if (!grp) continue;
      const v = clamp(pct * trimMult(g), 0, 100) * 2.55;
      for (const c of grp.ch) out[grp.u][c - 1] = v;
      if (pct > 0) any = true;
    }
    for (const [key, pct] of Object.entries(def.channels || {})) {
      const [u, c] = key.split('/').map(Number);
      if (!out[u]) out[u] = new Float32Array(512);
      out[u][c - 1] = clamp(pct, 0, 100) * 2.55;
      if (pct > 0) any = true;
    }
    if (def.palettes && this._applyPaletteRefs(S, def.palettes, out)) any = true;
    if (mods && cct && any && S.cfg.cct && S.cct != null) {
      const { group, min, max } = S.cfg.cct;
      const grp = S.groups[group];
      const f = clamp((S.cct - min) / (max - min), 0, 1);
      if (grp) for (const c of grp.ch) out[grp.u][c - 1] = f * 255;
    }
    return any;
  }

  // A look's palette references: {group or "fx:101-110": {ip, cp, pr, ...: palette number}}. Palettes are
  // looked up when the look plays, so changing a palette changes every look that uses it (as on Eos).
  _applyPaletteRefs(S, refs, out) {
    const pals = S.cfg.palettes || {}, types = S.cfg.fixtureTypes || {}, rig = this._rigOf(S);
    let any = false;
    for (const [key, ref] of Object.entries(refs || {})) {
      const list = ['pr', 'ip', 'cp', 'fp', 'bp'].filter(k => ref?.[k] != null).map(k => pals[k]?.[String(ref[k])]).filter(Boolean);
      if (!list.length) continue;
      for (const f of keyFixtures(rig, key, S.groups)) { applyPalettes(out, f, types[f[1]], list); any = true; }
    }
    return any;
  }

  _presetsByLevel(S) {
    return (S.cfg.presets || []).map(n => ({ n, def: this.lookDef(S.id, n) })).filter(p => p.def && p.def.level != null).sort((a, b) => b.def.level - a.def.level);
  }

  // Rooftop: blend between the two presets that bracket the wanted level.
  _renderLevel(S, level) {
    const ps = this._presetsByLevel(S);
    if (!ps.length) return this._render(S, null);
    let hi = ps[0], lo = ps[ps.length - 1];
    for (let i = 0; i < ps.length - 1; i++) {
      if (level <= ps[i].def.level && level >= ps[i + 1].def.level) { hi = ps[i]; lo = ps[i + 1]; break; }
    }
    const A = this._render(S, hi.def), B = this._render(S, lo.def);
    if (level >= ps[0].def.level) { // above the top preset: scale it up
      const k = level / ps[0].def.level;
      for (const u of Object.keys(A)) for (let i = 0; i < 512; i++) A[u][i] = Math.min(255, A[u][i] * (this._isIntensity(S, u, i) ? k : 1));
      return A;
    }
    if (level <= ps[ps.length - 1].def.level) { // below the lowest preset: scale it down
      const k = level / ps[ps.length - 1].def.level;
      for (const u of Object.keys(B)) for (let i = 0; i < 512; i++) B[u][i] = B[u][i] * (this._isIntensity(S, u, i) ? k : 1);
      return B;
    }
    const t = hi.def.level === lo.def.level ? 1 : (level - lo.def.level) / (hi.def.level - lo.def.level);
    const out = {};
    for (const u of Object.keys(A)) {
      out[u] = new Float32Array(512);
      for (let i = 0; i < 512; i++) out[u][i] = B[u][i] + (A[u][i] - B[u][i]) * t;
    }
    return out;
  }
  _isIntensity(S, u, i) {
    const cctGrp = S.cfg.cct && S.groups[S.cfg.cct.group];
    return !(cctGrp && cctGrp.u == u && cctGrp.ch.includes(i + 1));
  }

  _computeTarget(S) {
    const out = this._computeTargetRaw(S);
    const grp = this._workLightsHeld(S);
    if (grp) for (const c of grp.ch) if (out[grp.u]) out[grp.u][c - 1] = 0;
    return out;
  }
  // Work lights default to off in every look (they normally come up only once the broadcast day is over).
  // A space with workLights: {group, inLooks: 'off'} holds that group at zero unless the work light (panic)
  // is on, or the look up (or being previewed) is the work look or is marked workLights: true. The looks'
  // recorded levels are left as they are; the importer report flags the Eos cues that had them up.
  _workLightsHeld(S) {
    const w = S.cfg.workLights;
    if (!w || w.inLooks !== 'off' || S.panic) return null;
    const grp = S.groups[w.group];
    if (!grp) return null;
    const wants = n => n === 'work' || !!this._liveDef(S, n)?.workLights;
    if (S.preview) return S.preview.workLights ? null : grp;
    const names = S.cfg.ltp ? S.stack : [S.look];
    return names.some(n => n && wants(n)) ? null : grp;
  }
  // A look's levels as DMX, rendered on its own without touching output: the 3D model previews looks this way.
  // A layered (ltp) look brings the looks it names in "then" with it, as firing it would; work lights follow the hold.
  renderLook(spaceId, name) {
    const S = this.space(spaceId), def = this.lookDef(S.id, name);
    if (!def) throw new Error(`Unknown look: ${name}`);
    const out = this._render(S, null);
    const names = [name, ...(S.cfg.ltp ? def.then || [] : [])];
    this._mergeLooks(S, names.map(n => this.lookDef(S.id, n)), out);
    const w = S.cfg.workLights, grp = w && w.inLooks === 'off' ? S.groups[w.group] : null;
    if (grp && !names.some(n => n === 'work' || this.lookDef(S.id, n)?.workLights)) for (const c of grp.ch) out[grp.u][c - 1] = 0;
    return Object.fromEntries(Object.entries(out).map(([u, a]) => [u, Uint8Array.from(a, Math.round)]));
  }
  _computeTargetRaw(S) {
    if (S.panic) return this._render(S, this.lookDef(S.id, 'work') || { groups: {} }, { mods: false });
    if (S.chase) {
      // A chase step sits on top of the look that was up before: groups the step names are replaced,
      // everything else (talent light, for instance) stays as the look had it.
      const out = S.cfg.ltp ? this._renderStack(S) : this._render(S, S.chase.prevLook && S.chase.prevLook !== 'auto' ? this._liveDef(S, S.chase.prevLook) : null);
      const step = this.chaseDef(S.id, S.chase.name)?.steps[S.chase.step];
      if (step) this._applyDef(S, step, out, { cct: false });
      return out;
    }
    if (S.preview) return this._render(S, S.preview);
    if (S.cfg.ltp) return this._renderStack(S);
    if (S.sensor && S.sensor.auto && S.sensor.level != null) return this._renderLevel(S, S.sensor.level);
    const def = S.look ? this._liveDef(S, S.look) : null;
    if (S.sensor && def && def.level != null && S.sensor.trim) {
      return this._renderLevel(S, clamp(def.level + S.sensor.trim, 0, 100));
    }
    return this._render(S, def);
  }

  // Latest takes precedence, as an Eos fader stack: each look writes only the addresses it names,
  // so a scenic look fired after a talent look changes the set and leaves the talent light alone.
  // Playback priority comes first, as on Eos: a look at a higher priority keeps the addresses it names
  // until a base look clears the stack, whatever fires after it at a lower priority.
  _renderStack(S) {
    const out = this._render(S, null);
    this._mergeLooks(S, S.stack.map(name => this._liveDef(S, name)), out);
    return out;
  }
  // Merge looks, oldest first, into out. Per address the highest priority wins; at equal priority the
  // later look wins (LTP), except that a look marked intensity: 'htp' takes the higher of its intensity
  // and what is already there. Looks all at the defaults take the plain path, so output is as before.
  _mergeLooks(S, defs, out) {
    defs = defs.filter(Boolean);
    if (defs.every(d => lookPriority(d) === LOOK_PRIORITY_DEFAULT && lookMerge(d) === 'ltp')) {
      for (const d of defs) this._applyDef(S, d, out);
      return out;
    }
    const owner = {}, ni = this._nonIntensity(S);
    const own = u => owner[u] ||= new Uint8Array(512);
    for (const d of defs) {
      const p = lookPriority(d), htp = lookMerge(d) === 'htp';
      // Render the look over a copy of what is there (so palettes that scale levels see them), and over -1
      // everywhere to find which addresses it actually names.
      for (const key of Object.keys(d.channels || {})) { const u = Number(key.split('/')[0]); if (!out[u]) out[u] = new Float32Array(512); }
      const val = {}, mark = {};
      for (const u of Object.keys(out)) { val[u] = Float32Array.from(out[u]); mark[u] = new Float32Array(512).fill(-1); }
      this._applyDef(S, d, val);
      this._applyDef(S, d, mark);
      for (const u of Object.keys(mark)) {
        const m = mark[u], v = val[u], o = out[u], w = own(u);
        for (let i = 0; i < 512; i++) {
          if (m[i] === -1) continue;
          const x = v[i];
          if (p > w[i]) { o[i] = x; w[i] = p; }
          else if (p === w[i]) o[i] = htp && !ni.has(`${u}/${i}`) ? Math.max(o[i], x) : x;
        }
      }
    }
    return out;
  }
  // Addresses that are not intensity: a patched fixture's colour, focus and other parameters, plus the
  // colour-temperature group. HTP looks merge intensity only; everything else stays latest takes precedence.
  _nonIntensity(S) {
    const c = S._ni, cct = S.cfg.cct && S.groups[S.cfg.cct.group];
    if (c && c.fixtures === S.cfg.fixtures && c.types === S.cfg.fixtureTypes && c.cct === cct) return c.set;
    const set = new Set(), types = S.cfg.fixtureTypes || {};
    for (const f of S.cfg.fixtures || []) {
      const t = types[f[1]];
      if (!t) continue;
      const mine = new Set(intensityAddrs(f, t));
      for (const a of footprintAddrs(f, t)) if (!mine.has(a)) set.add(`${f[2]}/${a - 1}`);
    }
    if (cct) for (const ch of cct.ch) set.add(`${cct.u}/${ch - 1}`);
    S._ni = { fixtures: S.cfg.fixtures, types: S.cfg.fixtureTypes, cct, set };
    return set;
  }
  _push(S, name) {
    const def = this.lookDef(S.id, name);
    if (!def) return;
    if (def.base || name === 'off') S.stack = [];
    S.stack = S.stack.filter(n => n !== name);
    S.stack.push(name);
    if (S.stack.length > 8) S.stack.shift();
  }
  _stackLabel(S) {
    return S.stack.map(n => this.lookDef(S.id, n)?.label || n).join(' + ') || null;
  }

  _retarget(S, fadeSec) {
    const tgt = this._computeTarget(S);
    for (const u of S.universes) {
      S.from[u].set(S.cur[u]);
      S.target[u].set(tgt[u] || new Float32Array(512));
    }
    S.fadeStart = this.now();
    S.fadeMs = Math.max(0, (fadeSec ?? this.ctl.defaultFadeSec ?? 3) * 1000);
    S.fading = true;
    if (S.fadeMs === 0) this._step(S, this.now());
    this.onChange('space', S.id);
  }

  _step(S, now) {
    if (!S.fading) return false;
    const t = S.fadeMs === 0 ? 1 : clamp((now - S.fadeStart) / S.fadeMs, 0, 1);
    for (const u of S.universes) {
      const a = S.from[u], b = S.target[u], c = S.cur[u];
      for (let i = 0; i < 512; i++) c[i] = a[i] + (b[i] - a[i]) * t;
    }
    if (t >= 1) S.fading = false;
    return true;
  }

  // ---------- actions ----------
  fire(spaceId, look, { source = 'api', by = source, fade, override = false, _linked = false } = {}) {
    const S = this.space(spaceId);
    const def = this.lookDef(spaceId, look);
    if (!def) throw new Error(`Unknown look "${look}" for ${S.cfg.name}`);
    if (S.onAir && !SOURCES_ALLOWED_ON_AIR.has(source) && !override) {
      this.log('refused', { space: spaceId, look, source, by, reason: 'on-air lockout' });
      return { ok: false, refused: 'on-air lockout', message: `${S.cfg.name} ON AIR. Locked.` };
    }
    const stoppedChase = S.chase ? S.chase.name : null;
    S.chase = null;
    S.preview = null;
    S.look = look;
    // An explicit fire sends the saved version, ending any on-air hold on this look and the looks it brings.
    for (const n of [look, ...(def.then || [])]) delete S.held[n];
    if (S.cfg.ltp) { this._push(S, look); for (const n of def.then || []) this._push(S, n); }
    if (S.sensor) S.sensor.auto = false;
    this._touch(S);
    this._retarget(S, fade ?? def.fade);
    if (stoppedChase) this.log('chase-stop', { space: spaceId, chase: stoppedChase, reason: `look ${look} fired`, source, by });
    this.log('fire', { space: spaceId, look, source, by, version: this.looks[spaceId][look].current, ...(override ? { override: true } : {}), ...(S.panic ? { note: 'work light still on: look will show on release' } : {}) });
    if (S.linkedTo && !_linked) {
      const L = this.spaces.get(S.linkedTo);
      if (L && this.lookDef(L.id, look)) this.fire(L.id, look, { source, by, fade, override, _linked: true });
    }
    const fadeSec = Number(fade ?? def.fade ?? this.ctl.defaultFadeSec ?? 3) || 0;
    return { ok: true, space: spaceId, look, version: this.looks[spaceId][look].current, fade: fadeSec, onAir: S.onAir, ...(override ? { override: true } : {}) };
  }

  panic(target = 'all', { by = 'api', source = 'api' } = {}) {
    const list = target === 'all' ? [...this.spaces.values()] : [this.space(target)];
    const stopped = [];
    for (const S of list) {
      if (S.chase) { stopped.push(`${S.id}:${S.chase.name}`); S.look = S.chase.prevLook; S.chase = null; }
      S.panic = true; this._touch(S); this._retarget(S, 0);
    }
    this.log('panic', { space: target, by, source, ...(stopped.length ? { chasesStopped: stopped } : {}) });
    return { ok: true };
  }
  release(target = 'all', { by = 'api', source = 'api' } = {}) {
    const list = target === 'all' ? [...this.spaces.values()] : [this.space(target)];
    for (const S of list) { if (!S.panic) continue; S.panic = false; this._touch(S); this._retarget(S, this.ctl.defaultFadeSec ?? 3); }
    this.log('release', { space: target, by, source });
    return { ok: true };
  }
  setOnAir(spaceId, on, { by = 'api', source = 'api' } = {}) {
    const S = this.space(spaceId);
    S.onAir = !!on; this._touch(S);
    // Going on air ends an Edit preview, so output goes back to the look that was fired.
    if (S.onAir && S.preview) { S.preview = null; this._retarget(S, 0.5); this.log('preview', { space: spaceId, on: false, by, note: 'ended: on air' }); }
    this.log('onair', { space: spaceId, on: S.onAir, by, source });
    this.onChange('space', spaceId);
    return { ok: true, onAir: S.onAir };
  }
  setLink(spaceId, otherId, { by = 'api' } = {}) {
    const S = this.space(spaceId);
    if (otherId) this.space(otherId);
    S.linkedTo = otherId || null;
    this.log('link', { space: spaceId, linkedTo: S.linkedTo, by });
    this.onChange('space', spaceId);
    return { ok: true };
  }
  setTrim(spaceId, group, value, { by = 'api' } = {}) {
    const S = this.space(spaceId);
    if (!(group in S.trims)) throw new Error(`${S.cfg.name} has no trim "${group}"`);
    S.trims[group] = clamp(Number(value), -50, 50);
    this._touch(S); this._retarget(S, 0.3);
    this.log('trim', { space: spaceId, group, value: S.trims[group], by });
    return { ok: true, value: S.trims[group] };
  }
  setCct(spaceId, kelvin, { by = 'api' } = {}) {
    const S = this.space(spaceId);
    if (!S.cfg.cct) throw new Error(`${S.cfg.name} has no color temperature control`);
    S.cct = Math.round(clamp(Number(kelvin), S.cfg.cct.min, S.cfg.cct.max));
    this._touch(S); this._retarget(S, 1);
    this.log('cct', { space: spaceId, kelvin: S.cct, by });
    return { ok: true, kelvin: S.cct };
  }
  // match every space that has CCT control to one target
  setCctAll(kelvin, opts = {}) {
    for (const S of this.spaces.values()) if (S.cfg.cct) this.setCct(S.id, kelvin, opts);
    return { ok: true };
  }
  touch(spaceId, { by = 'api' } = {}) {
    const S = this.space(spaceId); this._touch(S);
    this.log('keep-on', { space: spaceId, by });
    this.onChange('space', spaceId);
    return { ok: true };
  }

  // Show a look being edited live, in place of the look. def null ends the preview.
  setPreview(spaceId, def, { source = 'api', by = source, override = false, fade = 0.3 } = {}) {
    const S = this.space(spaceId);
    // On-air edit lock: Edit never reaches output while the space is on air, override or not.
    if (def && S.onAir) {
      this.log('refused', { space: spaceId, preview: true, source, by, reason: 'on-air edit lock' });
      return { ok: false, refused: 'on-air edit lock', message: `${S.cfg.name} ON AIR. Preview is locked until it is off air.` };
    }
    const was = !!S.preview;
    S.preview = def ? { groups: def.groups || {}, ...(def.channels ? { channels: def.channels } : {}), ...(def.palettes ? { palettes: def.palettes } : {}), ...(def.workLights ? { workLights: true } : {}) } : null;
    if (def && S.chase) { S.look = S.chase.prevLook; S.chase = null; }
    this._touch(S);
    this._retarget(S, fade);
    if (was !== !!def) this.log('preview', { space: spaceId, on: !!def, by });
    return { ok: true, preview: !!def };
  }
  // Delete a recorded look. Looks from the station file stay; edit them instead.
  deleteLook(spaceId, name, { by = 'api' } = {}) {
    const S = this.space(spaceId);
    const rec = this.looks[spaceId]?.[name];
    if (!rec) throw new Error(`Unknown look ${name}`);
    if (S.cfg.looks && name in S.cfg.looks) throw new Error(`${name}: station file look. Cannot delete.`);
    if (S.look === name || S.chase?.prevLook === name || S.stack.includes(name)) throw new Error(`${name}: live. Fire another look first.`);
    if ([...(S.cfg.dayparts || []), ...(S.cfg.specials || []), ...(S.cfg.presets || [])].includes(name)) throw new Error(`${name}: on panel. Cannot delete.`);
    delete this.looks[spaceId][name];
    this._updateLooksTag();
    this.persist(this.looks);
    this.log('delete', { space: spaceId, look: name, versions: rec.versions.length, by });
    this.onChange('space', spaceId);
    return { ok: true, deleted: name };
  }
  // ---------- rig: patch, groups, palettes (Setup screens, programmer only) ----------
  // Current version of every look in a space, for "what uses this" answers.
  _looksNow(spaceId) { return Object.fromEntries(Object.keys(this.looks[spaceId] || {}).map(n => [n, this.lookDef(spaceId, n)])); }
  // Groups the space's own settings depend on: those can't be deleted from Setup.
  _lockedGroups(S) {
    const b = S.baseCfg, out = {};
    if (b.cct?.group) out[b.cct.group] = 'It sets colour temperature for this space. Change that in the station file first.';
    if (b.workLights?.group) out[b.workLights.group] = 'It is the work light group. Change that in the station file first.';
    for (const g of Object.keys(b.trims || {})) out[g] = 'It has a trim on the panel. Change that in the station file first.';
    for (const [n, c] of Object.entries(b.chases || {})) for (const st of c.steps || []) for (const g of Object.keys(st.groups || {})) out[g] ||= `Hit "${c.label || n}" uses it. Change that in the station file first.`;
    return out;
  }
  // The shared programmer PIN, kept hashed with the rig (rig._access) so it is saved in rig.json and goes to
  // the peer copy with the patch. The server hashes it; the engine only stores what it is given.
  programmerAccess() { return this.rig._access || null; }
  setProgrammerPin(access, { by = 'Programmer' } = {}) {
    if (access && !(/^[0-9a-f]{32}$/.test(String(access.salt)) && /^[0-9a-f]{40}$/.test(String(access.hash)) && Number(access.iter) >= 1000 && Number(access.iter) <= 1e6)) throw new Error('Bad PIN record');
    const had = !!this.rig._access;
    if (access) this.rig._access = { salt: access.salt, hash: access.hash, iter: Number(access.iter), at: new Date(this.now()).toISOString() };
    else delete this.rig._access;
    this._updateLooksTag();
    this.persistRig(this.rig);
    this.log('setup', { by, message: access ? (had ? 'Programmer PIN changed' : 'Programmer PIN set') : 'Programmer PIN cleared' });
    this.onRig(null);
    return { ok: true, message: access ? (had ? 'PIN changed' : 'PIN set') : 'PIN cleared' };
  }
  rigState(spaceId) {
    const S = this.space(spaceId);
    const rig = this._rigOf(S), looks = this._looksNow(S.id), locked = this._lockedGroups(S);
    const usedBy = {};
    for (const [g, d] of Object.entries(S.groups)) usedBy[g] = { fixtures: d.fixtures.map(f => f[0]), looks: Object.entries(looks).filter(([, def]) => def?.groups?.[g] != null || def?.palettes?.[g]).map(([n]) => n), locked: locked[g] || null };
    return {
      space: S.id, name: S.cfg.name, edited: !!this.rig[S.id], editedAt: this.rig[S.id]?.at || null, editedBy: this.rig[S.id]?.by || null,
      fixtures: rig.fixtures, fixtureTypes: rig.fixtureTypes, groups: Object.fromEntries(Object.entries(rig.groups).map(([g, d]) => [g, { ...d, ...usedBy[g] }])),
      palettes: rig.palettes, paletteKinds: PALETTE_KINDS,
      profiles: { ...Object.fromEntries(Object.entries(this.library).map(([id, t]) => [id, { ...t, library: true }])), ...rig.fixtureTypes },
      looks: Object.entries(looks).map(([n, d]) => ({ name: n, label: d?.label || n, layer: d?.layer || null, base: !!d?.base, priority: lookPriority(d), intensity: lookMerge(d) })),
      lookPriorityDefault: LOOK_PRIORITY_DEFAULT,
      // other spaces' fixtures, so the patch grid shows what is already taken on a shared universe
      priorities: this.universePriorities(),
      others: [...this.spaces.values()].filter(o => o !== S).flatMap(o => (o.cfg.fixtures || []).map(f => ({ space: o.cfg.name, ch: f[0], u: f[2], addr: f[3], n: Math.max(1, Number(o.cfg.fixtureTypes?.[f[1]]?.footprint) || 1), label: f[4] || '' }))),
    };
  }
  fixtureUsage(spaceId, ch) { const S = this.space(spaceId); return fixtureUsage(this._rigOf(S), ch, this._looksNow(S.id)); }
  // One edit from the Setup screens. Checks (args.check) only answer what would be affected.
  editRig(spaceId, action, args = {}, { by = 'api', override = false } = {}) {
    const S = this.space(spaceId);
    if (action === 'reset') {
      if (!this.rig[S.id]) return { ok: true, message: 'Already as the station file has it' };
      if (S.onAir && !override) return { ok: false, refused: 'on-air lockout', message: `${S.cfg.name} ON AIR. Resetting the patch changes the output now. Override?` };
      delete this.rig[S.id];
      return this._rigChanged(S, 'reset', { by, note: 'Patch reset to the station file' }, { ok: true, message: `${S.cfg.name}: patch, groups and palettes back to the station file` });
    }
    const work = structuredClone(this._rigOf(S));
    const others = [...this.spaces.values()].filter(o => o !== S).map(o => ({ space: o.cfg.name, fixtures: o.cfg.fixtures || [], fixtureTypes: o.cfg.fixtureTypes || {} }));
    const looks = this._looksNow(S.id);
    const r = editRig(work, action, args, { library: this.library, others, looks, locked: this._lockedGroups(S) });
    if (args.check) return r;
    // Most edits change what this space is putting out right now, so they follow the on-air lockout.
    if (S.onAir && !override && action !== 'editGroup') return { ok: false, refused: 'on-air lockout', message: `${S.cfg.name} ON AIR. This ${action.replace(/[A-Z]/g, m => ' ' + m.toLowerCase())} can change the output now. Override?` };
    this.rig[S.id] = { ...work, at: new Date(this.now()).toISOString(), by };
    const res = this._rigChanged(S, action, { by, note: r.message }, r);
    // A deleted fixture's recorded levels come out of the looks (new versions, so it can be rolled back).
    if (action === 'deleteFixture') {
      const f = r.deleted;
      const dead = new Set((res.deadKeys || []));
      delete res.deadKeys;
      for (const { look } of r.looks || []) {
        const def = this.lookDef(S.id, look);
        const ch = Object.fromEntries(Object.entries(def.channels || {}).filter(([k]) => !dead.has(k)));
        if (Object.keys(ch).length !== Object.keys(def.channels || {}).length) this.saveLook(S.id, look, { ...structuredClone(def), channels: ch }, { by, note: `Channel ${f} deleted from the patch` });
      }
    }
    return res;
  }
  _rigChanged(S, action, { by, note }, r) {
    const old = S.cfg;
    S.cfg = this._effectiveCfg(S.baseCfg);
    this._buildGroups(S, S.cfg);
    if (action === 'deleteFixture') {
      const f = old.fixtures.find(x => x[0] === r.deleted), t = old.fixtureTypes?.[f?.[1]];
      r = { ...r, deadKeys: f ? Array.from({ length: Math.max(1, t?.footprint || 1) }, (_, i) => `${f[2]}/${f[3] + i}`) : [] };
    }
    this._updateLooksTag();
    this.persistRig(this.rig);
    this.log('rig', { space: S.id, action, by, message: note });
    this._retarget(S, 0);
    this.onChange('space', S.id);
    this.onRig(S.id);
    return r;
  }

  // ---------- chases (the "hits" bank) ----------
  chaseDef(spaceId, name) { return this.space(spaceId).cfg.chases?.[name] || null; }
  _stepMs(step) { return Math.max(50, ((step.fade ?? 0) + (step.hold ?? 0.5)) * 1000); }

  fireChase(spaceId, name, { source = 'api', by = source, override = false, loop } = {}) {
    const S = this.space(spaceId);
    const def = this.chaseDef(spaceId, name);
    if (!def || !def.steps?.length) throw new Error(`Unknown chase "${name}" for ${S.cfg.name}`);
    if (S.onAir && !SOURCES_ALLOWED_ON_AIR.has(source) && !override) {
      this.log('refused', { space: spaceId, chase: name, source, by, reason: 'on-air lockout' });
      return { ok: false, refused: 'on-air lockout', message: `${S.cfg.name} ON AIR. Locked.` };
    }
    if (S.panic) {
      this.log('refused', { space: spaceId, chase: name, source, by, reason: 'work light on' });
      return { ok: false, refused: 'work light', message: `${S.cfg.name} PANIC active. Release first.` };
    }
    const now = this.now();
    const doLoop = loop ?? !!def.loop;
    const prevLook = S.chase ? S.chase.prevLook : S.look; // a hit fired over a hit still returns to the look underneath
    S.preview = null;
    S.chase = { name, step: 0, stepAt: now, startedAt: now, endsAt: doLoop ? null : now + (def.runSec ?? 20) * 1000, loop: doLoop, prevLook, source, by };
    if (S.sensor) S.sensor.auto = false;
    this._touch(S);
    this._retarget(S, def.steps[0].fade ?? 0);
    this.log('chase', { space: spaceId, chase: name, loop: doLoop, runSec: doLoop ? null : def.runSec ?? 20, returnTo: prevLook, source, by, ...(override ? { override: true } : {}) });
    return { ok: true, space: spaceId, chase: name, loop: doLoop };
  }

  stopChase(spaceId, { source = 'api', by = source, override = false, reason = 'stopped' } = {}) {
    const S = this.space(spaceId);
    if (!S.chase) return { ok: true, running: false };
    if (S.onAir && !SOURCES_ALLOWED_ON_AIR.has(source) && !override) {
      this.log('refused', { space: spaceId, chase: S.chase.name, action: 'stop', source, by, reason: 'on-air lockout' });
      return { ok: false, refused: 'on-air lockout', message: `${S.cfg.name} ON AIR. Locked.` };
    }
    const { name, prevLook } = S.chase;
    const def = this.chaseDef(spaceId, name);
    S.chase = null;
    S.look = prevLook;
    this._touch(S);
    this._retarget(S, def?.returnFadeSec ?? 2);
    this.log('chase-stop', { space: spaceId, chase: name, reason, returnTo: prevLook, source, by });
    return { ok: true, running: false, returnTo: prevLook };
  }

  // Advance a running chase. The timeline is fixed by the start time, so two copies stay in step.
  _advanceChase(S, now) {
    const c = S.chase;
    if (!c) return;
    const def = this.chaseDef(S.id, c.name);
    if (!def) { S.chase = null; return; }
    if (!this.passive && c.endsAt != null && now >= c.endsAt) {
      this.stopChase(S.id, { source: 'system', by: 'chase timer', reason: 'run time over' });
      return;
    }
    let moved = false, guard = 0;
    while (now >= c.stepAt + this._stepMs(def.steps[c.step]) && guard++ < 1000) {
      c.stepAt += this._stepMs(def.steps[c.step]);
      c.step = (c.step + 1) % def.steps.length;
      moved = true;
    }
    if (moved) {
      // the step's fade starts at its place on the timeline, not at whichever tick noticed it
      this._retarget(S, def.steps[c.step].fade ?? 0);
      S.fadeStart = Math.min(now, c.stepAt);
      this._step(S, now);
    }
  }

  // rooftop sensor
  sensorReading(spaceId, lux) {
    const S = this.space(spaceId);
    if (!S.sensor) throw new Error(`${S.cfg.name} has no light sensor`);
    S.sensor.lux = Math.max(0, Number(lux));
    if (S.sensor.smooth == null) S.sensor.smooth = S.sensor.lux;
    this.health.sensor = { at: this.now(), space: spaceId };
    return { ok: true };
  }
  setSensorMode(spaceId, { auto, hold, trim, floor, ceiling } = {}, { by = 'api', source = 'api', override = false } = {}) {
    const S = this.space(spaceId);
    if (!S.sensor) throw new Error(`${S.cfg.name} has no light sensor`);
    if (auto !== undefined && S.onAir && !SOURCES_ALLOWED_ON_AIR.has(source) && !override) {
      return { ok: false, refused: 'on-air lockout', message: `${S.cfg.name} ON AIR. Locked.` };
    }
    if (auto !== undefined) { S.sensor.auto = !!auto; if (auto) S.look = 'auto'; }
    if (hold !== undefined) S.sensor.hold = !!hold;
    if (trim !== undefined) S.sensor.trim = clamp(Number(trim), -30, 30);
    if (floor !== undefined) S.sensor.floor = clamp(Number(floor), 0, 100);
    if (ceiling !== undefined) S.sensor.ceiling = clamp(Number(ceiling), 0, 100);
    this._touch(S);
    this._updateSensorLevel(S, true);
    S.sensor.applied = S.sensor.level;
    this._retarget(S, 1);
    this.log('sensor', { space: spaceId, auto: S.sensor.auto, hold: S.sensor.hold, trim: S.sensor.trim, floor: S.sensor.floor, ceiling: S.sensor.ceiling, by });
    return { ok: true };
  }
  _updateSensorLevel(S, force = false) {
    const s = S.sensor;
    if (!s || s.smooth == null) return false;
    if (s.hold && !force && s.level != null) return false;
    const base = luxToLevel(S.cfg.sensor.curve, s.smooth);
    s.level = clamp(clamp(base + s.trim, s.floor, s.ceiling), 0, 100);
    return true;
  }

  // ---------- versioned looks ----------
  saveLook(spaceId, name, def, { by = 'api', note = '' } = {}) {
    const S = this.space(spaceId);
    if (!/^[a-z0-9_-]{1,32}$/i.test(name)) throw new Error('Look names are letters, numbers, - and _ (32 max)');
    const rec = this.looks[spaceId][name] ||= { current: 0, versions: [] };
    const v = (rec.versions.at(-1)?.v || 0) + 1;
    const prev = rec.current ? this.lookDef(spaceId, name) : null;
    const was = rec.current;
    const clean = { label: def.label || prev?.label || name, fade: def.fade ?? prev?.fade ?? 3, ...(def.level != null || prev?.level != null ? { level: def.level ?? prev.level } : {}), groups: def.groups || {}, ...(def.channels ? { channels: def.channels } : {}) };
    for (const k of ['layer', 'base', 'then', 'workLights', 'priority', 'intensity']) { const x = def[k] ?? prev?.[k]; if (x != null) clean[k] = x; }
    if (clean.priority != null && !(Number.isInteger(clean.priority) && clean.priority >= 1 && clean.priority <= 10)) throw new Error('Look priority is a whole number from 1 to 10 (5 is normal)');
    if (clean.intensity != null && !['ltp', 'htp'].includes(clean.intensity)) throw new Error('Look intensity is ltp or htp');
    if (clean.priority === LOOK_PRIORITY_DEFAULT) delete clean.priority;
    if (clean.intensity === 'ltp') delete clean.intensity;
    if (def.palettes && Object.keys(def.palettes).length) clean.palettes = def.palettes;
    rec.versions.push({ v, at: new Date(this.now()).toISOString(), by, note, def: clean });
    rec.current = v;
    this._updateLooksTag();
    this.log('save', { space: spaceId, look: name, version: v, by, note });
    this.persist(this.looks);
    const live = S.look === name || S.stack.includes(name) || S.chase?.prevLook === name;
    if (live && S.onAir) {
      // On-air edit lock: the new version is saved, but output keeps the version that was fired until it is fired again.
      if (was && !S.held[name]) S.held[name] = was;
      this.log('held', { space: spaceId, look: name, version: v, onOutput: S.held[name] || null, by });
      this.onChange('space', spaceId);
      return { ok: true, version: v, held: true, message: `Saved v${v}. ${S.cfg.name} is ON AIR: output keeps the old version until you fire it.` };
    }
    delete S.held[name];
    if (live) this._retarget(S, 1);
    return { ok: true, version: v };
  }
  // A look's playback priority (1-10, 5 normal) and intensity merge (ltp or htp), from Setup. Saved as a new
  // version of the look, so it rolls back with the look and follows the on-air edit lock like any other save.
  setLookPlayback(spaceId, name, { priority, intensity } = {}, { by = 'Programmer' } = {}) {
    const def = this.lookDef(spaceId, name);
    if (!def) throw new Error(`Unknown look: ${name}`);
    const next = { ...structuredClone(def) };
    if (priority !== undefined) next.priority = priority == null ? LOOK_PRIORITY_DEFAULT : Number(priority);
    if (intensity !== undefined) next.intensity = intensity == null ? 'ltp' : String(intensity).toLowerCase();
    if (next.priority != null && !(Number.isInteger(next.priority) && next.priority >= 1 && next.priority <= 10)) throw new Error('Look priority is a whole number from 1 to 10 (5 is normal)');
    if (next.intensity != null && !['ltp', 'htp'].includes(next.intensity)) throw new Error('Look intensity is ltp or htp');
    if (lookPriority(next) === lookPriority(def) && lookMerge(next) === lookMerge(def)) return { ok: true, unchanged: true, priority: lookPriority(def), intensity: lookMerge(def) };
    const note = `Playback priority ${lookPriority(next)}, intensity ${lookMerge(next).toUpperCase()}`;
    const r = this.saveLook(spaceId, name, next, { by, note });
    return { ...r, priority: lookPriority(next), intensity: lookMerge(next), message: r.message || `${def.label || name}: ${note.toLowerCase().replace(/^p/, 'P')}` };
  }
  // Save what the space is putting out right now as a look (channel levels)
  saveCurrentAsLook(spaceId, name, opts = {}) {
    const S = this.space(spaceId);
    const channels = {};
    for (const u of S.universes) S.cur[u].forEach((v, i) => { if (v > 0.5) channels[`${u}/${i + 1}`] = round1(v / 2.55); });
    return this.saveLook(spaceId, name, { label: opts.label || name, channels, groups: {} }, opts);
  }
  // Capture from another console (e.g. Eos) via sACN frames {universe: Uint8Array(512)}
  captureLook(spaceId, name, frames, opts = {}) {
    const S = this.space(spaceId);
    const channels = {};
    let n = 0;
    for (const u of S.universes) {
      const f = frames[u];
      if (!f) continue;
      n++;
      f.forEach((v, i) => { if (v > 0) channels[`${u}/${i + 1}`] = round1(v / 2.55); });
    }
    if (!n) throw new Error(`No sACN seen yet on universe ${S.universes.join(', ')}`);
    return this.saveLook(spaceId, name, { label: opts.label || name, channels, groups: {} }, { ...opts, note: opts.note || 'Captured from sACN' });
  }
  rollback(spaceId, name, version, { by = 'api' } = {}) {
    const rec = this.looks[spaceId]?.[name];
    if (!rec) throw new Error(`Unknown look ${name}`);
    const old = rec.versions.find(v => v.v === Number(version));
    if (!old) throw new Error(`No version ${version} of ${name}`);
    return this.saveLook(spaceId, name, structuredClone(old.def), { by, note: `Rollback to v${old.v}` });
  }
  history(spaceId, name) {
    const rec = this.looks[spaceId]?.[name];
    return rec ? { current: rec.current, versions: rec.versions.map(({ v, at, by, note }) => ({ v, version: v, at, by: by || 'unknown', note: note || '' })) } : null;
  }

  // ---------- time ----------
  tick() {
    const now = this.now();
    const dt = Math.max(0, (now - this._lastTick) / 1000);
    this._lastTick = now;
    let changed = false;
    const warnMs = (this.ctl.shutoffWarnMin ?? 5) * 60000;
    for (const S of this.spaces.values()) {
      this._advanceChase(S, now);
      if (this.passive) { if (this._step(S, now)) changed = true; continue; }
      // sensor smoothing (exponential, ~smoothingSec time constant)
      if (S.sensor && S.sensor.lux != null) {
        const tc = S.cfg.sensor.smoothingSec || 60;
        S.sensor.smooth += (S.sensor.lux - S.sensor.smooth) * (1 - Math.exp(-dt / tc));
        if (S.sensor.auto && !S.panic && this._updateSensorLevel(S)) {
          if (S.sensor.applied == null || Math.abs(S.sensor.level - S.sensor.applied) >= 0.5) {
            S.sensor.applied = S.sensor.level;
            this._retarget(S, S.cfg.sensor.fadeSec ?? 3);
          }
        }
      }
      // timed shutoff
      const min = S.cfg.idleShutoffMin || 0;
      if (min > 0 && S.look && S.look !== 'off' && !S.onAir && !S.panic && !S.chase) {
        const idle = now - S.lastActivity;
        if (!S.shutoffWarned && idle >= min * 60000 - warnMs) {
          S.shutoffWarned = true;
          this.log('shutoff-warning', { space: S.id, inMin: Math.max(0, Math.round((min * 60000 - idle) / 60000)) });
          this.onChange('space', S.id);
        }
        if (idle >= min * 60000) {
          this.fire(S.id, 'off', { source: 'shutoff', by: 'timer' });
          this.log('shutoff', { space: S.id, afterMin: min });
        }
      }
      if (this._step(S, now)) changed = true;
    }
    return changed;
  }

  // ---------- redundancy: whole-state snapshot for the peer ----------
  // Levels are sent sparse (non-zero channels only) with the fade's remaining time, so a follower
  // that imports it tracks the leader's output exactly, mid-fade included.
  exportState({ withLooks = false } = {}) {
    const now = this.now();
    const sparse = arrs => { const o = {}; for (const [u, a] of Object.entries(arrs)) { const m = {}; a.forEach((v, i) => { if (v > 0.001) m[i] = Math.round(v * 100) / 100; }); o[u] = m; } return o; };
    const spaces = {};
    for (const S of this.spaces.values()) {
      const remain = S.fading ? Math.max(0, S.fadeStart + S.fadeMs - now) : 0;
      spaces[S.id] = {
        look: S.look, onAir: S.onAir, panic: S.panic, linkedTo: S.linkedTo, trims: { ...S.trims }, cct: S.cct,
        preview: S.preview, stack: [...S.stack], held: { ...S.held },
        sensor: S.sensor ? { ...S.sensor } : null, idleMs: now - S.lastActivity, shutoffWarned: S.shutoffWarned,
        fadeRemainingMs: remain, cur: sparse(S.cur), target: sparse(S.target),
        chase: S.chase ? { name: S.chase.name, step: S.chase.step, stepElapsedMs: now - S.chase.stepAt, runElapsedMs: now - S.chase.startedAt,
          remainingMs: S.chase.endsAt == null ? null : Math.max(0, S.chase.endsAt - now), loop: S.chase.loop, prevLook: S.chase.prevLook, source: S.chase.source, by: S.chase.by } : null,
      };
    }
    return { looksTag: this.looksTag, spaces, rundown: structuredClone(this.rundown), ...(withLooks ? { looks: this.looks, rig: this.rig } : {}) };
  }
  importState(snap, { resumeFades = true } = {}) {
    const now = this.now();
    if (snap.rig) {
      // the leader's rig edits come with its looks: rebuild every space whose rig changed
      const before = JSON.stringify(this.rig);
      this.rig = structuredClone(snap.rig);
      if (JSON.stringify(this.rig) !== before) {
        for (const S of this.spaces.values()) { S.cfg = this._effectiveCfg(S.baseCfg); this._buildGroups(S, S.cfg); }
        this.persistRig(this.rig);
        this.onRig(null);
      }
    }
    if (snap.looks) { this.looks = structuredClone(snap.looks); this._updateLooksTag(); }
    if (snap.rundown) this.rundown = { rows: Array.isArray(snap.rundown.rows) ? snap.rundown.rows : null, next: Number(snap.rundown.next) || 0 };

    for (const [id, x] of Object.entries(snap.spaces || {})) {
      const S = this.spaces.get(id);
      if (!S) continue;
      S.look = x.look; S.onAir = !!x.onAir; S.panic = !!x.panic; S.linkedTo = x.linkedTo || null;
      S.preview = x.preview || null;
      S.held = { ...(x.held || {}) };
      S.stack = (x.stack || []).filter(n => this.looks[id]?.[n]);
      for (const g of Object.keys(S.trims)) if (x.trims && g in x.trims) S.trims[g] = x.trims[g];
      if (S.cfg.cct && x.cct != null) S.cct = x.cct;
      if (S.sensor && x.sensor) Object.assign(S.sensor, x.sensor);
      S.lastActivity = now - (x.idleMs || 0); S.shutoffWarned = !!x.shutoffWarned;
      S.chase = x.chase && this.chaseDef(id, x.chase.name) ? {
        name: x.chase.name, step: x.chase.step | 0, stepAt: now - (x.chase.stepElapsedMs || 0), startedAt: now - (x.chase.runElapsedMs || 0),
        endsAt: x.chase.remainingMs == null ? null : now + x.chase.remainingMs, loop: !!x.chase.loop, prevLook: x.chase.prevLook ?? null,
        source: x.chase.source, by: x.chase.by } : null;
      const fill = (dst, src) => { for (const u of S.universes) { dst[u].fill(0); for (const [i, v] of Object.entries((src || {})[u] || {})) dst[u][+i] = v; } };
      fill(S.cur, x.cur); fill(S.target, x.target);
      for (const u of S.universes) S.from[u].set(S.cur[u]);
      const remain = resumeFades ? x.fadeRemainingMs || 0 : 0;
      S.fadeStart = now; S.fadeMs = remain; S.fading = remain > 0;
      if (!S.fading) for (const u of S.universes) S.cur[u].set(S.target[u]);
    }
    this.onChange('import');
  }

  // ---------- output ----------
  // ---------- sACN priority, per universe ----------
  // Each universe goes out at one priority, set by the programmer in Setup (rig._universes, saved in rig.json and
  // copied to the peer) or else the station file's (the highest space priority on it, normally 150). Panic and the
  // backup copy move with it, keeping the station file's spacing: at 150 the leader sends 150, a panic 200, the
  // backup copy 140 (190 in panic); set a universe to 120 and they become 120, 170, 110 and 160. So the main
  // controller always wins over the backup, and a panic over both, on every universe.
  _basePriority(u) {
    let best = 0;
    for (const S of this.spaces.values()) if (S.universes.includes(Number(u))) best = Math.max(best, S.cfg.priority ?? 150);
    return best || 150;
  }
  universePriority(u) {
    const set = this.rig._universes?.[String(u)]?.priority;
    const base = Number.isInteger(set) ? set : this._basePriority(u);
    const sacn = this.ctl.sacn || {};
    const lift = (sacn.panicPriority ?? 200) - 150, drop = 150 - (sacn.backupPriority ?? 140);
    const clamp = v => Math.max(1, Math.min(200, v));
    return { priority: base, set: Number.isInteger(set), stationDefault: this._basePriority(u), panic: clamp(base + lift), backup: clamp(base - drop), backupPanic: clamp(base + lift - drop) };
  }
  universePriorities() {
    const us = new Set([...this.spaces.values()].flatMap(S => S.universes));
    for (const u of Object.keys(this.rig._universes || {})) us.add(Number(u));
    return Object.fromEntries([...us].sort((a, b) => a - b).map(u => [u, this.universePriority(u)]));
  }
  // Programmer only (Setup). priority null puts the universe back to the station file's.
  setUniversePriority(u, priority, { by = 'Programmer' } = {}) {
    u = Number(u);
    if (!Number.isInteger(u) || u < 1 || u > 63999) throw new Error('Universe is 1 to 63999');
    const before = this.universePriority(u).priority;
    const all = { ...(this.rig._universes || {}) };
    if (priority == null || priority === '') delete all[u];
    else {
      const p = Number(priority);
      if (!Number.isInteger(p) || p < 11 || p > 190) throw new Error('Priority is 11 to 190, so the backup copy (10 lower) and a panic (50 higher, up to 200) still fit');
      all[u] = { priority: p };
    }
    if (Object.keys(all).length) this.rig._universes = all; else delete this.rig._universes;
    const now = this.universePriority(u);
    this._updateLooksTag();
    this.persistRig(this.rig);
    this.log('setup', { by, message: `Universe ${u} sACN priority ${before} to ${now.priority}${now.set ? '' : ' (station file)'}` });
    this.onRig(null);
    this.onChange('priority');
    return { ok: true, universe: u, ...now, message: `Universe ${u} now sends at ${now.priority} (panic ${now.panic}, backup ${now.backup})` };
  }

  // ---------- TSL UMD (tally text to the multiviewer) ----------
  // Per space: {protocol: 'udp'|'tcp'|'off', host, port, version: '3.1'|'5', index, screen, label}. The station file's
  // space "tsl" is the default; a programmer's Setup edit (rig._tsl) replaces it and goes to the peer copy.
  tslConfig(spaceId) {
    const S = this.space(spaceId);
    const set = this.rig._tsl?.[S.id];
    const c = set || S.cfg.tsl || null;
    return c ? { ...normTsl(c), from: set ? 'setup' : 'station' } : null;
  }
  tslConfigs() { return Object.fromEntries([...this.spaces.keys()].map(id => [id, this.tslConfig(id)])); }
  setTsl(spaceId, cfg, { by = 'Programmer' } = {}) {
    const S = this.space(spaceId);
    const all = { ...(this.rig._tsl || {}) };
    let msg;
    if (cfg == null) { delete all[S.id]; msg = `${S.cfg.name} tally back to the station file`; }
    else {
      const c = normTsl(cfg);
      if (c.protocol !== 'off') {
        if (!/^[A-Za-z0-9.-]{1,253}$/.test(c.host)) throw new Error('TSL host is an IP address or host name');
        if (!(c.port >= 1 && c.port <= 65535)) throw new Error('TSL port is 1 to 65535');
        if (!(c.index >= 0 && c.index <= (c.version === '5' ? 65534 : 126))) throw new Error(c.version === '5' ? 'TSL 5 index is 0 to 65534' : 'TSL 3.1 address is 0 to 126');
      }
      all[S.id] = c;
      msg = c.protocol === 'off' ? `${S.cfg.name} tally off` : `${S.cfg.name} tally to ${c.host}:${c.port} (${c.protocol.toUpperCase()}, TSL ${c.version}, index ${c.index})`;
    }
    if (Object.keys(all).length) this.rig._tsl = all; else delete this.rig._tsl;
    this._updateLooksTag();
    this.persistRig(this.rig);
    this.log('setup', { by, message: msg });
    this.onRig(null);
    this.onChange('tsl');
    return { ok: true, space: S.id, tsl: this.tslConfig(S.id), message: msg };
  }

  // ---------- output ----------
  // Universe -> {data: Uint8Array(512), priority}. Spaces sharing a universe merge highest-takes-precedence; the
  // universe's priority, or its panic priority if any space on it is in panic.
  outputs() {
    const out = {};
    if (this.outputRole === 'syncing') return out;
    const follower = this.outputRole === 'follower';
    const pri = {};
    for (const S of this.spaces.values()) {
      for (const u of S.universes) {
        const o = out[u] ||= { data: new Uint8Array(512), priority: 0 };
        const c = S.cur[u];
        for (let i = 0; i < 512; i++) { const v = Math.round(c[i]); if (v > o.data[i]) o.data[i] = v; }
        if (S.panic) (pri[u] ||= {}).panic = true;
      }
    }
    for (const u of Object.keys(out)) {
      const p = this.universePriority(u), panic = pri[u]?.panic;
      out[u].priority = follower ? (panic ? p.backupPanic : p.backup) : (panic ? p.panic : p.priority);
    }
    return out;
  }

  // Group levels in percent for each space: what a visualizer needs.
  groupLevels() {
    const out = {};
    for (const S of this.spaces.values()) {
      const groups = {};
      let sum = 0, n = 0;
      for (const [g, grp] of Object.entries(S.groups)) {
        let s = 0;
        for (const c of grp.ch) s += S.cur[grp.u][c - 1];
        const pct = grp.ch.length ? round1(s / grp.ch.length / 2.55) : 0;
        groups[g] = pct;
        if (g !== (S.cfg.cct?.group) && g !== 'work' && g !== S.cfg.workLights?.group) { sum += pct; n++; }
      }
      out[S.id] = { master: n ? round1(sum / n) : 0, groups, cct: S.cct, work: S.panic };
    }
    return out;
  }

  // ---------- shared rundown: one cue list for every panel, the Stream Deck and PCR triggers ----------
  _studio() { return this.spaces.get(this.panel.studio) || this.spaces.values().next().value; }
  _rundownRows() {
    const S = this._studio();
    const rows = this.rundown.rows ?? (S?.cfg.dayparts || []).map(look => ({ space: S.id, look }));
    return rows.filter(r => this.spaces.has(r.space) && this.looks[r.space]?.[r.look]);
  }
  rundownState() {
    const rows = this._rundownRows();
    return { rows, next: rows.length ? Math.min(this.rundown.next, rows.length - 1) : 0, custom: this.rundown.rows != null };
  }
  setRundown(rows, { by = 'api' } = {}) {
    if (rows == null) this.rundown.rows = null;
    else {
      if (!Array.isArray(rows)) throw new Error('rows must be a list of {space, look}');
      const clean = rows.slice(0, 200).map(r => ({ space: String(r?.space || ''), look: String(r?.look || '') }));
      const bad = clean.find(r => !this.spaces.has(r.space) || !this.looks[r.space]?.[r.look]);
      if (bad) throw new Error(`Unknown cue ${bad.space} ${bad.look}`);
      this.rundown.rows = clean;
    }
    const n = this._rundownRows().length;
    if (this.rundown.next >= n) this.rundown.next = 0;
    this.log('rundown', { rows: n, custom: this.rundown.rows != null, by });
    this.onChange('rundown');
    return { ok: true, ...this.rundownState() };
  }
  // Move the NEXT pointer: to a row (1-based) or by a step.
  rundownCue({ row, step, by = 'api' } = {}) {
    const n = this._rundownRows().length;
    if (!n) return { ok: false, message: 'Rundown is empty' };
    const cur = Math.min(this.rundown.next, n - 1);
    const i = row != null ? Number(row) - 1 : cur + Number(step || 0);
    if (row != null && !(i >= 0 && i < n)) return { ok: false, message: `No rundown row ${row}` };
    this.rundown.next = ((i % n) + n) % n;
    this.onChange('rundown');
    return { ok: true, next: this.rundown.next + 1 };
  }
  // GO: fire the NEXT row (or a given row) and move NEXT on. On-air lockout applies as for any fire.
  rundownGo({ row, source = 'api', by = source, override = false } = {}) {
    const rows = this._rundownRows();
    if (!rows.length) return { ok: false, message: 'Rundown is empty' };
    const i = row != null ? Number(row) - 1 : Math.min(this.rundown.next, rows.length - 1);
    if (!(i >= 0 && i < rows.length)) return { ok: false, message: `No rundown row ${row}` };
    const r = this.fire(rows[i].space, rows[i].look, { source, by, override });
    if (r.ok) { this.rundown.next = (i + 1) % rows.length; this.onChange('rundown'); }
    return { ...r, row: i + 1, next: this.rundown.next + 1 };
  }

  state() {
    const now = this.now();
    return {
      controller: this.product.name, product: this.product, station: this.station, panel: this.panel, role: this.outputRole, time: new Date(now).toISOString(),
      rundown: this.rundownState(),
      spaces: [...this.spaces.values()].map(S => {
        const min = S.cfg.idleShutoffMin || 0;
        const remain = min > 0 && S.look && S.look !== 'off' && !S.onAir && !S.panic ? Math.max(0, Math.round((min * 60000 - (now - S.lastActivity)) / 1000)) : null;
        const def = S.look && S.look !== 'auto' ? this.lookDef(S.id, S.look) : null;
        return {
          id: S.id, name: S.cfg.name, kind: S.cfg.kind, look: S.look, groups: Object.keys(S.groups),
          lookLabel: S.chase ? `FX: ${S.cfg.chases?.[S.chase.name]?.label || S.chase.name}` : S.look === 'auto' ? 'Auto (sensor)' : S.cfg.ltp ? this._stackLabel(S) : def?.label || null,
          stack: S.cfg.ltp ? [...S.stack] : null, sections: S.cfg.sections || null,
          onAir: S.onAir, panic: S.panic, linkedTo: S.linkedTo, preview: !!S.preview,
          held: Object.entries(S.held).map(([look, v]) => ({ look, onOutput: v, saved: this.looks[S.id]?.[look]?.current })),
          groupLabels: Object.fromEntries(Object.entries(S.cfg.groups || {}).filter(([, d]) => d.label).map(([g, d]) => [g, d.label])),
          fading: S.fading, fadeProgress: S.fading && S.fadeMs ? round1(Math.min(1, (now - S.fadeStart) / S.fadeMs)) : 1,
          trims: S.cfg.trims ? Object.fromEntries(Object.entries(S.cfg.trims).map(([g, label]) => [g, { label, value: S.trims[g] }])) : null,
          cct: S.cfg.cct ? { kelvin: S.cct, min: S.cfg.cct.min, max: S.cfg.cct.max } : null,
          sensor: S.sensor ? { auto: S.sensor.auto, lux: S.sensor.lux, smooth: S.sensor.smooth == null ? null : round1(S.sensor.smooth), level: S.sensor.level == null ? null : round1(S.sensor.level), hold: S.sensor.hold, trim: S.sensor.trim, floor: S.sensor.floor, ceiling: S.sensor.ceiling } : null,
          shutoff: min > 0 ? { afterMin: min, remainingSec: remain, warning: S.shutoffWarned } : null,
          dayparts: S.cfg.dayparts || null, specials: S.cfg.specials || null, presets: S.cfg.presets || null,
          hits: S.cfg.hits ? S.cfg.hits.filter(n => S.cfg.chases?.[n]).map(n => ({ name: n, label: S.cfg.chases[n].label || n, loop: !!S.cfg.chases[n].loop, runSec: S.cfg.chases[n].loop ? null : S.cfg.chases[n].runSec ?? 20, steps: S.cfg.chases[n].steps.length })) : null,
          chase: S.chase ? { name: S.chase.name, label: S.cfg.chases?.[S.chase.name]?.label || S.chase.name, step: S.chase.step + 1, steps: S.cfg.chases?.[S.chase.name]?.steps.length || 0,
            loop: S.chase.loop, remainingSec: S.chase.endsAt == null ? null : Math.max(0, Math.round((S.chase.endsAt - now) / 1000)), returnTo: S.chase.prevLook } : null,
          looks: Object.entries(this.looks[S.id]).map(([name, rec]) => { const d = this.lookDef(S.id, name); return { name, label: d.label || name, layer: d.layer || null, priority: lookPriority(d), intensity: lookMerge(d), version: rec.current, versions: rec.versions.length, recorded: !(S.cfg.looks && name in S.cfg.looks) }; }),
        };
      }),
    };
  }
}
