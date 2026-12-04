// The rig: patch (fixtures and their profiles), groups (saved fixture selections) and palettes (saved values
// applied to a selection), and the edits a programmer makes to them on the Setup screens.
// Pure JavaScript with no Node imports, so the same file runs in the browser demo.
//
// A space's rig comes from its station file (fixtures, fixtureTypes, groups, palettes). Once a programmer edits
// it, the edited copy is kept beside the saved looks (rig.json) and used in place of the file's, until the
// programmer resets it to the station file.
//
// fixtures:      [[channel, typeId, universe, address, label?], ...]   (channel = the Eos channel number)
// fixtureTypes:  {typeId: {model, footprint, params: [[name, offset, bytes, category, lsbOffset?], ...]}}
//                category: 1 intensity, 2 focus, 3 colour, 4 image, 5 shutter/beam/other (Eos numbering)
// groups:        {name: {u, ch: "1-3,6", label?, eos?}}   the addresses that carry light, on one universe
// palettes:      {ip|cp|pr|fp|bp: {id: {label, level?, all?, byType?, byFixture?}}}
//                ip intensity, cp colour, pr preset (any parameter); fp focus and bp beam are allowed in the data
//                for rigs with moving lights, but the studios here have none. Values are percent. level is the intensity.
//                byType {typeId: {param: pct}} and byFixture {channel: {param: pct, _level?: pct}} win over all.

export const PALETTE_KINDS = {
  ip: { label: 'Intensity', short: 'IP' },
  cp: { label: 'Colour', short: 'CP' },
  pr: { label: 'Preset', short: 'PR' },
  fp: { label: 'Focus', short: 'FP', movingLights: true },
  bp: { label: 'Beam', short: 'BP', movingLights: true },
};
export const SETUP_PALETTE_KINDS = ['ip', 'cp', 'pr']; // what the Setup screen offers

// Colour emitters: on a fixture with no intensity parameter ("virtual intensity") these carry the light.
const RIG_EMITTER = /^(red|green|blue|white|amber|lime|cyan|indigo|uv|mint|cool_?white|warm_?white|ww|cw)$/i;
export const isEmitter = name => RIG_EMITTER.test(String(name));

export function spec(list) {
  const a = [...new Set(list.map(Number))].sort((x, y) => x - y);
  const out = [];
  for (let i = 0; i < a.length; i++) {
    let j = i;
    while (j + 1 < a.length && a[j + 1] === a[j] + 1) j++;
    out.push(j > i ? `${a[i]}-${a[j]}` : `${a[i]}`);
    i = j;
  }
  return out.join(',');
}
// "101-110, 205" -> [101..110, 205] (fixture channel numbers, no 512 limit)
export function parseList(text) {
  if (Array.isArray(text)) return text.flatMap(parseList);
  if (typeof text === 'number') return [text];
  const out = [];
  for (const part of String(text ?? '').split(/[,\s]+/).filter(Boolean)) {
    const m = part.match(/^(\d+)(?:-(?:thru)?(\d+))?$/i);
    if (!m) throw new Error(`Not a channel list: ${part}`);
    const a = +m[1], b = m[2] ? +m[2] : a;
    if (b < a || b - a > 5000) throw new Error(`Bad range: ${part}`);
    for (let c = a; c <= b; c++) out.push(c);
  }
  return out;
}

export function intensityParams(t) {
  const ps = t?.params || [];
  const own = ps.filter(p => p[3] === 1);
  if (own.length && !t.virtualIntensity) return own;
  return ps.filter(p => isEmitter(p[0]));
}
export const isVirtual = t => !!t && (t.virtualIntensity || !(t.params || []).some(p => p[3] === 1));
// The addresses (1-512 on the fixture's universe) that carry a fixture's light: what a group holds for it.
export function intensityAddrs(f, t) { return intensityParams(t).map(p => f[3] + p[1] - 1); }
export function footprintAddrs(f, t) {
  const n = Math.max(1, Number(t?.footprint) || 1);
  return Array.from({ length: n }, (_, i) => f[3] + i);
}

// Every fixture whose light-carrying addresses are in the group (any one of them).
export function groupFixtures(rig, g) {
  const out = [];
  if (!g) return out;
  const set = new Set(g.chList || []);
  for (const f of rig.fixtures || []) {
    if (Number(f[2]) !== Number(g.u)) continue;
    const t = rig.fixtureTypes?.[f[1]];
    if (intensityAddrs(f, t).some(a => set.has(a))) out.push(f);
  }
  return out;
}

// ---------- palettes ----------
// What a palette says for one fixture: {level: pct|null, params: {name: pct}}
export function paletteFor(pal, f) {
  if (!pal) return { level: null, params: {} };
  const t = pal.byType?.[f[1]] || {}, x = pal.byFixture?.[f[0]] || {};
  const params = { ...(pal.all || {}), ...t, ...x };
  const level = x._level ?? t._level ?? params._level ?? pal.level ?? null;
  delete params._level;
  return { level: level == null ? null : Number(level), params };
}
const rigNorm = s => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
function rigPut(out, u, a, pct, bytes, lsb, off) {
  if (!out[u]) out[u] = new Float32Array(512);
  const v = Math.max(0, Math.min(100, Number(pct) || 0));
  if (bytes === 2) {
    const full = Math.round(v / 100 * 65535);
    out[u][a - 1] = full >> 8;
    const fa = a + ((lsb || off + 1) - off);
    if (fa >= 1 && fa <= 512) out[u][fa - 1] = full & 255;
  } else out[u][a - 1] = v * 2.55;
}
const rigGet = (out, u, a) => (out[u] ? out[u][a - 1] : 0) / 2.55;
// Write what one or more palettes say for a fixture into out (DMX 0-255 floats), as Eos would play them:
// intensity palettes set the level; colour values go to the parameters with those names; on a fixture with no
// intensity parameter the colour emitters are scaled by its level (the level it already has if none is given).
export function applyPalettes(out, f, t, pals) {
  if (!t) return;
  let level = null; const params = {};
  for (const p of pals) { const r = paletteFor(p, f); if (r.level != null) level = r.level; Object.assign(params, r.params); }
  const byName = {}; for (const [k, v] of Object.entries(params)) byName[rigNorm(k)] = v;
  const u = Number(f[2]);
  const virtual = isVirtual(t);
  const ints = intensityParams(t);
  if (virtual) {
    const emit = ints;
    const cur = emit.length ? Math.max(...emit.map(p => rigGet(out, u, f[3] + p[1] - 1))) : 0;
    const colour = emit.some(p => byName[rigNorm(p[0])] != null);
    const L = level ?? (colour ? (cur > 0 ? cur : 100) : cur);
    for (const p of emit) {
      const a = f[3] + p[1] - 1;
      const given = byName[rigNorm(p[0])];
      if (given != null) rigPut(out, u, a, given * L / 100, p[2], p[4], p[1]);
      else if (colour) rigPut(out, u, a, 0, p[2], p[4], p[1]);
      else if (level != null) rigPut(out, u, a, cur > 0 ? rigGet(out, u, a) * level / cur : level, p[2], p[4], p[1]);
    }
  } else if (level != null) for (const p of ints) rigPut(out, u, f[3] + p[1] - 1, level, p[2], p[4], p[1]);
  for (const p of t.params || []) {
    if (virtual && isEmitter(p[0])) continue;
    if (!virtual && p[3] === 1) { const v = byName[rigNorm(p[0])]; if (v != null) rigPut(out, u, f[3] + p[1] - 1, v, p[2], p[4], p[1]); continue; }
    const v = byName[rigNorm(p[0])];
    if (v != null) rigPut(out, u, f[3] + p[1] - 1, v, p[2], p[4], p[1]);
  }
}

// ---------- validating and editing ----------
const RIG_NAME = /^[a-z0-9_-]{1,40}$/i;
export const slugName = s => String(s || '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);

// rig: {fixtures, fixtureTypes, groups, palettes}. others: [{space, fixtures, fixtureTypes}] for the other spaces,
// so two spaces can't patch over each other. library: extra profiles {typeId: {..., unconfirmed}}.
export function editRig(rig, action, a = {}, opts = {}) {
  const { library = {}, others = [], looks = {}, locked = {} } = opts;
  const fx = rig.fixtures, types = rig.fixtureTypes, groups = rig.groups, pals = rig.palettes;
  const typeOf = id => types[id] || library[id];
  const label = f => `${f[0]}${f[4] ? ' ' + f[4] : ''}`;
  const usage = ch => fixtureUsage(rig, ch, looks);
  const overlap = (u, addrs, skipCh) => {
    const hit = [];
    const check = (list, tl, where) => { for (const g of list || []) { if (where === null && g[0] === skipCh) continue; if (Number(g[2]) !== u) continue; const fa = footprintAddrs(g, tl[g[1]] || library[g[1]]); if (fa.some(x => addrs.includes(x))) hit.push(`${where ? where + ' ' : ''}${label(g)} (${fa[0]}-${fa.at(-1)})`); } };
    check(fx, types, null);
    for (const o of others) check(o.fixtures, o.fixtureTypes || {}, o.space);
    return hit;
  };
  const checkPlace = (f, t, skipCh) => {
    if (!t) throw new Error(`Unknown profile ${f[1]}`);
    if (t.patchable === false || !t.footprint) throw new Error(`${t.model || f[1]} can't be patched yet: its channel layout isn't known`);
    if (!Number.isInteger(f[2]) || f[2] < 1 || f[2] > 63999) throw new Error('Universe is 1 to 63999');
    if (!Number.isInteger(f[3]) || f[3] < 1) throw new Error('Address is 1 to 512');
    if (f[3] + t.footprint - 1 > 512) throw new Error(`${t.model} takes ${t.footprint} addresses, so it doesn't fit at ${f[3]} (last address 512)`);
    const hit = overlap(f[2], footprintAddrs(f, t), skipCh);
    if (hit.length) throw new Error(`Addresses ${f[2]}/${f[3]}-${f[3] + t.footprint - 1} are already used by ${hit.slice(0, 4).join(', ')}${hit.length > 4 ? '…' : ''}`);
  };
  const useType = id => { if (!types[id] && library[id]) { const { unconfirmed, source, note, ...t } = library[id]; types[id] = { ...t, ...(unconfirmed ? { unconfirmed: true } : {}) }; } };
  const setGroupAddrs = (name, u, addrs) => { const g = groups[name]; g.u = u; g.ch = spec(addrs); };
  const groupAddrList = g => (g.ch === '' || g.ch == null ? [] : String(g.ch).split(',').flatMap(p => { const [a, b] = p.split('-').map(Number); return Array.from({ length: (b || a) - a + 1 }, (_, i) => a + i); }));
  const findFx = ch => { const f = fx.find(x => x[0] === Number(ch)); if (!f) throw new Error(`No fixture on channel ${ch}`); return f; };

  switch (action) {
    case 'addFixture': {
      const ch = Number(a.channel), u = Number(a.universe), addr = Number(a.address ?? a.addresses?.[0]), count = Math.max(1, Math.min(100, Number(a.count) || (Array.isArray(a.addresses) ? a.addresses.length : 1)));
      if (!Number.isInteger(ch) || ch < 1 || ch > 99999) throw new Error('Channel is 1 to 99999');
      const t = typeOf(String(a.type));
      if (!t) throw new Error('Pick a profile (mode)');
      const step = Math.max(Number(a.step) || t.footprint || 1, t.footprint || 1);
      const made = [];
      try {
        for (let i = 0; i < count; i++) {
          const c = ch + i;
          if (fx.some(f => f[0] === c)) throw new Error(`Channel ${c} is already patched (${label(fx.find(f => f[0] === c))})`);
          // addresses: one start address per fixture (picked on the grid, or flowed into the gaps); else addr, addr+step...
          const at = Array.isArray(a.addresses) ? Number(a.addresses[i]) : addr + i * step;
          if (!Number.isInteger(at) || at < 1 || at > 512) throw new Error(`Address for channel ${c} must be 1 to 512`);
          const f = [c, String(a.type), u, at, ...(a.label ? [count > 1 ? `${String(a.label).slice(0, 54)} ${i + 1}` : String(a.label).slice(0, 60)] : [])];
          checkPlace(f, t, null);
          made.push(f);
          fx.push(f);
        }
      } catch (e) { for (const f of made) fx.splice(fx.indexOf(f), 1); throw e; }
      useType(String(a.type));
      fx.sort((x, y) => x[0] - y[0]);
      if (a.group) for (const f of made) editRig(rig, 'assign', { group: a.group, channels: [f[0]] }, opts);
      return { ok: true, added: made.map(f => f[0]), message: `Patched ${made.length === 1 ? `channel ${made[0][0]}` : `channels ${made[0][0]}-${made.at(-1)[0]}`} at ${u}/${made.map(f => f[3]).join(', ')}${t.unconfirmed ? ' (profile UNCONFIRMED: check it on the fixture)' : ''}` };
    }
    case 'editFixture': {
      const f = findFx(a.channel);
      const t0 = typeOf(f[1]);
      const n = [f[0], a.type != null ? String(a.type) : f[1], a.universe != null ? Number(a.universe) : f[2], a.address != null ? Number(a.address) : f[3], a.label != null ? String(a.label).slice(0, 60) : f[4]];
      if (!n[4]) n.length = 4;
      const t = typeOf(n[1]);
      checkPlace(n, t, f[0]);
      // Groups follow the fixture: its old light addresses come out, the new ones go in (same group names).
      const inGroups = Object.entries(groups).filter(([, g]) => Number(g.u) === f[2] && intensityAddrs(f, t0).some(x => groupAddrList(g).includes(x))).map(([name]) => name);
      for (const name of inGroups) { const g = groups[name]; const old = new Set(intensityAddrs(f, t0)); setGroupAddrs(name, g.u, groupAddrList(g).filter(x => !old.has(x))); }
      f.splice(0, f.length, ...n);
      useType(n[1]);
      const moved = [];
      for (const name of inGroups) { const g = groups[name]; if (groupAddrList(g).length && Number(g.u) !== n[2]) { moved.push(name); continue; } setGroupAddrs(name, n[2], [...groupAddrList(g), ...intensityAddrs(n, t)]); }
      return { ok: true, message: `Channel ${f[0]} updated${moved.length ? `; taken out of ${moved.join(', ')} (that group is on another universe)` : ''}` };
    }
    case 'deleteFixture': {
      const f = findFx(a.channel);
      const use = usage(f[0]);
      if (a.check) return { ok: true, check: true, fixture: label(f), ...use };
      const t = typeOf(f[1]); const mine = new Set(intensityAddrs(f, t));
      for (const name of use.groups) { const g = groups[name]; setGroupAddrs(name, g.u, groupAddrList(g).filter(x => !mine.has(x))); }
      fx.splice(fx.indexOf(f), 1);
      for (const kind of Object.values(pals)) for (const p of Object.values(kind)) if (p.byFixture) delete p.byFixture[f[0]];
      return { ok: true, deleted: f[0], ...use, message: `Channel ${label(f)} deleted from the patch` };
    }
    case 'createGroup': {
      const lab = String(a.label || a.name || '').trim().slice(0, 60);
      const name = a.name ? String(a.name) : slugName(lab);
      if (!RIG_NAME.test(name)) throw new Error('Give the group a name');
      if (groups[name]) throw new Error(`There is already a group called ${name}`);
      groups[name] = { u: Number(a.universe) || null, ch: '', label: lab || name };
      if (a.channels != null && String(a.channels).trim()) {
        try { editRig(rig, 'assign', { group: name, channels: a.channels }, opts); } catch (e) { delete groups[name]; throw e; }
      }
      return { ok: true, group: name, message: `Group ${lab || name} created` };
    }
    case 'editGroup': {
      const g = groups[a.group]; if (!g) throw new Error(`No group ${a.group}`);
      if (a.label != null) g.label = String(a.label).trim().slice(0, 60) || a.group;
      return { ok: true, message: `Group renamed to ${g.label}` };
    }
    case 'deleteGroup': {
      const g = groups[a.group]; if (!g) throw new Error(`No group ${a.group}`);
      const use = groupUsage(rig, a.group, looks, locked);
      if (a.check) return { ok: true, check: true, group: g.label || a.group, ...use };
      if (use.locked) throw new Error(use.locked);
      delete groups[a.group];
      return { ok: true, ...use, message: `Group ${g.label || a.group} deleted` };
    }
    case 'assign': case 'unassign': {
      const g = groups[a.group]; if (!g) throw new Error(`No group ${a.group}`);
      const chans = parseList(a.channels);
      if (!chans.length) throw new Error('Which channels?');
      let addrs = groupAddrList(g);
      const missing = chans.filter(c => !fx.some(f => f[0] === c));
      const list = chans.map(c => fx.find(f => f[0] === c)).filter(Boolean);
      if (!list.length) throw new Error(`Channel${chans.length > 1 ? 's' : ''} ${spec(chans)} ${chans.length > 1 ? 'aren\'t' : 'isn\'t'} patched`);
      if (action === 'assign') {
        const us = [...new Set(list.map(f => Number(f[2])))];
        const u = addrs.length ? Number(g.u) : g.u && us.includes(Number(g.u)) ? Number(g.u) : us[0];
        const other = list.filter(f => Number(f[2]) !== u);
        if (other.length) throw new Error(`${g.label || a.group} plays on universe ${u}, and ${spec(other.map(f => f[0]))} ${other.length > 1 ? 'are' : 'is'} on universe ${[...new Set(other.map(f => f[2]))].join(', ')}. A group stays on one universe: make another group for those.`);
        for (const f of list) addrs.push(...intensityAddrs(f, typeOf(f[1])));
        setGroupAddrs(a.group, u, addrs);
      } else {
        const out = new Set(list.flatMap(f => intensityAddrs(f, typeOf(f[1]))));
        addrs = addrs.filter(x => !out.has(x));
        setGroupAddrs(a.group, g.u, addrs);
      }
      return { ok: true, message: `${action === 'assign' ? 'Added' : 'Took'} ${spec(list.map(f => f[0]))} ${action === 'assign' ? 'to' : 'out of'} ${g.label || a.group}${missing.length ? ` (${spec(missing)} not patched, skipped)` : ''}` };
    }
    case 'savePalette': {
      const kind = String(a.kind);
      if (!PALETTE_KINDS[kind]) throw new Error('Palette kind is ip, cp or pr');
      const id = String(a.id ?? '').trim() || String(Math.max(0, ...Object.keys(pals[kind] || {}).map(Number).filter(Number.isFinite)) + 1);
      if (!/^\d{1,4}(\.\d{1,3})?$/.test(id)) throw new Error('Palette numbers are like 1, 12 or 3.5');
      const old = (pals[kind] ||= {})[id];
      const p = { label: String(a.label ?? old?.label ?? `${PALETTE_KINDS[kind].short} ${id}`).slice(0, 40) };
      const lvl = a.level ?? (a.level === null ? null : old?.level);
      if (lvl != null && lvl !== '') p.level = Math.max(0, Math.min(100, Number(lvl)));
      const clean = o => Object.fromEntries(Object.entries(o || {}).filter(([k, v]) => k && v !== '' && v != null && Number.isFinite(Number(v))).map(([k, v]) => [String(k).slice(0, 40), Math.max(0, Math.min(100, Math.round(Number(v) * 10) / 10))]));
      const all = clean(a.all ?? old?.all); if (Object.keys(all).length) p.all = all;
      for (const k of ['byType', 'byFixture']) { const src = a[k] ?? old?.[k]; if (src) { const o = Object.fromEntries(Object.entries(src).map(([x, v]) => [x, clean(v)]).filter(([, v]) => Object.keys(v).length)); if (Object.keys(o).length) p[k] = o; } }
      if (kind === 'ip' && p.level == null && !p.byFixture) throw new Error('An intensity palette needs a level');
      if (kind === 'cp' && !p.all && !p.byType && !p.byFixture) throw new Error('A colour palette needs at least one colour value');
      pals[kind][id] = p;
      return { ok: true, kind, id, message: `${PALETTE_KINDS[kind].short} ${id} ${p.label} ${old ? 'updated' : 'recorded'}` };
    }
    case 'deletePalette': {
      const kind = String(a.kind), id = String(a.id);
      const p = pals[kind]?.[id]; if (!p) throw new Error(`No ${kind} ${id}`);
      const use = paletteUsage(kind, id, looks);
      if (a.check) return { ok: true, check: true, palette: `${PALETTE_KINDS[kind]?.short || kind} ${id} ${p.label}`, ...use };
      delete pals[kind][id];
      return { ok: true, ...use, message: `${PALETTE_KINDS[kind]?.short || kind} ${id} deleted` };
    }
    default: throw new Error(`Unknown rig edit: ${action}`);
  }
}

// looks: {name: def} (current versions). What a fixture, group or palette is used by, for the confirm dialogs.
export function fixtureUsage(rig, ch, looks = {}) {
  const f = rig.fixtures.find(x => x[0] === Number(ch));
  if (!f) return { groups: [], looks: [] };
  const t = rig.fixtureTypes[f[1]];
  const mine = intensityAddrs(f, t), all = footprintAddrs(f, t);
  const groups = Object.entries(rig.groups).filter(([, g]) => Number(g.u) === Number(f[2]) && expand(g.ch).some(a => mine.includes(a))).map(([n]) => n);
  const keys = new Set(all.map(a => `${f[2]}/${a}`));
  const used = [];
  for (const [name, def] of Object.entries(looks)) {
    const why = [];
    if (Object.keys(def?.channels || {}).some(k => keys.has(k) && def.channels[k] > 0)) why.push('levels');
    const gs = groups.filter(g => (def?.groups || {})[g] != null);
    if (gs.length) why.push(`group ${gs.join(', ')}`);
    if (why.length) used.push({ look: name, label: def.label || name, why: why.join('; ') });
  }
  return { groups, looks: used };
}
export function groupUsage(rig, name, looks = {}, lockedBy = {}) {
  const used = [];
  for (const [n, def] of Object.entries(looks)) {
    const why = [];
    if ((def?.groups || {})[name] != null) why.push('level');
    if ((def?.palettes || {})[name]) why.push('palette');
    if (why.length) used.push({ look: n, label: def.label || n, why: why.join(', ') });
  }
  const locked = lockedBy[name] || null;
  return { looks: used, fixtures: groupFixtures(rig, { u: rig.groups[name]?.u, chList: expand(rig.groups[name]?.ch) }).map(f => f[0]), ...(locked ? { locked } : {}) };
}
export function paletteUsage(kind, id, looks = {}) {
  const used = [];
  for (const [n, def] of Object.entries(looks)) {
    if (Object.values(def?.palettes || {}).some(p => String(p?.[kind]) === String(id))) used.push({ look: n, label: def.label || n });
  }
  return { looks: used };
}
export function expand(chSpec) {
  if (chSpec == null || chSpec === '') return [];
  if (Array.isArray(chSpec)) return chSpec.map(Number);
  return String(chSpec).split(',').filter(Boolean).flatMap(p => { const [a, b] = p.split('-').map(Number); return Array.from({ length: (b || a) - a + 1 }, (_, i) => a + i); });
}

// Fixtures named by a look's palette key: a group name, or "fx:101-110,205" for fixture channels.
export function keyFixtures(rig, key, groupsBuilt) {
  if (String(key).startsWith('fx:')) { const want = new Set(parseList(String(key).slice(3))); return rig.fixtures.filter(f => want.has(f[0])); }
  const g = groupsBuilt[key];
  return g ? g.fixtures || [] : [];
}
