// KGOLX panel v2: shared shell for every Studio design.
// Studio playback is the main page (it goes into the control rooms). Secondary spaces, Edit Levels,
// sACN, Setup and Log sit behind the nav. A design file sets LX.studio = (root, lx) => {...}.
// Talks to the controller over HTTP + WebSocket, or to window.LX_BACKEND in the demo build.
(() => {
  const $ = (s, el = document) => el.querySelector(s);
  const h = (tag, attrs = {}, ...kids) => {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'class') el.className = v;
      else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
      else if (v === true) el.setAttribute(k, '');
      else if (v !== false && v != null) el.setAttribute(k, v);
    }
    for (const k of kids.flat()) if (k != null && k !== false) el.append(k.nodeType ? k : document.createTextNode(k));
    return el;
  };

  // ---------- backend ----------
  const backend = window.LX_BACKEND || (() => {
    const listeners = [];
    let ws;
    const connect = () => {
      ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
      ws.onopen = () => ws.send(JSON.stringify({ type: 'hello', client: 'panel-v2' }));
      ws.onmessage = e => { const m = JSON.parse(e.data); listeners.forEach(f => f(m)); };
      ws.onclose = () => { listeners.forEach(f => f({ type: 'disconnected' })); setTimeout(connect, 1500); };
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
  const lx = {
    $, h, backend, store,
    state: null, levels: {}, health: {}, connected: true, events: [],
    page: store.get('lx2.page') || 'studio',
    get studio() { return lx.state?.spaces.find(s => s.id === 'main') || lx.state?.spaces[0]; },
    space: id => lx.state?.spaces.find(s => s.id === id),
    label(S, name) { return S?.looks.find(l => l.name === name)?.label || name; },
  };
  window.LX = lx;
  const pages = {};
  lx.addPage = (id, label, fn, opts = {}) => { pages[id] = { id, label, fn, ...opts }; };

  backend.onMessage(m => {
    if (m.type === 'state') { lx.state = m.state; lx.connected = true; schedule(); }
    else if (m.type === 'levels') { lx.levels = m.spaces; pages[lx.page]?.onLevels?.(); }
    else if (m.type === 'event') { lx.events.push(m.event); if (lx.events.length > 400) lx.events.shift(); if (lx.page === 'log') schedule(); }
    else if (m.type === 'disconnected') { lx.connected = false; schedule(); }
  });
  backend.call('GET', '/api/log?n=200').then(l => { if (Array.isArray(l)) lx.events.unshift(...l.filter(e => !lx.events.some(x => x.t === e.t && x.type === e.type))); });
  setInterval(async () => { try { lx.health = await backend.call('GET', '/api/health'); } catch { lx.health = {}; } renderStat(); }, 2000);

  // ---------- actions ----------
  lx.toast = (msg, err = false) => {
    let t = $('#toast'); if (!t) document.body.append(t = h('div', { id: 'toast', class: 'toast', hidden: true }));
    t.textContent = msg; t.className = 'toast' + (err ? ' err' : ''); t.hidden = false;
    clearTimeout(lx.toast.t); lx.toast.t = setTimeout(() => (t.hidden = true), 2600);
  };
  lx.confirm = (text, yes = 'OVERRIDE', danger = true) => new Promise(res => {
    const d = h('dialog', {}, h('div', { class: 'm' }, text),
      h('menu', {}, h('button', { onclick: () => d.close('no') }, 'CANCEL'), h('button', { class: danger ? 'danger solid' : 'on', onclick: () => d.close('yes') }, yes)));
    d.onclose = () => { res(d.returnValue === 'yes'); d.remove(); };
    document.body.append(d); d.showModal();
  });
  lx.act = async (path, body = {}) => {
    let r = await backend.call('POST', path, { by: 'panel', ...body });
    if (r && r.refused === 'on-air lockout') {
      if (await lx.confirm(r.message)) r = await backend.call('POST', path, { by: 'panel', ...body, override: true });
      else return r;
    }
    if (r && r.ok === false) lx.toast(r.message || 'REFUSED', true);
    else if (r && r.queued) lx.toast(r.message, true);
    return r;
  };
  lx.fire = (space, look, extra = {}) => lx.act(`/api/spaces/${space}/fire`, { look, ...extra });
  lx.onAir = (space, on) => lx.act(`/api/spaces/${space}/onair`, { on });
  lx.hit = (space, chase) => lx.act(`/api/spaces/${space}/chase`, { chase });
  lx.stopHit = space => lx.act(`/api/spaces/${space}/chase/stop`);
  lx.blackout = async space => { if (await lx.confirm(`${lx.space(space)?.name || space}: BLACKOUT?`, 'BLACKOUT')) lx.fire(space, 'off'); };

  // ---------- shell ----------
  const NAV = [['studio', 'STUDIO'], ['spaces', 'SPACES'], ['edit', 'EDIT'], ['sacn', 'sACN'], ['setup', 'SETUP'], ['log', 'LOG']];
  let built = false;
  function build() {
    const title = lx.state?.panel?.title || lx.state?.controller || 'KGOLX';
    document.body.replaceChildren(
      h('div', { id: 'top' },
        h('span', { class: 'brand' }, title),
        h('span', { class: 'stn' }, lx.state?.station?.name || ''),
        h('nav', { id: 'nav' }, NAV.map(([id, l]) => h('button', { 'data-p': id, onclick: () => go(id) }, l))),
        h('div', { id: 'stat' }),
        backend.demo ? h('span', { id: 'demo' }, 'DEMO') : null),
      h('div', { id: 'page' }));
    built = true;
  }
  function go(id) { if (lx.page === 'edit' && id !== 'edit') pages.edit.leave?.(); lx.page = id; store.set('lx2.page', id); const r = $('#page'); if (r) { delete r.dataset.u; delete r.dataset.p; } render(true); }
  lx.go = go;
  function renderStat() {
    const el = $('#stat'); if (!el) return;
    const p = lx.state?.peer || lx.health?.peer || {};
    const out = lx.health?.sacnOut;
    el.replaceChildren(
      h('span', { class: lx.connected ? 'ok' : 'bad' }, lx.connected ? 'LINK' : 'NO LINK'),
      h('span', { class: p.standalone ? 'idle' : (p.peer?.alive ? 'ok' : 'bad') }, p.standalone ? 'SINGLE' : `${(p.role || '').toUpperCase()} ${p.node || ''}${p.peer?.alive ? ' · PEER OK' : ' · NO PEER'}`),
      h('span', { class: out?.disabled ? 'idle' : 'ok' }, out?.disabled ? 'sACN OFF' : 'sACN OUT'),
      h('span', { class: 'm' }, new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })));
  }
  let pending = false;
  function schedule() { if (!pending) { pending = true; requestAnimationFrame(() => { pending = false; render(); }); } }
  function render(force) {
    if (!lx.state) return;
    if (!built) build();
    for (const b of document.querySelectorAll('#nav button')) b.classList.toggle('sel', b.dataset.p === lx.page);
    const pg = pages[lx.page] || pages.studio;
    const root = $('#page');
    if (force || root.dataset.p !== pg.id) { root.dataset.p = pg.id; root.replaceChildren(); pg.mount?.(root); }
    pg.fn(root, lx);
    renderStat();
  }
  lx.render = schedule;

  // ---------- helpers ----------
  lx.parseKey = k => { const [u, a] = k.split('/').map(Number); return { u, a }; };
  lx.dmx = pct => Math.round(Math.max(0, Math.min(100, pct)) * 2.55);
  lx.ago = t => { const s = Math.round((Date.now() - t) / 1000); return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : `${Math.round(s / 3600)}h`; };
  lx.clock = t => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

  // Studio header shared by every design: status, stack readout, fade, preview, hit, ON AIR.
  lx.isLive = (S, name) => S.stack?.length ? S.stack.includes(name) : S.look === name;
  lx.studioBar = (S, opts = {}) => h('div', { class: 'sbar' + (S.onAir ? ' air' : '') },
    h('div', { class: 'sname' }, (S.name || 'STUDIO').toUpperCase()),
    h('span', { class: 'tag' }, 'BROADCAST DAY · NO AUTO-RESET'),
    S.preview ? h('span', { class: 'tag prev' }, 'PREVIEW') : null,
    S.chase ? h('span', { class: 'tag hit' }, `HIT ${S.chase.label.toUpperCase()}${S.chase.remainingSec != null ? ` ${S.chase.remainingSec}s` : " LOOP"}`) : null,
    h('div', { class: 'stack' }, h('span', { class: 'mut' }, 'LIVE '), S.look && S.look !== 'off' ? (S.lookLabel || lx.label(S, S.look)) : 'BLACKOUT'),
    h('div', { class: 'bar fade' }, h('i', { style: { width: `${Math.round((S.fadeProgress ?? 1) * 100)}%` } })),
    S.chase ? h('button', { onclick: () => lx.stopHit(S.id) }, 'STOP HIT') : null,
    opts.noAir ? null : h('button', { class: 'airbtn' + (S.onAir ? ' on' : ''), onclick: () => lx.onAir(S.id, !S.onAir) }, S.onAir ? 'ON AIR · LOCKED' : 'ON AIR'));
  lx.hitLabel = (S, n) => S.hits?.find(x => x.name === n)?.label || n;
  // Look definitions (for "then" links): fetched once per look.
  const defs = {};
  lx.def = (space, name) => {
    const k = `${space}/${name}`;
    if (!(k in defs)) { defs[k] = null; backend.call('GET', `/api/looks/${space}/${name}`).then(d => { defs[k] = d && !d.error ? d : {}; schedule(); }); }
    return defs[k];
  };

  // ---------- STUDIO (design supplies it) ----------
  lx.addPage('studio', 'STUDIO', (root) => {
    if (!lx.studioDesign) { root.replaceChildren(h('div', { class: 'pad dim' }, 'NO DESIGN LOADED')); return; }
    lx.studioDesign(root, lx);
  }, { onLevels: () => lx.studioLevels?.() });

  // ---------- SPACES: every non-studio space on one page ----------
  lx.addPage('spaces', 'SPACES', (root) => {
    const list = lx.state.spaces.filter(s => s.id !== lx.studio.id);
    root.replaceChildren(h('div', { class: 'pad' },
      h('div', { class: 'hd' }, 'SECONDARY SPACES', h('span', { class: 'r' }, 'AUTO-RESET WHEN IDLE')),
      h('div', { class: 'spaces' }, list.map(S => {
        const off = !S.look || S.look === 'off';
        const so = S.shutoff;
        return h('div', { class: 'sp' + (S.onAir ? ' air' : '') + (S.onAir ? ' locked' : '') },
          h('div', { class: 'n' }, S.name, S.onAir ? h('span', { class: 'tag air' }, 'ON AIR') : off ? h('span', { class: 'tag' }, 'OFF') : h('span', { class: 'tag live' }, 'LIVE')),
          h('div', { class: 'dim m', style: { fontSize: '11px' } }, off ? '—' : (S.lookLabel || lx.label(S, S.look)), S.fading ? ' · FADE' : '', S.panic ? ' · PANIC' : ''),
          h('div', { class: 'lk' }, S.looks.filter(l => l.name !== 'off').map(l =>
            h('button', { class: S.look === l.name ? 'cur' : '', onclick: () => lx.fire(S.id, l.name) }, l.label.toUpperCase()))),
          h('div', { class: 'ft' },
            h('button', { class: S.onAir ? 'on' : '', onclick: () => lx.onAir(S.id, !S.onAir) }, S.onAir ? 'ON AIR' : 'AIR'),
            h('button', { class: 'lk', onclick: () => lx.fire(S.id, 'off') }, 'OFF'),
            so && !off ? h('button', { onclick: () => lx.act(`/api/spaces/${S.id}/keep-on`) }, 'KEEP ON') : null,
            h('span', { style: { marginLeft: 'auto' }, class: so?.warning ? 'tag warn' : '' },
              !so ? 'NO AUTO-RESET' : off ? `RESET ${so.afterMin}m IDLE` : so.remainingSec != null ? `RESET IN ${Math.ceil(so.remainingSec / 60)}m` : `RESET ${so.afterMin}m IDLE`)));
      }))));
  });

  // ---------- EDIT LEVELS ----------
  const ed = { space: null, look: null, def: null, base: null, patch: null, group: null, preview: false, hist: null, dirty: false };
  async function loadPatch(id) { ed.patch = await backend.call('GET', `/api/spaces/${id}/patch`); }
  async function loadLook(name) {
    ed.look = name; ed.dirty = false; ed.hist = null;
    const d = name ? await backend.call('GET', `/api/looks/${ed.space}/${name}`) : null;
    ed.base = d && !d.error ? d : { label: '', fade: 3, groups: {}, channels: {} };
    ed.def = JSON.parse(JSON.stringify(ed.base));
    ed.def.channels = ed.def.channels || {};
    ed.def.groups = ed.def.groups || {};
    if (name) backend.call('GET', `/api/looks/${ed.space}/${name}/history`).then(hs => { ed.hist = hs; schedule(); });
    if (ed.preview) pushPreview();
  }
  function groupAddrs(g) {
    const d = ed.patch?.groups?.[g]; if (!d) return [];
    const u = d.u; const ch = Array.isArray(d.ch) ? d.ch : [];
    return ch.map(a => `${u}/${a}`);
  }
  function groupLevel(g) {
    if (ed.def.groups[g] != null) return ed.def.groups[g];
    const a = groupAddrs(g).map(k => ed.def.channels[k] ?? 0);
    return a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : 0;
  }
  function setGroup(g, v) {
    v = Math.max(0, Math.min(100, Number(v) || 0));
    if (ed.def.groups[g] != null || !Object.keys(ed.def.channels).length && !groupAddrs(g).length) ed.def.groups[g] = v;
    else for (const k of groupAddrs(g)) ed.def.channels[k] = v;
    ed.dirty = true; pushPreview();
  }
  let pvT = 0;
  function pushPreview() {
    if (!ed.preview) return;
    clearTimeout(pvT); pvT = setTimeout(() => lx.act(`/api/spaces/${ed.space}/preview`, { def: ed.def, fade: 0 }), 60);
  }
  async function setPreview(on) {
    if (on) {
      const r = await lx.act(`/api/spaces/${ed.space}/preview`, { def: ed.def, fade: 0 });
      ed.preview = !(r && r.ok === false) && !(r && r.refused);
    } else { ed.preview = false; await lx.act(`/api/spaces/${ed.space}/preview`, { def: null, fade: 0 }); }
    schedule();
  }
  async function save(name, extra = {}) {
    const def = { ...ed.def, ...extra };
    const r = await lx.act(`/api/spaces/${ed.space}/looks/${name}/save`, { def, note: extra.note || (ed.look === name ? 'Edit Levels: update' : 'Edit Levels: record') });
    if (r && r.ok !== false) { lx.toast(`${name.toUpperCase()} SAVED`); await loadLook(name); }
    schedule();
  }
  async function del(name) {
    if (!(await lx.confirm(`DELETE ${name.toUpperCase()}?`, 'DELETE'))) return;
    const r = await lx.act(`/api/spaces/${ed.space}/looks/${name}/delete`);
    if (r && r.ok !== false) { lx.toast(`${name.toUpperCase()} DELETED`); await loadLook(null); }
    schedule();
  }
  function fixturesIn(g) {
    if (!ed.patch) return [];
    const set = new Set(groupAddrs(g));
    return (ed.patch.fixtures || []).filter(f => {
      const t = ed.patch.fixtureTypes?.[f[1]]; if (!t || t.params.length < 2) return false;
      for (let i = 0; i < t.footprint; i++) if (set.has(`${f[2]}/${f[3] + i}`)) return true;
      return false;
    });
  }
  lx.addPage('edit', 'EDIT', (root) => {
    if (!ed.space) { ed.space = lx.studio.id; loadPatch(ed.space).then(() => loadLook(lx.studio.look && lx.studio.look !== 'off' ? lx.studio.look : null)).then(schedule); }
    const S = lx.space(ed.space);
    if (!ed.def) { root.replaceChildren(h('div', { class: 'pad dim' }, 'LOADING…')); return; }
    const looks = S.looks;
    const groups = Object.keys(ed.patch?.groups || {});
    if (ed.group && !groups.includes(ed.group)) ed.group = null;
    const fx = ed.group ? fixturesIn(ed.group) : [];
    const lk = looks.find(l => l.name === ed.look);
    const sel = h('select', { onchange: async e => { if (ed.preview) await setPreview(false); ed.space = e.target.value; ed.group = null; await loadPatch(ed.space); await loadLook(null); schedule(); } },
      lx.state.spaces.map(s => h('option', { value: s.id, selected: s.id === ed.space }, s.name)));
    const nm = h('input', { placeholder: 'name', size: 12 }), lb = h('input', { placeholder: 'label', size: 14 }), fd = h('input', { type: 'number', value: ed.def.fade ?? 3, min: 0, max: 60, step: 0.5, style: { width: '60px' } });
    const ly = S.sections ? h('select', {}, h('option', { value: '' }, '—'), Object.entries(S.sections).map(([k, v]) => h('option', { value: k === 'dayparts' ? 'talent' : 'scenic' }, v))) : null;
    root.replaceChildren(h('div', { class: 'edit' },
      h('div', { class: 'col' },
        h('div', { class: 'hd' }, 'SPACE'), sel,
        h('div', { class: 'hd', style: { marginTop: '12px' } }, 'LOOKS', h('span', { class: 'r' }, `${looks.length}`)),
        h('div', { class: 'lklist' },
          h('button', { class: !ed.look ? 'sel' : '', onclick: () => loadLook(null).then(schedule) }, h('span', {}, '+ NEW'), h('span', { class: 'mut' }, '')),
          looks.map(l => h('button', { class: ed.look === l.name ? 'sel' : '', onclick: () => loadLook(l.name).then(schedule) },
            h('span', {}, l.label), h('span', { class: 'mut' }, [S.look === l.name || S.stack?.includes(l.name) ? 'LIVE ' : '', l.layer ? l.layer.slice(0, 3).toUpperCase() + ' ' : '', l.recorded ? 'REC' : `v${l.version}`].join('')))))),
      h('div', { class: 'col' },
        h('div', { class: 'hd' }, ed.look ? `${(lk?.label || ed.look).toUpperCase()}` : 'NEW LOOK', ed.dirty ? h('span', { class: 'tag prev' }, 'MODIFIED') : null,
          ed.preview ? h('span', { class: 'tag prev' }, 'PREVIEW LIVE') : null,
          h('span', { class: 'r' }, `${Object.keys(ed.def.channels).length} ADDR · ${groups.length} GROUPS`)),
        h('div', { class: 'row', style: { marginBottom: '10px' } },
          h('button', { class: ed.preview ? 'on' : '', onclick: () => setPreview(!ed.preview) }, ed.preview ? 'PREVIEW OFF' : 'PREVIEW'),
          h('button', { disabled: !ed.dirty, onclick: () => { ed.def = JSON.parse(JSON.stringify(ed.base)); ed.def.channels ||= {}; ed.def.groups ||= {}; ed.dirty = false; pushPreview(); schedule(); } }, 'REVERT'),
          ed.look ? h('button', { onclick: () => lx.fire(ed.space, ed.look) }, 'FIRE') : null,
          S.onAir ? h('span', { class: 'tag air' }, 'ON AIR') : null),
        groups.length ? groups.map(g => {
          const v = groupLevel(g);
          return h('div', { class: 'gsl' + (ed.group === g ? ' sel' : '') },
            h('label', { title: g, onclick: () => { ed.group = ed.group === g ? null : g; schedule(); } }, ed.patch.groups[g].label || g),
            h('input', { type: 'range', min: 0, max: 100, value: v, oninput: e => { setGroup(g, e.target.value); e.target.nextSibling.value = e.target.value; ed._t = 1; } , onchange: schedule }),
            h('input', { type: 'number', min: 0, max: 100, value: v, onchange: e => { setGroup(g, e.target.value); schedule(); } }));
        }) : h('div', { class: 'dim' }, 'NO GROUPS'),
        ed.group ? h('div', { class: 'fx', style: { marginTop: '12px' } },
          h('div', { class: 'hd' }, `PARAMETERS · ${(ed.patch.groups[ed.group].label || ed.group).toUpperCase()}`, h('span', { class: 'r' }, fx.length ? 'DMX 0-255' : 'INTENSITY ONLY')),
          fx.map(f => {
            const t = ed.patch.fixtureTypes[f[1]];
            return h('div', { class: 'f' }, h('div', {}, `${f[0]} ${f[4] || ''}`, h('span', { class: 'mut' }, `  ${t.model} · ${f[2]}/${f[3]}`)),
              t.params.map(([pn, off, size]) => {
                const k = `${f[2]}/${f[3] + off - 1}`;
                const cur = lx.dmx(ed.def.channels[k] ?? 0);
                return h('div', { class: 'p' }, h('span', {}, pn + (size > 1 ? ' (16b)' : '')),
                  h('input', { type: 'number', min: 0, max: 255, value: cur, onchange: e => { const d = Math.max(0, Math.min(255, Number(e.target.value) || 0)); ed.def.channels[k] = Math.round(d / 2.55 * 100) / 100; ed.dirty = true; pushPreview(); schedule(); } }),
                  h('span', { class: 'mut' }, k));
              }));
          })) : h('div', { class: 'mut', style: { marginTop: '10px', fontSize: '11px' } }, 'SELECT A GROUP FOR FIXTURE PARAMETERS')),
      h('div', { class: 'col' },
        h('div', { class: 'panel form' },
          h('div', { class: 'hd' }, 'RECORD NEW'),
          h('label', {}, 'NAME', nm), h('label', {}, 'LABEL', lb), h('label', {}, 'FADE s', fd), ly ? h('label', {}, 'LAYER', ly) : null,
          h('button', { class: 'on', onclick: () => {
            const n = nm.value.trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_');
            if (!n) return lx.toast('NAME REQUIRED', true);
            if (looks.some(l => l.name === n)) return lx.toast(`${n.toUpperCase()} EXISTS. USE UPDATE.`, true);
            save(n, { label: lb.value.trim() || n, fade: Number(fd.value) || 0, ...(ly?.value ? { layer: ly.value } : {}) });
          } }, 'RECORD')),
        ed.look ? h('div', { class: 'panel form', style: { marginTop: '10px' } },
          h('div', { class: 'hd' }, ed.look.toUpperCase()),
          h('button', { disabled: !ed.dirty, onclick: () => save(ed.look, { fade: Number(fd.value) || 0 }) }, 'UPDATE'),
          lk?.recorded ? h('button', { class: 'danger', onclick: () => del(ed.look) }, 'DELETE') : h('div', { class: 'mut', style: { fontSize: '11px' } }, 'STATION FILE LOOK. UPDATE ONLY.')) : null,
        ed.look ? h('div', { class: 'panel', style: { marginTop: '10px' } },
          h('div', { class: 'hd' }, 'HISTORY'),
          !ed.hist ? h('div', { class: 'mut' }, '…') : h('table', { class: 't' }, h('tbody', {}, (ed.hist.versions || []).slice().reverse().map(v =>
            h('tr', {}, h('td', {}, `v${v.version}`), h('td', { class: 'dim' }, (v.by || '') + (v.note ? ` · ${v.note}` : '')),
              h('td', {}, v.version === ed.hist.current ? h('span', { class: 'tag live' }, 'CUR') : h('button', { style: { padding: '3px 8px' }, onclick: async () => {
                if (await lx.confirm(`ROLL ${ed.look.toUpperCase()} BACK TO v${v.version}?`, 'ROLLBACK')) { await lx.act(`/api/spaces/${ed.space}/looks/${ed.look}/rollback`, { version: v.version }); await loadLook(ed.look); schedule(); }
              } }, 'ROLLBACK'))))))) : null)));
  });
  pages.edit.leave = () => { if (ed.preview) setPreview(false); };

  // ---------- sACN live view ----------
  const sa = { u: null, data: {}, labels: {}, patchFor: null, t: 0 };
  async function sacnPoll() {
    if (lx.page !== 'sacn') return;
    try {
      const r = await backend.call('GET', '/api/levels?universes=1');
      for (const [u, o] of Object.entries(r.universes || {})) { const b = atob(o.data); const a = new Uint8Array(512); for (let i = 0; i < b.length && i < 512; i++) a[i] = b.charCodeAt(i); sa.data[u] = { a, pri: o.priority }; }
      paintDmx();
    } catch {}
    setTimeout(sacnPoll, 250);
  }
  async function sacnLabels() {
    for (const S of lx.state.spaces) {
      const p = await backend.call('GET', `/api/spaces/${S.id}/patch`).catch(() => null); if (!p) continue;
      for (const [g, d] of Object.entries(p.groups || {})) for (const a of d.ch || []) sa.labels[`${d.u}/${a}`] ??= `${S.name} · ${d.label || g}`;
      for (const f of p.fixtures || []) { const t = p.fixtureTypes?.[f[1]]; if (!t) continue; for (const [pn, off] of t.params) sa.labels[`${f[2]}/${f[3] + off - 1}`] = `${S.name} · ${f[0]} ${f[4] || ''} · ${pn}`; }
    }
  }
  function paintDmx() {
    const g = $('#dmx'); if (!g) return; const d = sa.data[sa.u]; if (!d) return;
    const cells = g.children;
    for (let i = 0; i < 512; i++) { const v = d.a[i]; const c = cells[i]; c.lastChild.textContent = v ? v : ''; c.classList.toggle('on', v > 0); c.style.background = v ? `rgba(47,210,122,${0.08 + v / 255 * 0.5})` : ''; }
    const pi = $('#upri'); if (pi) pi.textContent = `PRIORITY ${d.pri ?? '—'}`;
  }
  lx.addPage('sacn', 'sACN', (root) => {
    const us = [...new Set(lx.state.spaces.flatMap(s => lx.levels?.[s.id]?.universes || []))];
    const all = Object.keys(sa.data).length ? Object.keys(sa.data).map(Number).sort((a, b) => a - b) : us;
    if (sa.u == null || !all.includes(Number(sa.u))) sa.u = all[0] ?? 1;
    if (!sa.patchFor) { sa.patchFor = 1; sacnLabels(); }
    if (root.dataset.u !== String(sa.u) || root.dataset.n !== String(all.length)) {
      root.dataset.u = sa.u; root.dataset.n = all.length;
      const info = h('div', { class: 'dim m', id: 'hover', style: { minHeight: '18px', margin: '8px 0', fontSize: '12px' } }, 'HOVER AN ADDRESS');
      root.replaceChildren(h('div', { class: 'pad' },
        h('div', { class: 'hd' }, 'sACN OUTPUT', h('span', { class: 'r', id: 'upri' }, '')),
        h('div', { class: 'utabs' }, all.map(u => h('button', { class: String(u) === String(sa.u) ? 'sel' : '', onclick: () => { sa.u = u; render(true); } }, `U${u}`))),
        info,
        h('div', { class: 'dmx', id: 'dmx' }, Array.from({ length: 512 }, (_, i) => h('div', {
          onmouseenter: () => { const k = `${sa.u}/${i + 1}`; const v = sa.data[sa.u]?.a[i] ?? 0; info.textContent = `${k}  ${v} (${Math.round(v / 2.55)}%)  ${sa.labels[k] || 'UNPATCHED'}`; },
        }, String(i + 1), h('b', {}, ''))))));
      if (!sa.t) { sa.t = 1; sacnPoll().finally(() => (sa.t = 0)); }
      paintDmx();
    }
  });

  // ---------- SETUP (read only) ----------
  let cfg = null;
  lx.addPage('setup', 'SETUP', (root) => {
    if (!cfg) { cfg = {}; backend.call('GET', '/api/config').then(c => { cfg = c; schedule(); }); }
    const hl = lx.health || {};
    const trig = cfg.triggers || {};
    root.replaceChildren(h('div', { class: 'pad grid2' },
      h('div', { class: 'panel' },
        h('div', { class: 'hd' }, 'STATION'),
        h('div', { class: 'kv' },
          h('span', {}, 'CONTROLLER'), h('b', {}, lx.state.controller || '—'),
          h('span', {}, 'STATION'), h('b', {}, `${lx.state.station?.name || ''} (${lx.state.station?.id || ''})`),
          h('span', {}, 'ROLE'), h('b', {}, (lx.state.role || '—').toUpperCase()),
          h('span', {}, 'PEER'), h('b', {}, hl.peer?.standalone ? 'SINGLE' : hl.peer?.peer ? `${hl.peer.peer.node || ''} ${hl.peer.peer.alive ? 'ALIVE' : 'DOWN'}` : '—'),
          h('span', {}, 'ROSSTALK'), h('b', {}, hl.rosstalk ? `${hl.rosstalk.listening ? 'LISTENING' : 'DOWN'} · ${hl.rosstalk.clients ?? 0} CLIENTS` : '—'),
          h('span', {}, 'sACN OUT'), h('b', {}, hl.sacnOut?.disabled ? 'DISABLED' : 'ON'),
          h('span', {}, 'sACN IN'), h('b', {}, `${(hl.sacnIn?.sources || []).length} SOURCES`)),
        h('div', { class: 'hd', style: { marginTop: '14px' } }, 'SPACES'),
        h('table', { class: 't' }, h('thead', {}, h('tr', {}, ['SPACE', 'UNIV', 'PRI', 'LOOKS', 'RESET'].map(x => h('th', {}, x)))),
          h('tbody', {}, (cfg.spaces || []).map(s => h('tr', {}, h('td', {}, s.name), h('td', {}, (s.universes || []).join(',')), h('td', {}, s.priority), h('td', {}, s.looks), h('td', {}, s.idleShutoffMin ? `${s.idleShutoffMin}m` : 'NEVER')))))),
      h('div', { class: 'panel' },
        h('div', { class: 'hd' }, 'TRIGGERS'),
        Object.entries(trig).filter(([k]) => !k.startsWith('_')).map(([kind, map]) => h('div', { style: { marginBottom: '10px' } },
          h('div', { class: 'dim m', style: { fontSize: '11px' } }, kind.toUpperCase()),
          h('table', { class: 't' }, h('tbody', {}, Object.entries(map || {}).filter(([k]) => !k.startsWith('_')).slice(0, 60).map(([k, v]) =>
            h('tr', {}, h('td', {}, k), h('td', { class: 'dim' }, typeof v === 'string' ? v : JSON.stringify(v)))))))))));
  });

  // ---------- LOG ----------
  lx.addPage('log', 'LOG', (root) => {
    const ev = lx.events.slice(-300).reverse();
    root.replaceChildren(h('div', { class: 'pad' }, h('div', { class: 'hd' }, 'EVENTS', h('span', { class: 'r' }, `${ev.length}`)),
      h('div', { class: 'log' }, ev.map(e => h('div', { class: e.type }, `${lx.clock(e.t)}  ${(e.space || '').padEnd(10)} ${(e.type || '').toUpperCase().padEnd(8)} ${e.message || e.look || ''}${e.by ? `  · ${e.by}` : ''}`)))));
  });

  // Re-render the clock and shutoff timers once a second.
  setInterval(() => { if (lx.page === 'spaces') schedule(); else renderStat(); }, 1000);
})();
