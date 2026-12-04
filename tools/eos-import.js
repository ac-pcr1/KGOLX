#!/usr/bin/env node
// Eos ASCII show importer.
//
// Reads an ETC Eos "USITT ASCII" export (File > Export > ASCII on the console) and a small map file that
// says which cue becomes which controller look and which effect becomes which hit, then rewrites one space of a
// station file with the real patch, groups, looks and chases. Rerun it whenever the show changes:
//
//   node tools/eos-import.js <show.asc>                    dry run: prints what it would change
//   node tools/eos-import.js <show.asc> --write            writes the station file and the report
//   node tools/eos-import.js <show.asc> --map stations/<id>/eos.map.json --write
//
// The map file (config/eos/<station>.map.json) is the part people edit. The report
// (config/eos/<station>.report.md) lists every labelled cue, the cues whose label doesn't say which
// look it is, and anything the importer had to skip.
//
// How a cue becomes a look: intensity comes from the cue's tracked levels (Eos writes every channel's
// level in every cue). Other parameters track through the cue list in cue order, starting from each
// fixture's home value, and palette or preset references are looked up. Each fixture is then rendered
// to DMX through its personality, so a look is a plain list of DMX addresses and levels. Fixtures with
// virtual intensity get their colour emitters scaled by the intensity, as the console does.
// Not carried over: dimmer curves, fan curves, and effects inside looks (effects become hits instead).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseChannels as parseSpec } from '../src/engine.js';
import { stationFile, stationDir, defaultStation } from '../src/stations.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const round1 = x => Math.round(x * 10) / 10;

// ---------------------------------------------------------------- parsing

// Records start in column 0; their secondary lines are indented. "!" lines are comments.
function records(text) {
  const out = [];
  let cur = null;
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim() || raw.startsWith('!')) continue;
    if (/^\S/.test(raw)) {
      const [key, ...args] = raw.trim().split(/\s+/);
      cur = { key, args, lines: [] };
      out.push(cur);
    } else if (cur) {
      const t = raw.trim();
      const sp = t.search(/\s/);
      cur.lines.push(sp < 0 ? { key: t, rest: '' } : { key: t.slice(0, sp), rest: t.slice(sp).trim() });
    }
  }
  return out;
}

const textOf = r => r.lines.filter(l => l.key === 'Text').map(l => l.rest).join(' ').trim();

// "101 1@0 12@255 7@CP901" -> [101, {1:'0', 12:'255', 7:'CP901'}]
function paramLine(rest) {
  const [chan, ...pairs] = rest.split(/\s+/);
  const vals = {};
  for (const p of pairs) {
    const at = p.indexOf('@');
    if (at > 0) vals[p.slice(0, at)] = p.slice(at + 1);
  }
  return [Number(chan), vals];
}
// "Chan 121@H66 4001@He6" -> {121: 102, 4001: 230}
function chanLine(rest, into) {
  for (const p of rest.split(/\s+/)) {
    const m = /^([\d.]+)@H([0-9a-fA-F]{2})$/.exec(p) || /^([\d.]+)@(\d+)$/.exec(p);
    if (!m) continue;
    into[Number(m[1])] = p.includes('@H') ? parseInt(m[2], 16) : Math.round(Number(m[2]) * 2.55);
  }
  return into;
}

export function parseShow(text) {
  const show = {
    title: '', software: '', params: {}, personalities: {}, patch: {}, palettes: { CP: {}, IP: {}, FP: {}, BP: {} },
    presets: {}, groups: {}, lists: {}, effects: {},
  };
  for (const line of text.split(/\r?\n/, 40)) {
    if (line.startsWith('$$Title ')) show.title = line.slice(8).trim();
    if (line.startsWith('$$Software Version ')) show.software = line.slice(19).trim();
  }
  let curList = null;
  const palKind = { $ColorPalette: 'CP', $IntensPalette: 'IP', $FocusPalette: 'FP', $BeamPalette: 'BP' };
  for (const r of records(text)) {
    switch (r.key) {
      case '$ParamType':
        show.params[r.args[0]] = { cat: Number(r.args[1]), name: r.args.slice(2).join(' ') };
        break;
      case '$Personality': {
        const p = { id: r.args[0], manuf: '', model: '', footprint: 0, chans: [], virtualInt: false };
        for (const l of r.lines) {
          if (l.key === '$$Manuf') p.manuf = l.rest;
          else if (l.key === '$$Model') p.model = l.rest;
          else if (l.key === '$$Footprint') p.footprint = Number(l.rest);
          else if (l.key === '$$VirtualInt') p.virtualInt = true;
          else if (l.key === '$$PersPart') p.multiPart = true;
          else if (l.key === '$$PersChan') {
            const [param, size, off, lsb, home, flag] = l.rest.split(/\s+/);
            p.chans.push({ param: Number(param), size: Number(size), off: Number(off), lsb: Number(lsb), home: Number(home), snap: flag === 'S' });
          }
        }
        show.personalities[p.id] = p;
        break;
      }
      case '$Patch': {
        const [chan, pers, addr, , part] = r.args.map(Number);
        if (part && part !== 1) { (show.skippedParts ||= []).push(chan); break; }
        const prop = r.lines.find(l => l.key === '$$Proportion');
        show.patch[chan] = {
          chan, pers: String(pers), addr, label: textOf(r),
          proportion: prop ? Number(prop.rest) / 100 : 1,
          curve: r.lines.some(l => l.key === '$$Curve'),
        };
        break;
      }
      case '$ColorPalette': case '$IntensPalette': case '$FocusPalette': case '$BeamPalette': {
        const pal = { label: textOf(r), values: {}, typeChans: [] };
        for (const l of r.lines) {
          if (l.key === '$$Param') { const [c, v] = paramLine(l.rest); pal.values[c] = { ...pal.values[c], ...v }; }
          if (l.key === '$$TypeChanList') pal.typeChans.push(...l.rest.split(/\s+/).map(Number));
        }
        show.palettes[palKind[r.key]][r.args[0]] = pal;
        break;
      }
      case 'Group': case 'Sub': { // presets ("USITT ASCII groups") and submasters: same shape
        const pr = { label: textOf(r), levels: {}, values: {} };
        for (const l of r.lines) {
          if (l.key === 'Chan') chanLine(l.rest, pr.levels);
          if (l.key === '$$Param') { const [c, v] = paramLine(l.rest); pr.values[c] = { ...pr.values[c], ...v }; }
        }
        (r.key === 'Sub' ? (show.subs ||= {}) : show.presets)[r.args[0]] = pr;
        break;
      }
      case '$Group': {
        const chans = [];
        for (const l of r.lines) if (l.key === '$$ChanList') chans.push(...l.rest.split(/\s+/).map(Number));
        show.groups[r.args[0]] = { id: r.args[0], label: textOf(r), chans };
        break;
      }
      case '$CueList':
        curList = show.lists[r.args[0]] = {
          id: r.args[0], label: textOf(r), cues: [],
          independent: r.lines.some(l => l.key === '$$Independent'),
        };
        break;
      case 'Cue': {
        const [num, listId] = r.args;
        const list = show.lists[listId] || (show.lists[listId] = { id: listId, label: '', cues: [] });
        const cue = { list: listId, num, label: textOf(r), up: null, levels: {}, values: {}, moved: [], effects: [] };
        for (const l of r.lines) {
          if (l.key === 'Up') cue.up = Number(l.rest.split(/\s+/)[0]);
          else if (l.key === 'Chan') chanLine(l.rest, cue.levels);
          else if (l.key === '$$ChanMove') for (const c of Object.keys(chanLine(l.rest, {}))) cue.moved.push(Number(c));
          else if (l.key === '$$Param') { const [c, v] = paramLine(l.rest); cue.values[c] = { ...cue.values[c], ...v }; }
          else if (l.key === '$$EffectChan') { const [fx, ch] = l.rest.split(/\s+/); cue.effects.push({ fx, chan: Number(ch) }); }
          else if (l.key === '$$Follow' || l.key === '$$Hang') cue.follow = true;
        }
        list.cues.push(cue);
        break;
      }
      case '$Effect': {
        const fx = { id: r.args[0], label: textOf(r), type: null, steps: [], params: [] };
        const times = {};
        for (const l of r.lines) {
          const a = l.rest.split(/\s+/);
          if (l.key === '$$Type') fx.type = Number(a[0]);
          else if (l.key === '$$ParamList') fx.params = a.map(Number);
          else if (l.key === '$$StepTimes') times[a[0]] = { ms: Number(a[1]), dwellMs: Number(a[2]) };
          else if (l.key === '$$Action') fx.steps.push({ n: a[0], time: Number(a[1]), dwell: Number(a[2]), target: a.slice(3).join(' ') });
        }
        fx.stepTimes = times;
        show.effects[fx.id] = fx;
        break;
      }
      default: break;
    }
  }
  for (const l of Object.values(show.lists)) l.cues.sort((a, b) => Number(a.num) - Number(b.num));
  return show;
}

// ---------------------------------------------------------------- rendering

// Colour emitters that a virtual-intensity fixture scales by its intensity.
const EMITTERS = new Set([12, 13, 14, 48, 50, 51, 52, 53, 384, 385, 386, 18241, 20675, 63255]);
const universeOf = addr => Math.floor((addr - 1) / 512) + 1;
const slotOf = addr => ((addr - 1) % 512) + 1;

export function makeRenderer(show) {
  const warn = new Set();
  // A value in a cue is a number, or t/u-flagged number from a by-type palette, or a reference.
  function resolve(raw, chan, param, depth = 0) {
    if (raw == null) return null;
    let m = /^[a-z]?(\d+(?:\.\d+)?)$/.exec(raw);
    if (m) return Number(m[1]);
    m = /^(CP|IP|FP|BP|PR)(\d+(?:\.\d+)?)$/.exec(raw);
    if (!m || depth > 4) { warn.add(`value ${raw}`); return null; }
    const [, kind, n] = m;
    if (kind === 'PR') {
      const pr = show.presets[n];
      if (!pr) { warn.add(`missing preset ${n}`); return null; }
      if (param === 1 && pr.levels[chan] != null) return pr.levels[chan];
      return resolve(pr.values[chan]?.[param], chan, param, depth + 1);
    }
    const pal = show.palettes[kind][n];
    if (!pal) { warn.add(`missing palette ${kind}${n}`); return null; }
    let v = pal.values[chan]?.[param];
    if (v == null) { // by-type palette: take the value stored for a fixture of the same type
      const pers = show.patch[chan]?.pers;
      const twin = pal.typeChans.find(c => show.patch[c]?.pers === pers && pal.values[c]?.[param] != null);
      v = twin != null ? pal.values[twin][param] : null;
    }
    return resolve(v, chan, param, depth + 1);
  }

  // Track parameter values through a list up to (and including) the cue.
  const cache = new Map();
  function trackedValues(listId, num) {
    const key = `${listId}/${num}`;
    if (cache.has(key)) return cache.get(key);
    const list = show.lists[listId];
    const state = {};
    for (const cue of list.cues) {
      for (const [c, vals] of Object.entries(cue.values)) {
        for (const [p, raw] of Object.entries(vals)) {
          const v = resolve(raw, Number(c), Number(p));
          if (v != null) (state[c] ||= {})[p] = v;
        }
      }
      cache.set(`${listId}/${cue.num}`, JSON.parse(JSON.stringify(state)));
      if (cue.num === String(num)) break;
    }
    return cache.get(key) || state;
  }

  // levels: chan -> 0-255 intensity. values: chan -> {param: value}. Returns Map("u/slot" -> dmx 0-255).
  function toDmx(levels, values, { only } = {}) {
    const out = new Map();
    for (const fix of Object.values(show.patch)) {
      if (!fix.addr || (only && !only.has(fix.chan))) continue;
      const pers = show.personalities[fix.pers];
      if (!pers) { warn.add(`personality ${fix.pers} missing for channel ${fix.chan}`); continue; }
      const level = (levels[fix.chan] ?? 0) * fix.proportion;
      const vals = values[fix.chan] || {};
      for (const pc of pers.chans) {
        let v;
        if (pc.param === 1) v = level;
        else {
          v = vals[pc.param] ?? pc.home;
          if (pers.virtualInt && (EMITTERS.has(pc.param) || show.params[pc.param]?.cat === 1)) v = v * level / 255;
        }
        const put = (addr, x) => out.set(`${universeOf(addr)}/${slotOf(addr)}`, Math.max(0, Math.min(255, x)));
        if (pc.size === 2) {
          const full = pc.param === 1 ? Math.round(v / 255 * 65535) : Math.round(v);
          put(fix.addr + pc.off - 1, full >> 8);
          if (pc.lsb) put(fix.addr + pc.lsb - 1, full & 255);
        } else put(fix.addr + pc.off - 1, Math.round(v));
      }
    }
    return out;
  }

  function findCue(listId, num) {
    const c = show.lists[listId]?.cues.find(x => x.num === String(num));
    if (!c) throw new Error(`No cue ${num} in list ${listId}`);
    return c;
  }
  // The channels a list holds once it has run up to a cue: everything it has levels, moves or values for.
  function owned(listId, num) {
    const set = new Set();
    for (const c of show.lists[listId].cues) {
      for (const k of Object.keys(c.levels)) set.add(Number(k));
      for (const k of c.moved) set.add(k);
      for (const k of Object.keys(c.values)) set.add(Number(k));
      if (c.num === String(num)) break;
    }
    return set;
  }
  // One cue, or several cues layered as Eos faders would be: later layers take the channels they hold
  // (latest takes precedence), the first layer supplies everything else.
  function state(ids) {
    const layers = (Array.isArray(ids) ? ids : [ids]).map(id => String(id).split('/'));
    let levels = {}, values = {};
    layers.forEach(([l, n], i) => {
      const c = findCue(l, n), tv = trackedValues(l, n);
      if (i === 0) { levels = { ...c.levels }; values = JSON.parse(JSON.stringify(tv)); return; }
      for (const ch of owned(l, n)) {
        levels[ch] = c.levels[ch] ?? 0;
        if (tv[ch]) values[ch] = { ...values[ch], ...tv[ch] };
      }
    });
    const [l0, n0] = layers[layers.length - 1];
    return { cue: findCue(l0, n0), cues: layers.map(([l, n]) => findCue(l, n)), levels, values };
  }
  function cue(ids, num) {
    const st = num != null ? state(`${ids}/${num}`) : state(ids);
    return { ...st, dmx: toDmx(st.levels, st.values) };
  }

  // Every address that some patched fixture uses: "u/slot" -> {chan, param, label}
  function addressMap() {
    const m = new Map();
    for (const fix of Object.values(show.patch)) {
      const pers = show.personalities[fix.pers];
      if (!fix.addr || !pers) continue;
      for (const pc of pers.chans) {
        const a = fix.addr + pc.off - 1;
        m.set(`${universeOf(a)}/${slotOf(a)}`, { chan: fix.chan, param: pc.param, intensityLike: pc.param === 1 || (pers.virtualInt && (EMITTERS.has(pc.param) || show.params[pc.param]?.cat === 1)) });
      }
    }
    return m;
  }

  // A submaster at full: its levels, and its values resolved.
  function sub(n) {
    const sb = show.subs?.[n];
    if (!sb) throw new Error(`No sub ${n}`);
    const values = {};
    for (const [c, vals] of Object.entries(sb.values)) for (const [p, raw] of Object.entries(vals)) { const v = resolve(raw, Number(c), Number(p)); if (v != null) (values[c] ||= {})[p] = v; }
    return { label: sb.label, levels: { ...sb.levels }, values, owned: new Set([...Object.keys(sb.levels), ...Object.keys(sb.values)].map(Number)) };
  }
  return { cue, state, findCue, toDmx, trackedValues, resolve, addressMap, owned, sub, warnings: () => [...warn] };
}

// DMX map -> look "channels" (percent, one decimal, which round-trips to the same DMX value).
export function toChannels(dmx, { keepZero = false } = {}) {
  const keys = [...dmx.keys()].sort((a, b) => { const [ua, ca] = a.split('/').map(Number); const [ub, cb] = b.split('/').map(Number); return ua - ub || ca - cb; });
  const out = {};
  for (const k of keys) { const v = dmx.get(k); if (v > 0 || keepZero) out[k] = round1(v / 2.55); }
  return out;
}

// Compact a sorted list of slot numbers into a channel spec: "1-24,30,33-47/2".
export function spec(slots) {
  const s = [...new Set(slots)].sort((a, b) => a - b);
  const parts = [];
  for (let i = 0; i < s.length;) {
    let j = i;
    while (j + 1 < s.length && s[j + 1] === s[j] + 1) j++;
    parts.push(j > i ? `${s[i]}-${s[j]}` : `${s[i]}`);
    i = j + 1;
  }
  return parts.join(',');
}

const slug = s => s.toLowerCase().replace(/&/g, 'and').replace(/['’]/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'x';

// ---------------------------------------------------------------- building the space

export function buildSpace(show, map, prevSpace = {}) {
  const R = makeRenderer(show);
  const addr = R.addressMap();
  const report = { looks: [], hits: [], groups: [], skipped: [], unclear: [], notes: [] };

  // Universes: the ones the patch uses, labelled from the map.
  const used = new Set([...addr.keys()].map(k => Number(k.split('/')[0])));
  const universes = {};
  for (const u of [...new Set([...used, ...Object.keys(map.universes || {}).map(Number)])].sort((a, b) => a - b)) {
    universes[u] = map.universes?.[u] || `Universe ${u}`;
  }
  for (const u of Object.keys(map.universes || {})) if (!used.has(Number(u))) report.notes.push(`Universe ${u} (${map.universes[u]}) has nothing patched in the show.`);

  // Groups: each Eos group becomes one controller group per universe it touches, holding the addresses that
  // carry light (intensity, or the colour emitters of a virtual-intensity fixture).
  const groups = {};
  const byChan = new Map();
  for (const [k, a] of addr) if (a.intensityLike) { const [u, c] = k.split('/').map(Number); (byChan.get(a.chan) || byChan.set(a.chan, []).get(a.chan)).push([u, c]); }
  const groupNames = map.groupNames || {};
  for (const g of Object.values(show.groups).sort((a, b) => Number(a.id) - Number(b.id))) {
    const perU = {};
    for (const ch of g.chans) for (const [u, c] of byChan.get(ch) || []) (perU[u] ||= []).push(c);
    const us = Object.keys(perU);
    if (!us.length) { report.skipped.push(`Group ${g.id} "${g.label}": no patched channels`); continue; }
    let base = groupNames[g.id] || slug(g.label);
    if (us.some(u => groups[us.length > 1 ? `${base}_u${u}` : base])) base = `${base}_g${String(g.id).replace('.', '_')}`;
    for (const u of us) {
      const name = us.length > 1 ? `${base}_u${u}` : base;
      groups[name] = { u: Number(u), ch: spec(perU[u]), eos: Number(g.id), label: g.label + (us.length > 1 ? ` (universe ${u})` : '') };
    }
    report.groups.push({ id: g.id, label: g.label, names: us.map(u => (us.length > 1 ? `${base}_u${u}` : base)) });
  }

  // CCT: one group per fixture model whose CCT slot spans a known range, from the map.
  let cct = null;
  if (map.cct) {
    const slots = [];
    for (const fix of Object.values(show.patch)) {
      const pers = show.personalities[fix.pers];
      if (!fix.addr || !pers || !map.cct.models.includes(pers.model)) continue;
      const pc = pers.chans.find(c => c.param === 1719);
      if (pc) { const a = fix.addr + pc.off - 1; if (universeOf(a) === map.cct.u) slots.push(slotOf(a)); }
    }
    if (slots.length) {
      groups[map.cct.group] = { u: map.cct.u, ch: spec(slots), label: `Colour temperature (${map.cct.models.join(', ')})` };
      cct = { group: map.cct.group, min: map.cct.min, max: map.cct.max, _about: 'No default: the imported looks keep the colour temperature each one was recorded with until someone sets a master value.' };
    }
  }

  // Looks.
  const looks = {};
  const ids = c => (Array.isArray(c) ? c : [c]).map(String);
  const fromCue = (name, m) => {
    const { cue, cues, dmx } = R.cue(ids(m.cue));
    const fade = m.fade ?? (cue.up != null ? cue.up : 3);
    const at = ids(m.cue).join(' + ');
    looks[name] = { label: m.label || cue.label || name, fade, channels: toChannels(dmx), eos: at };
    report.looks.push({ name, cue: at, eosLabel: cues.map(c => c.label || '(none)').join(' + '), label: looks[name].label, count: Object.keys(looks[name].channels).length, why: m.why || '', ask: m.ask || '' });
  };
  // A layer look: only the addresses its Eos list (or sub) holds, zeros included, so it stacks on what
  // is already up the way Eos does (latest takes precedence).
  const extra = (m, levels) => { for (const [c, pct] of Object.entries(m.chans || {})) levels[c] = Math.round(pct * 2.55); };
  const fromLayer = (name, m) => {
    let levels, values, only, eosLabel, up, at;
    if (m.sub != null) {
      const sb = R.sub(String(m.sub));
      ({ levels, values } = sb); only = sb.owned; eosLabel = sb.label; at = `sub ${m.sub}`;
    } else {
      const [l, n] = String(m.cue).split('/');
      const c = R.findCue(l, n);
      levels = { ...c.levels }; values = R.trackedValues(l, n); only = R.owned(l, n); eosLabel = c.label; up = c.up; at = `${l}/${n}`;
    }
    extra(m, levels);
    for (const c of Object.keys(m.chans || {})) only.add(Number(c));
    const fade = m.fade ?? (up != null ? up : 3);
    const look = { label: m.label || eosLabel || name, fade, layer: m.layer, ...(m.base ? { base: true } : {}), ...(m.then ? { then: m.then } : {}), channels: toChannels(R.toDmx(levels, values, { only }), { keepZero: true }), eos: at + (m.chans ? ` + ${Object.entries(m.chans).map(([c, p]) => `chan ${c}@${p}`).join(', ')}` : '') };
    looks[name] = look;
    report.looks.push({ name, cue: look.eos, eosLabel: eosLabel || '(none)', label: look.label, count: Object.keys(look.channels).length, why: m.why || '', ask: m.ask || '' });
  };
  for (const [name, m] of Object.entries(map.looks || {})) {
    if (m.layer && (m.cue || m.sub != null)) fromLayer(name, m);
    else if (m.cue) fromCue(name, m);
    else if (m.groups) looks[name] = { label: m.label || name, fade: m.fade ?? 3, ...(m.base ? { base: true } : {}), ...(m.layer ? { layer: m.layer } : {}), ...(m.workLights ? { workLights: true } : {}), groups: m.groups };
  }
  for (const [name, lk] of Object.entries(looks)) for (const t of lk.then || []) if (!looks[t]) report.notes.push(`Look ${name}: "then" names ${t}, which isn't a look`);

  // Hits (chases) from effects.
  const chases = {};
  for (const [name, h] of Object.entries(map.hits || {})) {
    const c = buildChase(show, R, h, report);
    if (c) { chases[name] = c; report.hits.push({ name, label: c.label, from: h.why || '', steps: c.steps.length }); }
  }

  // Cues that are labelled but not mapped, and cues whose label doesn't say which look they are.
  const mapped = new Set(Object.values(map.looks || {}).filter(m => m.cue).flatMap(m => ids(m.cue)));
  const live = map.liveLists ? new Set(map.liveLists.map(String)) : null;
  const unused = [];
  for (const list of Object.values(show.lists)) {
    if (live && !live.has(String(list.id))) { unused.push(list.id); continue; }
    let unlabelled = 0;
    for (const cue of list.cues) {
      const id = `${list.id}/${cue.num}`;
      const lit = Object.values(cue.levels).some(v => v > 0);
      if (!cue.label) { unlabelled++; continue; }
      if (mapped.has(id)) continue;
      report.unclear.push({ id, list: list.label, label: cue.label, dark: !lit });
    }
    if (unlabelled) report.skipped.push(`List ${list.id} "${list.label}": ${unlabelled} cue${unlabelled > 1 ? 's' : ''} with no label (not imported)`);
  }
  if (unused.length) report.skipped.push(`${unused.length} cue lists not used by the operator macros, not imported: ${unused.join(', ')}`);

  // Fixtures and their profiles, so Edit Levels and the sACN view can name every address.
  const fixtureTypes = {}, fixtures = [], noProfile = [];
  for (const fix of Object.values(show.patch).sort((a, b) => a.chan - b.chan)) {
    if (!fix.addr) continue;
    const pers = show.personalities[fix.pers];
    if (!pers) { noProfile.push(fix.chan); continue; }
    fixtureTypes[fix.pers] ||= { model: pers.model || `Type ${fix.pers}`, ...(pers.manuf ? { manuf: pers.manuf } : {}), footprint: pers.footprint, params: pers.chans.map(pc => [show.params[pc.param]?.name || `P${pc.param}`, pc.off, pc.size, show.params[pc.param]?.cat ?? 0, ...(pc.lsb ? [pc.lsb] : [])]) };
    fixtures.push([fix.chan, fix.pers, universeOf(fix.addr), slotOf(fix.addr), ...(fix.label ? [fix.label] : [])]);
  }
  if (noProfile.length) report.notes.push(`${noProfile.length} patched channels have no fixture profile in the export and were left out: ${noProfile.slice(0, 30).join(', ')}${noProfile.length > 30 ? ' …' : ''}`);
  report.fixtures = { types: Object.keys(fixtureTypes).length, fixtures: fixtures.length, multiParam: fixtures.filter(f => fixtureTypes[f[1]].params.length > 1).length, noProfile: noProfile.length };

  // Work lights: the map's workLights.group names the controller group (from the Eos work light group). With
  // inLooks "off" the controller holds that group at zero in every look but the work look, so the looks keep
  // the levels Eos recorded and this report lists the cues that had work lights up, to fix on the console.
  report.workLights = [];
  const wl = map.workLights;
  if (wl?.group) {
    const g = groups[wl.group];
    if (!g) report.notes.push(`workLights.group "${wl.group}" isn't a group in the import, so work lights aren't held off.`);
    else {
      const addr = parseSpec(g.ch).map(c => `${g.u}/${c}`);
      const labelOf = Object.fromEntries(fixtures.map(f => [`${f[2]}/${f[3]}`, `${f[0]}${f[4] ? ' ' + f[4] : ''}`]));
      for (const [name, lk] of Object.entries(looks)) {
        const up = addr.filter(a => (lk.channels?.[a] || 0) > 0).map(a => ({ addr: a, pct: lk.channels[a], label: labelOf[a] || '' }));
        if (up.length) report.workLights.push({ name, cue: lk.eos || '', label: lk.label, up });
      }
    }
  }
  // Palettes: Eos intensity, colour and preset palettes, with their values per fixture (or per fixture type for
  // by-type palettes), so the Setup screen and looks can use them. Focus and beam palettes are left out: the studios have no
  // moving lights. Values become percent; Eos intensity (parameter 1) becomes the palette's level.
  const palettes = {};
  const inSpace = new Map(fixtures.map(f => [String(f[0]), f]));
  const pct = raw => { const m = /^[a-z]?(\d+(?:\.\d+)?)$/.exec(String(raw)); if (!m) return null; const v = Number(m[1]); return Math.round((v > 255 ? v / 655.35 : v / 2.55) * 10) / 10; };
  const named = (vals, levels, chan) => {
    const o = {};
    if (levels?.[chan] != null) o._level = Math.round(levels[chan] / 2.55 * 10) / 10;
    for (const [pid, raw] of Object.entries(vals || {})) {
      const v = pct(raw); if (v == null) continue;
      if (Number(pid) === 1) o._level = v; else o[show.params[pid]?.name || `P${pid}`] = v;
    }
    return o;
  };
  const addPal = (kind, id, label, src, levels, typeChans = []) => {
    const p = { label: label || `${kind.toUpperCase()} ${id}`, eos: `${kind.toUpperCase()} ${id}` };
    const byType = new Set(typeChans.map(String));
    for (const chan of new Set([...Object.keys(src || {}), ...Object.keys(levels || {})])) {
      const f = inSpace.get(String(chan)); if (!f) continue;
      const o = named(src?.[chan], levels, chan); if (!Object.keys(o).length) continue;
      if (byType.has(String(chan))) (p.byType ||= {})[f[1]] = { ...p.byType?.[f[1]], ...o };
      else (p.byFixture ||= {})[f[0]] = o;
    }
    if (p.byType || p.byFixture) (palettes[kind] ||= {})[id] = p;
  };
  for (const [id, pal] of Object.entries(show.palettes.IP)) addPal('ip', id, pal.label, pal.values, null, pal.typeChans);
  for (const [id, pal] of Object.entries(show.palettes.CP)) addPal('cp', id, pal.label, pal.values, null, pal.typeChans);
  for (const [id, pr] of Object.entries(show.presets)) addPal('pr', id, pr.label, pr.values, pr.levels);
  report.palettes = Object.fromEntries(Object.entries(palettes).map(([k, v]) => [k, Object.keys(v).length]));

  const space = {
    ...prevSpace,
    fixtureTypes, fixtures,
    ...(Object.keys(palettes).length ? { palettes } : {}),
    ...(map.name ? { name: map.name } : {}),
    universes,
    groups,
    ...(cct ? { cct } : {}),
    ...(map.ltp ? { ltp: true } : {}),
    ...(map.sections ? { sections: map.sections } : {}),
    ...(wl?.group && groups[wl.group] ? { workLights: { group: wl.group, inLooks: wl.inLooks || 'off' } } : {}),
    dayparts: (map.dayparts || []).filter(n => looks[n]),
    specials: (map.specials || []).filter(n => looks[n]),
    hits: Object.keys(chases),
    looks,
    chases,
    eos: { show: map.showName || show.title, title: show.title, software: show.software, importedWith: 'tools/eos-import.js', map: map._path || '' },
  };
  if (!cct) delete space.cct; // no master colour temperature unless the map asks for one
  delete space.universe;
  report.warnings = R.warnings();
  report.patch = summarizePatch(show);
  return { space, report };
}

function buildChase(show, R, h, report) {
  // The base look the colours sit on: the hit lights whatever the base cue lights.
  const base = R.state(h.base);
  const baseValues = base.values;
  const fx = h.effect != null ? show.effects[h.effect] : null;
  if (h.effect != null && !fx) { report.skipped.push(`Hit "${h.label}": effect ${h.effect} not in the show`); return null; }
  const fromCue = h.effectChannelsFrom ? R.findCue(...String(h.effectChannelsFrom).split('/')).effects.filter(e => e.fx === String(h.effect)).map(e => e.chan) : null;
  const chansIn = new Set(h.channels || fromCue || fx?.steps.flatMap(s => {
    const m = /^CP\s+(\d+)/.exec(s.target);
    return m ? Object.keys(show.palettes.CP[m[1]]?.values || {}).map(Number) : [];
  }));
  const levels = { ...base.levels, ...(h.levels || {}) };
  const steps = [];
  const stepOf = (vals, lv = levels) => toChannels(R.toDmx(lv, vals, { only: chansIn }), { keepZero: true });
  if (h.kind === 'palettes') {
    for (const s of fx.steps) {
      const m = /^CP\s+(\d+)/.exec(s.target);
      if (!m) continue;
      const vals = JSON.parse(JSON.stringify(baseValues));
      for (const c of chansIn) {
        const pv = show.palettes.CP[m[1]]?.values[c];
        if (!pv) continue;
        for (const [p, raw] of Object.entries(pv)) { const v = R.resolve(raw, c, Number(p)); if (v != null) (vals[c] ||= {})[p] = v; }
      }
      const t = fx.stepTimes[s.n] || { ms: 0 };
      const fade = h.fade ?? s.time;
      const hold = h.hold ?? Math.max(0, (t.ms / 1000) - fade);
      steps.push({ channels: stepOf(vals), fade: round1(fade), hold: round1(hold) });
    }
  } else if (h.kind === 'flash') { // alternate off and the base level on the effect's channels
    const off = Object.fromEntries([...chansIn].map(c => [c, 0]));
    const fade = h.fade ?? 0, hold = h.hold ?? 0.5;
    steps.push({ channels: stepOf(baseValues, { ...levels, ...off }), fade, hold });
    steps.push({ channels: stepOf(baseValues), fade, hold });
  } else if (h.kind === 'rainbow') { // a linear RGB effect, approximated with six hues
    const hues = [[255, 0, 0], [255, 255, 0], [0, 255, 0], [0, 255, 255], [0, 0, 255], [255, 0, 255]];
    const cycle = h.cycleSec ?? 3;
    for (const [r, g, b] of hues) {
      const vals = JSON.parse(JSON.stringify(baseValues));
      for (const c of chansIn) vals[c] = { ...vals[c], 12: r, 13: g, 14: b };
      steps.push({ channels: stepOf(vals), fade: round1(cycle / hues.length), hold: 0 });
    }
  }
  if (!steps.length) { report.skipped.push(`Hit "${h.label}": no steps`); return null; }
  const out = { label: h.label, loop: !!h.loop, returnFadeSec: h.returnFadeSec ?? 2, steps };
  if (!h.loop) out.runSec = h.runSec ?? 20;
  if (h.why) out._about = h.why;
  return out;
}

function summarizePatch(show) {
  const rows = {};
  let unpatched = 0;
  for (const fix of Object.values(show.patch)) {
    if (!fix.addr) { unpatched++; continue; }
    const pers = show.personalities[fix.pers];
    const u = universeOf(fix.addr);
    const k = `${u}\t${pers?.model || fix.pers}`;
    rows[k] = (rows[k] || 0) + 1;
  }
  return { rows, unpatched, proportionZero: Object.values(show.patch).filter(f => f.addr && f.proportion === 0).map(f => f.chan), curves: Object.values(show.patch).filter(f => f.curve).length };
}

// ---------------------------------------------------------------- report

export function reportMarkdown(show, report, map) {
  const L = [];
  L.push(`# Eos import report: ${show.title}`, '');
  L.push(`Made by tools/eos-import.js from ${map.showName || 'the show export'} (${show.software}). Rerun the importer after the show changes; edit ${map._path || 'the map file'} to change what maps where.`, '');
  L.push('## Patch', '', '| Universe | Fixture | Count |', '|---|---|---|');
  for (const [k, n] of Object.entries(report.patch.rows).sort()) { const [u, m] = k.split('\t'); L.push(`| ${u} | ${m} | ${n} |`); }
  L.push('', `${report.patch.unpatched} channels are in the show with no DMX address and were left out.`);
  if (report.patch.proportionZero.length) L.push(`Channel ${report.patch.proportionZero.join(', ')} is patched at 0% proportion in Eos, so it stays dark here too.`);
  if (report.patch.curves) L.push(`${report.patch.curves} fixtures use a dimmer curve in Eos; the controller sends the linear level.`);
  for (const n of report.notes) L.push(n);
  const asks = [...report.looks.filter(l => l.ask).map(l => `${l.name}: ${l.ask}`), ...(map.questions || [])];
  if (asks.length) { L.push('', '## To check', ''); for (const a of asks) L.push(`- ${a}`); }
  L.push('', '## Looks imported', '', 'A look made of two cues is layered the way the Eos faders are: the second cue takes the channels its list holds.', '', '| controller look | Eos cue (list/cue) | Eos label | Addresses lit | Why |', '|---|---|---|---|---|');
  for (const l of report.looks) L.push(`| ${l.name} | ${l.cue} | ${l.eosLabel || '(none)'} | ${l.count} | ${l.why} |`);
  if (report.workLights?.length) {
    L.push('', '## Work lights up in Eos cues', '', `The controller holds work lights off in every look but the work look (map workLights.inLooks "${map.workLights?.inLooks || 'off'}"). These cues have them up in the show file. The levels are kept as recorded; take them out on the console if they shouldn't be there.`, '', '| controller look | Eos cue | Work lights up |', '|---|---|---|');
    for (const w of report.workLights) L.push(`| ${w.name} | ${w.cue} | ${w.up.map(u => `${u.label || u.addr} @ ${u.pct}%`).join(', ')} |`);
  }
  L.push('', '## Hits imported', '', '| controller hit | Label | Steps | From |', '|---|---|---|---|');
  for (const h of report.hits) L.push(`| ${h.name} | ${h.label} | ${h.steps} | ${h.from} |`);
  L.push('', '## Groups', '', '| Eos group | Label | controller group |', '|---|---|---|');
  for (const g of report.groups) L.push(`| ${g.id} | ${g.label} | ${g.names.join(', ')} |`);
  L.push('', '## Labelled cues not mapped to a look', '', 'Name any of these in the map file (looks: {"name": {"cue": "list/cue"}}) to bring it in.', '', '| Cue (list/cue) | List | Label | Note |', '|---|---|---|---|');
  for (const u of report.unclear) L.push(`| ${u.id} | ${u.list} | ${u.label} | ${u.dark ? 'dark in the export' : ''} |`);
  L.push('', '## Skipped', '');
  for (const s of report.skipped) L.push(`- ${s}`);
  if (report.warnings.length) { L.push('', '## Warnings', ''); for (const w of report.warnings) L.push(`- ${w}`); }
  return L.join('\n') + '\n';
}

// ---------------------------------------------------------------- command line

export function importShow({ showPath, mapPath, stationPath }) {
  const map = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
  stationPath ||= stationFile(ROOT, map.station);
  // The station profile names its map relative to its own folder, so a station folder can move or be forked.
  map._path = path.relative(path.dirname(stationPath), mapPath).split(path.sep).join('/');
  const station = JSON.parse(fs.readFileSync(stationPath, 'utf8'));
  const show = parseShow(fs.readFileSync(showPath, 'utf8'));
  const idx = station.spaces.findIndex(s => s.id === map.space);
  if (idx < 0) throw new Error(`No space "${map.space}" in the station file`);
  const { space, report } = buildSpace(show, map, station.spaces[idx]);
  station.spaces[idx] = space;
  // Triggers and starting looks follow the map, so the switcher macros keep working.
  if (map.triggers) for (const [kind, t] of Object.entries(map.triggers)) station.triggers[kind] = { ...station.triggers[kind], ...t };
  for (const [kind, names] of Object.entries(map.removeTriggers || {})) for (const n of names) delete station.triggers[kind]?.[n];
  if (map.simulationLook && station.simulation?.looks) station.simulation.looks[map.space] = map.simulationLook;
  // Any input still pointing at a look or hit the import removed is reported, so nothing fails silently.
  for (const [kind, table] of Object.entries(station.triggers || {})) {
    if (!table || typeof table !== 'object') continue;
    for (const [k, t] of Object.entries(table)) {
      for (const a of [t, t?.onOpen]) if (a?.space === map.space && ((a.look && !space.looks[a.look]) || (a.chase && !space.chases[a.chase]))) report.skipped.push(`Trigger ${kind} "${k}" points at ${a.look ? `look "${a.look}"` : `hit "${a.chase}"`}, which the import doesn't make. Fix it in the map's triggers.`);
    }
  }
  return { station, show, space, report, map };
}

function main(argv) {
  const args = argv.slice(2);
  const showPath = args.find(a => !a.startsWith('--') && !args[args.indexOf(a) - 1]?.match(/^--(map|station)$/));
  const opt = n => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : null; };
  if (!showPath) {
    console.error('Usage: node tools/eos-import.js <show.asc> [--map stations/<id>/eos.map.json] [--station stations/<id>/station.json] [--write]');
    return 2;
  }
  const dflt = defaultStation(ROOT);
  const mapPath = path.resolve(opt('map') || (dflt ? path.join(stationDir(ROOT, dflt), 'eos.map.json') : 'eos.map.json'));
  const { station, show, space, report, map } = importShow({ showPath, mapPath, stationPath: opt('station') });
  const stationPath = opt('station') || stationFile(ROOT, map.station);
  // The report lists the show's patch and cue labels, so it stays beside the map and out of git.
  const reportPath = path.join(path.dirname(mapPath), 'eos.report.md');
  console.log(`${show.title}: ${Object.keys(show.patch).length} patched channels, ${Object.keys(show.lists).length} cue lists, ${Object.values(show.lists).reduce((n, l) => n + l.cues.length, 0)} cues, ${Object.keys(show.effects).length} effects.`);
  console.log(`Space "${map.space}": universes ${Object.keys(space.universes).join(', ')}; ${Object.keys(space.groups).length} groups; looks ${Object.keys(space.looks).join(', ')}; hits ${space.hits.join(', ')}.`);
  console.log(`${report.unclear.length} labelled cues not mapped (see the report).`);
  if (report.palettes && Object.keys(report.palettes).length) console.log(`Palettes: ${Object.entries(report.palettes).map(([k, n]) => `${n} ${k.toUpperCase()}`).join(', ')} (focus and beam palettes left out).`);
  if (report.workLights.length) console.log(`Work lights up in ${report.workLights.length} cue${report.workLights.length > 1 ? 's' : ''} (held off by the controller, levels kept; see the report): ${report.workLights.map(w => w.name).join(', ')}.`);
  if (report.warnings.length) console.log(`Warnings: ${report.warnings.join('; ')}`);
  if (args.includes('--write')) {
    fs.writeFileSync(stationPath, JSON.stringify(station, null, 2) + '\n');
    fs.writeFileSync(reportPath, reportMarkdown(show, report, map));
    console.log(`Wrote ${path.relative(ROOT, stationPath)} and ${path.relative(ROOT, reportPath)}.`);
  } else console.log('Dry run. Add --write to save.');
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv);
