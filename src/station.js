// Station profiles. One codebase serves every station; a station file (stations/<id>/station.json) holds
// its product name and branding, spaces, universes, looks, hits, triggers and panel layout. This file checks a station file and works
// out the panel tabs and simulation start from it. Pure JavaScript, no Node imports (it runs in the demo too).

const RESERVED_TABS = new Set(['looks', 'log']);

// The name every page, the browser tab, the status page and the Companion export show. It comes from the
// station profile ("product"), so the same code carries each station's own name.
export const PRODUCT_DEFAULT = 'Studio LX';
const text = v => (typeof v === 'string' && v.trim() ? v.trim() : null);
export function productOf(config) {
  const p = config.product || {};
  const name = text(p.name) || text(config.panel?.title) || text(config.controller?.name) || PRODUCT_DEFAULT;
  return {
    name,
    short: text(p.short) || name,
    colour: /^#[0-9a-f]{6}$/i.test(p.colour || '') ? p.colour.toLowerCase() : null,
    logo: text(p.logo),
  };
}

// Check a station file. Errors stop the controller from starting (better than a dead button on air);
// warnings are logged.
export function checkStation(config) {
  const errors = [], warnings = [];
  const spaces = Array.isArray(config.spaces) ? config.spaces : [];
  if (!spaces.length) errors.push('No spaces defined');
  const prod = config.product;
  if (prod !== undefined && (typeof prod !== 'object' || prod === null || Array.isArray(prod))) errors.push('"product" must be an object with name, colour and logo');
  else if (prod) {
    if (prod.name !== undefined && !text(prod.name)) errors.push('product.name must be text, like "WXYZ LX"');
    if (prod.colour !== undefined && !/^#[0-9a-f]{6}$/i.test(prod.colour)) warnings.push(`product.colour "${prod.colour}" is not a #rrggbb colour; the default is used`);
    if (prod.logo !== undefined && (!text(prod.logo) || /^\/|\.\./.test(prod.logo))) errors.push('product.logo must be a path inside the station folder, like "brand/logo.svg"');
  }
  const byId = new Map();
  for (const s of spaces) {
    if (!s.id || !/^[A-Za-z0-9_-]+$/.test(s.id)) errors.push(`Space id "${s.id}" must be letters, digits, - or _`);
    else if (byId.has(s.id)) errors.push(`Space id "${s.id}" is used twice`);
    else byId.set(s.id, s);
    if (!s.looks || !Object.keys(s.looks).length) errors.push(`Space ${s.id}: no looks`);
    const looks = s.looks || {}, chases = s.chases || {};
    for (const key of ['dayparts', 'specials', 'presets']) for (const n of s[key] || []) if (!looks[n]) errors.push(`Space ${s.id}: ${key} names look "${n}", which is not in its looks`);
    for (const n of s.hits || []) if (!chases[n]) errors.push(`Space ${s.id}: hits names chase "${n}", which is not in its chases`);
    if (s.cct && !(s.groups || {})[s.cct.group]) errors.push(`Space ${s.id}: cct group "${s.cct.group}" is not one of its groups`);
    for (const [ln, L] of Object.entries(looks)) for (const g of Object.keys(L.groups || {})) if (!(s.groups || {})[g]) warnings.push(`Space ${s.id}, look ${ln}: group "${g}" is not one of its groups`);
  }
  // Two spaces on the same universe and channel would fight (highest level wins). Allowed, but say so.
  const owner = new Map();
  for (const s of spaces) for (const [g, def] of Object.entries(s.groups || {})) {
    const u = Number(def.u ?? s.universe);
    let chans = [];
    try { chans = channelsOf(def.ch); } catch (e) { errors.push(`Space ${s.id}, group ${g}: ${e.message}`); }
    for (const c of chans) {
      const k = `${u}/${c}`, o = owner.get(k);
      if (o && o !== s.id) { warnings.push(`Universe ${u} channel ${c} is patched in both ${o} and ${s.id}`); break; }
      owner.set(k, s.id);
    }
  }
  // Triggers must point at spaces, looks and chases that exist.
  const checkAction = (where, a) => {
    if (!a || typeof a !== 'object') return;
    for (const k of ['panic', 'release']) if (a[k] && a[k] !== 'all' && !byId.has(a[k])) errors.push(`${where}: ${k} names unknown space "${a[k]}"`);
    if (a.space) {
      const s = byId.get(a.space);
      if (!s) errors.push(`${where}: unknown space "${a.space}"`);
      else {
        if (a.look && !(s.looks || {})[a.look]) errors.push(`${where}: space ${a.space} has no look "${a.look}"`);
        if (a.chase && !(s.chases || {})[a.chase]) errors.push(`${where}: space ${a.space} has no chase "${a.chase}"`);
      }
    }
    if (a.onOpen) checkAction(`${where} (open)`, a.onOpen);
  };
  const t = config.triggers || {};
  for (const sect of ['rosstalk', 'gpi', 'cc', 'closures']) for (const [k, a] of Object.entries(t[sect] || {})) if (!k.startsWith('_')) checkAction(`Trigger ${sect} "${k}"`, a);
  // Panel tabs
  if (config.panel?.studio !== undefined && !byId.has(config.panel.studio)) errors.push(`panel.studio names unknown space "${config.panel.studio}"`);
  for (const tab of config.panel?.tabs || []) {
    if (!tab.id || RESERVED_TABS.has(tab.id)) errors.push(`Panel tab id "${tab.id}" is missing or reserved`);
    for (const id of tab.spaces || [tab.id]) if (!byId.has(id)) errors.push(`Panel tab ${tab.id}: unknown space "${id}"`);
  }
  for (const [id, look] of Object.entries(config.simulation?.looks || {})) {
    if (id.startsWith('_')) continue;
    if (!byId.has(id) || !(byId.get(id).looks || {})[look]) warnings.push(`Simulation start: ${id}/${look} not found`);
  }
  return { errors, warnings };
}

function channelsOf(spec) {
  if (Array.isArray(spec)) return spec.flatMap(channelsOf);
  if (typeof spec === 'number') return [spec];
  const out = [];
  for (const part of String(spec).split(',')) {
    const m = part.trim().match(/^(\d+)(?:-(\d+))?(?:\/(\d+))?$/);
    if (!m) throw new Error(`bad channel list "${part}"`);
    for (let c = +m[1]; c <= (m[2] ? +m[2] : +m[1]); c += m[3] ? +m[3] : 1) out.push(c);
  }
  return out;
}

// The panel's tabs. With no "panel.tabs", every space gets a tab, and on/off spaces share one.
// A tab with several spaces, or with only on/off spaces, shows as a grid of cards.
export function resolvePanel(config) {
  const spaces = config.spaces || [];
  const p = config.panel || {};
  const kind = id => spaces.find(s => s.id === id)?.kind;
  const tabs = [];
  const used = new Set();
  const add = (id, label, ids, title, view) => {
    ids = ids.filter(x => !used.has(x));
    if (!ids.length) return;
    ids.forEach(x => used.add(x));
    tabs.push({ id, label, title: title || label, spaces: ids, view: view || (ids.length > 1 || ids.every(x => kind(x) === 'onoff') ? 'grid' : 'space') });
  };
  for (const t of p.tabs || []) add(t.id, t.label || t.id, t.spaces || [t.id], t.title, t.view);
  const rest = spaces.filter(s => !used.has(s.id));
  const onoff = rest.filter(s => s.kind === 'onoff');
  for (const s of rest) {
    if (s.kind === 'onoff') {
      if (s === onoff[0]) add(onoff.length > 1 ? 'onoff' : s.id, onoff.length > 1 ? (p.onoffLabel || 'On/off') : s.name, onoff.map(x => x.id));
    } else add(s.id, s.name, [s.id]);
  }
  const tabOf = {};
  for (const t of tabs) for (const id of t.spaces) tabOf[id] = t.id;
  // The Studio: the space the Studio page, the Stream Deck map and the rundown work on. panel.studio names it;
  // otherwise the first space that isn't on/off.
  const studio = (p.studio && spaces.some(s => s.id === p.studio)) ? p.studio : (spaces.find(s => s.kind !== 'onoff') || spaces[0])?.id || null;
  return { title: text(p.title) || productOf(config).name, studio, tabs, tabOf, notes: p.notes || {} };
}

// Starting looks for --sim and the browser demo. Without a "simulation" block: nothing fires, and spaces
// with a light sensor get a dusk reading so auto level has something to show.
export function simulationStart(engine, config) {
  const sim = config.simulation || {};
  for (const [id, look] of Object.entries(sim.looks || {})) {
    if (id.startsWith('_') || !engine.spaces.has(id)) continue;
    try { engine.fire(id, look, { source: 'system', fade: 0 }); } catch {}
  }
  const lux = sim.lux || Object.fromEntries((config.spaces || []).filter(s => s.sensor).map(s => [s.id, 150]));
  for (const [id, l] of Object.entries(lux)) if (!id.startsWith('_') && engine.spaces.has(id)) engine.sensorReading(id, l);
}

// The space Companion's /api/chase uses when no space is given: the first with hits, else the first space.
export function defaultHitSpace(config) {
  const s = (config.spaces || []).find(x => (x.hits || []).length) || (config.spaces || [])[0];
  return s ? s.id : null;
}
