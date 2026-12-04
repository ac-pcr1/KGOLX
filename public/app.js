// Director panel. Talks to the controller over HTTP (actions) and the WebSocket feed (state + levels).
// In the browser demo build, window.LX_BACKEND supplies the same interface with an in-page engine.

const $ = (s, el = document) => el.querySelector(s);
const h = (tag, attrs = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (v === true) el.setAttribute(k, '');
    else if (v !== false && v != null) el.setAttribute(k, v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) el.append(k.nodeType ? k : document.createTextNode(k));
  return el;
};

// ---------- backend ----------
const backend = window.LX_BACKEND || (() => {
  const listeners = [];
  let ws, health = { ws: false };
  const connect = () => {
    ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
    ws.onopen = () => { health.ws = true; ws.send(JSON.stringify({ type: 'hello', client: 'director-panel' })); };
    ws.onmessage = e => { const m = JSON.parse(e.data); listeners.forEach(f => f(m)); };
    ws.onclose = () => { health.ws = false; listeners.forEach(f => f({ type: 'disconnected' })); setTimeout(connect, 1500); };
  };
  connect();
  return {
    demo: false,
    async call(method, path, body) {
      const r = await fetch(path, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
      const ct = r.headers.get('content-type') || '';
      return ct.includes('json') ? r.json() : r.text();
    },
    onMessage(f) { listeners.push(f); },
  };
})();

const store = { get(k) { try { return localStorage.getItem(k); } catch { return null; } }, set(k, v) { try { localStorage.setItem(k, v); } catch {} } };

// ---------- state ----------
let state = null, levels = {}, health = {}, connected = true;
const events = [];
let tab = store.get('lx.tab') || null;
let looksSpace = null;

backend.onMessage(m => {
  if (m.type === 'state') { state = m.state; connected = true; scheduleRender(); }
  else if (m.type === 'levels') { levels = m.spaces; updateLevels(); }
  else if (m.type === 'event') { events.push(m.event); if (events.length > 300) events.shift(); if (tab === 'log') scheduleRender(); }
  else if (m.type === 'disconnected') { connected = false; scheduleRender(); }
});
backend.call('GET', '/api/log?n=150').then(l => { if (Array.isArray(l)) events.unshift(...l.filter(e => !events.some(x => x.t === e.t && x.type === e.type))); });
setInterval(async () => { try { health = await backend.call('GET', '/api/health'); renderHealth(); } catch { health = {}; renderHealth(); } }, 2000);

function toast(msg, err = false) {
  const t = $('#toast'); t.textContent = msg; t.className = 'toast' + (err ? ' err' : ''); t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), 2600);
}
function confirmOverride(text, yes = 'Override') {
  return new Promise(res => { const d = $('#confirm'); $('#confirmText').textContent = text; $('#confirmYes').textContent = yes; d.returnValue = ''; d.onclose = () => res(d.returnValue === 'yes'); d.showModal(); });
}
async function act(path, body = {}) {
  let r = await backend.call('POST', path, body);
  if (r && r.refused === 'on-air lockout') {
    if (await confirmOverride(`${r.message}`)) r = await backend.call('POST', path, { ...body, override: true });
    else return r;
  }
  if (r && r.ok === false) toast(r.message || 'Refused', true);
  else if (r && r.queued) toast(r.message, true);
  return r;
}
const fire = (space, look) => act(`/api/spaces/${space}/fire`, { look });

// ---------- render ----------
let pending = false;
function scheduleRender() { if (!pending) { pending = true; requestAnimationFrame(() => { pending = false; render(); }); } }

// Tabs come from the station file (state.panel): one per space, or a grid of on/off spaces.
const tabsNow = () => [...(state?.panel?.tabs || state.spaces.map(s => ({ id: s.id, label: s.name, spaces: [s.id], view: 'space' }))), { id: 'looks', label: 'Looks & history' }, { id: 'log', label: 'Log' }];
const tabFor = id => state?.panel?.tabOf?.[id] || id;
const sp = id => state?.spaces.find(s => s.id === id);

function render() {
  if (!state) return;
  const dragging = document.activeElement && document.activeElement.type === 'range';
  const pr = state.peer;
  const roleText = !pr || pr.standalone ? 'single copy' : { leader: 'LEADING', follower: 'following', syncing: 'syncing…' }[pr.role] || pr.role;
  $('#role').textContent = `${state.node ? `Copy ${state.node} · ` : ''}${roleText}${connected ? '' : ' · reconnecting…'}`;
  $('#role').className = `role ${pr && !pr.standalone ? pr.role : ''}`;
  $('#demoTag').hidden = !backend.demo;
  $('.cctAll').hidden = !state.spaces.some(x => x.cct); // only when some space has colour temperature control
  const title = state.panel?.title || state.product?.name || state.controller || 'Studio LX';
  if (state.product?.colour) document.documentElement.style.setProperty('--brand', state.product.colour);
  if ($('#brand').textContent !== title) { $('#brand').textContent = title; document.title = `${title} · Director Panel${backend.demo ? ' (demo)' : ''}`; }
  $('#stationName').textContent = state.station?.name || '';
  const tabs = tabsNow();
  if (!tabs.some(t => t.id === tab)) tab = tabs[0].id;
  if (!sp(looksSpace)) looksSpace = state.spaces[0]?.id;
  const anyPanic = state.spaces.some(s => s.panic);
  $('#panicAll').classList.toggle('on', anyPanic);
  renderStrip();
  $('#tabs').replaceChildren(...tabs.map(t => h('button', { class: tab === t.id ? 'on' : '', onclick: () => { tab = t.id; store.set('lx.tab', t.id); render(); } }, t.label)));
  if (dragging) return; // don't rebuild under a finger on a slider
  const v = $('#view');
  const t = tabs.find(x => x.id === tab);
  const view = tab === 'looks' ? viewLooks() : tab === 'log' ? viewLog() : t.view === 'grid' ? viewGrid(t) : viewSpace(sp(t.spaces[0]));
  v.replaceChildren(...[].concat(view));
  updateLevels();
}

function renderStrip() {
  $('#strip').replaceChildren(...state.spaces.map(s => {
    const lv = levels[s.id]?.master ?? 0;
    const tf = tabFor(s.id);
    return h('div', { class: `chip ${tab === tf ? 'sel' : ''} ${s.onAir ? 'onair' : ''} ${s.panic ? 'work' : ''}`, onclick: () => { tab = tf; store.set('lx.tab', tab); render(); }, title: 'Open this space' },
      h('div', { class: 'n' }, h('span', {}, s.name), s.panic ? h('span', { class: 'badge w' }, 'WORK') : s.onAir ? h('span', { class: 'badge' }, 'ON AIR') : s.chase ? h('span', { class: 'badge h' }, s.chase.remainingSec != null ? `HIT ${s.chase.remainingSec}s` : 'HIT ∞') : s.shutoff?.warning ? h('span', { class: 'badge s' }, `OFF IN ${Math.ceil((s.shutoff.remainingSec || 0) / 60)}m`) : ''),
      h('div', { class: 'l' }, s.panic ? 'Work light' : s.lookLabel || 'Off'),
      h('div', { class: 'bar' }, h('i', { 'data-master': s.id, style: `width:${lv}%` })),
      s.fading ? h('div', { class: 'fadeline', style: `width:${s.fadeProgress * 100}%` }) : null);
  }));
}

function renderHealth() {
  const hh = health || {};
  const items = [];
  const rt = hh.rosstalk;
  items.push([rt?.listening ? (rt.clients > 0 ? 'ok' : 'idle') : 'bad', `RossTalk ${rt ? (rt.clients ? `${rt.clients} connected` : 'listening') : 'off'}`]);
  const so = hh.sacnOut;
  items.push([so && !so.disabled ? (so.errors ? 'bad' : 'ok') : 'idle', `sACN out ${so?.disabled ? 'off' : (so?.errors ? `${so.errors} errors` : `U${(so?.universes || []).join(',')}`)}`]);
  const srcs = hh.sacnIn?.sources || [];
  items.push([srcs.length ? 'ok' : 'idle', srcs.length ? `Seeing ${srcs.map(s => s.sourceName).join(', ')}` : 'No other console seen']);
  const pr = hh.peer;
  if (pr && !pr.standalone) {
    const p = pr.peer || {};
    const ok = p.ok && !p.error;
    items.push([ok ? 'ok' : 'bad', ok ? `Copy ${p.node} ${p.role === 'leader' ? 'leading' : p.role}, ${p.rttMs ?? '?'} ms` : p.error && /station|node/.test(p.error) ? p.error : `Copy ${p.node || 'peer'} NOT ANSWERING`]);
    if (pr.takeovers) items.push(['idle', `${pr.takeovers} takeover${pr.takeovers > 1 ? 's' : ''} since start`]);
    if (pr.pending) items.push(['bad', `${pr.pending} cue${pr.pending > 1 ? 's' : ''} waiting on the leader`]);
  } else if (pr) items.push(['bad', 'No backup copy configured']);
  const ws = hh.wsClients || [];
  const viz = ws.filter(c => c.name && c.name !== 'director-panel');
  items.push([viz.length ? 'ok' : 'idle', viz.length ? `Linked: ${viz.map(c => c.name).join(', ')}` : 'No visualizer linked']);
  const hand = pr && !pr.standalone && pr.role === 'leader' && pr.peer?.ok
    ? h('button', { class: 'ghost tiny', onclick: async () => { if (await confirmOverride(`Hand the lead to copy ${pr.peer.node}? Copy ${pr.node} keeps running as its backup. The lights don't change.`, 'Hand over')) { const r = await act('/api/peer/handover', { by: 'panel' }); if (r?.ok) toast(`Copy ${r.leader} is leading`); } } }, `Hand over to ${pr.peer.node}`) : null;
  $('#health').replaceChildren(...items.map(([c, t]) => h('span', { class: c }, t)), hand || '');
}

// ---- shared pieces ----
function lookButtons(s, names, cls = '') {
  return h('div', { class: `row ${s.onAir ? 'locked' : ''}` }, names.map(n => {
    const L = s.looks.find(l => l.name === n);
    if (!L) return null;
    return h('button', { class: `look ${cls} ${s.look === n && !s.panic ? 'cur' : ''}`, onclick: () => fire(s.id, n) }, L.label, h('small', {}, `v${L.version}${s.look === n && s.fading ? ' · fading' : ''}`));
  }));
}
function onAirButton(s) {
  return h('button', { class: `onairBtn ${s.onAir ? 'on' : ''}`, onclick: () => act(`/api/spaces/${s.id}/onair`, { on: !s.onAir }) }, s.onAir ? 'ON AIR · panel locked (tap to clear)' : 'Not on air · tap to lock');
}
function workButtons(s) {
  return h('div', { class: 'row' },
    h('button', { class: `panic ${s.panic ? 'on' : ''}`, onclick: () => act(`/api/spaces/${s.id}/${s.panic ? 'release' : 'panic'}`) }, s.panic ? 'Release work light' : 'Work light'),
    h('button', { onclick: () => fire(s.id, 'off') }, 'Off'),
    s.shutoff ? h('button', { class: 'ghost', onclick: () => act(`/api/spaces/${s.id}/keep-on`) }, s.shutoff.remainingSec != null ? `Keep on (off in ${fmtMin(s.shutoff.remainingSec)})` : `Auto-off after ${s.shutoff.afterMin} min idle`) : null);
}
const fmtMin = sec => { const m = Math.ceil(sec / 60); return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`; };
function slider(label, min, max, step, value, unit, onchange) {
  const out = h('span', {}, `${value}${unit}`);
  const inp = h('input', { type: 'range', min, max, step, value });
  inp.addEventListener('input', () => { out.textContent = `${inp.value}${unit}`; });
  inp.addEventListener('change', () => { onchange(+inp.value); inp.blur(); });
  return h('div', { class: 'ctl' }, h('label', {}, label), inp, out);
}
function cctControl(s) {
  if (!s.cct) return null;
  return slider('Color temp', s.cct.min, s.cct.max, 50, s.cct.kelvin, ' K', v => act(`/api/spaces/${s.id}/cct`, { kelvin: v }));
}
function levelsPanel(s) {
  const lv = levels[s.id]?.groups || {};
  return h('section', { class: 'levels' }, h('h3', {}, 'Output', h('span', {}, s.panic ? 'WORK LIGHT' : s.lookLabel || 'Off')),
    ['cycR', 'cycG', 'cycB'].every(g => (s.groups || []).includes(g)) ? h('div', { class: 'swatch', 'data-cyc': s.id }) : null,
    Object.keys(lv).map(g => h('div', { class: 'ctl' }, h('span', {}, g), h('div', { class: 'bar' }, h('i', { 'data-lv': `${s.id}.${g}`, style: `width:${lv[g]}%` })), h('span', { 'data-lvt': `${s.id}.${g}` }, `${Math.round(lv[g])}%`))));
}
function updateLevels() {
  document.querySelectorAll('[data-master]').forEach(el => { el.style.width = `${levels[el.dataset.master]?.master ?? 0}%`; });
  document.querySelectorAll('[data-lv]').forEach(el => { const [s, g] = el.dataset.lv.split('.'); el.style.width = `${levels[s]?.groups?.[g] ?? 0}%`; });
  document.querySelectorAll('[data-lvt]').forEach(el => { const [s, g] = el.dataset.lvt.split('.'); el.textContent = `${Math.round(levels[s]?.groups?.[g] ?? 0)}%`; });
  document.querySelectorAll('[data-cyc]').forEach(sw => { const g = levels[sw.dataset.cyc]?.groups || {}; const c = k => Math.round((g[k] || 0) * 2.55); sw.style.background = `rgb(${c('cycR')},${c('cycG')},${c('cycB')})`; });
}

function hitsPanel(s) {
  if (!s.hits?.length) return null;
  const c = s.chase;
  return h('div', { class: 'hits' },
    h('h3', {}, 'Effects', h('span', {}, 'Auto-return to live look')),
    h('div', { class: `row ${s.onAir ? 'locked' : ''}` }, s.hits.map(x => h('button', {
      class: `look hit ${c?.name === x.name ? 'cur' : ''}`,
      onclick: () => act(`/api/spaces/${s.id}/chase`, { chase: x.name }),
    }, x.label, h('small', {}, x.loop ? 'until stopped' : `${x.runSec} s`)))),
    c ? h('div', { class: 'row running' },
      h('span', { class: 'hitnow' }, `${c.label}: step ${c.step} of ${c.steps}${c.remainingSec != null ? `, ${c.remainingSec} s left` : ', looping'}${c.returnTo ? `, then back to ${s.looks.find(l => l.name === c.returnTo)?.label || c.returnTo}` : ''}`),
      h('button', { class: 'danger', onclick: () => act(`/api/spaces/${s.id}/chase/stop`) }, 'Stop hit')) : null);
}

// ---------- views ----------
// One view for every space, built from what the station file gives it: look lists (dayparts, specials,
// presets), hits, trims, a light sensor, color temperature. Adding a space needs no panel code.
function viewSpace(s) {
  if (!s) return [h('section', {}, 'This space is not in the station file.')];
  const lists = [['dayparts', 'Dayparts', 'big'], ['specials', 'Specials', ''], ['presets', 'Presets', 'big']].filter(([k]) => s[k]?.length);
  const listed = new Set(lists.flatMap(([k]) => s[k]));
  const others = s.looks.map(l => l.name).filter(n => !listed.has(n) && n !== 'off' && n !== 'work');
  const first = { style: 'margin-top:14px' };
  const parts = [onAirButton(s)];
  lists.forEach(([k, label, cls], i) => parts.push(h('h3', i ? {} : first, label), lookButtons(s, s[k], cls)));
  if (others.length) parts.push(h('h3', lists.length ? {} : first, lists.length ? 'Other' : 'Looks'), lookButtons(s, others, lists.length ? '' : 'big'));
  parts.push(hitsPanel(s));
  if (s.trims && Object.keys(s.trims).length) parts.push(h('h3', {}, 'Trims (live, on top of the look)'),
    ...Object.entries(s.trims).map(([g, t]) => slider(t.label, -50, 50, 1, t.value, '%', v => act(`/api/spaces/${s.id}/trim`, { group: g, value: v }))));
  if (s.sensor) parts.push(sensorPanel(s));
  parts.push(workButtons(s), cctControl(s));
  const note = state.panel?.notes?.[s.id];
  if (note) parts.push(h('div', { class: 'note' }, note));
  return [h('section', {}, parts), levelsPanel(s)];
}
function sensorPanel(s) {
  const se = s.sensor;
  const luxToPos = l => Math.round(Math.log10((l || 0) + 1) * 100), posToLux = p => Math.round(10 ** (p / 100) - 1);
  return h('div', {},
    h('h3', {}, 'Light sensor'),
    h('div', { class: 'toggle' },
      h('button', { class: se.auto ? 'on' : '', onclick: () => act(`/api/spaces/${s.id}/sensor-mode`, { auto: !se.auto }) }, se.auto ? 'Auto: following the sensor' : 'Turn on auto level'),
      h('button', { class: se.hold ? 'on' : '', onclick: () => act(`/api/spaces/${s.id}/sensor-mode`, { hold: !se.hold }) }, se.hold ? 'Held (tap to follow)' : 'Hold level')),
    h('div', { class: 'kv', style: 'margin:10px 0' }, h('span', {}, 'Ambient'), h('b', {}, se.lux == null ? 'no reading' : `${Math.round(se.smooth)} lux (now ${Math.round(se.lux)})`), h('span', {}, 'Auto level'), h('b', {}, se.level == null ? '–' : `${se.level}% of P1`)),
    slider('Trim', -30, 30, 1, se.trim || 0, '%', v => act(`/api/spaces/${s.id}/sensor-mode`, { trim: v })),
    slider('Floor', 0, 60, 1, se.floor ?? 0, '%', v => act(`/api/spaces/${s.id}/sensor-mode`, { floor: v })),
    slider('Ceiling', 40, 100, 1, se.ceiling ?? 100, '%', v => act(`/api/spaces/${s.id}/sensor-mode`, { ceiling: v })),
    h('h3', { style: 'margin-top:12px' }, 'Simulated sensor', h('span', {}, 'test only')),
    slider('Ambient lux', 0, 450, 1, luxToPos(se.lux), '', v => act(`/api/spaces/${s.id}/sensor`, { lux: posToLux(v) })),
    h('div', { class: 'note' }, 'Night ≈ 0–20 lux, dusk ≈ 20–200, overcast day ≈ 2,000, sun ≈ 30,000. The level eases over about a minute so a passing cloud doesn\'t pump the lights.'));
}
// Several spaces on one tab (the FlashCams): a card each. On/off spaces toggle; others get their looks.
function viewGrid(t) {
  const cams = t.spaces.map(sp).filter(Boolean);
  return [h('section', { style: 'grid-column:1/-1' }, h('h3', {}, t.title || t.label),
    h('div', { class: 'fc' }, cams.map(s => h('div', { class: 'card' },
      h('div', { class: 'n' }, h('b', {}, s.name), s.onAir ? h('span', { class: 'badge' }, 'ON AIR') : ''),
      s.looks.some(l => l.name === 'on')
        ? h('button', { class: `big ${s.look === 'on' && !s.panic ? 'on' : ''}`, onclick: () => fire(s.id, s.look === 'on' ? 'off' : 'on') }, s.panic ? 'Work light' : s.look === 'on' ? 'ON' : 'OFF')
        : lookButtons(s, s.looks.map(l => l.name).filter(n => n !== 'work')),
      h('div', { class: 'bar' }, h('i', { 'data-master': s.id })),
      s.shutoff?.remainingSec != null ? h('div', { class: 'note' }, `Auto-off in ${fmtMin(s.shutoff.remainingSec)}`) : null))))];
}
function viewLooks() {
  const s = sp(looksSpace);
  const name = h('input', { type: 'text', placeholder: 'new or existing look name', size: 22 });
  const box = h('div');
  return [h('section', {},
    h('h3', {}, 'Looks', h('select', { onchange: e => { looksSpace = e.target.value; render(); } }, state.spaces.map(x => h('option', { value: x.id, selected: x.id === looksSpace }, x.name)))),
    h('table', {}, h('tr', {}, h('th', {}, 'Look'), h('th', {}, 'Live version'), h('th', {}, 'Versions'), h('th', {}, '')),
      s.looks.map(L => h('tr', {}, h('td', {}, L.label), h('td', {}, `v${L.version}`), h('td', {}, L.versions),
        h('td', {}, h('button', { class: 'ghost', onclick: () => showHistory(s.id, L.name, box) }, 'History'))))),
    box),
  h('section', {}, h('h3', {}, 'Record'),
    h('p', { class: 'note' }, 'Save what this space is putting out right now, or capture what another console (Eos) is sending on its universes. Saving over an existing look makes a new version; older versions stay for rollback.'),
    name,
    h('div', { class: 'row', style: 'margin-top:10px' },
      h('button', { onclick: async () => { if (!name.value) return toast('Name the look first', true); const r = await act(`/api/spaces/${s.id}/looks/${name.value}/save`, { note: 'Saved from current output' }); if (r?.ok) toast(`Saved ${name.value} v${r.version}`); } }, 'Save current output'),
      h('button', { onclick: async () => { if (!name.value) return toast('Name the look first', true); const r = await act(`/api/spaces/${s.id}/looks/${name.value}/capture`, {}); if (r?.ok) toast(`Captured ${name.value} v${r.version}`); } }, 'Capture from Eos (sACN)')))];
}
async function showHistory(space, look, box) {
  const hist = await backend.call('GET', `/api/looks/${space}/${look}/history`);
  box.replaceChildren(h('h3', { style: 'margin-top:14px' }, `History · ${look}`), h('table', {}, h('tr', {}, h('th', {}, 'Version'), h('th', {}, 'Saved'), h('th', {}, 'By'), h('th', {}, 'Note'), h('th', {}, '')),
    [...hist.versions].reverse().map(v => h('tr', {}, h('td', {}, `v${v.v}${v.v === hist.current ? ' (live)' : ''}`), h('td', {}, new Date(v.at).toLocaleString()), h('td', {}, v.by), h('td', {}, v.note || ''),
      h('td', {}, v.v === hist.current ? '' : h('button', { class: 'ghost', onclick: async () => { const r = await act(`/api/spaces/${space}/looks/${look}/rollback`, { version: v.v }); if (r?.ok) { toast(`Rolled back: ${look} is now v${r.version} (copy of v${v.v})`); showHistory(space, look, box); } } }, 'Roll back to this'))))));
}
function viewLog() {
  const fmt = e => { const { t, type, ...rest } = e; return `${new Date(t).toLocaleTimeString()}  ${type.padEnd(15)} ${Object.entries(rest).map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`).join('  ')}`; };
  return [h('section', { style: 'grid-column:1/-1' }, h('h3', {}, 'Event log', h('span', {}, 'newest first')), h('div', { class: 'log' }, [...events].reverse().slice(0, 300).map(e => h('div', { class: e.type }, fmt(e)))))];
}

// ---------- global controls ----------
$('#panicAll').onclick = () => act(state?.spaces.some(s => s.panic) ? '/api/release' : '/api/panic');
$('#releaseAll').onclick = () => act('/api/release');
$('#cctAll').addEventListener('input', e => { $('#cctAllV').textContent = `${e.target.value} K`; });
$('#cctAll').addEventListener('change', e => act('/api/cct', { kelvin: +e.target.value }));
setInterval(() => { if (state && tab !== 'log') renderStrip(); }, 1000);
